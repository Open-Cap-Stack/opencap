/**
 * Issue #1683 (epic #759 criterion 3): GET /api/v1/integrations/quickbooks/transactions
 *
 * The gap: nothing listed `accounting_transactions`. The model was referenced
 * from one controller, where `findByCompany` only SUMMED amounts — so a synced
 * transaction was reachable through the API only if the matcher had created a
 * reconciliation row for it.
 *
 * The case that matters most and that this file asserts rather than assumes:
 * a transaction with NO reconciliation row still appears. That is the whole
 * point. It is the transaction a user must associate by hand (criterion 6),
 * and it is precisely the one the reconciliation list cannot show.
 *
 * The rest is tenancy. #979: ZeroDB substring-matches string fields on reads,
 * so a company filter of `ainative-studio` also returns `ainative-studio-team`
 * rows — and BOTH are real tenants on this platform. Asserted on the list read
 * AND on the reconciliation join, because either one leaking is a cross-tenant
 * read of financial data.
 *
 * #1683 follow-up: the reconciliation join used to be ONE `findByTransaction`
 * CALL PER TRANSACTION (a real N+1, `no-await-in-loop` and all). Confirmed
 * live: for a company with 133 real synced transactions this endpoint took
 * 16+ seconds -- long enough that the frontend's React Query cancelled the
 * in-flight request and re-issued a new one before it ever resolved, which
 * then also took 16+ seconds and was cancelled in turn, so the Capital
 * Reconciliation page's transaction list never rendered at all. The join is
 * now ONE `findByCompany` call, built into a Map keyed by
 * accountingTransactionId and joined in memory -- same model, same table, no
 * new read path. These tests mock `findByCompany`, not `findByTransaction`.
 */

jest.mock('../../models/AccountingTransaction', () => ({
  findByCompany: jest.fn(),
}));

jest.mock('../../models/CapitalReconciliation', () => {
  const actual = jest.requireActual('../../models/CapitalReconciliation');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    findByCompany: jest.fn(),
  };
});

const AccountingTransaction = require('../../models/AccountingTransaction');
const CapitalReconciliation = require('../../models/CapitalReconciliation');

const controller = require('../../controllers/accountingTransactionController');
const quickbooksRoutes = require('../../routes/v1/quickbooksRoutes');

const COMPANY = 'ainative-studio';
// A REAL neighbouring tenant whose id has COMPANY as a strict prefix. This is
// the #979 case, not a hypothetical one.
const SIBLING = 'ainative-studio-team';
const RIVAL = 'spacetime-industries';

const FOUNDER = { userId: 'u_f', id: 'u_f', role: 'founder', companyId: COMPANY };
const NO_SCOPE = { userId: 'u_n', id: 'u_n', role: 'founder', companyId: null };

function tx(overrides = {}) {
  return {
    transactionId: 'atxn-1',
    row_id: 'row-1',
    companyId: COMPANY,
    connectionId: 'conn-1',
    provider: 'quickbooks',
    externalTransactionId: 'qb-1',
    transactionType: 'deposit',
    transactionDate: '2026-01-15T00:00:00.000Z',
    amount: 250000,
    currency: 'USD',
    ...overrides,
  };
}

function rec(overrides = {}) {
  return {
    reconciliationId: 'rec-1',
    companyId: COMPANY,
    accountingTransactionId: 'atxn-1',
    status: 'MATCHED',
    confidenceScore: 0.95,
    ...overrides,
  };
}

function mockReqRes(user, query = {}) {
  return {
    req: { query, params: {}, body: {}, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0]?.[0];
const statusOf = (res) => res.status.mock.calls[0]?.[0];

beforeEach(() => {
  jest.clearAllMocks();
  CapitalReconciliation.findByCompany.mockResolvedValue([]);
});

describe('#1683 — the gap itself: an unmatched transaction is visible', () => {
  it('returns a transaction that has NO reconciliation row', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([tx()]);
    CapitalReconciliation.findByCompany.mockResolvedValue([]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(statusOf(res)).toBe(200);
    const { transactions } = bodyOf(res).data;
    expect(transactions).toHaveLength(1);
    expect(transactions[0].externalTransactionId).toBe('qb-1');
    // UNRECONCILED is a real state, not an absence.
    expect(transactions[0].reconciliationStatus).toBe('UNRECONCILED');
    expect(transactions[0].reconciliation).toBeNull();
  });

  it('joins the reconciliation row when one exists, from a single batch call', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([tx()]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec({ status: 'REVIEW_REQUIRED' }),
    ]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    const { transactions } = bodyOf(res).data;
    expect(transactions[0].reconciliationStatus).toBe('REVIEW_REQUIRED');
    expect(transactions[0].reconciliation.reconciliationId).toBe('rec-1');
    // The whole point of the fix: ONE call for the whole page, not one per row.
    expect(CapitalReconciliation.findByCompany).toHaveBeenCalledTimes(1);
  });

  it('looks the reconciliation up under the id the MATCHER writes', async () => {
    // capitalReconciliationService writes `transaction.transactionId ||
    // transaction.row_id` into accountingTransactionId. Reading it under any
    // other name joins nothing and reports every row as UNRECONCILED, which
    // looks exactly like a company whose sync has matched nothing yet.
    AccountingTransaction.findByCompany.mockResolvedValue([tx()]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec({ accountingTransactionId: 'atxn-1', status: 'MATCHED' }),
    ]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(bodyOf(res).data.transactions[0].reconciliationStatus).toBe('MATCHED');
  });

  it('falls back to row_id when a row carries no transactionId', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([
      tx({ transactionId: undefined, row_id: 'row-99' }),
    ]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec({ accountingTransactionId: 'row-99', status: 'MATCHED' }),
    ]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(bodyOf(res).data.transactions[0].reconciliationStatus).toBe('MATCHED');
  });
});

describe('#1683 — tenancy (#979 substring reads)', () => {
  it('drops a sibling tenant whose id has this company as a prefix', async () => {
    // What ZeroDB actually returns for a `companyId: 'ainative-studio'` filter.
    AccountingTransaction.findByCompany.mockResolvedValue([
      tx({ transactionId: 'atxn-mine', companyId: COMPANY }),
      tx({ transactionId: 'atxn-theirs', companyId: SIBLING, amount: 9999999 }),
    ]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    const { transactions, total } = bodyOf(res).data;
    expect(transactions.map((t) => t.transactionId)).toEqual(['atxn-mine']);
    // The sibling must not be counted either — a total that includes it leaks
    // how many transactions the neighbour has.
    expect(total).toBe(1);
  });

  it('drops a reconciliation row that belongs to a sibling tenant', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([tx()]);
    // The batch read carries a company term but is still a substring read
    // (#979) -- a sibling's row can come back in the same page.
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec({ reconciliationId: 'rec-theirs', companyId: SIBLING, status: 'RECONCILED' }),
    ]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    const { transactions } = bodyOf(res).data;
    expect(transactions[0].reconciliation).toBeNull();
    expect(transactions[0].reconciliationStatus).toBe('UNRECONCILED');
  });

  it('never queries with a company the caller did not resolve to', async () => {
    // A non-empty page so the reconciliation batch read actually fires (an
    // empty page skips it entirely -- see the paging describe block below).
    AccountingTransaction.findByCompany.mockResolvedValue([tx()]);

    const { req, res } = mockReqRes(FOUNDER, { companyId: RIVAL });
    await controller.listTransactions(req, res);

    // A founder is not a platform role, so a query-string companyId must be
    // ignored entirely rather than honoured.
    expect(AccountingTransaction.findByCompany)
      .toHaveBeenCalledWith(COMPANY, expect.any(Object));
    expect(CapitalReconciliation.findByCompany)
      .toHaveBeenCalledWith(COMPANY, expect.any(Object));
  });

  it('refuses a caller with no resolvable company scope', async () => {
    const { req, res } = mockReqRes(NO_SCOPE);
    await controller.listTransactions(req, res);

    expect(statusOf(res)).toBe(403);
    // Refused, not fulfilled unscoped (#1203).
    expect(AccountingTransaction.findByCompany).not.toHaveBeenCalled();
    expect(CapitalReconciliation.findByCompany).not.toHaveBeenCalled();
  });
});

describe('#1683 — status filter', () => {
  const mixed = () => {
    AccountingTransaction.findByCompany.mockResolvedValue([
      tx({ transactionId: 'atxn-a' }),
      tx({ transactionId: 'atxn-b' }),
      tx({ transactionId: 'atxn-c' }),
    ]);
    CapitalReconciliation.findByCompany.mockResolvedValue([
      rec({ accountingTransactionId: 'atxn-a', status: 'RECONCILED' }),
      rec({ accountingTransactionId: 'atxn-b', status: 'MATCHED' }),
      // atxn-c has no row at all
    ]);
  };

  it('actually filters — it does not just echo the parameter back', async () => {
    mixed();
    const { req, res } = mockReqRes(FOUNDER, { status: 'RECONCILED' });
    await controller.listTransactions(req, res);

    const { transactions, count, total } = bodyOf(res).data;
    expect(transactions.map((t) => t.transactionId)).toEqual(['atxn-a']);
    expect(count).toBe(1);
    // `total` stays the pre-filter company count, so the UI can say
    // "1 of 3" without a second call.
    expect(total).toBe(3);
  });

  it('can select exactly the rows with no reconciliation row', async () => {
    mixed();
    const { req, res } = mockReqRes(FOUNDER, { status: 'UNRECONCILED' });
    await controller.listTransactions(req, res);

    expect(bodyOf(res).data.transactions.map((t) => t.transactionId)).toEqual(['atxn-c']);
  });

  it('returns everything when no status is given', async () => {
    mixed();
    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(bodyOf(res).data.transactions).toHaveLength(3);
  });

  it('REFUSES an unknown status rather than ignoring it', async () => {
    mixed();
    const { req, res } = mockReqRes(FOUNDER, { status: 'PENDING' });
    await controller.listTransactions(req, res);

    expect(statusOf(res)).toBe(400);
    // Silently returning all three while the caller believes the list is
    // filtered is a wrong answer that looks right.
    expect(AccountingTransaction.findByCompany).not.toHaveBeenCalled();
  });

  it('accepts every status the reconciliation model defines', async () => {
    for (const status of CapitalReconciliation.VALID_STATUSES) {
      jest.clearAllMocks();
      AccountingTransaction.findByCompany.mockResolvedValue([]);
      CapitalReconciliation.findByCompany.mockResolvedValue([]);
      const { req, res } = mockReqRes(FOUNDER, { status });
      // eslint-disable-next-line no-await-in-loop
      await controller.listTransactions(req, res);
      expect(statusOf(res)).toBe(200);
    }
  });
});

describe('#1683 — paging (#1419: queryTable silently truncates at 100)', () => {
  it('always passes an explicit limit rather than relying on the default', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([]);
    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(AccountingTransaction.findByCompany)
      .toHaveBeenCalledWith(COMPANY, { limit: controller.DEFAULT_PAGE_SIZE });
    expect(controller.DEFAULT_PAGE_SIZE).toBeGreaterThan(100);
  });

  it('caps a caller-supplied limit instead of trusting it', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([]);
    const { req, res } = mockReqRes(FOUNDER, { limit: '999999' });
    await controller.listTransactions(req, res);

    expect(AccountingTransaction.findByCompany)
      .toHaveBeenCalledWith(COMPANY, { limit: controller.MAX_PAGE_SIZE });
  });

  it('refuses a non-integer or non-positive limit', async () => {
    for (const bad of ['abc', '0', '-5', '1.5']) {
      jest.clearAllMocks();
      const { req, res } = mockReqRes(FOUNDER, { limit: bad });
      // eslint-disable-next-line no-await-in-loop
      await controller.listTransactions(req, res);
      expect(statusOf(res)).toBe(400);
      expect(AccountingTransaction.findByCompany).not.toHaveBeenCalled();
    }
  });

  it('also passes an explicit, generous limit to the reconciliation batch read', async () => {
    // Same #1419 truncation risk on the OTHER side of the join: a company
    // with more reconciliation rows than the model's default page size would
    // silently miss some of them in the Map, misreporting those transactions
    // as UNRECONCILED instead of their real status.
    AccountingTransaction.findByCompany.mockResolvedValue([tx()]);
    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    const [, options] = CapitalReconciliation.findByCompany.mock.calls[0];
    expect(options.limit).toBeGreaterThan(100);
  });

  it('skips the reconciliation batch read entirely for an empty page', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([]);
    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(statusOf(res)).toBe(200);
    expect(CapitalReconciliation.findByCompany).not.toHaveBeenCalled();
  });
});

describe('#1683 — failure modes', () => {
  it('still returns the transactions when the reconciliation batch read fails', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([tx()]);
    CapitalReconciliation.findByCompany.mockRejectedValue(new Error('zerodb down'));

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(statusOf(res)).toBe(200);
    const { transactions } = bodyOf(res).data;
    expect(transactions).toHaveLength(1);
    // Reported as UNKNOWN, not UNRECONCILED: a lookup failure must not
    // masquerade as every transaction awaiting manual association, or the
    // user works a queue built from an outage.
    expect(transactions[0].reconciliationStatus).toBeNull();
  });

  it('reports every row as unknown, not just the first, when the batch read fails', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue([
      tx({ transactionId: 'atxn-a' }),
      tx({ transactionId: 'atxn-b' }),
    ]);
    CapitalReconciliation.findByCompany.mockRejectedValue(new Error('zerodb down'));

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    const { transactions } = bodyOf(res).data;
    expect(transactions).toHaveLength(2);
    expect(transactions.every((t) => t.reconciliationStatus === null)).toBe(true);
  });

  it('500s rather than reporting an empty ledger when the read fails', async () => {
    AccountingTransaction.findByCompany.mockRejectedValue(new Error('zerodb down'));

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(statusOf(res)).toBe(500);
    // "You imported nothing" and "we could not check" must not look the same.
    expect(bodyOf(res).success).toBe(false);
  });

  it('tolerates a non-array read without throwing', async () => {
    AccountingTransaction.findByCompany.mockResolvedValue(null);
    const { req, res } = mockReqRes(FOUNDER);
    await controller.listTransactions(req, res);

    expect(statusOf(res)).toBe(200);
    expect(bodyOf(res).data.transactions).toEqual([]);
  });
});

describe('#1683 — the route is wired, and gated like its siblings', () => {
  const routeFor = (method, path) => (quickbooksRoutes.stack || [])
    .filter((l) => l.route)
    .find((l) => l.route.path === path && l.route.methods[method]);

  it('exposes GET /transactions on the already-mounted quickbooks router', () => {
    expect(routeFor('get', '/transactions')).toBeDefined();
  });

  it('carries the SAME role gate as GET /status, not a wider or narrower one', () => {
    // A hand-maintained duplicate of READ_ROLES here would drift; comparing
    // layer counts and the exported list keeps the two in lockstep.
    expect(quickbooksRoutes.READ_ROLES).toEqual(
      expect.arrayContaining(['super_admin', 'admin', 'founder', 'accountant', 'manager'])
    );
    // `service_provider` must not be able to read the general ledger.
    expect(quickbooksRoutes.READ_ROLES).not.toContain('service_provider');
    expect(quickbooksRoutes.READ_ROLES).not.toContain('investor');
    expect(quickbooksRoutes.READ_ROLES).not.toContain('employee');

    const txn = routeFor('get', '/transactions');
    const status = routeFor('get', '/status');
    // Same middleware depth: a gate added to one and not the other would
    // change this.
    expect(txn.route.stack.length).toBe(status.route.stack.length);
  });

  it('adds no path-less router.use (#1563)', () => {
    // A bare `router.use(mw)` at a shared prefix can silently apply to a
    // DIFFERENT router mounted later. This router must still carry exactly the
    // one it had — authenticateToken — and no more.
    const uses = (quickbooksRoutes.stack || []).filter((l) => !l.route);
    expect(uses).toHaveLength(1);
    expect(uses[0].handle.name).toBe('authenticateToken');
  });
});
