/**
 * Document Audit Controller
 *
 * Issue #102: Add Document Audit Trail
 *
 * REST endpoints for document audit trail operations.
 * Provides read-only access to audit data for compliance and monitoring.
 */

const DocumentAuditService = require('../services/documentAuditService');


// Issues #988 / #989: companyId arrived from the client and was never compared
// against req.user.companyId. The route gate only proves the caller holds a
// privileged role at SOME company. resolveTargetCompanyId honours an override
// only for admin/super_admin; everyone else is pinned to their JWT company,
// and a non-admin with no resolvable company gets nothing rather than
// everything (the #834 falsy-fallback shape).
// Issue #1265: stripTenancyFields added for logAuditEntry's WRITE path. #1214
// scoped this file's reads on `metadata.companyId`; a caller who can author
// that field on a write therefore still chooses which tenant's trail its entry
// lands in. Imported from the shared module rather than reimplemented (#1148's
// drift lesson), and it covers every alias resourceCompanyId reads rather than
// only the `companyId` spelling.
const { resolveTargetCompanyId,
  stripTenancyFields,
  PLATFORM_ROLES,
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
 * Get audit trail for a specific document
 * GET /api/v1/documents/:documentId/audit
 *
 * Query Parameters:
 * - actionType: Filter by action type
 * - startDate: Start date filter (ISO string)
 * - endDate: End date filter (ISO string)
 * - limit: Maximum results (default: 100)
 * - skip: Number to skip for pagination
 */
exports.getDocumentAuditTrail = async (req, res) => {
  try {
    const { documentId } = req.params;
    const { actionType, startDate, endDate, limit, skip } = req.query;

    if (!documentId) {
      return res.status(400).json({
        success: false,
        error: 'Document ID is required'
      });
    }

    // Issue #1214: this handler had NO company scoping at all — not an
    // override to pin, simply nothing. #989 and #1134 both passed through this
    // file and fixed the handlers that DID read a client companyId;
    // getDocumentAuditTrail has no companyId parameter to look suspicious, so
    // neither sweep stopped on it. A missing check has no greppable signature
    // the way a wrong one does — #1033's lesson applied to a whole handler.
    //
    // The route gate admits founder/manager/service_provider — ordinary
    // company-scoped roles, not platform admins — so any tenant user could
    // read any other tenant's full document trail by naming a documentId.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      // A company-scoped caller with no resolvable company gets nothing rather
      // than everything (#834's falsy-fallback shape). Without this branch,
      // companyId: undefined would reach scopeEntriesToCompany, which reads an
      // absent company as "platform caller, do not filter".
      return res.status(404).json({
        success: false,
        error: 'Document audit trail not found'
      });
    }

    const options = {};
    if (actionType) options.actionType = actionType;
    if (startDate) options.startDate = startDate;
    if (endDate) options.endDate = endDate;
    if (limit) options.limit = parseInt(limit, 10);
    if (skip) options.skip = parseInt(skip, 10);
    if (scopedCompanyId) options.companyId = scopedCompanyId;

    const auditTrail = await DocumentAuditService.getAuditTrail(documentId, options);

    res.status(200).json({
      success: true,
      data: auditTrail,
      count: auditTrail.length
    });
  } catch (error) {
    console.error('Error fetching document audit trail:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch document audit trail',
      message: error.message
    });
  }
};

/**
 * Get audit entries by user
 * GET /api/v1/audit/user/:userId
 *
 * Query Parameters:
 * - actionType: Filter by action type
 * - documentId: Filter by document
 * - startDate: Start date filter (ISO string)
 * - endDate: End date filter (ISO string)
 * - limit: Maximum results (default: 100)
 * - skip: Number to skip for pagination
 */
exports.getAuditByUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { actionType, documentId, startDate, endDate, limit, skip } = req.query;

    if (!userId) {
      return res.status(400).json({
        success: false,
        error: 'User ID is required'
      });
    }

    // Issue #1214: `{ 'actor.userId': userId }` with no company constraint, so
    // naming any userId at any company returned which documents that person
    // opened, downloaded or signed, when, and from which IP address.
    //
    // This one is a 200-with-empty rather than a 404, unlike the by-document
    // handlers below: a userId is not a per-tenant secret (it appears in every
    // stakeholder listing the caller legitimately sees), so there is nothing to
    // anti-enumerate, and a service_provider's user id legitimately appears in
    // several companies' trails. The caller sees that user's actions inside
    // their own tenant and nothing else.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(200).json({ success: true, data: [], count: 0 });
    }

    const options = {};
    if (actionType) options.actionType = actionType;
    if (documentId) options.documentId = documentId;
    if (startDate) options.startDate = startDate;
    if (endDate) options.endDate = endDate;
    if (limit) options.limit = parseInt(limit, 10);
    if (skip) options.skip = parseInt(skip, 10);
    if (scopedCompanyId) options.companyId = scopedCompanyId;

    const auditEntries = await DocumentAuditService.getAuditByUser(userId, options);

    res.status(200).json({
      success: true,
      data: auditEntries,
      count: auditEntries.length
    });
  } catch (error) {
    console.error('Error fetching user audit entries:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch user audit entries',
      message: error.message
    });
  }
};

/**
 * Get audit entries by date range
 * GET /api/v1/audit/date-range
 *
 * Query Parameters:
 * - startDate: Start date (required, ISO string)
 * - endDate: End date (required, ISO string)
 * - documentId: Filter by document
 * - actionType: Filter by action type
 * - companyId: Filter by company
 * - userId: Filter by user
 * - limit: Maximum results (default: 100)
 * - skip: Number to skip for pagination
 */
exports.getAuditByDateRange = async (req, res) => {
  try {
    const { startDate, endDate, documentId, actionType, companyId, userId, limit, skip } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        error: 'startDate and endDate are required'
      });
    }

    // Issue #989: companyId came from the query and `if (companyId)` meant an
    // omitted param produced an UNCONSTRAINED audit read across every tenant —
    // both the override and the #834 falsy-fallback shape in one line.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(200).json({ success: true, data: [], count: 0 });
    }

    const options = {};
    if (documentId) options.documentId = documentId;
    if (actionType) options.actionType = actionType;
    if (scopedCompanyId) options.companyId = scopedCompanyId;
    if (userId) options.userId = userId;
    if (limit) options.limit = parseInt(limit, 10);
    if (skip) options.skip = parseInt(skip, 10);

    const auditEntries = await DocumentAuditService.getAuditByDateRange(
      startDate,
      endDate,
      options
    );

    res.status(200).json({
      success: true,
      data: auditEntries,
      count: auditEntries.length
    });
  } catch (error) {
    console.error('Error fetching audit entries by date range:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch audit entries by date range',
      message: error.message
    });
  }
};

/**
 * Generate compliance audit report
 * POST /api/v1/audit/report
 *
 * Body Parameters:
 * - companyId: Company ID (required)
 * - startDate: Report start date (required, ISO string)
 * - endDate: Report end date (required, ISO string)
 * - reportType: Type of report (optional, default: 'comprehensive')
 */
exports.generateAuditReport = async (req, res) => {
  try {
    const { startDate, endDate, reportType } = req.body;

    // Issue #989: the body companyId was rejected only when ABSENT, never when
    // it named another tenant — so the absence check read like authorization
    // while providing none. Pinned server-side instead.
    const companyId = resolveTargetCompanyId(req);

    if (!companyId) {
      return res.status(400).json({
        success: false,
        error: 'companyId is required'
      });
    }

    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        error: 'startDate and endDate are required'
      });
    }

    const report = await DocumentAuditService.generateAuditReport({
      companyId,
      startDate,
      endDate,
      reportType
    });

    res.status(200).json({
      success: true,
      data: report
    });
  } catch (error) {
    console.error('Error generating audit report:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to generate audit report',
      message: error.message
    });
  }
};

/**
 * Search audit trail
 * GET /api/v1/audit/search
 *
 * Query Parameters:
 * - documentId: Filter by document
 * - userId: Filter by user
 * - actionType: Filter by action type (can be comma-separated for multiple)
 * - companyId: Filter by company
 * - ipAddress: Filter by IP address
 * - startDate: Start date filter (ISO string)
 * - endDate: End date filter (ISO string)
 * - keyword: Keyword search
 * - limit: Maximum results (default: 100)
 * - skip: Number to skip for pagination
 */
exports.searchAuditTrail = async (req, res) => {
  try {
    const {
      documentId,
      userId,
      actionType,
      ipAddress,
      startDate,
      endDate,
      keyword,
      limit,
      skip
    } = req.query;

    // Issue #1134: `if (companyId) searchParams.companyId = companyId` is the
    // apply-only-when-supplied shape, so an ordinary request (no companyId
    // param) built an UNCONSTRAINED search across every tenant's audit trail —
    // and naming another tenant searched theirs. Both the override and the #834
    // falsy-fallback problem in one line.
    //
    // This file already had the correct pattern from #989 in
    // getAuditByDateRange and generateAuditReport; searchAuditTrail was simply
    // missed. Mirroring the sibling's rule rather than inventing a second one:
    // two endpoints over the same data disagreeing about scope is its own bug
    // class, and it has been the actual finding in nine files in this sweep.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(200).json({
        success: true,
        data: [],
        pagination: { total: 0, limit: 0, skip: 0 }
      });
    }

    const searchParams = {};

    if (scopedCompanyId) searchParams.companyId = scopedCompanyId;
    if (documentId) searchParams.documentId = documentId;
    if (userId) searchParams.userId = userId;
    if (actionType) {
      // Support comma-separated action types
      searchParams.actionType = actionType.includes(',')
        ? actionType.split(',').map(t => t.trim())
        : actionType;
    }
    if (ipAddress) searchParams.ipAddress = ipAddress;
    if (startDate) searchParams.startDate = startDate;
    if (endDate) searchParams.endDate = endDate;
    if (keyword) searchParams.keyword = keyword;
    if (limit) searchParams.limit = parseInt(limit, 10);
    if (skip) searchParams.skip = parseInt(skip, 10);

    const result = await DocumentAuditService.searchAuditTrail(searchParams);

    res.status(200).json({
      success: true,
      data: result.results,
      pagination: result.pagination
    });
  } catch (error) {
    console.error('Error searching audit trail:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to search audit trail',
      message: error.message
    });
  }
};

/**
 * Get document action statistics
 * GET /api/v1/documents/:documentId/audit/stats
 *
 * Query Parameters:
 * - startDate: Start date filter (ISO string)
 * - endDate: End date filter (ISO string)
 */
exports.getDocumentAuditStats = async (req, res) => {
  try {
    const { documentId } = req.params;
    const { startDate, endDate } = req.query;

    if (!documentId) {
      return res.status(400).json({
        success: false,
        error: 'Document ID is required'
      });
    }

    // Issue #1214: same total absence of scoping as getDocumentAuditTrail
    // above, over the same unscoped `{ documentId }` query — and "statistics"
    // is not a weaker disclosure: firstAction/lastAction carry the full `actor`
    // object (name, email, role), so this returned named individuals at the
    // target company alongside the unique-user count and action breakdown.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(404).json({
        success: false,
        error: 'Document audit statistics not found'
      });
    }

    const stats = await DocumentAuditService.getDocumentActionStats(
      documentId,
      startDate,
      endDate,
      scopedCompanyId ? { companyId: scopedCompanyId } : {}
    );

    res.status(200).json({
      success: true,
      data: stats
    });
  } catch (error) {
    console.error('Error fetching document audit stats:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch document audit statistics',
      message: error.message
    });
  }
};

/**
 * Get available action types
 * GET /api/v1/audit/action-types
 */
exports.getActionTypes = async (req, res) => {
  try {
    const actionTypes = DocumentAuditService.getActionTypes();

    res.status(200).json({
      success: true,
      data: actionTypes
    });
  } catch (error) {
    console.error('Error fetching action types:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch action types',
      message: error.message
    });
  }
};

/**
 * Log a manual audit entry
 * POST /api/v1/audit/log
 *
 * Body Parameters:
 * - documentId: Document ID (required)
 * - actionType: Action type (required)
 * - metadata: Additional metadata (optional)
 * - reason: Reason for action (optional)
 */
exports.logAuditEntry = async (req, res) => {
  try {
    const { documentId, actionType, metadata, reason, changes, previousValues, newValues } = req.body;

    if (!documentId) {
      return res.status(400).json({
        success: false,
        error: 'documentId is required'
      });
    }

    if (!actionType) {
      return res.status(400).json({
        success: false,
        error: 'actionType is required'
      });
    }

    // Validate action type
    const validActionTypes = DocumentAuditService.getActionTypes();
    if (!validActionTypes.includes(actionType)) {
      return res.status(400).json({
        success: false,
        error: `Invalid actionType. Must be one of: ${validActionTypes.join(', ')}`
      });
    }

    // Get actor from authenticated user
    const user = req.user || {};
    const actor = {
      userId: user.id || user._id || user.userId,
      email: user.email,
      name: user.name || `${user.firstName || ''} ${user.lastName || ''}`.trim(),
      role: user.role
    };

    if (!actor.userId) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required'
      });
    }

    // Get IP address and user agent
    const ipAddress =
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.headers['x-real-ip'] ||
      req.ip ||
      'unknown';

    const userAgent = req.headers['user-agent'] || 'unknown';

    // Issue #1265: the row was stamped
    // `metadata?.companyId || req.user?.companyId` — #1203's shape. `||` means
    // the CLIENT value WINS whenever it is supplied; it is not a fallback at
    // all. So the caller chose which tenant its audit entry was filed under.
    //
    // #1214 made this worse rather than better: `metadata.companyId` is now
    // exactly the field the read path scopes on, so a planted entry both lands
    // in the victim's compliance trail (a forged record, carrying a genuine
    // server-derived `actor`, in a cap-table platform) AND vanishes from the
    // author's own scoped reads. The write is self-concealing.
    //
    // resolveTargetCompanyId reads a LITERAL top-level body/query `companyId`,
    // while this endpoint's operator target lives NESTED at
    // `body.metadata.companyId` — the same key-source blind spot as #1136's
    // `filters.companyId` and #1019's plural `companyIds`. Filing an entry
    // into another tenant's trail is a legitimate platform-operator action
    // that predates this bug, so the nested spelling is honoured for PLATFORM
    // ROLES ONLY. Reading only the top-level key would have silently removed
    // that capability for super_admin — the taxDocumentController/SPV.js trap,
    // where narrowing deleted the path a role was relying on.
    const scopedCompanyId = isScopeAdmin(req)
      ? (metadata?.companyId || resolveTargetCompanyId(req))
      : resolveTargetCompanyId(req);

    if (!scopedCompanyId) {
      // Refuse rather than write a company-less row. #1033: a row with no
      // resolvable tenancy is invisible to every scoped read, so writing one
      // silently discards the audit record it claims to have created.
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    // Strip client-supplied tenancy from the metadata BEFORE it is spread, so
    // no alias spelling (company_id, ownerCompany, ParentCompanyID, …) can
    // shadow the server-resolved value below — the read side resolves those
    // aliases, so authoring any one of them would be enough.
    const safeMetadata = stripTenancyFields(metadata, req.user);

    const auditEntry = await DocumentAuditService.logAction({
      documentId,
      actionType,
      actor,
      ipAddress,
      userAgent,
      changes: changes || [],
      previousValues,
      newValues,
      metadata: {
        ...safeMetadata,
        reason,
        companyId: scopedCompanyId,
        details: {
          method: 'POST',
          endpoint: req.originalUrl,
          manualEntry: true
        }
      }
    });

    res.status(201).json({
      success: true,
      data: auditEntry
    });
  } catch (error) {
    console.error('Error logging audit entry:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to log audit entry',
      message: error.message
    });
  }
};
