'use strict';

/**
 * Issue #2079 — `liquidateSPV` was check-then-act, so two concurrent calls
 * both liquidated and the distribution payout ran twice.
 *
 * Found during QA verification of #2063 (#2033), which closed the SEQUENTIAL
 * half of this: the guard compared against `'Closed'`, a literal no lifecycle
 * path produces, so a second sequential call slipped through. This is the
 * concurrent half, present identically before and after that fix.
 *
 * THE SHAPE
 *
 *     const spv = await resolveOwnedSPV(req, res, id);   // READ
 *     if (isAlreadyLiquidated(spv)) return 400;          // CHECK
 *     ...
 *     await SPVAsset.updateMany(...)                     // ACT (destructive)
 *     await SPV.findByIdAndUpdate(spv._id, {...})        // ACT (status)
 *
 * `resolveOwnedSPV` is awaited, so in any concurrent pair BOTH reads complete
 * before either write begins — the check never saw the other caller at all.
 * And the status write came AFTER the asset marking, so even a version-asserted
 * status write would have been too late to gate the destructive work.
 *
 * MEASURED before the fix, two simultaneous calls on one `wired` SPV:
 *
 *     A=200  B=200  updateManyCalls=2  statusWrites=2
 *
 * i.e. the fund's assets were re-marked and the payout recomputed twice for a
 * single liquidation event.
 *
 * THE FIX, and WHAT IT DOES NOT CLAIM
 *
 * Two changes, and the ORDERING is the substantive one:
 *
 *   1. The terminal-state check and the status write become ONE
 *      version-asserted operation (`SPV.transitionTo`, the shape #1264
 *      established and `TransferRequest.transitionTo` already uses), so the
 *      precondition is evaluated against the same row whose `__v` the write
 *      asserts — not against a snapshot taken earlier by the caller.
 *
 *   2. That transition runs BEFORE the asset marking and the payout. This is
 *      what makes it a gate rather than a record: a caller that loses the race
 *      is refused at the transition and never reaches `SPVAsset.updateMany`.
 *      Leaving the status write last would have detected the race only after
 *      the destructive work had already happened twice.
 *
 * THIS IS NOT ATOMICITY, and must not be cited as prevention. ZeroDB has no
 * compare-and-swap and no conditional PUT (#1736), and #1659 measured that
 * `guardedTransition`'s version assertion and its whole-row PUT are not atomic:
 * a writer whose entire cycle finishes inside another's in-flight window is
 * still lost, with both callers told they succeeded. `guardedTransition`'s own
 * header states this, and #1687 had to correct eleven issues that had repeated
 * a stronger promise than the code delivers.
 *
 * So: a surfaced conflict is trustworthy evidence a caller lost; the ABSENCE
 * of one is NOT proof there was no contention. What this change converts is a
 * STRUCTURAL 100% double-liquidation — both reads always preceded both writes —
 * into a mostly-detected conflict. That is the available win on this storage
 * layer, and the residual belongs to #1659/#1736 rather than here.
 *
 * ASSERTION STYLE. The concurrency cases drive two real `liquidateSPV` calls
 * against ONE shared stored row, with reads resolving before either write
 * lands, and assert on `SPVAsset.updateMany` call COUNT — the destructive
 * side effect — rather than only on status codes. A 200 returned after the
 * assets were re-marked twice is not a pass.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/SPV', () => {
  const actual = jest.requireActual('../../models/SPV');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    LEGACY_STATUS_MAP: actual.LEGACY_STATUS_MAP,
    TRANSITION_RULES: actual.TRANSITION_RULES,
    findById: jest.fn(),
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    transitionTo: jest.fn(),
  };
});

jest.mock('../../models/SPVAssetModel', () => {
  const actual = jest.requireActual('../../models/SPVAssetModel');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    validators: actual.validators,
    find: jest.fn(),
    updateMany: jest.fn(),
  };
});

jest.mock('../../models/SPVInvestment', () => ({ find: jest.fn() }));

const httpMocks = require('node-mocks-http');
const SPV = require('../../models/SPV');
const SPVAsset = require('../../models/SPVAssetModel');
const SPVInvestment = require('../../models/SPVInvestment');
const { TransitionConflictError } = require('../../models/base/guardedTransition');
const controller = require('../../controllers/SPVNested');

const COMPANY = 'COMP-2079';
const HOP = 4; // ms per simulated transport hop

const assetRow = () => ({
  _id: 'asset-2079',
  spvId: 'spv-2079',
  name: 'Portfolio stake',
  type: 'venture_capital',
  // ZeroDB returns numeric fields as strings for real rows (#1220).
  acquisitionCost: '200000',
  currentValue: '300000',
  status: 'active',
});

const investmentRow = () => ({
  _id: 'inv-2079',
  spvId: 'spv-2079',
  investorId: 'INV-2079',
  investorName: 'LP One',
  investmentAmount: '100000',
  equityPercentage: '100',
});

/**
 * One shared stored row plus a version-asserted transition, so a write by one
 * caller is visible to the other's write attempt. This models
 * `guardedTransition`'s DETECTABLE path — the version assertion catching a
 * stale writer — which is what the fix relies on. The undetectable
 * pre-PUT window of #1659 is deliberately NOT modelled: a test that pretended
 * to cover it would be claiming an atomicity the storage layer does not have.
 */
const installSharedRow = (initialStatus = 'wired') => {
  const state = {
    row: {
      _id: 'spv-2079',
      SPVID: 'SPV-2079',
      ParentCompanyID: COMPANY,
      Status: initialStatus,
      Name: 'Race SPV',
      __v: 3,
    },
  };

  SPV.findById.mockResolvedValue(null);
  SPV.findOne.mockImplementation(async () => ({ ...state.row }));

  SPV.transitionTo.mockImplementation(async (spvId, nextStatus, precondition, fields = {}) => {
    // Re-read at write time, as the real helper does.
    const fresh = { ...state.row };
    if (typeof precondition === 'function') {
      const refusal = precondition(fresh);
      if (refusal) throw new Error(refusal);
    }
    // One transport hop between the version check and the write landing.
    const expected = fresh.__v;
    await new Promise((r) => setTimeout(r, HOP));
    if (state.row.__v !== expected) {
      throw new TransitionConflictError(
        `Cannot transition to ${nextStatus}: the record was already modified by another request`,
        { attemptedStatus: nextStatus, observedStatus: fresh.Status }
      );
    }
    state.row = { ...state.row, ...fields, Status: nextStatus, __v: expected + 1 };
    return { ...state.row };
  });

  SPVAsset.find.mockResolvedValue([assetRow()]);
  SPVAsset.updateMany.mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, HOP));
    return { modifiedCount: 1 };
  });
  SPVInvestment.find.mockResolvedValue([investmentRow()]);

  return state;
};

const makeCall = () => {
  const req = httpMocks.createRequest();
  req.user = { userId: 'u-2079', role: 'founder', companyId: COMPANY };
  req.params = { id: 'SPV-2079' };
  req.body = { distributionMethod: 'proportional' };
  return [req, httpMocks.createResponse()];
};

beforeEach(() => {
  jest.resetAllMocks();
});

describe('#2079 two concurrent liquidateSPV calls must not both liquidate', () => {
  it('runs the destructive asset marking exactly once', async () => {
    const state = installSharedRow('wired');

    const [reqA, resA] = makeCall();
    const [reqB, resB] = makeCall();

    await Promise.all([
      controller.liquidateSPV(reqA, resA),
      controller.liquidateSPV(reqB, resB),
    ]);

    // THE DEFECT: this was 2. The assets were re-marked and the payout
    // recomputed twice for one liquidation event.
    expect(SPVAsset.updateMany).toHaveBeenCalledTimes(1);

    // Exactly one caller succeeds; the other is told it did not.
    const codes = [resA.statusCode, resB.statusCode].sort();
    expect(codes[0]).toBe(200);
    expect(codes[1]).toBeGreaterThanOrEqual(400);

    // And the row ends in the state liquidation produces, written once.
    expect(state.row.Status).toBe(SPV.LEGACY_STATUS_MAP.liquidated);
    expect(state.row.__v).toBe(4);
  });

  it('refuses the loser with a conflict rather than a false success', async () => {
    installSharedRow('wired');

    const [reqA, resA] = makeCall();
    const [reqB, resB] = makeCall();

    await Promise.all([
      controller.liquidateSPV(reqA, resA),
      controller.liquidateSPV(reqB, resB),
    ]);

    const loser = resA.statusCode >= 400 ? resA : resB;
    // 409 Conflict, not 500: the request is well-formed and the caller owns
    // the SPV — the stored row simply moved underneath it. A 500 would read
    // as a server fault and invite a retry that re-runs the payout.
    expect(loser.statusCode).toBe(409);
    const body = JSON.parse(loser._getData());
    expect(body.error).toBe('SPV_LIQUIDATION_CONFLICT');
  });

  it('gates on the status transition BEFORE touching assets, so a loser marks nothing', async () => {
    // The ordering is the substantive half of the fix. Simulated by having the
    // transition refuse outright: if the asset marking ran first, updateMany
    // would already have fired by the time the refusal surfaced.
    installSharedRow('wired');
    SPV.transitionTo.mockRejectedValue(
      new TransitionConflictError('the record was already modified by another request', {
        attemptedStatus: 'canceled',
        observedStatus: 'wired',
      })
    );

    const [req, res] = makeCall();
    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(409);
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
  });

  it('a single uncontended liquidation still succeeds end to end', async () => {
    // The guard must not cost the ordinary case. Pinned because a transition
    // that refuses too eagerly would disable liquidation entirely, which is a
    // worse outcome than the race.
    const state = installSharedRow('wired');

    const [req, res] = makeCall();
    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(200);
    expect(SPVAsset.updateMany).toHaveBeenCalledTimes(1);
    expect(state.row.Status).toBe(SPV.LEGACY_STATUS_MAP.liquidated);

    const body = JSON.parse(res._getData());
    expect(body.liquidationSummary.totalValue).toBe(300000);
    expect(body.liquidationSummary.distributions[0].distributionAmount).toBe(300000);
  });

  it('an already-liquidated SPV is still refused at the precondition, not by the version', async () => {
    // #2033's sequential guard must survive the restructure. This row is not
    // contended at all — it is simply already terminal — so the refusal has
    // to come from the precondition rather than from a version mismatch.
    installSharedRow(SPV.LEGACY_STATUS_MAP.liquidated);

    const [req, res] = makeCall();
    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
  });

  it('a legacy row stored as the undeclared "Closed" is still refused', async () => {
    // Rows written before #2063 carry that literal. The precondition must keep
    // refusing them, or the restructure would make them liquidatable again.
    installSharedRow('Closed');

    const [req, res] = makeCall();
    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
  });

  it('refuses before the transition when the SPV holds no assets', async () => {
    // "Nothing to liquidate" is not a conflict and must not consume the
    // transition — otherwise an empty SPV would be moved to a terminal state
    // by a request that did no work.
    installSharedRow('wired');
    SPVAsset.find.mockResolvedValue([]);

    const [req, res] = makeCall();
    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPV.transitionTo).not.toHaveBeenCalled();
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
  });

  it('passes a precondition that refuses an already-terminal row, evaluated at write time', async () => {
    // Mutation-driven. Dropping the precondition entirely (passing `() => null`)
    // originally survived every other case in this file: with a shared row, the
    // VERSION assertion alone still caught the concurrent pair, so the
    // precondition's own contribution was untested.
    //
    // It is not redundant with the version check. The version only catches
    // CONTENTION. A row that is already terminal and NOT contended — a second
    // liquidation arriving minutes later, after the first completed — has a
    // perfectly current version, so only the precondition can refuse it. And
    // the earlier fast check reads the caller's snapshot, which is exactly the
    // read this fix stopped trusting.
    //
    // Asserted by invoking the precondition the controller actually passed,
    // against a row the controller never saw.
    installSharedRow('wired');

    const [req, res] = makeCall();
    await controller.liquidateSPV(req, res);
    expect(res.statusCode).toBe(200);

    const precondition = SPV.transitionTo.mock.calls[0][2];
    expect(typeof precondition).toBe('function');

    // Refuses a row that reached the terminal state, and the declared one.
    expect(precondition({ Status: SPV.LEGACY_STATUS_MAP.liquidated })).toBeTruthy();
    // Refuses the legacy undeclared literal rows written before #2063.
    expect(precondition({ Status: 'Closed' })).toBeTruthy();
    // Allows a live SPV.
    expect(precondition({ Status: 'wired' })).toBeNull();
  });

  it('evaluates the precondition against the WRITE-TIME row, not the caller snapshot', async () => {
    // Mutation-driven. Changing the precondition to close over the caller's
    // `spv` snapshot instead of its `fresh` argument survived every other
    // case, because the shared-row harness leaves the two equal.
    //
    // This is the whole point of the fix: the stale snapshot is what the old
    // check used. So the row handed to the precondition at write time is made
    // DIFFERENT from the one the caller read — terminal at write time, live at
    // read time — which is precisely the race's outcome for the losing caller.
    const state = installSharedRow('wired');

    // The caller reads 'wired'; by the time the transition runs, another
    // request has already liquidated it.
    SPV.transitionTo.mockImplementation(async (spvId, nextStatus, precondition) => {
      const writeTimeRow = { ...state.row, Status: SPV.LEGACY_STATUS_MAP.liquidated };
      const refusal = typeof precondition === 'function' ? precondition(writeTimeRow) : null;
      if (refusal) throw new Error(refusal);
      // Reaching here means the precondition read the STALE snapshot.
      return { ...writeTimeRow, Status: nextStatus };
    });

    const [req, res] = makeCall();
    await controller.liquidateSPV(req, res);

    // Refused, and — critically — nothing destructive ran.
    expect(res.statusCode).toBe(400);
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
  });

  it('ANTI-VACUITY: the harness really does model two reads completing before either write', async () => {
    // If the fixture serialised the two calls, every case above would pass
    // against the bug. Asserted by checking that both callers' reads landed
    // before the first transition attempt resolved.
    installSharedRow('wired');

    const events = [];
    const baseFindOne = SPV.findOne.getMockImplementation();
    SPV.findOne.mockImplementation(async (...args) => {
      events.push('read');
      return baseFindOne(...args);
    });
    const baseTransition = SPV.transitionTo.getMockImplementation();
    SPV.transitionTo.mockImplementation(async (...args) => {
      events.push('write-start');
      try {
        const r = await baseTransition(...args);
        events.push('write-ok');
        return r;
      } catch (e) {
        events.push('write-conflict');
        throw e;
      }
    });

    const [reqA, resA] = makeCall();
    const [reqB, resB] = makeCall();
    await Promise.all([
      controller.liquidateSPV(reqA, resA),
      controller.liquidateSPV(reqB, resB),
    ]);

    const firstWriteOutcome = events.findIndex((e) => e === 'write-ok' || e === 'write-conflict');
    const readsBeforeAnyWriteCompleted = events
      .slice(0, firstWriteOutcome)
      .filter((e) => e === 'read').length;

    // Both callers read before either write resolved — the condition that made
    // the original check useless.
    expect(readsBeforeAnyWriteCompleted).toBeGreaterThanOrEqual(2);
    expect(events).toContain('write-conflict');
  });
});
