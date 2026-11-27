'use strict';

/**
 * Issue #1694 — the matcher ran TWICE per API-triggered sync.
 *
 * ## How a merge of two correct fixes produced a wrong whole
 *
 * #1682 ("reconcileCompany has no production caller") was fixed independently
 * by two agents within 40 seconds of each other, and both merged:
 *
 *     be2e4919 (#1690)  controllers/quickbooksSyncController.js
 *     59585270 (#1691)  services/quickbooksSyncService.js
 *
 * Each PR was internally coherent and neither author could see the other's.
 * Together, `POST /integrations/quickbooks/sync` ran the matching engine once
 * inside `syncTransactions` and then again in the handler — and because the
 * handler spread its own result last (`{ ...summary, matching }`), the
 * service's already-computed `summary.matching` was silently discarded in
 * favour of the second run's.
 *
 * ## Why neither PR's tests could see it
 *
 * This is the part worth keeping. #1690's suite mocks `quickbooksSyncService`
 * wholesale, so the service's own call never executes and the handler's call
 * is the only one there is. #1691's suite calls `syncTransactions` directly
 * and never goes through the handler. Each file is a faithful test of its own
 * layer, and the duplication lives exactly in the gap between them — it is
 * invisible from inside either.
 *
 * So this file deliberately mocks NEITHER seam: the real controller calls the
 * real sync service, with only the I/O boundary (QuickBooks, the models) and
 * the matcher itself stubbed. That is the only arrangement in which the call
 * count is a fact rather than an artefact of the harness.
 *
 * ## Why a count assertion and not a behavioural one
 *
 * `reconcileCompany` is idempotent by construction — it skips any transaction
 * that already has a row (capitalReconciliationService.js:278-282), precisely
 * so a repeat run cannot multiply the review queue or revert a RECONCILED /
 * IGNORED human verdict to a suggestion. That guard was verified before this
 * was filed as cleanup rather than as a bug, and it means the second run has
 * no observable effect on stored state. There is therefore NO behavioural
 * assertion that can distinguish one run from two; the call count is the only
 * honest witness. (The inverse of #1550's lesson: usually asserting the
 * response passes against the bug, so you must assert the effect — here the
 * effect is identical by design, so the call itself is the effect.)
 */

process.env.SKIP_DB_SETUP = 'true';

// The I/O boundary only. The controller and the sync service are both REAL,
// which is the whole point: the duplication lives in the seam between them.
jest.mock('../../services/quickbooksService', () => ({
  isConfigured: jest.fn().mockReturnValue(true),
  queryEntity: jest.fn(),
  SUPPORTED_ENTITIES: ['Deposit', 'Payment', 'JournalEntry'],
}));
jest.mock('../../models/AccountingConnection', () => ({
  findByCompany: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
}));
jest.mock('../../models/AccountingTransaction', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  // The sync writes through createIfNew, not create (services/
  // quickbooksSyncService.js:290) — mocking the wrong one would pass only
  // because queryEntity returns no rows, and silently stop meaning anything
  // the moment a fixture gained one.
  createIfNew: jest.fn(),
}));
jest.mock('../../services/capitalReconciliationService', () => ({
  reconcileCompany: jest.fn(),
}));

const controller = require('../../controllers/quickbooksSyncController');
const quickbooksService = require('../../services/quickbooksService');
const quickbooksSyncService = require('../../services/quickbooksSyncService');
const capitalReconciliationService = require('../../services/capitalReconciliationService');
const AccountingConnection = require('../../models/AccountingConnection');
const AccountingTransaction = require('../../models/AccountingTransaction');

const COMPANY = 'COMP-1694';

const MATCH_SUMMARY = {
  transactionsProcessed: 4,
  matched: 2,
  reviewRequired: 1,
  unmatched: 1,
  errors: [],
};

const makeRes = () => {
  const res = {};
  res.statusCode = null;
  res.body = null;
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.json = jest.fn((payload) => { res.body = payload; return res; });
  return res;
};

const req = (over = {}) => ({
  body: {},
  query: {},
  params: {},
  user: { userId: 'u1', _id: 'u1', role: 'admin', companyId: COMPANY },
  ...over,
});

beforeEach(() => {
  // `clearAllMocks` resets calls but NOT a queued `mockResolvedValueOnce`, so
  // the sequenced mock below would otherwise leak its unconsumed second value
  // into the next test and fail it for the wrong reason.
  jest.resetAllMocks();
  quickbooksService.isConfigured.mockReturnValue(true);
  AccountingConnection.findByCompany.mockResolvedValue({
    connectionId: 'conn-1694',
    companyId: COMPANY,
    status: 'active',
    lastSyncedAt: null,
  });
  AccountingConnection.updateOne.mockResolvedValue({ modifiedCount: 1 });
  AccountingTransaction.find.mockResolvedValue([]);
  AccountingTransaction.findOne.mockResolvedValue(null);
  AccountingTransaction.createIfNew.mockResolvedValue({ created: true });
  quickbooksService.queryEntity.mockResolvedValue([]);
  capitalReconciliationService.reconcileCompany.mockResolvedValue(MATCH_SUMMARY);
});

describe('#1694 the matcher runs exactly once per sync', () => {
  it('runs reconcileCompany ONCE for an API-triggered sync', async () => {
    // THE CORE ASSERTION. Pre-fix this was 2: once inside syncTransactions
    // (#1691) and once again in the handler (#1690).
    const res = makeRes();
    await controller.syncNow(req(), res);

    expect(res.statusCode).toBe(200);
    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledTimes(1);
    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledWith(COMPANY);
  });

  it('runs it once for a full re-pull too', async () => {
    // `full: true` takes a different sync window branch; the matcher join must
    // not be duplicated per-branch either.
    await controller.syncNow(req({ body: { full: true } }), makeRes());

    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledTimes(1);
  });

  it('runs it once when the service path is entered directly', async () => {
    // manualSync is the second production caller today and a scheduled path is
    // a stated future phase. This is the reason the join lives in the service.
    await quickbooksSyncService.manualSync(COMPANY);

    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledTimes(1);
  });
});

describe('#1694 the response reports the run that actually happened', () => {
  it('surfaces the SERVICE-computed matching summary, not a second run of its own', async () => {
    // The pre-fix handler built `{ ...summary, matching }` with its own
    // result spread last, so the service's `summary.matching` was computed,
    // overwritten and thrown away. Distinguishing the two runs requires making
    // them differ, which they cannot in production — hence the sequenced mock.
    capitalReconciliationService.reconcileCompany
      .mockResolvedValueOnce({ ...MATCH_SUMMARY, matched: 2 })
      .mockResolvedValueOnce({ ...MATCH_SUMMARY, matched: 999 });

    const res = makeRes();
    await controller.syncNow(req(), res);

    // 999 would mean the response came from a second, handler-owned run.
    expect(res.body.data.matching).toMatchObject({ ok: true, matched: 2 });
    expect(res.body.data.matching.matched).not.toBe(999);
  });

  it('still reports the outcome so a caller can tell "no matches" from "never ran"', async () => {
    // #1690's and #1691's shared property, preserved across the de-duplication:
    // the ambiguity #1682 lived in must stay closed.
    const res = makeRes();
    await controller.syncNow(req(), res);

    expect(res.body.data.matching).toMatchObject({
      ok: true,
      matched: 2,
      reviewRequired: 1,
      unmatched: 1,
    });
  });
});

describe('#1694 de-duplication must not reopen #1682 or its failure isolation', () => {
  it('a matcher failure still returns 200 with the sync summary intact', async () => {
    // #1690's load-bearing argument for controller placement: a matcher
    // failure must not look like a sync failure. #1691 keeps that property in
    // the service (reports, never throws), so removing the handler's own call
    // does not lose it — asserted here rather than argued.
    capitalReconciliationService.reconcileCompany
      .mockRejectedValue(new Error('matcher exploded'));
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.completedAt).toBeTruthy();
  });

  it('a matcher failure is reported, not swallowed', async () => {
    capitalReconciliationService.reconcileCompany
      .mockRejectedValue(new Error('matcher exploded'));
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.body.data.matching.ok).toBe(false);
    expect(res.body.data.matching.error).toMatch(/matcher exploded/);
  });

  it('a matcher failure is not retried into a second attempt', async () => {
    // The failure path is the one most likely to regrow a second call, since
    // a caller that sees `ok: false` is tempted to re-run it.
    capitalReconciliationService.reconcileCompany
      .mockRejectedValue(new Error('matcher exploded'));

    await controller.syncNow(req(), makeRes());

    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledTimes(1);
  });

  it('does not run the matcher at all when scope cannot be resolved', async () => {
    const res = makeRes();
    await controller.syncNow(req({ user: { userId: 'u1', role: 'admin' } }), res);

    expect(res.statusCode).toBe(403);
    expect(capitalReconciliationService.reconcileCompany).not.toHaveBeenCalled();
  });

  it('does not run the matcher when the sync itself fails', async () => {
    // Nothing was written, so there is nothing to match, and the connection is
    // marked `error` rather than `active`.
    quickbooksService.queryEntity.mockRejectedValue(new Error('QuickBooks API unavailable'));
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(capitalReconciliationService.reconcileCompany).not.toHaveBeenCalled();
  });
});

/**
 * The ratchet from #1694's "one entry point" note. The reason #1682 happened
 * at all is that nobody owned the join; the reason #1694 happened is that two
 * people owned it at once. A grep-level assertion is crude, but it is the only
 * check that fires when a THIRD caller is added in a layer no test covers yet
 * — which is exactly the failure mode both issues share.
 */
describe('#1694 ratchet: one production caller of reconcileCompany', () => {
  const fs = require('fs');
  const path = require('path');

  const PRODUCTION_DIRS = ['controllers', 'services', 'routes', 'middleware', 'jobs'];

  const walk = (dir) => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.isFile() && full.endsWith('.js') ? [full] : [];
    });
  };

  it('is invoked from exactly one production file, and that file is the sync service', () => {
    const root = path.join(__dirname, '..', '..');
    const callers = PRODUCTION_DIRS
      .flatMap((d) => walk(path.join(root, d)))
      // The engine's own definition is not a caller of itself.
      .filter((f) => !f.endsWith(path.join('services', 'capitalReconciliationService.js')))
      .filter((f) => /\breconcileCompany\s*\(/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(root, f))
      .sort();

    // If this fails with MORE than one entry, a second join has appeared —
    // decide where it belongs rather than letting both run (#1694). If it
    // fails with ZERO, the seam has gone dead again (#1682).
    expect(callers).toEqual([path.join('services', 'quickbooksSyncService.js')]);
  });
});
