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
// Issue #1682: the matching engine, which had no production caller at all.
const capitalReconciliationService = require('../services/capitalReconciliationService');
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

    // Issue #1682: run the matching engine on the transactions just stored.
    //
    // THIS CALL DID NOT EXIST. `capitalReconciliationService.reconcileCompany`
    // is the only code path that creates `CapitalReconciliation` rows, and it
    // had ZERO production callers — 26 invocations, all in tests/. #763 (sync)
    // and #764 (matching) were each built correctly and never connected, and no
    // child issue owned the join.
    //
    // The consequence was five of #759's MVP criteria silently dead: after a
    // sync, `GET /capital-reconciliation` returned `[]`, so nothing was ever
    // suggested (4), there was nothing to confirm/reject (5) or link (6), and
    // the summary's `openCapTotal` stayed 0 so `difference` reported 100%
    // unreconciled (7, 8). That last part is why it survived — a well-formed
    // payload saying "everything is a discrepancy" reads as a DATA problem,
    // not as a missing function call.
    //
    // WHY HERE AND NOT INSIDE syncTransactions: the sync service keeps one
    // responsibility, and a matcher failure cannot then be mistaken for a sync
    // failure or roll back a sync that genuinely succeeded.
    //
    // Re-running after every sync is what the engine was written for — its own
    // idempotence block says exactly that, skips any transaction that already
    // has a row, and therefore never reverts a RECONCILED or IGNORED human
    // verdict (#766) back to a suggestion. Asserted in
    // tests/security/quickbooksSyncTriggersMatching.test.js against the real
    // engine rather than trusted, because this change is what makes those
    // properties load-bearing: before it, nothing re-ran the engine, so a
    // regression in either would have been invisible.
    let matching;
    try {
      matching = {
        ok: true,
        ...(await capitalReconciliationService.reconcileCompany(companyId)),
      };
    } catch (matchError) {
      // The transactions are durably stored and the sync genuinely succeeded,
      // so failing the request would trade a silent-no-op bug for an
      // availability bug on a path that just did real work (#1007's shape).
      //
      // But it is NOT swallowed: a matcher failing invisibly after every sync
      // is this same bug one layer down, and the caller must be able to tell
      // "nothing matched" from "matching never ran".
      console.error(
        `QuickBooks sync succeeded but reconciliation failed for company ${companyId}: ${matchError.message}`
      );
      matching = { ok: false, error: matchError.message };
    }

    return res.status(200).json({ success: true, data: { ...summary, matching } });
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
