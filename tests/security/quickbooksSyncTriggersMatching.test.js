/**
 * Issue #1682 — sync never triggered matching, so `capital_reconciliations`
 * stayed empty and five of #759's MVP acceptance criteria were silently dead.
 *
 * UPDATED BY #1694. #1682 was fixed twice independently and both PRs merged,
 * putting the join in two layers at once (#1690 the controller, #1691 the
 * service). #1694 settled it on the service — the chokepoint `manualSync` and
 * a future scheduler also pass through — so this file's controller-layer
 * cases now assert that the handler FORWARDS the service's matching outcome
 * and does not run its own. The per-describe notes below say what moved and
 * where the original property is still covered. The real-engine block at the
 * bottom is unchanged: those are properties of `reconcileCompany` itself and
 * are independent of where it is called from.
 *
 * ## The dead seam
 *
 * `capitalReconciliationService.reconcileCompany` is the ONLY code path that
 * creates `CapitalReconciliation` rows, and it had zero production callers:
 *
 *     grep -rn "reconcileCompany|capitalReconciliationService" --include=*.js .
 *       (excluding tests/ and the service's own definition)  ->  no results
 *
 * 26 invocations existed, all in `tests/`. #763 (sync) and #764 (matching
 * engine) were each built correctly and never connected, and no child issue
 * owned the join — so nothing caught it.
 *
 * Consequence: after a successful sync, `GET /capital-reconciliation` returned
 * `[]`, criteria 4/5/6 had nothing to operate on, and 7/8 returned a
 * well-formed payload reporting 100% unreconciled — which reads as a DATA
 * problem rather than a missing function call. That is what made it survive.
 *
 * ## Why these tests assert the EFFECT, never the response
 *
 * `POST /sync` already answered `200` with a valid sync summary while creating
 * zero reconciliation rows. A test asserting the status code, or even the
 * summary's shape, PASSES against the bug. The only honest assertion is that
 * rows exist afterwards. (#1550 and #1623's lesson, which this repo keeps
 * re-learning in new places.)
 *
 * ## The engine was written for this wiring
 *
 * Worth recording, because it changes what this fix has to prove.
 * `reconcileCompany`'s idempotence block says, in its own comment:
 *
 *     "IDEMPOTENCE. This runs after every sync, so it sees the same
 *      transactions repeatedly. Creating a row per run would multiply the
 *      dashboard's review queue; and a RECONCILED or IGNORED row is a HUMAN
 *      verdict (#766) that a later engine run must never revert to a
 *      suggestion."
 *
 * So re-running it was the intended design, and the two dangerous properties —
 * no duplicate rows, and no resurrection of a human verdict — are already
 * implemented. They are asserted here anyway, because this change is what makes
 * them load-bearing: before it, nothing re-ran the engine, so a regression in
 * either would have been invisible.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/quickbooksService', () => ({
  isConfigured: jest.fn(() => true),
}));

jest.mock('../../services/quickbooksSyncService', () => ({
  syncTransactions: jest.fn(),
}));

jest.mock('../../services/capitalReconciliationService', () => ({
  reconcileCompany: jest.fn(),
}));

const controller = require('../../controllers/quickbooksSyncController');
const quickbooksSyncService = require('../../services/quickbooksSyncService');
const capitalReconciliationService = require('../../services/capitalReconciliationService');

const COMPANY = 'ainative-studio';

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

const SYNC_SUMMARY = { created: 3, updated: 1, skipped: 0, errors: [] };
const MATCH_SUMMARY = {
  transactionsProcessed: 4, matched: 2, reviewRequired: 1, unmatched: 1, errors: [],
};
// What syncTransactions actually resolves with post-#1691: the matcher's
// outcome is part of the summary, because the service owns the join.
const SYNCED = { ...SYNC_SUMMARY, matching: { ok: true, ...MATCH_SUMMARY } };

/**
 * ## Re-pointed by #1694
 *
 * These cases originally asserted that `syncNow` called `reconcileCompany`
 * itself. That was correct when written, but #1682 was fixed twice
 * independently and both PRs merged — #1690 wired this handler and #1691 wired
 * the service — so the matcher ran twice per request and the handler discarded
 * the service's result in favour of its own. #1694 kept the service's join (it
 * is the chokepoint `manualSync` and a future scheduler also pass through) and
 * removed this one.
 *
 * So the handler's obligation is no longer "call the matcher" but "do not call
 * it, and forward what the service reports" — which is what these now assert.
 * The property the original cases protected is NOT dropped: that the matcher
 * runs, scoped to the resolved company, after the sync and never before it, is
 * covered against the real service in reconcileAfterSync.test.js and
 * end-to-end in quickbooksSyncMatcherRunsOnce.test.js.
 *
 * Note that this file MOCKS quickbooksSyncService wholesale. That is the right
 * isolation for a handler test and it is also exactly why it could not see the
 * duplication: with the service stubbed out, the handler's call was the only
 * one in the process. Keeping the mock, and recording the blind spot, is more
 * useful than widening this file into something the dedicated one already does.
 */
describe('#1682/#1694 the handler forwards the service-run matcher', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    quickbooksSyncService.syncTransactions.mockResolvedValue(SYNCED);
    capitalReconciliationService.reconcileCompany.mockResolvedValue(MATCH_SUMMARY);
  });

  it('does NOT call reconcileCompany itself — the service already did (#1694)', async () => {
    // THE CORE ASSERTION, inverted by #1694. A call here is a second run of a
    // full match over every transaction, and it overwrites the one the service
    // already reported.
    const res = makeRes();
    await controller.syncNow(req(), res);

    expect(quickbooksSyncService.syncTransactions).toHaveBeenCalledTimes(1);
    expect(capitalReconciliationService.reconcileCompany).not.toHaveBeenCalled();
  });

  it('delegates the sync with the resolved company, never a client-supplied one', async () => {
    // A sync reads a company's entire accounting ledger, so a body/query
    // companyId is exactly the override that must not be trusted (#950/#988).
    // With the matcher join inside the service, this one call now carries the
    // scope for both the sync AND the match.
    const res = makeRes();
    await controller.syncNow(req({ body: { companyId: 'spacetime-industries' } }), res);

    expect(quickbooksSyncService.syncTransactions).toHaveBeenCalledWith(COMPANY, expect.any(Object));
    expect(quickbooksSyncService.syncTransactions)
      .not.toHaveBeenCalledWith('spacetime-industries', expect.anything());
  });

  it('reports the matcher outcome alongside the sync summary', async () => {
    // The caller (and #765's dashboard) needs to know matching ran and what it
    // found, or the UI has to guess whether an empty queue means "nothing
    // matched" or "matching never happened" — the ambiguity this bug lived in.
    const res = makeRes();
    await controller.syncNow(req(), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject(SYNC_SUMMARY);
    expect(res.body.data.matching).toMatchObject({ ok: true, ...MATCH_SUMMARY });
  });

  it('forwards the service\'s matching verbatim rather than reconstructing it', async () => {
    // Anti-regression for the specific shape #1694 removed: the old handler
    // built `{ ...summary, matching }` with its own result spread LAST, so a
    // service-reported outcome was computed and then silently replaced. If a
    // handler-owned `matching` ever comes back, this value will not survive.
    quickbooksSyncService.syncTransactions.mockResolvedValue({
      ...SYNC_SUMMARY,
      matching: { ok: true, ...MATCH_SUMMARY, matched: 7 },
    });
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.body.data.matching.matched).toBe(7);
  });

  it('does not run the matcher when scope cannot be resolved', async () => {
    const res = makeRes();
    await controller.syncNow(req({ user: { userId: 'u1', role: 'admin' } }), res);

    expect(res.statusCode).toBe(403);
    expect(capitalReconciliationService.reconcileCompany).not.toHaveBeenCalled();
  });

  it('does not run the matcher when the sync itself fails', async () => {
    // Nothing new was written, so there is nothing to match, and running the
    // engine would report a misleading success on a failed request.
    quickbooksSyncService.syncTransactions.mockRejectedValue(new Error('QuickBooks API unavailable'));
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(capitalReconciliationService.reconcileCompany).not.toHaveBeenCalled();
  });
});

/**
 * #1690's load-bearing argument for handler-level placement was that a matcher
 * failure must never be mistaken for a sync failure. #1694 moved the join, so
 * these now assert the same property across the new boundary: the service
 * reports a failed match as `summary.matching = { ok: false, error }` and never
 * throws, and the handler must pass that through with a 200 rather than
 * reading `ok: false` as a reason to fail — or to retry.
 */
describe('#1682/#1694 a matcher failure must not discard a successful sync', () => {
  const FAILED_MATCH = { ...SYNC_SUMMARY, matching: { ok: false, error: 'matcher exploded' } };

  beforeEach(() => {
    jest.clearAllMocks();
    quickbooksSyncService.syncTransactions.mockResolvedValue(FAILED_MATCH);
  });

  it('still reports the sync as successful when matching failed', async () => {
    // The transactions ARE durably stored and the sync genuinely succeeded.
    // 500ing here would trade a silent-no-op bug for an availability bug on a
    // path that just did real work — the #1007 shape.
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject(SYNC_SUMMARY);
  });

  it('surfaces the matcher failure rather than swallowing it', async () => {
    // And it must not be silent: a matcher that fails invisibly after every
    // sync is the same class of bug as #1682 itself, one layer down.
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.body.data.matching.ok).toBe(false);
    expect(res.body.data.matching.error).toMatch(/matcher exploded/);
  });

  it('does not re-run the matcher itself to recover from ok:false', async () => {
    // The tempting repair, and the one that would quietly restore #1694: a
    // handler that sees `ok: false` and retries owns a second join again.
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(capitalReconciliationService.reconcileCompany).not.toHaveBeenCalled();
    expect(quickbooksSyncService.syncTransactions).toHaveBeenCalledTimes(1);
  });

  it('reports per-transaction matcher errors without failing the request', async () => {
    // reconcileCompany collects per-row errors rather than aborting (by
    // design), so a partial run is a success with detail attached — and that
    // detail has to survive the trip out through the service's summary.
    quickbooksSyncService.syncTransactions.mockResolvedValue({
      ...SYNC_SUMMARY,
      matching: { ok: true, ...MATCH_SUMMARY, errors: ['Failed to reconcile txn_7: boom'] },
    });
    const res = makeRes();

    await controller.syncNow(req(), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.matching.ok).toBe(true);
    expect(res.body.data.matching.errors).toEqual(['Failed to reconcile txn_7: boom']);
  });
});

/**
 * These drive the REAL engine against a real in-memory store, because the
 * properties they protect are properties of `reconcileCompany` itself — and
 * this change is what makes them load-bearing. Before it, nothing re-ran the
 * engine, so a regression in either would have been invisible.
 */
describe('#1682 re-running the matcher after every sync is safe', () => {
  const COMP = 'COMP-1682';
  let reconcileCompany;
  let CapitalReconciliation;
  let AccountingTransaction;

  beforeAll(() => {
    // Loaded ONCE and spied on the same instances the service holds. An
    // isolateModules/resetModules dance here loads fresh model objects that the
    // service does not reference, so the spies never fire and every test
    // reports zero rows — indistinguishable from the bug, which is exactly the
    // false-red this file is about.
    jest.unmock('../../services/capitalReconciliationService');
    // eslint-disable-next-line global-require
    CapitalReconciliation = require('../../models/CapitalReconciliation');
    // eslint-disable-next-line global-require
    AccountingTransaction = require('../../models/AccountingTransaction');
    // eslint-disable-next-line global-require
    ({ reconcileCompany } = jest.requireActual('../../services/capitalReconciliationService'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const installStore = (transactions) => {
    const recRows = [];
    jest.spyOn(AccountingTransaction, 'find').mockResolvedValue(transactions);
    jest.spyOn(CapitalReconciliation, 'findOne').mockImplementation(async (filter) => (
      recRows.find((r) => r.companyId === filter.companyId
        && r.accountingTransactionId === filter.accountingTransactionId) || null
    ));
    jest.spyOn(CapitalReconciliation, 'create').mockImplementation(async (row) => {
      recRows.push({ ...row });
      return row;
    });
    return recRows;
  };

  const txn = (id, over = {}) => ({
    transactionId: id,
    row_id: `row_${id}`,
    companyId: COMP,
    amount: 50000,
    txnDate: '2026-03-01',
    entityName: 'Nobody Ventures',
    ...over,
  });

  it('creates no duplicate rows on a second run', async () => {
    // Running after EVERY sync is the whole point of this change, so a row per
    // run would multiply the review queue a user has to work through.
    const rows = installStore([txn('t1'), txn('t2')]);

    await reconcileCompany(COMP);
    const afterFirst = rows.length;
    await reconcileCompany(COMP);

    expect(afterFirst).toBe(2);
    expect(rows).toHaveLength(2);
    expect(CapitalReconciliation.create).toHaveBeenCalledTimes(2);
  });

  it('does NOT resurrect a row the user set to IGNORED', async () => {
    // THE CASE THAT WOULD ACTIVELY HARM A USER. They explicitly said "this is
    // not capital"; a later sync must not revert that verdict to a suggestion.
    const rows = installStore([txn('t1')]);

    await reconcileCompany(COMP);
    rows[0].status = 'IGNORED';
    rows[0].matchedBy = 'u-human';

    await reconcileCompany(COMP);

    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('IGNORED');
    expect(rows[0].matchedBy).toBe('u-human');
  });

  it('does NOT revert a RECONCILED row to a suggestion', async () => {
    // Same property for the positive human verdict.
    const rows = installStore([txn('t1')]);

    await reconcileCompany(COMP);
    rows[0].status = 'RECONCILED';
    rows[0].matchedBy = 'u-human';

    await reconcileCompany(COMP);

    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('RECONCILED');
  });

  it('picks up a NEW transaction on a later run', async () => {
    // Idempotence must not mean inertness: the reason to re-run is that a sync
    // brought new rows.
    const first = [txn('t1')];
    const rows = installStore(first);

    await reconcileCompany(COMP);
    expect(rows).toHaveLength(1);

    AccountingTransaction.find.mockResolvedValue([txn('t1'), txn('t2')]);
    await reconcileCompany(COMP);

    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.accountingTransactionId).sort()).toEqual(['t1', 't2']);
  });

  it('refuses to run without a company scope', async () => {
    installStore([txn('t1')]);
    await expect(reconcileCompany(null)).rejects.toThrow(/compan/i);
    await expect(reconcileCompany(undefined)).rejects.toThrow(/compan/i);
  });

  it('ignores a transaction belonging to another company', async () => {
    // ZeroDB substring-matches string fields (#979), so the engine's own exact
    // re-check matters — and this change runs it far more often.
    const rows = installStore([txn('t1'), txn('t2', { companyId: 'COMP-1682-other' })]);

    await reconcileCompany(COMP);

    expect(rows).toHaveLength(1);
    expect(rows[0].accountingTransactionId).toBe('t1');
  });
});
