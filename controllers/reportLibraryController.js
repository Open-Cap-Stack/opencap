/**
 * Report Library Controller
 * Issue #199: Add Report Library Categorization
 *
 * REST API controller for managing report library including:
 * - Category management endpoints
 * - Template management endpoints
 * - Library listing endpoints
 * - Report sharing endpoints
 */

const ReportLibraryService = require('../services/reportLibraryService');
const {
  // Issue #918: the DECISION without a response, so each handler keeps its own
  // `{ success, error }` envelope and its own status code (404 for
  // anti-enumeration) while sharing one definition of "belongs to this
  // company" — exactly what the #984 split exported this for.
  isCompanyScopeSatisfied,
  isPlatformRole,
  resourceCompanyId,
  stripTenancyFields
} = require('../middleware/companyScope');

/**
 * Issue #918 — the Report Library had no tenancy check anywhere, and the route
 * role gates listed every role the system has, making `hasRole` equivalent to
 * "is authenticated".
 *
 * THE LIBRARY IS THREE RESOURCES, NOT ONE, AND THEY NEED DIFFERENT ANSWERS
 *
 * The issue asked whether the library is global or per-company and left it
 * open. Getting that wrong in either direction causes a bug, so:
 *
 *   CATEGORIES are genuinely GLOBAL. reportLibraryService ships
 *   DEFAULT_CATEGORIES with fixed slugs and dedupes on `findOne({ slug })`
 *   with no tenant term, so per-company categories would make
 *   initializeDefaultCategories mint six more rows per company and would
 *   fragment a taxonomy every tenant's report UI is built from. Scoping them
 *   would BE the bug. What was actually wrong is that any role — `client`,
 *   `investor`, `employee` — could mutate that shared taxonomy. So categories
 *   get an AUTHORISATION fix (writes platform-only), not a scoping one, and
 *   reads stay open because a global taxonomy is meant to be readable.
 *
 *   TEMPLATES are per-company with a global default set. They are only ever
 *   created through this service, so they carry whatever this code writes —
 *   which was nothing. They now get `ownerCompany` pinned from the JWT, and a
 *   template with NO owner is a shared system template: readable by all,
 *   mutable by platform roles only.
 *
 *   REPORTS/SHARES are unambiguously per-company, so the #970 deny-on-absent
 *   rule applies: an absent owner on a report is missing data, not a shared
 *   default, and denying is correct.
 *
 *   Issue #1931: this used to justify that with "GeneratedReport rows have
 *   always carried `companyId` (written by bulkReportsService)". That
 *   parenthetical was FALSE, and it mattered — it read as evidence that the
 *   table is populated and owner-bearing, which is the premise a future reader
 *   would reason about tenancy from. The write at `bulkReportsService.js:432`
 *   is real but UNREACHABLE, severed twice over:
 *
 *     create('GeneratedReport')  <- _generateReport  <- processJob
 *                                <- jobQueueService:89
 *                                <- JobQueueService.enqueueJob  (ZERO callers)
 *
 *   and, independently, nothing anywhere calls `create('BulkReportJob', …)` —
 *   only reads and updates — while `processJob` opens by looking a job up and
 *   throws `Job not found` on a miss. So wiring `enqueueJob` alone would still
 *   not produce a GeneratedReport row.
 *
 *   The CONCLUSION above survives: deny-on-absent is right for reports either
 *   way, and is right a fortiori on a table with no rows. Only the stated
 *   reason was wrong — the #1669 shape, a comment believed because it is
 *   specific. `tests/security/generatedReportWritePathReachability.test.js`
 *   pins the call graph, so if the dead seam is ever wired (#1931's remaining
 *   half: persist and wire, or delete the four dead functions and their
 *   routes) that suite fails and brings a reader back here.
 *
 * That last distinction is the subtle one. An absent owner means OPPOSITE
 * things in the two tables: on a template it is a deliberate shared default
 * (every existing row predates the field, so denying would blank the library
 * for all tenants on deploy); on a report it is missing data, and denying is
 * correct. The same "null" therefore must not be handled by one shared rule.
 */

/** Deny envelope used for anti-enumeration. */
const notFound = (res, message) =>
  res.status(404).json({ success: false, error: message });

const forbidden = (res, message) =>
  res.status(403).json({ success: false, error: message });

/**
 * Issue #918: a template the caller may READ.
 *
 * Unowned templates are shared system defaults and readable by everyone —
 * deliberately the inverse of the #970 rule applied to folders in #914,
 * because that table is always tenant-owned while this one legitimately holds
 * a shared default set.
 */
const canReadTemplate = (template, user) =>
  !!template && (!resourceCompanyId(template) || isCompanyScopeSatisfied(template, user));

/**
 * Issue #918: resolve a template and decide read access in one step, so no
 * handler can resolve a row without deciding whether the caller may have it.
 *
 * @returns {Promise<Object|null>} the template, or null when absent OR not the
 *   caller's — deliberately indistinguishable, since template ids are short
 *   (`TPL-` + 8 hex) and a 403 would confirm which ids are real.
 */
const resolveReadableTemplate = async (templateId, user) => {
  const template = await ReportLibraryService.getTemplateById(templateId);
  return canReadTemplate(template, user) ? template : null;
};

/**
 * Issue #918: resolve the report behind a reportId and decide tenancy.
 *
 * Uses the service's single findReportForScope definition, which is the same
 * lookup shareReport itself performs — so this cannot authorise against one
 * table while the write targets the other.
 */
const resolveOwnedReport = async (reportId, user) => {
  const report = await ReportLibraryService.findReportForScope(reportId);
  // #970: a report whose tenancy cannot be resolved is denied, not public.
  return isCompanyScopeSatisfied(report, user) ? report : null;
};

// ============================================================================
// Category Endpoints
// ============================================================================

/**
 * Get all report categories
 * GET /api/v1/reports/categories
 */
const getCategories = async (req, res) => {
  try {
    const filters = {};
    if (req.query.status) {
      filters.status = req.query.status;
    }

    const categories = await ReportLibraryService.getCategories(filters);

    res.status(200).json({
      success: true,
      data: categories,
      count: categories.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Create a new category
 * POST /api/v1/reports/categories
 */
const createCategory = async (req, res) => {
  try {
    // Issue #918: categories are a GLOBAL taxonomy (see the file header), so
    // the fix is authorisation rather than scoping: mutating the set every
    // tenant's report UI is built from is a platform operation. Pre-fix any
    // role including `client` and `investor` could do it.
    if (!isPlatformRole(req.user?.role)) {
      return forbidden(res, 'Report categories are a shared taxonomy; only platform administrators may modify them');
    }

    const category = await ReportLibraryService.createCategory(req.body);

    res.status(201).json({
      success: true,
      data: category,
      message: 'Category created successfully'
    });
  } catch (error) {
    const statusCode = error.message.includes('Missing required') ||
                      error.message.includes('already exists')
      ? 400
      : 500;

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Update a category
 * PUT /api/v1/reports/categories/:categoryId
 */
const updateCategory = async (req, res) => {
  try {
    // Issue #918: platform-only, same reasoning as createCategory.
    if (!isPlatformRole(req.user?.role)) {
      return forbidden(res, 'Report categories are a shared taxonomy; only platform administrators may modify them');
    }

    const { categoryId } = req.params;
    const category = await ReportLibraryService.updateCategory(categoryId, req.body);

    res.status(200).json({
      success: true,
      data: category,
      message: 'Category updated successfully'
    });
  } catch (error) {
    const statusCode = error.message === 'Category not found' ? 404 : 400;

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Delete a category
 * DELETE /api/v1/reports/categories/:categoryId
 */
const deleteCategory = async (req, res) => {
  try {
    // Issue #918: the most damaging of the three. Deleting e.g. 'financial'
    // breaks the taxonomy for every tenant at once, and the default set then
    // silently reappears on the next initializeDefaultCategories run with
    // FRESH categoryIds — orphaning every template that referenced the old
    // one, since templates join on categoryId rather than slug.
    if (!isPlatformRole(req.user?.role)) {
      return forbidden(res, 'Report categories are a shared taxonomy; only platform administrators may modify them');
    }

    const { categoryId } = req.params;
    await ReportLibraryService.deleteCategory(categoryId);

    res.status(200).json({
      success: true,
      message: 'Category deleted successfully'
    });
  } catch (error) {
    let statusCode = 500;
    if (error.message === 'Category not found') {
      statusCode = 404;
    } else if (error.message.includes('Cannot delete')) {
      statusCode = 400;
    }

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// ============================================================================
// Template Endpoints
// ============================================================================

/**
 * Get all templates
 * GET /api/v1/reports/templates
 */
const getTemplates = async (req, res) => {
  try {
    const filters = {};
    if (req.query.categoryId) {
      filters.categoryId = req.query.categoryId;
    }
    if (req.query.status) {
      filters.status = req.query.status;
    }

    const options = {
      page: req.query.page ? parseInt(req.query.page, 10) : 1,
      limit: req.query.limit ? parseInt(req.query.limit, 10) : 50
    };

    const templates = await ReportLibraryService.getTemplates(filters, options);

    // Issue #918: filter to the caller's own templates plus the shared
    // unowned defaults. Done here rather than by pushing ownerCompany into
    // the service filter because the unowned-default case is an OR, not an
    // equality — a query term cannot express "mine or nobody's" against this
    // adapter, and splitting it into two queries would break the paging the
    // options above already apply.
    const visible = (templates || []).filter((t) => canReadTemplate(t, req.user));

    res.status(200).json({
      success: true,
      data: visible,
      // Must be the post-filter length: returning the pre-filter count leaks
      // how many templates other tenants hold and breaks client paging.
      count: visible.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Create a new template
 * POST /api/v1/reports/templates
 */
const createTemplate = async (req, res) => {
  try {
    // Issue #918: pin tenancy from the JWT. This handler passed `req.body`
    // straight through, so a client could simply declare `ownerCompany` and
    // mint a row inside another tenant's library. Birth-time assignment is
    // the cheapest place to get tenancy wrong and the hardest to detect
    // afterwards, because the row then looks legitimately owned — strip the
    // client's aliases first, then set the real owner.
    const template = await ReportLibraryService.createTemplate({
      ...stripTenancyFields(req.body, req.user),
      ownerCompany: req.user?.companyId
    });

    res.status(201).json({
      success: true,
      data: template,
      message: 'Template created successfully'
    });
  } catch (error) {
    let statusCode = 400;
    if (error.message === 'Category not found') {
      statusCode = 404;
    }

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get a template by ID
 * GET /api/v1/reports/templates/:templateId
 */
const getTemplateById = async (req, res) => {
  try {
    const { templateId } = req.params;
    // Issue #918: was an unscoped getTemplateById with no ownership check.
    const template = await resolveReadableTemplate(templateId, req.user);

    if (!template) {
      return res.status(404).json({
        success: false,
        error: 'Template not found'
      });
    }

    res.status(200).json({
      success: true,
      data: template
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Update a template
 * PUT /api/v1/reports/templates/:templateId
 */
const updateTemplate = async (req, res) => {
  try {
    const { templateId } = req.params;

    // Issue #918: write-side IDOR — the service re-resolved the template by id
    // alone and then wrote, so this renamed and re-versioned another
    // company's template.
    //
    // Three outcomes, not two. Read access is not write access here: a shared
    // unowned template is readable by everyone but must NOT be mutable by
    // everyone, or making the defaults globally visible would hand every
    // tenant write access to them — trading a per-tenant leak for a
    // platform-wide one.
    const existing = await resolveReadableTemplate(templateId, req.user);
    if (!existing) {
      return notFound(res, 'Template not found');
    }
    if (!resourceCompanyId(existing) && !isPlatformRole(req.user?.role)) {
      // Visible, so 403 discloses nothing new — and unlike the cross-tenant
      // case, the caller already knows this row exists.
      return forbidden(res, 'Shared system templates may only be modified by platform administrators');
    }

    // Issue #918/#1161: never let the payload carry tenancy. `updateData` is
    // `req.body` verbatim here, so without this a caller could reassign their
    // own template to another company — which is worse than a read leak and
    // self-legitimising, since every later ownership comparison then agrees
    // the new owner is correct.
    const template = await ReportLibraryService.updateTemplate(
      templateId,
      stripTenancyFields(req.body, req.user)
    );

    res.status(200).json({
      success: true,
      data: template,
      message: 'Template updated successfully'
    });
  } catch (error) {
    const statusCode = error.message === 'Template not found' ? 404 : 400;

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Delete a template
 * DELETE /api/v1/reports/templates/:templateId
 */
const deleteTemplate = async (req, res) => {
  try {
    const { templateId } = req.params;

    // Issue #918: delete-side IDOR, same three outcomes as updateTemplate.
    // Irreversible, so the refusal must happen before the service call.
    const existing = await resolveReadableTemplate(templateId, req.user);
    if (!existing) {
      return notFound(res, 'Template not found');
    }
    if (!resourceCompanyId(existing) && !isPlatformRole(req.user?.role)) {
      return forbidden(res, 'Shared system templates may only be deleted by platform administrators');
    }

    await ReportLibraryService.deleteTemplate(templateId);

    res.status(200).json({
      success: true,
      message: 'Template deleted successfully'
    });
  } catch (error) {
    const statusCode = error.message === 'Template not found' ? 404 : 500;

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// ============================================================================
// Library Endpoints
// ============================================================================

/**
 * Get report library with categories and reports
 * GET /api/v1/reports/library
 */
const getLibrary = async (req, res) => {
  try {
    const filters = {};
    if (req.query.search) {
      filters.search = req.query.search;
    }
    if (req.query.categoryId) {
      filters.categoryId = req.query.categoryId;
    }

    const library = await ReportLibraryService.getLibrary(filters);

    // Issue #918: the library bundles the global category taxonomy with a
    // template list, so only the template half is filtered — scoping the
    // categories would fragment a shared taxonomy (see the file header).
    const reports = (library?.reports || []).filter((t) => canReadTemplate(t, req.user));

    // The per-category rollup is DERIVED from the templates, so it has to be
    // recomputed after filtering. Leaving the service's counts would show
    // "3 reports" above a list of one — which is itself a disclosure of how
    // many templates the other tenants hold.
    const countByCategory = reports.reduce((acc, t) => {
      acc[t.categoryId] = (acc[t.categoryId] || 0) + 1;
      return acc;
    }, {});

    res.status(200).json({
      success: true,
      data: {
        ...library,
        categories: (library?.categories || []).map((cat) => ({
          ...cat,
          reportCount: countByCategory[cat.categoryId] || 0
        })),
        reports,
        totalCount: reports.length
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// ============================================================================
// Share Endpoints
// ============================================================================

/**
 * Share a report with recipients
 * POST /api/v1/reports/:reportId/share
 */
const shareReport = async (req, res) => {
  try {
    const { reportId } = req.params;

    // Issue #918: the worst of the set, and not merely a read leak. This took
    // reportId from the path, confirmed only that SOME row existed with that
    // id, and then created a share emailing that report to attacker-supplied
    // recipients — an exfiltration primitive in which the platform itself
    // delivers another tenant's report to an arbitrary address, with
    // `sharedBy` honestly recording the attacker as the sharer.
    const report = await resolveOwnedReport(reportId, req.user);
    if (!report) {
      return notFound(res, 'Report not found');
    }

    const shareData = {
      ...stripTenancyFields(req.body, req.user),
      sharedBy: req.user?.userId
    };

    const share = await ReportLibraryService.shareReport(reportId, shareData);

    res.status(201).json({
      success: true,
      data: share,
      message: 'Report shared successfully'
    });
  } catch (error) {
    let statusCode = 400;
    if (error.message === 'Report not found') {
      statusCode = 404;
    }

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get all shares for a report
 * GET /api/v1/reports/:reportId/shares
 */
const getShares = async (req, res) => {
  try {
    const { reportId } = req.params;

    // Issue #918: listing shares exposes who a report was sent to and on what
    // terms — the recipient emails are the sensitive part.
    const report = await resolveOwnedReport(reportId, req.user);
    if (!report) {
      return notFound(res, 'Report not found');
    }

    const shares = await ReportLibraryService.getShares(reportId);

    res.status(200).json({
      success: true,
      data: shares,
      count: shares.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Revoke a share
 * DELETE /api/v1/reports/shares/:shareId
 */
const revokeShare = async (req, res) => {
  try {
    const { shareId } = req.params;

    // Issue #918: a share row carries no tenancy of its own, so ownership is
    // decided via the REPORT it points at — the share is a child of the
    // report, and the report is the thing with a companyId. Revoking another
    // company's share is a denial-of-service on the victim: it silently cuts
    // off recipients they deliberately granted access to.
    const share = await ReportLibraryService.getShareById(shareId);
    if (!share || !(await resolveOwnedReport(share.reportId, req.user))) {
      return notFound(res, 'Share not found');
    }

    await ReportLibraryService.revokeShare(shareId);

    res.status(200).json({
      success: true,
      message: 'Share revoked successfully'
    });
  } catch (error) {
    const statusCode = error.message === 'Share not found' ? 404 : 500;

    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Validate share access
 * GET /api/v1/reports/shares/:shareId/validate
 */
const validateShareAccess = async (req, res) => {
  try {
    const { shareId } = req.params;
    const { email } = req.query;

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Email is required'
      });
    }

    // Issue #918: the enumeration primitive the issue flagged — any caller
    // could probe arbitrary shareId+email pairs and learn which combinations
    // are real. Note a 200 `{valid:false}` would be just as leaky as
    // `{valid:true}`: the oracle is the distinction between "not yours" and
    // "wrong email", so an unauthorised probe must 404 before any validation
    // runs rather than answering the question negatively.
    const share = await ReportLibraryService.getShareById(shareId);
    if (!share || !(await resolveOwnedReport(share.reportId, req.user))) {
      return notFound(res, 'Share not found');
    }

    const valid = await ReportLibraryService.validateShareAccess(shareId, email);

    res.status(200).json({
      success: true,
      valid
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

module.exports = {
  // Category endpoints
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,

  // Template endpoints
  getTemplates,
  createTemplate,
  getTemplateById,
  updateTemplate,
  deleteTemplate,

  // Library endpoints
  getLibrary,

  // Share endpoints
  shareReport,
  getShares,
  revokeShare,
  validateShareAccess
};
