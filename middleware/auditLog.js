'use strict';

/**
 * Audit Log Middleware
 * Phase 5: Intercept responses and record role-gated actions
 *
 * Usage:
 *   router.post('/grants', authenticateToken, hasRole([...]),
 *     auditAction('create_equity_grant', 'equity_grant'),
 *     equityGrantController.createEquityGrant);
 *
 * The middleware wraps res.json so the log is written after the response
 * body is determined. Uses fire-and-forget (.catch(() => {})) so audit
 * failures never block or alter the primary response.
 */

const auditLogService = require('../services/auditLogService');
const { resolveTargetCompanyId } = require('./companyScope');

/**
 * Determine outcome string from HTTP status code.
 * @param {number} statusCode
 * @returns {'success'|'denied'|'error'}
 */
function outcomeFromStatus(statusCode) {
  if (statusCode < 400) return 'success';
  if (statusCode === 403) return 'denied';
  return 'error';
}

/**
 * Middleware factory that wraps res.json to log the action after the
 * response is sent.
 *
 * @param {string} action   - Action name e.g. 'create_equity_grant'
 * @param {string} resource - Resource name e.g. 'equity_grant'
 * @returns {Function} Express middleware (req, res, next)
 */
function auditAction(action, resource) {
  return function auditActionMiddleware(req, res, next) {
    const originalJson = res.json.bind(res);

    res.json = function auditWrappedJson(body) {
      const outcome = outcomeFromStatus(res.statusCode);

      /**
       * Issue #1536: log the company the action was performed AGAINST, not the
       * caller's own.
       *
       * This was `companyId: req.user?.companyId`. For every non-platform role
       * the two are identical — `resolveTargetCompanyId` returns the JWT
       * company and refuses to read a target from the request, precisely so a
       * caller cannot name someone else's tenant. So nothing changes for them.
       *
       * For a PLATFORM role they diverge, and that is the whole bug: a
       * super_admin acting on company X (named in the body or query, which
       * `resolveTargetCompanyId` honours for platform roles only) had the entry
       * filed under their own home company — or under `null`, since a platform
       * operator often has no company of their own.
       *
       * An audit trail that attributes an action to the wrong tenant is worse
       * than a missing one: it is affirmatively misleading evidence in exactly
       * the records a compliance review relies on, and it fails silently. The
       * company's own trail shows nothing happened while someone else's shows
       * an action nobody took there.
       *
       * `auditLogService.logAction` does no resolution of its own — it stores
       * `companyId || null` verbatim — so this is the only place it can be
       * fixed, and fixing it here covers every current and future call site
       * rather than each route remembering to pass the right value.
       *
       * Falls back to the caller's own company when resolution yields nothing,
       * so a scopeless platform action still records WHO did it. An audit entry
       * with a null company is a gap; dropping the entry entirely would be a
       * bigger one.
       */
      let auditCompanyId;
      try {
        auditCompanyId = resolveTargetCompanyId(req) || req.user?.companyId;
      } catch {
        // Resolution must never be the reason an action goes unlogged.
        auditCompanyId = req.user?.companyId;
      }

      auditLogService.logAction({
        userId: req.user?.userId,
        userRole: req.user?.role,
        companyId: auditCompanyId,
        action,
        resource,
        outcome,
        req
      }).catch(() => {});

      return originalJson(body);
    };

    next();
  };
}

module.exports = { auditAction };
