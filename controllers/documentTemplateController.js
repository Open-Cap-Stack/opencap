/**
 * DocumentTemplate Controller
 * Issue #193: Implement Document Template System
 *
 * API controller for managing document templates including:
 * - CRUD operations for templates
 * - Template generation with variable substitution
 * - Category management
 * - Template preview and clone functionality
 */

const documentTemplateService = require('../services/documentTemplateService');


// Issues #988 / #989: companyId arrived from the client and was never compared
// against req.user.companyId. The route gate only proves the caller holds a
// privileged role at SOME company. resolveTargetCompanyId honours an override
// only for admin/super_admin; everyone else is pinned to their JWT company,
// and a non-admin with no resolvable company gets nothing rather than
// everything (the #834 falsy-fallback shape).
const { resolveTargetCompanyId,
  PLATFORM_ROLES,
  // Issue #1075: #988 fixed getTemplates in this file and nothing else. These
  // three close the rest — the DECISION without a response (so by-ID handlers
  // keep answering 404 for anti-enumeration), and the write-side strip.
  isCompanyScopeSatisfied,
  stripTenancyFields,
} = require('../middleware/companyScope');
// Issue #1007/#1008: this file used to define its own
// `SCOPE_ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const SCOPE_ADMIN_ROLES = PLATFORM_ROLES;
const isScopeAdmin = (req) =>
  SCOPE_ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Issue #1075: resolve a template by id and decide tenancy in one step, so no
 * handler in this file can resolve a record without deciding whether the
 * caller may have it.
 *
 * #988/#989 fixed exactly ONE function here (getTemplates) and the six by-ID
 * handlers had no ownership check of any kind — not even the override pattern
 * #988 corrected, simply nothing between the route param and the service call.
 *
 * 404 rather than 403: template ids are service-generated strings, so a
 * distinguishable 403 would confirm which ids name real templates somewhere on
 * the platform. Absent and not-yours are deliberately indistinguishable, which
 * needs the DECISION without the response — `isCompanyScopeSatisfied`, the
 * export the #984 split created for exactly this, rather than
 * assertCompanyOwnership's 403 or another inline copy of the comparison. This
 * file has already paid for one local copy: the `SCOPE_ADMIN_ROLES` literal
 * above, which #1007/#1008 had to centralise across 23 files.
 *
 * Note DocumentTemplate REQUIRES companyId at creation
 * (documentTemplateService.createTemplate throws without it), so an
 * untenanted row here is corrupt data rather than a shared default — #970's
 * deny applies, unlike the report-library templates in #918.
 *
 * @param {string} id - client-supplied template id
 * @param {Object} user - req.user
 * @returns {Promise<Object|null>} the template, or null when absent OR not the
 *   caller's — the two are deliberately indistinguishable.
 */
const resolveOwnedTemplate = async (id, user) => {
  const template = await documentTemplateService.getTemplateById(id);
  return isCompanyScopeSatisfied(template, user) ? template : null;
};

/**
 * Create a new document template
 */
exports.createTemplate = async (req, res) => {
  try {
    // Issue #1075 (gap 3, not named in the issue): the service reads
    // `companyId` off this payload and only throws if it is ABSENT — it never
    // checks whose it is. So `...req.body` let a caller declare the owner and
    // mint a template straight into another tenant's library. The row then
    // looks legitimately owned, which is what makes birth-time assignment the
    // hardest of these to spot after the fact (the
    // #1021/#1102/#1140/#1145/#1161 class).
    //
    // resolveTargetCompanyId gives the same contract getTemplates got in
    // #988: an override is honoured for platform roles only, everyone else is
    // pinned to their JWT company.
    const templateData = {
      ...stripTenancyFields(req.body, req.user),
      companyId: resolveTargetCompanyId(req),
      createdBy: req.user._id || req.body.createdBy
    };

    const template = await documentTemplateService.createTemplate(templateData);
    res.status(201).json(template);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get templates with filtering and pagination
 */
exports.getTemplates = async (req, res) => {
  try {
    // Issue #1030: documentTemplateService.getTemplates builds its query as
    // `if (companyId) query.companyId = companyId`, so a FALSY company means
    // no company filter — every tenant's templates. Pinning the company
    // (#988) was necessary but not sufficient; the absence case has to be
    // refused too.
    const scopedCompanyIdOrRefuse = resolveTargetCompanyId(req);
    if (!scopedCompanyIdOrRefuse && !isScopeAdmin(req)) {
      return res.status(200).json({ templates: [], count: 0, skip: 0, limit: 0 });
    }

    const options = {
      companyId: scopedCompanyIdOrRefuse,
      category: req.query.category,
      isActive: req.query.isActive !== undefined ? req.query.isActive === 'true' : undefined,
      tags: req.query.tags ? (Array.isArray(req.query.tags) ? req.query.tags : [req.query.tags]) : undefined,
      skip: req.query.skip ? parseInt(req.query.skip, 10) : 0,
      limit: req.query.limit ? parseInt(req.query.limit, 10) : 50
    };

    const result = await documentTemplateService.getTemplates(options);
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get a template by ID
 */
exports.getTemplateById = async (req, res) => {
  try {
    const { id } = req.params;
    // Issue #1075: was an unscoped getTemplateById with no ownership check.
    const template = await resolveOwnedTemplate(id, req.user);

    if (!template) {
      return res.status(404).json({ message: 'Template not found' });
    }

    res.status(200).json(template);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update a template
 */
exports.updateTemplate = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1075: write-side IDOR — the service re-resolved by id alone and
    // then wrote, so this renamed and re-versioned another company's
    // template.
    if (!(await resolveOwnedTemplate(id, req.user))) {
      return res.status(404).json({ error: 'Template not found' });
    }

    // Issue #1075/#1161: `...req.body` would otherwise carry `companyId`
    // straight into the update, reassigning the template to another company.
    // Reassignment is worse than a read leak and self-legitimising: after the
    // move, every later ownership comparison agrees the new owner is correct.
    const updateData = {
      ...stripTenancyFields(req.body, req.user),
      updatedBy: req.user._id || req.body.updatedBy
    };

    const template = await documentTemplateService.updateTemplate(id, updateData);
    res.status(200).json(template);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Delete a template (soft or hard)
 */
exports.deleteTemplate = async (req, res) => {
  try {
    const { id } = req.params;
    const hard = req.query.hard === 'true';

    // Issue #1075: delete-side IDOR, and `?hard=true` makes it permanent and
    // unrecoverable — so the refusal must happen before the service call
    // rather than being inferred from the response.
    if (!(await resolveOwnedTemplate(id, req.user))) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const result = await documentTemplateService.deleteTemplate(id, { hard });

    res.status(200).json({
      message: hard ? 'Template permanently deleted' : 'Template deactivated',
      ...result
    });
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Generate a document from a template with variable substitution
 */
exports.generateDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const { variables } = req.body;

    // Issue #1075: worse than a plain read — this substitutes variables into a
    // legal document template and returns the RENDERED result, so the leak
    // arrives as a finished document rather than a raw row.
    if (!(await resolveOwnedTemplate(id, req.user))) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const generatedDoc = await documentTemplateService.generateDocument(id, variables || {});
    res.status(200).json(generatedDoc);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('Missing required variables')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get template categories
 */
exports.getCategories = async (req, res) => {
  try {
    // Issue #1075 (gap 2): this destructured `companyId` straight out of
    // req.query and handed it to the service unverified — the EXACT pattern
    // #988 fixed in getTemplates, in this same file, one function away from
    // the fix. It let a caller guess a companyId and enumerate another
    // tenant's template taxonomy AND per-category counts.
    const companyId = resolveTargetCompanyId(req);

    if (companyId) {
      // Return categories with counts for the company
      const categoriesWithCounts = await documentTemplateService.getCategoriesWithCounts(companyId);
      return res.status(200).json({ categories: categoriesWithCounts });
    }

    // Return all available categories
    const categories = await documentTemplateService.getCategories();
    res.status(200).json({ categories });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Generate a preview of a template with sample values
 */
exports.previewTemplate = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #1075: same template content as generateDocument, reached through
    // the sample-value renderer instead.
    if (!(await resolveOwnedTemplate(id, req.user))) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const preview = await documentTemplateService.previewTemplate(id);
    res.status(200).json(preview);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Clone an existing template
 */
exports.cloneTemplate = async (req, res) => {
  try {
    const { id } = req.params;
    const { name } = req.body;

    // Issue #1075 (+ gap 4, not named in the issue): the service sets the
    // clone's `companyId: sourceTemplate.companyId` — inherited from the
    // SOURCE, not the caller. So cloning a victim's template did not merely
    // steal the content, it created a brand-new row owned by the VICTIM with
    // the attacker as createdBy. Guaranteeing the source is the caller's
    // closes both halves at once.
    if (!(await resolveOwnedTemplate(id, req.user))) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const clonedTemplate = await documentTemplateService.cloneTemplate(id, {
      name,
      createdBy: req.user._id || req.body.createdBy
    });

    res.status(201).json(clonedTemplate);
  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Search templates
 */
exports.searchTemplates = async (req, res) => {
  try {
    // Issue #1075 (gap 2): same raw-query-param pattern as getCategories —
    // guess a companyId, search another tenant's template library.
    const { q: searchTerm, skip, limit } = req.query;
    const companyId = resolveTargetCompanyId(req);

    if (!searchTerm) {
      return res.status(400).json({ error: 'Search term (q) is required' });
    }

    // Issue #1075/#1030: refuse the absent-company case explicitly rather
    // than passing a falsy company to the service. searchTemplates happens to
    // put companyId into its query object unconditionally, so today a falsy
    // value does not mean "no filter" the way it did in getTemplates — but
    // relying on that is relying on an adapter implementation detail, and
    // #1030's lesson from getTemplates in this very file is that the absence
    // case has to be refused on its own terms.
    if (!companyId && !isScopeAdmin(req)) {
      return res.status(200).json({ templates: [], count: 0, searchTerm });
    }

    const options = {
      skip: skip ? parseInt(skip, 10) : 0,
      limit: limit ? parseInt(limit, 10) : 50
    };

    const results = await documentTemplateService.searchTemplates(companyId, searchTerm, options);
    res.status(200).json(results);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
