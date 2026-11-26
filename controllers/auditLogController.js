'use strict';

/**
 * Audit Log Controller
 * Phase 5: Query endpoints for audit log records
 *
 * All endpoints require super_admin or admin role (enforced at the route level).
 * - GET /api/v1/audit-logs       — list with filters
 * - GET /api/v1/audit-logs/:id   — single log by logId
 */

const auditLogService = require('../services/auditLogService');
// Issue #1060: from companyScope, not off the service — see the note in
// riskAssessmentController for why a service re-export is not mock-safe.
const { PLATFORM_SCOPE } = require('../middleware/companyScope');

/**
 * GET /api/v1/audit-logs
 * Query audit logs. Admins are scoped to their own company.
 * Super admins may query any company by passing ?companyId=...
 */
async function getAuditLogs(req, res, next) {
  try {
    const isSuperAdmin = req.user?.role === 'super_admin';

    // Non-super_admins are always scoped to their own company
    const companyId = isSuperAdmin
      ? (req.query.companyId || undefined)
      : req.user?.companyId;

    // Issue #1029: the super_admin gate above is correct, but a NON-super_admin
    // with no companyId yielded undefined, and auditLogService builds its
    // filter as `if (companyId) filter.companyId = companyId` — so that caller
    // read every tenant's audit log. A falsy scope must mean "nothing".
    if (!companyId && !isSuperAdmin) {
      return res.status(200).json({ logs: [], total: 0 });
    }

    const filters = {
      companyId,
      userId: req.query.userId || undefined,
      action: req.query.action || undefined,
      startDate: req.query.startDate || undefined,
      endDate: req.query.endDate || undefined,
      limit: req.query.limit ? parseInt(req.query.limit, 10) : undefined,
      skip: req.query.skip ? parseInt(req.query.skip, 10) : undefined
    };

    const logs = await auditLogService.getAuditLogs(filters);

    return res.status(200).json({ logs });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/v1/audit-logs/:id
 * Retrieve a single audit log entry by its logId.
 */
async function getAuditLogById(req, res, next) {
  try {
    // Issue #1060: the service enforces tenancy itself now (it had no company
    // parameter at all before), so hand it the caller's scope. The
    // super_admin rule below is unchanged and still governs; this mirrors it
    // rather than introducing a second rule.
    const isSuperAdminCaller = req.user?.role === 'super_admin';
    const log = await auditLogService.getAuditLogById(
      req.params.id,
      isSuperAdminCaller ? PLATFORM_SCOPE : req.user?.companyId
    );

    if (!log) {
      return res.status(404).json({ error: 'Audit log not found' });
    }

    // Issue #1015: this returned any log by id with no company check, while
    // getAuditLogs above was correctly scoped by #1029 — the same
    // list-fixed/by-ID-missed asymmetry as #1021. An audit log records who did
    // what inside a company: actor identity, action, and affected resource.
    //
    // Mirrors the list's rule deliberately rather than inventing a second one:
    // super_admin is platform-wide, everyone else is confined to their own
    // company, and a caller with no company gets nothing. Two endpoints over
    // the same data disagreeing about scope is its own bug class.
    const isSuperAdmin = req.user?.role === 'super_admin';
    if (!isSuperAdmin) {
      const callerCompanyId = req.user?.companyId;

      // 404, and byte-identical to the genuinely-missing response above, so
      // logIds cannot be enumerated across tenants.
      //
      // A log row carrying no companyId is withheld rather than shared:
      // tenancy that cannot be established must not be assumed (#970).
      if (!callerCompanyId || !log.companyId || String(log.companyId) !== String(callerCompanyId)) {
        return res.status(404).json({ error: 'Audit log not found' });
      }
    }

    return res.status(200).json({ log });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getAuditLogs,
  getAuditLogById
};
