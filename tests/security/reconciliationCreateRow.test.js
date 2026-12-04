/**
 * Issue #1897: POST /api/v1/capital-reconciliation — create a reconciliation
 * row for a transaction the matcher never touched.
 *
 * WHY THIS ENDPOINT EXISTS, and why PR #1905 did not make it unnecessary.
 *
 * All four pre-existing write actions (`/confirm`, `/reject`, `/ignore`,
 * `/link`) are keyed by `reconciliationId` and go through
 * `loadOwnedRow`, which 404s unless a `CapitalReconciliation` row ALREADY
 * exists. #1905 verified that `reconcileCompany` creates an `UNMATCHED` row for
 * every transaction it processes, so a transaction the matcher has seen is
 * reachable via `/link`.
 *
 * What #1905 fixed was a different thing: a transaction that cannot be KEYED
 * (no `transactionId`/`row_id`/`_id`) is now refused rather than orphaning a
 * row. It added no endpoint. So the gap in epic #759's MVP acceptance criterion
 * 6 ("Manually associate unmatched transactions") still stands for a
 * transaction with NO row at all — `GET /integrations/quickbooks/transactions`
 * reports those as `UNRECONCILED` with `reconciliation: null`, and the
 * dashboard has to disable the action rather than 404.
 *
 * THE SECURITY SHAPE. This is the first endpoint on this surface that CREATES a
 * row rather than loading one, so `loadOwnedRow`'s tenancy guard does not cover
 * it and the checks have to be made here:
 *
 *   - the transaction must exist AND belong to the caller's company;
 *   - the capital record (when one is named) must exist AND belong to the
 *     caller's company — same verification `/link` performs, because
 *     `capitalRecordId` is caller-supplied;
 *   - `companyId` on the new row comes from the TOKEN via
 *     `resolveTargetCompanyId`, never from the body, so a row cannot be minted
 *     into another tenant (#1161/#1162's reassignment shape);
 *   - exact `String(...) ===` comparisons, because ZeroDB substring-matches
 *     string fields on reads (#979): 'ainative-studio' also matches
 *     'ainative-studio-team'.
 *
 * AND #764'S GUARANTEE HOLDS: creating a reconciliation ROW must never create a
 * capital RECORD. A row is a statement about a transaction, not a SAFE.
 */

jest.mock('../../models/CapitalReconciliation', () => {
  const actual = jest.requireActual('../../models/CapitalReconciliation');
  return {
    ...actual,
    find: jest.fn(),
    findOne: jest.fn(),
    findByCompany: jest.fn(),
    findByTransaction: jest.fn(),
    findPending: jest.fn(),
    recordDecision: jest.fn(),
    create: jest.fn(),
  };
});

jest.mock('../../models/AccountingTransaction', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../models/SAFE', () => ({ find: jest.fn(), findOne: jest.fn(), create: jest.fn() }));
jest.mock('../../models/ConvertibleNote', () => ({ find: jest.fn(), findOne: jest.fn(), create: jest.fn() }));

const CapitalReconciliation = require('../../models/CapitalReconciliation');
const AccountingTransaction = require('../../models/AccountingTransaction');
const SAFE = require('../../models/SAFE');
const ConvertibleNote = require('../../models/ConvertibleNote');

const controller = require('../../controllers/capitalReconciliationController');

const COMPANY = 'ainative-studio';
const RIVAL = 'spacetime-industries';
/** The #979 substring sibling: a real, different tenant whose id contains ours. */
const SIBLING = 'ainative-studio-team';

const FOUNDER = { userId: 'u_f', id: 'u_f', role: 'founder', companyId: COMPANY, email: 'f@co.example' };

function mockReqRes(user, { params = {}, body = {}, query = {} } = {}) {
  return {
    req: { params, body, query, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0]?.[0];
const statusesOf = (res) => res.status.mock.calls.map((c) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  // No row exists for this transaction — the whole premise of #1897.
  CapitalReconciliation.findByTransaction.mockResolvedValue(null);
  CapitalReconciliation.create.mockImplementation(async (data) => ({
    reconciliationId: 'recon-new',
    ...data,
  }));
  AccountingTransaction.findOne.mockResolvedValue({
    transactionId: 'acctx_9',
    companyId: COMPANY,
    amount: 50000,
    counterparty: 'Acme Ventures',
    transactionDate: '2026-03-15T00:00:00.000Z',
  });
  SAFE.findOne.mockResolvedValue({ safeId: 'safe_1', companyId: COMPANY, investmentAmount: 50000 });
  ConvertibleNote.findOne.mockResolvedValue(null);
});

describe('#1897 the endpoint exists and closes criterion 6', () => {
  it('exports a createReconciliation handler', () => {
    expect(typeof controller.createReconciliation).toBe('function');
  });

  it('creates an UNMATCHED row for a matcher-untouched transaction', async () => {
    const { req, res } = mockReqRes(FOUNDER, { body: { accountingTransactionId: 'acctx_9' } });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(201);
    expect(CapitalReconciliation.create).toHaveBeenCalledTimes(1);
    const [data] = CapitalReconciliation.create.mock.calls[0];
    expect(data.accountingTransactionId).toBe('acctx_9');
    expect(data.companyId).toBe(COMPANY);
    expect(data.status).toBe('UNMATCHED');
    expect(bodyOf(res).success).toBe(true);
  });

  it('creates a RECONCILED row when a capital record is named, like /link does', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      body: {
        accountingTransactionId: 'acctx_9',
        capitalRecordType: 'safe',
        capitalRecordId: 'safe_1',
      },
    });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(201);
    const [data] = CapitalReconciliation.create.mock.calls[0];
    expect(data.status).toBe('RECONCILED');
    expect(data.capitalRecordType).toBe('safe');
    expect(data.capitalRecordId).toBe('safe_1');
    // Human-sourced, so the next reviewer can tell this from an engine match.
    expect(data.matchedBy).toBe('u_f');
    expect(String(data.notes || '')).toMatch(/manual/i);
  });

  it('never creates a capital record as a side effect (#764 guarantee)', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      body: {
        accountingTransactionId: 'acctx_9',
        capitalRecordType: 'safe',
        capitalRecordId: 'safe_1',
      },
    });
    await controller.createReconciliation(req, res);

    expect(SAFE.create).not.toHaveBeenCalled();
    expect(ConvertibleNote.create).not.toHaveBeenCalled();
  });
});

describe('#1897 tenancy: the row cannot be minted into another company', () => {
  it('takes companyId from the token and ignores a body companyId', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      body: { accountingTransactionId: 'acctx_9', companyId: RIVAL },
    });
    await controller.createReconciliation(req, res);

    const [data] = CapitalReconciliation.create.mock.calls[0];
    expect(data.companyId).toBe(COMPANY);
    expect(data.companyId).not.toBe(RIVAL);
  });

  it("404s on another tenant's transaction, with no write", async () => {
    AccountingTransaction.findOne.mockResolvedValue({
      transactionId: 'acctx_rival', companyId: RIVAL, amount: 1,
    });
    const { req, res } = mockReqRes(FOUNDER, { body: { accountingTransactionId: 'acctx_rival' } });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(404);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('404s on a #979 substring-sibling transaction, with no write', async () => {
    AccountingTransaction.findOne.mockResolvedValue({
      transactionId: 'acctx_sib', companyId: SIBLING, amount: 1,
    });
    const { req, res } = mockReqRes(FOUNDER, { body: { accountingTransactionId: 'acctx_sib' } });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(404);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it("404s on another tenant's capital record, with no write", async () => {
    SAFE.findOne.mockResolvedValue({ safeId: 'safe_rival', companyId: RIVAL });
    const { req, res } = mockReqRes(FOUNDER, {
      body: {
        accountingTransactionId: 'acctx_9',
        capitalRecordType: 'safe',
        capitalRecordId: 'safe_rival',
      },
    });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(404);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('403s an unscoped caller rather than treating it as a wildcard (#970)', async () => {
    const { req, res } = mockReqRes({ userId: 'u_x', role: 'founder' }, {
      body: { accountingTransactionId: 'acctx_9' },
    });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(403);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });
});

describe('#1897 validation and idempotency', () => {
  it('400s with no accountingTransactionId', async () => {
    const { req, res } = mockReqRes(FOUNDER, { body: {} });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(400);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('404s when the transaction does not exist at all', async () => {
    AccountingTransaction.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes(FOUNDER, { body: { accountingTransactionId: 'nope' } });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(404);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('409s rather than creating a SECOND row for a transaction that has one', async () => {
    // The whole point of the endpoint is the no-row case. A transaction the
    // matcher HAS touched must go through /link, or two rows would describe one
    // transaction and the money would be counted twice (#1304's shape).
    CapitalReconciliation.findByTransaction.mockResolvedValue({
      reconciliationId: 'rec_existing', companyId: COMPANY, accountingTransactionId: 'acctx_9',
    });
    const { req, res } = mockReqRes(FOUNDER, { body: { accountingTransactionId: 'acctx_9' } });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(409);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
    // The caller is told where to go instead, with the id /link needs.
    expect(bodyOf(res).reconciliationId).toBe('rec_existing');
  });

  it('400s an unknown capitalRecordType', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      body: {
        accountingTransactionId: 'acctx_9',
        capitalRecordType: 'not_a_type',
        capitalRecordId: 'x',
      },
    });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(400);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('400s a declared-but-unverifiable record type, same as /link', async () => {
    // VALID_CAPITAL_RECORD_TYPES is wider than LINKABLE_RECORD_MODELS. Linking
    // a type whose amount field has no agreed meaning yet is refused rather
    // than guessed.
    const unlinkable = CapitalReconciliation.VALID_CAPITAL_RECORD_TYPES
      .find((t) => t !== 'safe' && t !== 'convertible_note');
    expect(unlinkable).toBeTruthy();

    const { req, res } = mockReqRes(FOUNDER, {
      body: {
        accountingTransactionId: 'acctx_9',
        capitalRecordType: unlinkable,
        capitalRecordId: 'x',
      },
    });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(400);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('400s a capitalRecordId with no type (the row would be unresolvable)', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      body: { accountingTransactionId: 'acctx_9', capitalRecordId: 'safe_1' },
    });
    await controller.createReconciliation(req, res);

    expect(statusesOf(res)).toContain(400);
    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });
});
