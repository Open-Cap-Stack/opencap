/**
 * Issue #1566 — SPVWire.confirmWireReceived had a lost-update race on
 * `wiredAmount`, which is a record of real money received.
 *
 *     const lpRecord = await SPVInvestor.findOne({ _id: investorId, spvId });  // READ
 *     const newTotal = Number(lpRecord.wiredAmount || 0) + amount;            // from the STALE read
 *     await SPVInvestor.findOneAndUpdate({ _id: investorId, spvId },
 *       { $set: { wiredAmount: newTotal } }, { new: true });                   // WRITE, unconditional
 *
 * The handler's own comment states the intent correctly — "Cumulative, not a
 * replacement. Wires arrive in tranches, and overwriting would silently erase
 * a previously-recorded receipt" — but nothing enforced it against a
 * concurrent writer.
 *
 * NO ADVERSARY NEEDED. This is a staff-only endpoint, and the realistic
 * trigger is two fund administrators confirming separate tranches for the same
 * LP around the same time: an LP wiring in two installments, or two staff
 * working a backlog of receipts off different bank-statement lines. Both read
 * $0, both write their own tranche, and one receipt is gone — from the
 * permanent record of who has funded what.
 *
 * WHY THIS COULD NOT HAVE BEEN FIXED AN HOUR AGO. `guardedMerge` was itself
 * failing open: `ZeroDBModel.updateOne` gated its whole version check on
 * `doc.__v !== undefined`, and guardedMerge passes `expectedVersion:
 * current.__v`, so a versionless row skipped the guard while `modifiedCount`
 * came back 1 and guardedMerge REPORTED SUCCESS. Found and fixed as #1550
 * (merged `0f827e9a`). Wrapping this handler before that would have produced
 * code that reads as race-safe and does nothing.
 *
 * `spv_investors` is a `createModel` table and `SPVInvestor.create` routes
 * through `baseModel.create`, which sets `__v: 0` — so rows created through the
 * model are genuinely protected. Rows predating the model still heal on their
 * first guarded write (#1550's documented limit), so the very first pair of
 * simultaneous confirmations on such a row can still collide. Stated rather
 * than hidden.
 *
 * THE RETRY MUST RECOMPUTE, NOT REPLAY. On a conflict the merge has to re-read
 * and add the tranche to the WINNER's total. Replaying a precomputed
 * `newTotal` would overwrite the winner — the same bug with extra steps, which
 * is exactly what `guardedMerge`'s fresh-read-per-attempt contract provides.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPV', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findBySPVID: jest.fn(),
  normalizeStatus: jest.fn((s) => s || 'draft'),
  normalizeSpvType: jest.fn((t) => t || 'fund_lead'),
}));

jest.mock('../../models/SPVInvestor', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
  find: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
}));

jest.mock('../../models/SPVTimeline', () => ({ create: jest.fn().mockResolvedValue({}) }));
jest.mock('../../services/emailService', () => ({
  sendSPVWireReceived: jest.fn().mockResolvedValue(undefined),
}));

const SPV = require('../../models/SPV');
const SPVInvestor = require('../../models/SPVInvestor');
const controller = require('../../controllers/SPVWire');

const SPONSOR = 'comp_sponsor';
const SPV_ROW = {
  row_id: 'row_spv_1',
  SPVID: 'spv_1',
  Name: 'Acme SPV I',
  ParentCompanyID: SPONSOR,
};

const STAFF = { userId: 'u1', id: 'u1', role: 'founder', companyId: SPONSOR, email: 'admin@sponsor.com' };

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
}

/**
 * An in-memory LP row behind the model's findOne/updateOne, replicating
 * ZeroDBModel's version semantics so a concurrent write is actually possible.
 *
 * This is the only way to test a race: a jest.fn() returning a fixed object
 * cannot lose an update, so a mock-only test would pass against the broken
 * handler. The store is what makes the assertions real.
 */
function installStore(initial) {
  let row = { ...initial };

  SPVInvestor.findOne.mockImplementation(async () => ({ ...row }));

  SPVInvestor.updateOne.mockImplementation(async (_filter, update, options = {}) => {
    const set = update.$set || update;
    const callerWantsGuard = !options.skipVersionCheck
      && (options.requireVersionGuard === true || options.expectedVersion !== undefined);
    const rowHasVersion = row.__v !== undefined;

    if (!options.skipVersionCheck && (rowHasVersion || (callerWantsGuard && !rowHasVersion))) {
      const expected = rowHasVersion ? row.__v : 0;
      if (rowHasVersion
        && options.expectedVersion !== undefined
        && options.expectedVersion !== expected) {
        const e = new Error('Version conflict: document was modified by another request');
        e.code = 'VERSION_CONFLICT';
        throw e;
      }
      row = { ...row, ...set, __v: expected + 1 };
      return { modifiedCount: 1 };
    }

    row = { ...row, ...set };
    return { modifiedCount: 1 };
  });

  // The unguarded path the handler used to take.
  SPVInvestor.findOneAndUpdate.mockImplementation(async (_filter, update) => {
    row = { ...row, ...(update.$set || update) };
    return { ...row };
  });

  return { peek: () => ({ ...row }) };
}

function req(body = {}) {
  return {
    params: { id: 'spv_1', investorId: 'lp_1' },
    body: { amount: 100000, ...body },
    user: STAFF,
    query: {},
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findBySPVID.mockResolvedValue(SPV_ROW);
  SPV.findOne.mockResolvedValue(SPV_ROW);
  SPV.findById.mockResolvedValue(SPV_ROW);
});

describe('#1566 two concurrent wire confirmations must both be recorded', () => {
  it('sums both tranches rather than losing one', async () => {
    /**
     * The headline defect. Two administrators confirm $100k and $50k for the
     * same LP; the stored total must be $150k. The old code read $0 twice and
     * stored whichever wrote last.
     *
     * Started in parallel so both reads happen before either write — which is
     * what makes this a race test rather than a sequential one. A sequential
     * test passes against the broken handler.
     */
    const store = installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await Promise.all([
      controller.confirmWireReceived(req({ amount: 100000 }), mockRes()),
      controller.confirmWireReceived(req({ amount: 50000 }), mockRes()),
    ]);

    expect(store.peek().wiredAmount).toBe(150000);
  });

  it('sums three concurrent tranches', async () => {
    // Beyond a single retry: guardedMerge's budget must cover a realistic
    // backlog being worked by several staff at once.
    const store = installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await Promise.all([
      controller.confirmWireReceived(req({ amount: 10000 }), mockRes()),
      controller.confirmWireReceived(req({ amount: 20000 }), mockRes()),
      controller.confirmWireReceived(req({ amount: 30000 }), mockRes()),
    ]);

    expect(store.peek().wiredAmount).toBe(60000);
  });

  it('adds onto an existing balance rather than replacing it', async () => {
    // The cumulative property the handler's comment already claimed.
    const store = installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 200000, status: 'committed', __v: 3,
    });

    await controller.confirmWireReceived(req({ amount: 50000 }), mockRes());

    expect(store.peek().wiredAmount).toBe(250000);
  });
});

describe('#1566 the status transition stays correct under concurrency', () => {
  it('marks the LP wired only once the SUM covers the commitment', async () => {
    /**
     * The consequence that makes the race more than an accounting slip: if a
     * tranche is lost, `fullyFunded` is computed from the wrong total and an
     * LP who has fully funded stays 'committed' — or, worse, the surviving
     * write's total happens to clear the bar and the LP is marked funded on
     * less money than was received.
     */
    const store = installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 150000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await Promise.all([
      controller.confirmWireReceived(req({ amount: 100000 }), mockRes()),
      controller.confirmWireReceived(req({ amount: 50000 }), mockRes()),
    ]);

    const row = store.peek();
    expect(row.wiredAmount).toBe(150000);
    expect(row.status).toBe('wired');
  });

  it('leaves a partially funded LP committed, with the partial recorded', async () => {
    const store = installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await controller.confirmWireReceived(req({ amount: 100000 }), mockRes());

    const row = store.peek();
    expect(row.wiredAmount).toBe(100000);
    expect(row.status).toBe('committed');
  });

  it('does not mark wired on a sum that only the LOST write would have reached', async () => {
    // Inverse of the above: a lost tranche must not leave a false 'wired'.
    const store = installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 1000000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await Promise.all([
      controller.confirmWireReceived(req({ amount: 100000 }), mockRes()),
      controller.confirmWireReceived(req({ amount: 50000 }), mockRes()),
    ]);

    const row = store.peek();
    expect(row.wiredAmount).toBe(150000);
    expect(row.status).toBe('committed');   // 150k of 1M
  });
});

describe('#1566 the guard is requested, so #1550\'s fix applies', () => {
  it('passes a version guard rather than writing unconditionally', async () => {
    /**
     * Asserted on the call, not only the outcome. Without #1550's
     * `requireVersionGuard` the guard silently would not engage on a
     * versionless row — so this pins that the handler actually opts in rather
     * than relying on a version that may not be there.
     */
    installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await controller.confirmWireReceived(req({ amount: 1000 }), mockRes());

    expect(SPVInvestor.updateOne).toHaveBeenCalled();
    const options = SPVInvestor.updateOne.mock.calls[0][3]
      || SPVInvestor.updateOne.mock.calls[0][2];
    expect(options).toBeDefined();
    expect(
      options.requireVersionGuard === true || options.expectedVersion !== undefined
    ).toBe(true);
  });

  it('no longer uses the unguarded findOneAndUpdate for the tally', async () => {
    installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await controller.confirmWireReceived(req({ amount: 1000 }), mockRes());

    expect(SPVInvestor.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1566 the pre-existing guards survive', () => {
  it('still refuses a non-positive amount', async () => {
    installStore({ _id: 'lp_1', spvId: 'spv_1', wiredAmount: 0, __v: 0 });
    for (const amount of [0, -5, 'abc', undefined]) {
      const res = mockRes();
      // eslint-disable-next-line no-await-in-loop
      await controller.confirmWireReceived(req({ amount }), res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });

  it('still 404s an LP that belongs to a different SPV', async () => {
    // The #883/#1174 pinning the handler already had.
    SPVInvestor.findOne.mockResolvedValue(null);
    const res = mockRes();

    await controller.confirmWireReceived(req(), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('still 403s a caller from another company', async () => {
    installStore({ _id: 'lp_1', spvId: 'spv_1', wiredAmount: 0, __v: 0 });
    const res = mockRes();
    const r = req();
    r.user = { userId: 'u9', role: 'founder', companyId: 'comp_other' };

    await controller.confirmWireReceived(r, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still records a timeline event and emails the LP', async () => {
    const SPVTimeline = require('../../models/SPVTimeline');
    const emailService = require('../../services/emailService');
    installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 0, status: 'committed', __v: 0,
    });

    await controller.confirmWireReceived(req({ amount: 100000 }), mockRes());

    expect(SPVTimeline.create).toHaveBeenCalled();
    expect(emailService.sendSPVWireReceived).toHaveBeenCalled();
  });

  it('emails the FINAL total, not a stale one', async () => {
    // The notification is what an LP reconciles against, so a stale total
    // there is its own defect even when the stored row is right.
    const emailService = require('../../services/emailService');
    installStore({
      _id: 'lp_1', spvId: 'spv_1', email: 'lp@x.com', name: 'LP One',
      committedAmount: 500000, wiredAmount: 200000, status: 'committed', __v: 1,
    });

    await controller.confirmWireReceived(req({ amount: 50000 }), mockRes());

    const payload = emailService.sendSPVWireReceived.mock.calls[0][0];
    expect(payload.totalWired).toBe(250000);
  });
});
