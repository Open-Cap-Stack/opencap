'use strict';

/**
 * QuickBooks Sync Controller
 * Issue #763 (epic #759): POST /api/v1/integrations/quickbooks/sync
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md section 2
 *
 * Thin by design: the sync itself lives in services/quickbooksSyncService so
 * the scheduled/background path (a future phase) and this request path cannot
 * diverge. #1060 and #1068 are both the same lesson — an ownership or scoping
 * rule that lives only in a controller is absent from every other caller of
 * the same service.
 *
 * TENANCY
 *
 * The company is resolved server-side with resolveTargetCompanyId, which
 * honours a client-supplied override only for a platform role. A sync reads a
 * company's entire accounting ledger, so a body/query companyId is exactly the
 * override that must not be trusted here (#950/#988 class).
 */

const quickbooksSyncService = require('../services/quickbooksSyncService');
const quickbooksService = require('../services/quickbooksService');
const { errorResponse } = require('../middleware/errorResponse');
const { resolveTargetCompanyId } = require('../middleware/companyScope');

/**
 * Translate a service error into the right status.
 *
 * "Not connected" is a 409 rather than a 500: it is a legitimate state the UI
 * has a screen for (the Connect panel), not a server fault. Mapping it to 500
 * would make a normal first-run look like an outage.
 */
function _statusForError(message) {
  if (/not connected|reconnect required|disconnected/i.test(message)) return 409;
  if (/companyId is required/i.test(message)) return 403;
  if (/rate limit/i.test(message)) return 429;
  if (/scopes/i.test(message)) return 403;
  return 502; // an upstream QuickBooks failure is a bad gateway, not our bug
}

/**
 * POST /api/v1/integrations/quickbooks/sync
 *
 * Body (all optional):
 *   full  — force an initial-style full lookback instead of incremental
 *   since — explicit ISO floor, for a targeted re-sync
 */
exports.syncNow = async (req, res) => {
  const companyId = resolveTargetCompanyId(req);
  if (!companyId) {
    return errorResponse(res, 403, 'Access denied: no company scope');
  }

  if (!quickbooksService.isConfigured()) {
    return errorResponse(res, 503, 'QuickBooks integration is not configured on this server');
  }

  const { full, since } = req.body || {};

  if (since && Number.isNaN(new Date(since).getTime())) {
    return errorResponse(res, 400, 'since must be a valid date');
  }

  try {
    const summary = await quickbooksSyncService.syncTransactions(companyId, {
      full: Boolean(full),
      since,
    });

    // MATCHING (#1682) IS THE SERVICE'S JOB, NOT THIS HANDLER'S — see #1694.
    //
    // `summary.matching` is already populated by syncTransactions, which runs
    // #764's matching engine on the transactions it just stored. This handler
    // deliberately does NOT call `capitalReconciliationService.reconcileCompany`
    // itself; it only forwards what the service reports.
    //
    // History, because the shape of this is easy to "helpfully" undo. #1682
    // (the engine had zero production callers, leaving five of #759's MVP
    // criteria silently dead) was fixed independently by two agents inside 40
    // seconds, and BOTH merged: #1690 wired this handler, #1691 wired the
    // service. The result ran the matcher twice per request and, because this
    // handler spread its own result last, discarded the service's. #1694 is
    // that cleanup. Neither PR's tests could see it — #1690's mocked the sync
    // service wholesale, #1691's never went through the handler — so
    // tests/security/quickbooksSyncMatcherRunsOnce.test.js mocks neither seam
    // and asserts the call count end-to-end.
    //
    // WHY THE SERVICE WON. This file's own header: "an ownership or scoping
    // rule that lives only in a controller is absent from every other caller
    // of the same service." `manualSync` is already a second caller and a
    // scheduled path is a stated future phase; a handler-level join would
    // leave both unmatched, which is exactly how #1682 happened.
    //
    // #1690's argument for this layer was that a matcher failure must not be
    // mistaken for a sync failure. That property is NOT lost: the service
    // reports the outcome as `summary.matching = { ok: false, error }` and
    // never throws, so a failed match still returns 200 with the sync summary
    // intact. Pinned by test rather than trusted.
    return res.status(200).json({ success: true, data: summary });
  } catch (error) {
    // The service has already recorded `status: error` and lastSyncError on
    // the connection, which is what the UI's "Sync failed" state reads. The
    // response only has to say what happened.
    const status = _statusForError(error.message);
    console.error(`QuickBooks sync failed for company ${companyId}: ${error.message}`);
    return errorResponse(res, status, error.message);
  }
};

/**
 * GET /api/v1/integrations/quickbooks/status
 *
 * The settings panel's connection state (PRD section 2). Never returns tokens
 * — quickbooksService.getConnectionStatus passes the row through
 * AccountingConnection.sanitize.
 */
exports.getStatus = async (req, res) => {
  const companyId = resolveTargetCompanyId(req);
  if (!companyId) {
    return errorResponse(res, 403, 'Access denied: no company scope');
  }

  try {
    const status = await quickbooksService.getConnectionStatus(companyId);
    return res.status(200).json({
      success: true,
      data: { ...status, configured: quickbooksService.isConfigured() },
    });
  } catch (error) {
    console.error(`QuickBooks status check failed for company ${companyId}: ${error.message}`);
    return errorResponse(res, 500, 'Failed to check QuickBooks status');
  }
};
