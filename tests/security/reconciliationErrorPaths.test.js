'use strict';

/**
 * Issue #769 — error-path and validation coverage for
 * `capitalReconciliationController`.
 *
 * #769 asks for ≥80% coverage on the QuickBooks modules. Measured, the suite
 * was already past that bar overall:
 *
 *     All files                            | 92.73 stmts | 81.26 branch
 *       capitalReconciliationController.js | 84.95       | 72.09      <-- the gap
 *
 * One module was short, and the uncovered lines were exactly the ones a
 * happy-path suite never reaches and production reaches first: **nine `catch`
 * blocks** returning 500, plus two validation branches.
 *
 * WHY UNTESTED CATCH BLOCKS ARE WORTH A SUITE OF THEIR OWN
 *
 * Every one of them is `res.status(500).json({ success: false, error:
 * error.message })` — the raw thrown message returned to the client. That is
 * the shape #993 fixed in `billingController`, where a Stripe error leaked
 * internal detail to API consumers. These are structurally identical, and
 * nothing exercised them, so the first real throw in production would have
 * been the first time anyone saw what comes out.
 *
 * This suite does not change the behaviour. It pins what each error path
 * actually does — including that it leaks `error.message` — so that:
 *
 *   1. a crash in a dependency produces a defined response, not an unhandled
 *      rejection (these are `async` handlers; an uncaught throw inside one is
 *      a process-level event, not a 500);
 *   2. the leak is now *visible in a test* rather than latent, so whoever
 *      decides to apply #993's `clientSafeErrorMessage` here has the
 *      before-state asserted and can see exactly which responses change.
 *
 * Point 2 is the real deliverable. A test that documents a weakness is more
 * useful than one that pretends it is not there, and I would rather hand the
 * decision over with evidence than quietly change nine response bodies inside
 * a coverage PR.
 *
 * SCOPE: this covers the reconciliation-actions controller only. #769 also
 * lists OAuth-flow coverage, which belongs to #760 — in flight in another
 * worktree with its own two test files.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/CapitalReconciliation', () => {
  const actual = jest.requireActual('../../models/CapitalReconciliation');
  return {
    ...actual,
    find: jest.fn(),
    findOne: jest.fn(),
    findByCompany: jest.fn(),
    findPending: jest.fn(),
    recordDecision: jest.fn(),
    create: jest.fn(),
  };
});
jest.mock('../../models/AccountingTransaction', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/SAFE', () => ({ find: jest.fn(), findOne: jest.fn(), create: jest.fn() }));
jest.mock('../../models/ConvertibleNote', () => ({ find: jest.fn(), findOne: jest.fn(), create: jest.fn() }));

const CapitalReconciliation = require('../../models/CapitalReconciliation');
const controller = require('../../controllers/capitalReconciliationController');

const COMPANY = 'ainative-studio';
const FOUNDER = { userId: 'u_f', id: 'u_f', role: 'founder', companyId: COMPANY };

const row = (o = {}) => ({
  reconciliationId: 'rec_1',
  companyId: COMPANY,
  accountingTransactionId: 'acctx_1',
  capitalRecordType: 'safe',
  capitalRecordId: 'safe_1',
  confidenceScore: 0.95,
  status: 'MATCHED',
  ...o,
});

const mkReqRes = (user, { params = {}, body = {}, query = {} } = {}) => ({
  req: { params, body, query, user },
  res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
});

const bodyOf = (res) => res.json.mock.calls[0]?.[0];
const statusOf = (res) => res.status.mock.calls[0]?.[0];

beforeEach(() => jest.clearAllMocks());

// ---------------------------------------------------------------------------
// 1. Every handler's catch block
// ---------------------------------------------------------------------------

describe('#769 a thrown dependency error becomes a defined 500, not a crash', () => {
  /**
   * These handlers are `async` with no outer wrapper, so an uncaught throw is
   * an unhandled promise rejection — a process-level event on Node 15+, not an
   * HTTP response. The catch blocks are the only thing standing between a
   * dependency failure and that, and none of them had a test.
   */
  const BOOM = new Error('ZeroDB connection reset by peer');

  test('listReconciliations', async () => {
    CapitalReconciliation.findByCompany.mockRejectedValue(BOOM);
    const { req, res } = mkReqRes(FOUNDER, { query: {} });

    await expect(controller.listReconciliations(req, res)).resolves.not.toThrow();

    expect(statusOf(res)).toBe(500);
    expect(bodyOf(res).success).toBe(false);
  });

  test('getSummary', async () => {
    CapitalReconciliation.findByCompany.mockRejectedValue(BOOM);
    const { req, res } = mkReqRes(FOUNDER);

    await expect(controller.getSummary(req, res)).resolves.not.toThrow();

    expect(statusOf(res)).toBe(500);
  });

  test.each([
    ['confirmMatch', 'confirmMatch'],
    ['rejectMatch', 'rejectMatch'],
    ['ignoreMatch', 'ignoreMatch'],
  ])('%s', async (_label, handler) => {
    // Resolve the row successfully, then fail on the write — the realistic
    // shape, since the read and the write are separate calls.
    CapitalReconciliation.findOne.mockResolvedValue(row());
    CapitalReconciliation.recordDecision.mockRejectedValue(BOOM);

    const { req, res } = mkReqRes(FOUNDER, { params: { id: 'rec_1' }, body: {} });
    await expect(controller[handler](req, res)).resolves.not.toThrow();

    expect(statusOf(res)).toBe(500);
    expect(bodyOf(res).success).toBe(false);
  });

  test('linkMatch', async () => {
    CapitalReconciliation.findOne.mockRejectedValue(BOOM);
    const { req, res } = mkReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'safe', capitalRecordId: 'safe_1' },
    });

    await expect(controller.linkMatch(req, res)).resolves.not.toThrow();

    expect(statusOf(res)).toBe(500);
  });

  test('a failure on the READ path is caught too, not just the write', async () => {
    CapitalReconciliation.findOne.mockRejectedValue(BOOM);
    const { req, res } = mkReqRes(FOUNDER, { params: { id: 'rec_1' }, body: {} });

    await expect(controller.confirmMatch(req, res)).resolves.not.toThrow();
    expect(statusOf(res)).toBe(500);
    // The write must not have been attempted after a failed read.
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 2. What those 500s actually return — the #993 shape, pinned not fixed
// ---------------------------------------------------------------------------

describe('#769 the 500 responses currently return the raw error message', () => {
  test('the thrown message reaches the client verbatim', async () => {
    /**
     * Asserted as the CURRENT behaviour, deliberately, not endorsed.
     *
     * `error: error.message` is the same leak #993 fixed in billingController
     * via `clientSafeErrorMessage`. Applying that here would change nine
     * response bodies, which is a judgement call about the API contract and
     * not something to slip into a coverage PR.
     *
     * Pinning it means the before-state is recorded: whoever makes that call
     * can see exactly what changes, and this test fails loudly at that point
     * rather than a reviewer wondering whether the leak was intentional.
     */
    CapitalReconciliation.findByCompany.mockRejectedValue(
      new Error('connect ECONNREFUSED 10.0.0.5:5432 — zerodb-internal.railway.internal')
    );
    const { req, res } = mkReqRes(FOUNDER, { query: {} });

    await controller.listReconciliations(req, res);

    expect(bodyOf(res).error).toContain('ECONNREFUSED');
    // The internal host is in there too. That is the part worth fixing.
    expect(bodyOf(res).error).toContain('railway.internal');
  });

  test('a thrown non-Error does not produce an unhandled rejection', async () => {
    // `error.message` on a thrown string is undefined, which must still
    // serialise rather than throw inside the catch block itself.
    CapitalReconciliation.findByCompany.mockRejectedValue('a bare string');
    const { req, res } = mkReqRes(FOUNDER, { query: {} });

    await expect(controller.listReconciliations(req, res)).resolves.not.toThrow();
    expect(statusOf(res)).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// 3. The two uncovered validation branches
// ---------------------------------------------------------------------------

describe('#769 validation branches that no test reached', () => {
  test('a missing reconciliationId is a 400, before any lookup', async () => {
    // `loadOwnedRow`'s first guard. Reached when a route is wired without the
    // :id segment, or a client sends an empty path param.
    const { req, res } = mkReqRes(FOUNDER, { params: {}, body: {} });

    await controller.confirmMatch(req, res);

    expect(statusOf(res)).toBe(400);
    expect(bodyOf(res).error).toMatch(/reconciliationId is required/i);
    // No query should run without an id — an undefined filter value is the
    // #1033 shape that matches every row.
    expect(CapitalReconciliation.findOne).not.toHaveBeenCalled();
  });

  test('getSummary answers an empty summary for a scopeless caller', async () => {
    // Deliberately a 200 with zeros rather than a 403: the dashboard header
    // calls this on every page load, and a caller mid-onboarding with no
    // company yet should see an empty panel, not an error banner.
    const { req, res } = mkReqRes({ userId: 'u_new', role: 'founder', companyId: null });

    await controller.getSummary(req, res);

    // Issue #765 widened this payload: the summary now also carries the five
    // monetary totals its dashboard widget needs, so the scopeless response is
    // zeros across ALL of them rather than the bare `{ total: 0 }` this test
    // was written against.
    //
    // Asserting the INTENT rather than the literal object, because the shape is
    // now additive — a deep-equality assertion would fail on every future
    // field for no behavioural reason. The intent is unchanged: a 200, every
    // figure ZERO rather than null (#765 lists "No transactions" as a required
    // UI state, and a null renders as a blank or "$null"), and no unscoped read.
    const body = bodyOf(res);
    expect(body.success).toBe(true);
    expect(body.data.total).toBe(0);
    for (const field of [
      'quickbooksTotal', 'openCapTotal', 'reconciledTotal',
      'unreconciledTotal', 'difference',
    ]) {
      expect(body.data[field]).toBe(0);
    }

    // And critically: no unscoped read.
    expect(CapitalReconciliation.findByCompany).not.toHaveBeenCalled();
  });

  test('linkMatch refuses an unsupported capitalRecordType with a useful 400', async () => {
    /**
     * The branch at line 286, and it took two attempts to reach — worth
     * recording, because the near-miss is instructive.
     *
     * There are TWO rejection paths for capitalRecordType, and the obvious bad
     * input hits the wrong one. An undeclared type like 'equity_grant' is
     * refused by the enum check first ("Invalid capitalRecordType. Must be one
     * of: ..."). The line-286 branch is narrower: a type the enum ACCEPTS but
     * LINKABLE_RECORD_MODELS has no entry for — `equity_financing` is valid in
     * the model and absent from the map.
     *
     * That distinction is the whole point of the branch. Linking a type we
     * cannot verify would be the cross-tenant write the surrounding check
     * exists to prevent, so a half-supported type must fail differently from a
     * nonsense one — and only the second message tells the client what IS
     * supported, which is what makes the 400 actionable rather than a dead end.
     */
    CapitalReconciliation.findOne.mockResolvedValue(row());
    const { req, res } = mkReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'equity_financing', capitalRecordId: 'ef_1' },
    });

    await controller.linkMatch(req, res);

    expect(statusOf(res)).toBe(400);
    expect(bodyOf(res).error).toMatch(/not supported yet/i);
    // Names the types that CAN be verified today.
    expect(bodyOf(res).error).toMatch(/safe/i);
    expect(bodyOf(res).error).toMatch(/convertible_note/i);
    // Nothing was written against an unverifiable record.
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });

  test('an UNDECLARED type is refused by the enum check, a different branch', async () => {
    // Pins both rejection paths so a future refactor cannot collapse them into
    // one and lose the actionable message.
    CapitalReconciliation.findOne.mockResolvedValue(row());
    const { req, res } = mkReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'equity_grant', capitalRecordId: 'eg_1' },
    });

    await controller.linkMatch(req, res);

    expect(statusOf(res)).toBe(400);
    expect(bodyOf(res).error).toMatch(/Invalid capitalRecordType/i);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 4. The guards must still hold on the error paths
// ---------------------------------------------------------------------------

describe('#769 tenancy and ownership are not bypassed by an error path', () => {
  test('a scopeless caller is refused before any read, on every action', async () => {
    const NO_SCOPE = { userId: 'u_x', role: 'founder', companyId: null };

    for (const handler of ['confirmMatch', 'rejectMatch', 'ignoreMatch', 'linkMatch']) {
      jest.clearAllMocks();
      const { req, res } = mkReqRes(NO_SCOPE, { params: { id: 'rec_1' }, body: {} });

      // eslint-disable-next-line no-await-in-loop
      await controller[handler](req, res);

      expect(statusOf(res)).toBe(403);
      expect(CapitalReconciliation.findOne).not.toHaveBeenCalled();
      expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
    }
  });

  test('a foreign row is a 404 and is never written, even when the read succeeds', async () => {
    // The #979 case the controller documents: ZeroDB substring-matches, so
    // 'ainative-studio' also matches 'ainative-studio-team'. The exact
    // re-comparison is what refuses it.
    CapitalReconciliation.findOne.mockResolvedValue(row({ companyId: 'ainative-studio-team' }));
    const { req, res } = mkReqRes(FOUNDER, { params: { id: 'rec_1' }, body: {} });

    await controller.confirmMatch(req, res);

    expect(statusOf(res)).toBe(404);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });
});
