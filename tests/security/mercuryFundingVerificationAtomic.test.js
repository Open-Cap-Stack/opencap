/**
 * Issue #1350 — mercuryController.verifyFunding marked a SAFE `funded` and
 * recorded HOW that funding was verified in two separate writes.
 *
 *     await SAFE.transitionTo(safeId, 'funded', ...);        // WRITE #1 status
 *     await SAFE.updateOne({ safeId }, { $set: { fundingVerification } }); // #2 evidence
 *
 * Anything landing between them — a crash, a restart, a transient ZeroDB error
 * on the second call, a concurrent SAFE mutation — leaves the SAFE marked
 * `funded` with no record of why: no mercuryTransactionId, no verifiedAmount,
 * no wireDate.
 *
 * Two things make that worse than a cosmetic gap:
 *
 *  1. The catch block swallowed the failure and the handler still answered
 *     200 / verified: true WITH a `fundingVerification` payload in the body
 *     that was never persisted. The caller is told the funding is verified and
 *     shown the evidence; the stored row agrees with neither.
 *
 *  2. `funded` is the precondition for conversion — `validTransitions` permits
 *     `converted` only from `funded`. So a SAFE could become eligible to
 *     convert into equity while carrying no auditable evidence of the wire that
 *     funded it, on the one endpoint where that evidence is the entire point
 *     (auto-verification against a real Mercury transaction, not a human
 *     attesting).
 *
 * This is not a lost-update race — no second concurrent writer is required. It
 * is a durability/atomicity gap on a financial audit trail.
 *
 * `SAFE.transitionTo` takes a 6th `extraFields` argument (added by #1264's
 * guardedTransition work) precisely so a caller can fold its payload into the
 * SAME row write as the status flip, which closes the window rather than
 * narrowing it and inherits the version assertion.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SAFE', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  updateOne: jest.fn(),
  transitionTo: jest.fn(),
  canTransitionTo: jest.fn()
}));

jest.mock('../../services/mercuryService', () => ({
  isConfigured: jest.fn().mockReturnValue(true),
  // The handler calls searchTransactions, not listTransactions — mocking the
  // wrong name made the handler bail before any write, which silently turned
  // three assertions into vacuous passes. Named correctly here.
  searchTransactions: jest.fn(),
  getAccounts: jest.fn()
}));

const SAFE = require('../../models/SAFE');
const mercuryService = require('../../services/mercuryService');
const mercuryController = require('../../controllers/mercuryController');

const COMPANY = 'COMP-1350';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    status: jest.fn(function (c) { this.statusCode = c; return this; }),
    json: jest.fn(function (p) { this.body = p; return this; })
  };
  return res;
};

// safeId, amount and tolerance come from the BODY (POST /verify-funding).
const makeReq = (overrides = {}) => ({
  params: {},
  query: {},
  body: { safeId: 'safe_1350', amount: 250000, tolerance: 1 },
  user: { _id: 'user-1350', userId: 'user-1350', role: 'admin', companyId: COMPANY },
  ...overrides
});

const fundedSafe = (overrides = {}) => ({
  safeId: 'safe_1350',
  row_id: 'row-1350',
  companyId: COMPANY,
  status: 'fully_signed',
  investmentAmount: 250000,
  investorName: 'Right Side Capital Management',
  ...overrides
});

/** A Mercury transaction that matches the SAFE's amount. */
const matchingTxn = () => ({
  id: 'mercury_txn_1350',
  amount: 250000,
  createdAt: '2026-11-20T10:00:00.000Z',
  counterpartyName: 'Right Side Capital Management'
});

describe('Issue #1350: funding status and its evidence must be one write', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SAFE.findOne.mockResolvedValue(fundedSafe());
    SAFE.canTransitionTo.mockReturnValue(true);
    SAFE.transitionTo.mockResolvedValue(fundedSafe({ status: 'funded' }));
    SAFE.updateOne.mockResolvedValue({ modifiedCount: 1, matchedCount: 1 });
    mercuryService.searchTransactions.mockResolvedValue([matchingTxn()]);
  });

  it('folds fundingVerification into the SAME write as the status flip', async () => {
    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    expect(SAFE.transitionTo).toHaveBeenCalledTimes(1);

    // The 6th argument is extraFields — the evidence must ride along with the
    // status, not follow in a second write.
    const call = SAFE.transitionTo.mock.calls[0];
    expect(call[1]).toBe('funded');
    const extraFields = call[5];
    expect(extraFields).toBeDefined();
    expect(extraFields.fundingVerification).toMatchObject({
      method: 'mercury_auto',
      mercuryTransactionId: 'mercury_txn_1350',
      verifiedAmount: 250000
    });
  });

  it('performs no second write for the evidence', async () => {
    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    // The whole point: there must be no separate updateOne carrying
    // fundingVerification, because that is the torn window.
    const evidenceWrites = SAFE.updateOne.mock.calls.filter(([, update]) => {
      const set = update?.$set || update || {};
      return 'fundingVerification' in set;
    });
    expect(evidenceWrites).toHaveLength(0);
  });

  it('does not report verified:true when the write failed', async () => {
    // The second half of the bug: the catch block swallowed the failure and the
    // handler still answered 200 / verified: true with evidence in the body
    // that was never persisted.
    SAFE.transitionTo.mockRejectedValue(new Error('ZeroDB unavailable'));

    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    const payload = res.body?.data || res.body || {};

    // Either the handler reports failure, or it must at minimum not echo
    // evidence it failed to store. A caller must never be shown a
    // fundingVerification that is not in the row.
    const claimsVerified = payload.verified === true;
    const echoesEvidence = Boolean(payload.fundingVerification);
    expect(claimsVerified && echoesEvidence).toBe(false);
  });

  it('surfaces a persistence failure rather than silently succeeding', async () => {
    SAFE.transitionTo.mockRejectedValue(new Error('ZeroDB unavailable'));

    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    const payload = res.body?.data || res.body || {};
    // statusUpdated must not claim the write landed.
    expect(payload.statusUpdated).not.toBe(true);
  });

  it('still answers verified:false when no wire matches, without writing', async () => {
    mercuryService.searchTransactions.mockResolvedValue([]);

    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    expect(res.body.data.verified).toBe(false);
    expect(SAFE.transitionTo).not.toHaveBeenCalled();
    expect(SAFE.updateOne).not.toHaveBeenCalled();
  });

  it('does not transition a SAFE whose status forbids it', async () => {
    // A SAFE already converted or cancelled must not be flipped to funded.
    SAFE.canTransitionTo.mockReturnValue(false);

    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    expect(SAFE.transitionTo).not.toHaveBeenCalled();
    const evidenceWrites = SAFE.updateOne.mock.calls.filter(([, u]) => {
      const set = u?.$set || u || {};
      return 'fundingVerification' in set;
    });
    expect(evidenceWrites).toHaveLength(0);
  });

  it('reports the match on the happy path', async () => {
    // Regression guard: the atomicity fix must not change what a successful
    // verification tells the caller.
    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    const payload = res.body.data;
    expect(payload.verified).toBe(true);
    expect(payload.statusUpdated).toBe(true);
    expect(payload.safeId).toBe('safe_1350');
    expect(payload.fundingVerification.mercuryTransactionId).toBe('mercury_txn_1350');
  });

  it('passes the acting user and a reason through to the transition', async () => {
    const res = makeRes();
    await mercuryController.verifyFunding(makeReq(), res);

    const [, newStatus, userId, reason] = SAFE.transitionTo.mock.calls[0];
    expect(newStatus).toBe('funded');
    expect(userId).toBe('user-1350');
    expect(String(reason)).toMatch(/Mercury/i);
  });
});
