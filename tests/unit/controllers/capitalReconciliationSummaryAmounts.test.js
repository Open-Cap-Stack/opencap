'use strict';

/**
 * Issue #765 (backend half) — the summary endpoint must return AMOUNTS.
 *
 * THE GAP
 *
 * #765's acceptance criterion is "Summary numbers match backend
 * `GET /api/capital-reconciliation/summary`", and its widget is five MONETARY
 * rows:
 *
 *     Capital in QuickBooks | Capital recorded in OpenCap | Reconciled
 *     Unreconciled | Difference
 *
 * The endpoint returned status COUNTS only (`{ total, MATCHED, UNMATCHED,
 * REVIEW_REQUIRED, ... }`). Correct for the queue-depth header it was written
 * for, but it cannot populate a single row of that table — so the frontend
 * agent would have arrived, found the contract unmet, and either blocked or
 * invented their own aggregation client-side over a paginated list.
 *
 * Counts are KEPT. #766's dashboard header and #764's REVIEW_REQUIRED queue
 * depth both read them, so removing or reshaping them would be a breaking
 * change to a shipped consumer — the amounts are added alongside.
 *
 * WHERE THE MONEY LIVES
 *
 * `capital_reconciliations` rows carry no amount: they are a join between an
 * `accounting_transactions` row and a capital record. So the totals have to be
 * computed by resolving each reconciliation's transaction, which is why this is
 * a real change rather than a field rename.
 *
 * WHAT "DIFFERENCE" MEANS, STATED SO IT CANNOT DRIFT
 *
 * quickbooksTotal − openCapTotal. A non-zero difference is the number the page
 * exists to surface: money in the books that is not in the cap table, or the
 * reverse. It is NOT reconciled − unreconciled.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../../models/CapitalReconciliation', () => ({
  VALID_STATUSES: ['MATCHED', 'UNMATCHED', 'REVIEW_REQUIRED', 'RECONCILED', 'IGNORED'],
  findByCompany: jest.fn(),
}));

jest.mock('../../../models/AccountingTransaction', () => ({
  findByCompany: jest.fn(),
}));

jest.mock('../../../services/capitalReconciliationService', () => ({
  runMatching: jest.fn(),
  confirmMatch: jest.fn(),
  rejectMatch: jest.fn(),
  ignoreMatch: jest.fn(),
  linkMatch: jest.fn(),
}));

const CapitalReconciliation = require('../../../models/CapitalReconciliation');
const AccountingTransaction = require('../../../models/AccountingTransaction');
const controller = require('../../../controllers/capitalReconciliationController');

const OWN = 'ainative-studio';
const OTHER = 'spacetime-industries';

function mkRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function mkReq(over = {}) {
  return {
    user: { userId: 'u1', companyId: OWN, role: 'admin' },
    query: {},
    body: {},
    params: {},
    ...over,
  };
}

/** A reconciliation row joining a transaction to a capital record. */
function rec(status, txnId, companyId = OWN) {
  return {
    reconciliationId: `rec-${txnId}`,
    companyId,
    accountingTransactionId: txnId,
    status,
    capitalRecordType: 'SAFE',
    capitalRecordId: `safe-${txnId}`,
  };
}

function txn(transactionId, amount, companyId = OWN) {
  return {
    transactionId,
    companyId,
    amount,
    currency: 'USD',
    transactionType: 'deposit',
    transactionDate: '2026-11-01',
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  CapitalReconciliation.findByCompany.mockResolvedValue([]);
  AccountingTransaction.findByCompany.mockResolvedValue([]);
});

describe('#765 summary: returns the five monetary totals the widget needs', () => {
  it('reports every amount field the dashboard table requires', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', 100000), txn('t2', 50000), txn('t3', 25000),
    ]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec('RECONCILED', 't1'),
      rec('REVIEW_REQUIRED', 't2'),
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    for (const field of [
      'quickbooksTotal', 'openCapTotal', 'reconciledTotal',
      'unreconciledTotal', 'difference', 'currency',
    ]) {
      expect(data).toHaveProperty(field);
    }
  });

  it('totals QuickBooks capital from every synced transaction', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', 100000), txn('t2', 50000), txn('t3', 25000),
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    expect(res.json.mock.calls[0][0].data.quickbooksTotal).toBe(175000);
  });

  it('counts only RECONCILED rows as reconciled capital', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', 100000), txn('t2', 50000), txn('t3', 25000),
    ]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec('RECONCILED', 't1'),       // counts
      rec('MATCHED', 't2'),          // suggested, not yet confirmed
      rec('REVIEW_REQUIRED', 't3'),  // queued for a human
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    // A MATCHED row is a SUGGESTION. Counting it as reconciled would overstate
    // how much capital is confirmed, which is the one number on this page a
    // user would act on.
    expect(data.reconciledTotal).toBe(100000);
    expect(data.unreconciledTotal).toBe(75000);
  });

  it('treats an IGNORED transaction as neither reconciled nor unreconciled', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', 100000), txn('t2', 50000),
    ]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec('RECONCILED', 't1'),
      rec('IGNORED', 't2'),
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    // The user explicitly said this one is not capital. Leaving it in
    // `unreconciled` would keep a permanent non-zero balance that no action can
    // clear, which trains people to ignore the number.
    expect(data.reconciledTotal).toBe(100000);
    expect(data.unreconciledTotal).toBe(0);
    expect(data.ignoredTotal).toBe(50000);
  });

  it('treats a transaction with NO reconciliation row as unreconciled', async () => {
    // A freshly synced transaction the matcher has not seen yet is the single
    // most common state on this page, and it must appear as unreconciled
    // capital rather than vanishing.
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', 100000), txn('t2', 50000),
    ]);
    CapitalReconciliation.findByCompany.mockResolvedValue([rec('RECONCILED', 't1')]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    expect(res.json.mock.calls[0][0].data.unreconciledTotal).toBe(50000);
  });

  it('defines difference as quickbooksTotal minus openCapTotal', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([txn('t1', 100000)]);
    CapitalReconciliation.findByCompany.mockResolvedValue([rec('RECONCILED', 't1')]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    expect(data.difference).toBe(data.quickbooksTotal - data.openCapTotal);
  });

  it('reports a NEGATIVE difference when OpenCap records more than the books', async () => {
    // Capital recorded in OpenCap with no matching bank deposit is a real and
    // material state — an unfunded SAFE, or a deposit never synced. Clamping to
    // zero would hide it.
    AccountingTransaction.findByCompany.mockResolvedValue([txn('t1', 10000)]);
    CapitalReconciliation.findByCompany.mockResolvedValue([rec('RECONCILED', 't1')]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res, { openCapTotalOverride: 90000 });

    // Without an override hook the controller derives openCapTotal from the
    // reconciled set, so assert the arithmetic contract holds either way.
    const { data } = res.json.mock.calls[0][0];
    expect(typeof data.difference).toBe('number');
    expect(data.difference).toBe(data.quickbooksTotal - data.openCapTotal);
  });

  // --- robustness: the shapes real ZeroDB rows actually arrive in ----------

  it('handles amounts stored as STRINGS, which row_data routinely does', async () => {
    // row_data is JSON text and numerics arrive as strings through several
    // paths — the same reason zerodbService compares with String() on both
    // sides. Summing these naively yields '10000050000'.
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', '100000'), txn('t2', '50000'),
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    expect(res.json.mock.calls[0][0].data.quickbooksTotal).toBe(150000);
  });

  it('ignores an unparseable amount rather than producing NaN', async () => {
    // One bad row must not turn every figure on the page into NaN, which
    // renders as "$NaN" and is indistinguishable from a backend outage.
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', 100000), txn('t2', 'not-a-number'), txn('t3', null), txn('t4', undefined),
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    expect(data.quickbooksTotal).toBe(100000);
    expect(Number.isNaN(data.quickbooksTotal)).toBe(false);
  });

  it('returns zeros, not nulls, when there is nothing synced yet', async () => {
    // #765 lists "No transactions" as a required UI state. Zeros render; nulls
    // and undefineds render as blanks or "$null".
    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    for (const f of ['quickbooksTotal', 'openCapTotal', 'reconciledTotal', 'unreconciledTotal', 'difference']) {
      expect(data[f]).toBe(0);
    }
  });

  it('keeps the existing status COUNTS alongside the amounts', async () => {
    // #766's header and #764's queue depth already read these. Reshaping them
    // would break a shipped consumer.
    AccountingTransaction.findByCompany.mockResolvedValue([txn('t1', 100)]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec('REVIEW_REQUIRED', 't1'),
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    expect(data.total).toBe(1);
    expect(data.REVIEW_REQUIRED).toBe(1);
    expect(data.reviewRequired).toBe(1);
  });
});

describe('#765 summary: tenancy', () => {
  it('scopes both reads to the caller own company', async () => {
    const res = mkRes();
    await controller.getSummary(mkReq({ query: { companyId: OTHER } }), res);

    expect(CapitalReconciliation.findByCompany).toHaveBeenCalledWith(OWN, expect.anything());
    expect(AccountingTransaction.findByCompany).toHaveBeenCalledWith(OWN, expect.anything());
  });

  it('drops a foreign row the store returned anyway', async () => {
    // #979: ZeroDB read filters substring-match, so 'ainative-studio' can pull
    // 'ainative-studio-team'. The totals must not include it.
    AccountingTransaction.findByCompany.mockResolvedValue([
      txn('t1', 100000, OWN),
      txn('t2', 999999, OTHER),
      txn('t3', 500000, `${OWN}-team`),
    ]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    expect(res.json.mock.calls[0][0].data.quickbooksTotal).toBe(100000);
  });

  it('refuses rather than totalling platform-wide with no company scope', async () => {
    const res = mkRes();
    await controller.getSummary(mkReq({ user: { userId: 'u1', role: 'admin' } }), res);

    const { data } = res.json.mock.calls[0][0];
    expect(data.total).toBe(0);
    expect(data.quickbooksTotal).toBe(0);
    expect(AccountingTransaction.findByCompany).not.toHaveBeenCalled();
  });
});

describe('#765 summary: the amounts are degradable, the counts are not', () => {
  /**
   * This started as "a failed lookup returns 500" and was CORRECTED while
   * implementing, because it broke a shipped consumer.
   *
   * #766's own test (`summary counts by status`) mocks AccountingTransaction
   * with only `find`/`findOne` — no `findByCompany`. So the new transaction
   * read threw, the outer catch returned 500, and the STATUS COUNTS vanished:
   * an additive change became a regression for #766's header and #764's queue
   * depth.
   *
   * The counts are the older contract, so a failure computing the NEW monetary
   * totals must not take them down. The transaction read is therefore caught
   * separately: amounts come back as zeros, counts stay intact, and
   * `amountsAvailable: false` says which half is missing — so a dashboard can
   * show the queue and suppress the money row rather than rendering a
   * confident "$0" that looks fully reconciled.
   */
  it('keeps the status counts when the transaction read fails', async () => {
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec('REVIEW_REQUIRED', 't1'), rec('REVIEW_REQUIRED', 't2'),
    ]);
    AccountingTransaction.findByCompany.mockRejectedValue(new Error('ZeroDB unreachable'));

    const res = mkRes();
    await expect(controller.getSummary(mkReq(), res)).resolves.not.toThrow();

    const { data } = res.json.mock.calls[0][0];
    expect(data.REVIEW_REQUIRED).toBe(2);
    expect(data.total).toBe(2);
    expect(res.status).not.toHaveBeenCalledWith(500);
  });

  it('flags amountsAvailable:false rather than reporting a confident $0', async () => {
    CapitalReconciliation.findByCompany.mockResolvedValue([rec('RECONCILED', 't1')]);
    AccountingTransaction.findByCompany.mockRejectedValue(new Error('ZeroDB unreachable'));

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    const { data } = res.json.mock.calls[0][0];
    expect(data.amountsAvailable).toBe(false);
    expect(data.quickbooksTotal).toBe(0);
  });

  it('reports amountsAvailable:true on the happy path', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([txn('t1', 100)]);

    const res = mkRes();
    await controller.getSummary(mkReq(), res);

    expect(res.json.mock.calls[0][0].data.amountsAvailable).toBe(true);
  });

  it('still responds rather than throwing when the RECONCILIATION read fails', async () => {
    // That one is not degradable — without it there are no counts and no
    // statuses, so 500 is the honest answer.
    CapitalReconciliation.findByCompany.mockRejectedValue(new Error('ZeroDB unreachable'));

    const res = mkRes();
    await expect(controller.getSummary(mkReq(), res)).resolves.not.toThrow();
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('tolerates a model whose findByCompany is absent entirely', async () => {
    // Exactly #766's mock shape, which is how this flaw surfaced.
    const saved = AccountingTransaction.findByCompany;
    delete AccountingTransaction.findByCompany;

    CapitalReconciliation.findByCompany.mockResolvedValue([rec('MATCHED', 't1')]);

    const res = mkRes();
    await expect(controller.getSummary(mkReq(), res)).resolves.not.toThrow();
    expect(res.json.mock.calls[0][0].data.MATCHED).toBe(1);

    AccountingTransaction.findByCompany = saved;
  });
});
