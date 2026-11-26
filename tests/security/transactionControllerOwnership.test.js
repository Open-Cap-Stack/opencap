/**
 * Issue #1009: #843 fixed exactly three handlers in
 * controllers/transactionController.js — listTransactions,
 * getTransactionsByCompany and getTransactionSummary — and its own closing
 * comment said so. The shared helpers were imported at the top of the file and
 * then not applied to the rest of it. Seven handlers were left with no company
 * check at all:
 *
 *   READ   getTransaction            by-ID read of any tenant's transaction
 *   READ   getTransactionsByUser     every transaction of any userId, any tenant
 *   WRITE  updateTransaction         edit any tenant's transaction
 *   WRITE  deleteTransaction         delete any tenant's transaction
 *   WRITE  processTransaction        force another tenant's pending txn to
 *                                    'processing'
 *   WRITE  refundTransaction         create a REAL refund row against another
 *                                    tenant's completed transaction, and flip
 *                                    the original to 'refunded'
 *   WRITE  createTransaction         companyId taken from the body, so a row
 *                                    could be born inside another tenant
 *
 * refundTransaction is the most severe: it copies companyId/userId/accountId
 * from the unverified original, so the forged refund row looks natively owned
 * by the victim. It moves financial state, not just reads it.
 *
 * createTransaction is the one that makes the others worse. A row planted with
 * an attacker-named companyId then SATISFIES every ownership check added here —
 * the row legitimises itself and no later refusal fires. Birth-time assignment
 * has to be closed in the same pass, which is why it is in scope despite not
 * being named in the issue.
 *
 * Separately, `immutableFields` was
 * ['transactionId', 'amount', 'userId', 'currency'] — no companyId. So even
 * with an ownership check in place, updateTransaction's `{ ...req.body }`
 * spread would still let a caller reassign a transaction they legitimately own
 * today to a different tenant. Both halves (ownership check AND tenancy strip)
 * are closed here.
 *
 * routes/transactionRoutes.js is NOT mounted in app.js, so none of this was
 * reachable. The point of fixing it now is that mounting the router should not
 * be the thing that discovers it.
 *
 * Every refusal case asserts the WRITE DID NOT HAPPEN, not merely that the
 * response was 403/404: a handler that 404s after issuing the delete has still
 * deleted the row.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const controller = require('../../controllers/transactionController');

const OWN_COMPANY = 'COMP-OWN';
const OTHER_COMPANY = 'COMP-OTHER';
const TXN_ID = 'txn-abc-123';

const caller = { userId: 'u-own', id: 'u-own', role: 'admin', companyId: OWN_COMPANY };
const superAdmin = { userId: 'u-super', id: 'u-super', role: 'super_admin', companyId: OWN_COMPANY };
const scopeless = { userId: 'u-nos', id: 'u-nos', role: 'admin', companyId: null };

/** A transaction belonging to someone other than `caller`. */
const foreignTxn = (overrides = {}) => ({
  row_id: 'row-foreign',
  transactionId: TXN_ID,
  companyId: OTHER_COMPANY,
  userId: 'u-victim',
  accountId: 'acct-victim',
  amount: 500,
  currency: 'USD',
  type: 'payment',
  status: 'completed',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

/** A transaction belonging to `caller`. */
const ownTxn = (overrides = {}) => foreignTxn({
  row_id: 'row-own',
  companyId: OWN_COMPANY,
  userId: caller.userId,
  accountId: 'acct-own',
  ...overrides,
});

function build(user, { params = {}, body = {}, query = {} } = {}) {
  const req = { user, params, body, query };
  const res = {
    statusCode: null,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

/** No row was created, changed or removed. */
function expectNoWrite() {
  expect(zerodbService.insertRow).not.toHaveBeenCalled();
  expect(zerodbService.updateRows).not.toHaveBeenCalled();
  expect(zerodbService.deleteRows).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable = jest.fn().mockResolvedValue([]);
  zerodbService.insertRow = jest.fn().mockResolvedValue({ rows: [{ row_id: 'new' }] });
  zerodbService.updateRows = jest.fn().mockResolvedValue({});
  zerodbService.deleteRows = jest.fn().mockResolvedValue({});
  zerodbService.countRows = jest.fn().mockResolvedValue(0);
});

describe('#1009 by-ID handlers refuse another company\'s transaction', () => {
  // [handler, params, body]
  const cases = [
    ['getTransaction', { id: TXN_ID }, {}],
    ['updateTransaction', { id: TXN_ID }, { status: 'completed' }],
    ['deleteTransaction', { id: TXN_ID }, {}],
    ['processTransaction', { id: TXN_ID }, {}],
    ['refundTransaction', { id: TXN_ID }, { amount: 100, reason: 'test' }],
  ];

  describe.each(cases)('%s', (handler, params, body) => {
    it('refuses, and performs no write', async () => {
      // The target exists — it just is not the caller's.
      zerodbService.queryTable.mockResolvedValue([
        foreignTxn({ status: handler === 'processTransaction' ? 'pending' : 'completed' }),
      ]);
      const { req, res } = build(caller, { params, body });

      await controller[handler](req, res, jest.fn());

      expect([403, 404]).toContain(res.statusCode);
      expectNoWrite();
    });

    it('allows the owning company', async () => {
      zerodbService.queryTable.mockResolvedValue([
        ownTxn({ status: handler === 'processTransaction' ? 'pending' : 'completed' }),
      ]);
      const { req, res } = build(caller, { params, body });

      await controller[handler](req, res, jest.fn());

      expect(res.statusCode).toBeLessThan(400);
    });

    it('404s when the transaction does not exist', async () => {
      zerodbService.queryTable.mockResolvedValue([]);
      const { req, res } = build(caller, { params, body });

      await controller[handler](req, res, jest.fn());

      expect(res.statusCode).toBe(404);
      expectNoWrite();
    });

    it('lets super_admin act across companies', async () => {
      zerodbService.queryTable.mockResolvedValue([
        foreignTxn({ status: handler === 'processTransaction' ? 'pending' : 'completed' }),
      ]);
      const { req, res } = build(superAdmin, { params, body });

      await controller[handler](req, res, jest.fn());

      expect(res.statusCode).toBeLessThan(400);
    });

    it('refuses a scopeless token (#970)', async () => {
      zerodbService.queryTable.mockResolvedValue([
        foreignTxn({ status: handler === 'processTransaction' ? 'pending' : 'completed' }),
      ]);
      const { req, res } = build(scopeless, { params, body });

      await controller[handler](req, res, jest.fn());

      expect([403, 404]).toContain(res.statusCode);
      expectNoWrite();
    });
  });
});

describe('#1009 refundTransaction specifically', () => {
  it('does not create a refund row against another company\'s transaction', async () => {
    zerodbService.queryTable.mockResolvedValue([foreignTxn({ status: 'completed' })]);
    const { req, res } = build(caller, {
      params: { id: TXN_ID },
      body: { amount: 500, reason: 'not mine' },
    });

    await controller.refundTransaction(req, res, jest.fn());

    expect([403, 404]).toContain(res.statusCode);
    // Both halves: no refund row inserted AND the original not flipped to
    // 'refunded'. Asserting only the response would miss either.
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('still refunds the caller\'s own transaction', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn({ status: 'completed' })]);
    const { req, res } = build(caller, {
      params: { id: TXN_ID },
      body: { amount: 200, reason: 'ok' },
    });

    await controller.refundTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(201);
    const inserted = zerodbService.insertRow.mock.calls[0][1];
    expect(inserted.companyId).toBe(OWN_COMPANY);
    expect(inserted.type).toBe('refund');
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });

  it('keeps enforcing the completed-status precondition after the ownership check', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn({ status: 'pending' })]);
    const { req, res } = build(caller, { params: { id: TXN_ID }, body: {} });

    await controller.refundTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(400);
    expectNoWrite();
  });
});

describe('#1009 processTransaction specifically', () => {
  it('does not flip another company\'s pending transaction', async () => {
    zerodbService.queryTable.mockResolvedValue([foreignTxn({ status: 'pending' })]);
    const { req, res } = build(caller, { params: { id: TXN_ID } });

    await controller.processTransaction(req, res, jest.fn());

    expect([403, 404]).toContain(res.statusCode);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('keeps enforcing the pending-status precondition', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn({ status: 'completed' })]);
    const { req, res } = build(caller, { params: { id: TXN_ID } });

    await controller.processTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(400);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });
});

describe('#1009 getTransactionsByUser is company-scoped', () => {
  it('does not return another company\'s user transactions', async () => {
    // The store honours the filter it is handed, so a query missing companyId
    // returns every tenant's rows exactly as the real store would — otherwise
    // the query-level assertion below would be circular.
    zerodbService.queryTable.mockImplementation(async (_t, opts) => {
      const f = opts?.filter || {};
      const all = [ownTxn(), foreignTxn({ userId: 'u-victim' })];
      return all.filter((r) =>
        Object.entries(f).every(([k, v]) => v === undefined || r[k] === v)
      );
    });

    const { req, res } = build(caller, { params: { userId: 'u-victim' } });

    await controller.getTransactionsByUser(req, res, jest.fn());

    if (res.statusCode === 200) {
      for (const txn of res.payload) {
        expect(txn.companyId).toBe(OWN_COMPANY);
      }
    } else {
      expect([403, 404]).toContain(res.statusCode);
    }
  });

  it('scopes the query itself by companyId, not just the response', async () => {
    const { req, res } = build(caller, { params: { userId: 'u-own' } });

    await controller.getTransactionsByUser(req, res, jest.fn());

    const call = zerodbService.queryTable.mock.calls.find((c) => c[0] === 'transactions');
    expect(call).toBeDefined();
    expect(call[1].filter.companyId).toBe(OWN_COMPANY);
  });

  it('refuses a scopeless caller rather than reading every tenant', async () => {
    const { req, res } = build(scopeless, { params: { userId: 'u-victim' } });

    await controller.getTransactionsByUser(req, res, jest.fn());

    if (res.statusCode === 200) {
      expect(res.payload).toEqual([]);
    } else {
      expect(res.statusCode).toBe(403);
    }
    // Critically: no unscoped read was issued.
    for (const [, opts] of zerodbService.queryTable.mock.calls) {
      expect(opts?.filter?.companyId).not.toBeUndefined();
    }
  });

  it('still returns the caller\'s own user transactions', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn()]);
    const { req, res } = build(caller, { params: { userId: caller.userId } });

    await controller.getTransactionsByUser(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.payload).toHaveLength(1);
  });
});

describe('#1009 createTransaction does not take tenancy from the body', () => {
  const valid = {
    transactionId: 'new-txn-1',
    userId: 'u-own',
    amount: 100,
    currency: 'USD',
    type: 'payment',
    status: 'pending',
  };

  it('pins companyId to the caller, ignoring the body', async () => {
    const { req, res } = build(caller, { body: { ...valid, companyId: OTHER_COMPANY } });

    await controller.createTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(201);
    const inserted = zerodbService.insertRow.mock.calls[0][1];
    expect(inserted.companyId).toBe(OWN_COMPANY);
  });

  it('strips every tenancy alias (#1161)', async () => {
    const aliases = ['company_id', 'ownerCompany', 'ownerCompanyId', 'parentCompanyId', 'ParentCompanyID'];
    const body = { ...valid, companyId: OTHER_COMPANY };
    for (const a of aliases) body[a] = OTHER_COMPANY;

    const { req, res } = build(caller, { body });

    await controller.createTransaction(req, res, jest.fn());

    const inserted = zerodbService.insertRow.mock.calls[0][1];
    expect(inserted.companyId).toBe(OWN_COMPANY);
    for (const a of aliases) {
      expect(inserted[a]).toBeUndefined();
    }
  });

  it('refuses a scopeless caller rather than letting the body choose', async () => {
    const { req, res } = build(scopeless, { body: { ...valid, companyId: OTHER_COMPANY } });

    await controller.createTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(403);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('lets super_admin create inside a named company', async () => {
    const { req, res } = build(superAdmin, { body: { ...valid, companyId: OTHER_COMPANY } });

    await controller.createTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(201);
    expect(zerodbService.insertRow.mock.calls[0][1].companyId).toBe(OTHER_COMPANY);
  });

  it('keeps validating after the scope guard was added', async () => {
    const { req, res } = build(caller, { body: { amount: -5 } });

    await controller.createTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(400);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('keeps non-tenancy fields intact', async () => {
    const { req, res } = build(caller, { body: { ...valid, description: 'hello' } });

    await controller.createTransaction(req, res, jest.fn());

    const inserted = zerodbService.insertRow.mock.calls[0][1];
    expect(inserted).toMatchObject({ transactionId: 'new-txn-1', amount: 100, description: 'hello' });
  });
});

describe('#1009 updateTransaction cannot reassign the company', () => {
  it('does not write companyId even for a transaction the caller owns', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn({ status: 'pending' })]);
    const { req, res } = build(caller, {
      params: { id: TXN_ID },
      body: { companyId: OTHER_COMPANY, description: 'edited' },
    });

    await controller.updateTransaction(req, res, jest.fn());

    // Either refused outright as an immutable-field write, or accepted with
    // companyId stripped. Both are correct; silently writing it is not.
    if (res.statusCode === 200) {
      const { update } = zerodbService.updateRows.mock.calls[0][1];
      expect(update.companyId).toBeUndefined();
      expect(update.description).toBe('edited');
    } else {
      expect(res.statusCode).toBe(400);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    }
  });

  it('does not write any tenancy alias either', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn({ status: 'pending' })]);
    const { req, res } = build(caller, {
      params: { id: TXN_ID },
      body: { ownerCompanyId: OTHER_COMPANY, parentCompanyId: OTHER_COMPANY, description: 'x' },
    });

    await controller.updateTransaction(req, res, jest.fn());

    if (zerodbService.updateRows.mock.calls.length) {
      const { update } = zerodbService.updateRows.mock.calls[0][1];
      expect(update.ownerCompanyId).toBeUndefined();
      expect(update.parentCompanyId).toBeUndefined();
    }
  });

  it('still rejects the documented immutable fields', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn()]);
    const { req, res } = build(caller, { params: { id: TXN_ID }, body: { amount: 999 } });

    await controller.updateTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(400);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('still applies a legitimate update', async () => {
    zerodbService.queryTable.mockResolvedValue([ownTxn()]);
    const { req, res } = build(caller, { params: { id: TXN_ID }, body: { status: 'completed' } });

    await controller.updateTransaction(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });
});

describe('#1009 the three handlers #843 did fix are not regressed', () => {
  it('listTransactions still pins the company to the session', async () => {
    const { req, res } = build(caller, { query: { companyId: OTHER_COMPANY } });

    await controller.listTransactions(req, res, jest.fn());

    const call = zerodbService.queryTable.mock.calls[0];
    expect(call[1].filter.companyId).toBe(OWN_COMPANY);
  });

  it('getTransactionsByCompany still refuses another company', async () => {
    const { req, res } = build(caller, { params: { companyId: OTHER_COMPANY } });

    await controller.getTransactionsByCompany(req, res, jest.fn());

    expect([403, 404]).toContain(res.statusCode);
  });

  it('getTransactionSummary still refuses another company', async () => {
    const { req, res } = build(caller, { params: { companyId: OTHER_COMPANY } });

    await controller.getTransactionSummary(req, res, jest.fn());

    expect([403, 404]).toContain(res.statusCode);
  });
});

describe('#1009 companyId is a declared immutable/stripped field', () => {
  it('the controller strips tenancy on its write paths', () => {
    const fs = require('fs');
    const src = fs.readFileSync(
      require.resolve('../../controllers/transactionController'),
      'utf8'
    );
    // Uses the shared helper rather than another local alias list.
    expect(src).toMatch(/stripTenancyFields/);
  });
});
