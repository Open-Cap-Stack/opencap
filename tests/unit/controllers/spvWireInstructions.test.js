/**
 * SPV wire instructions and payment tracking — Issue #749
 *
 * Three endpoints:
 *   PUT  /spv/:id/wire-instructions                   (staff)   — store details
 *   GET  /spv/:id/wire-instructions                   (LP)      — read details
 *   POST /spv/:id/investors/:investorId/confirm-wire  (staff)   — record receipt
 *
 * The read side is gated on the LP having actually committed: wire details are
 * the instructions for moving real money, so an invited-but-uncommitted
 * recipient must not be able to pull them.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/SPV', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  find: jest.fn(),
  findBySPVID: jest.fn(),
  findOneAndUpdate: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  normalizeStatus: jest.fn((s) => s || 'draft'),
  normalizeSpvType: jest.fn((t) => t || 'fund_lead'),
}));

jest.mock('../../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  // Issue #1566: confirmWireReceived now writes through guardedMerge, which
  // calls model.updateOne under a version guard instead of the unguarded
  // findOneAndUpdate. Without updateOne in this mock the handler throws and
  // every case below answers 500 — the mock was incomplete for the new
  // contract rather than asserting stale behaviour.
  updateOne: jest.fn(),
  findBySPV: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: {
    isValidStatus: (s) => ['invited', 'applied', 'committed', 'wired', 'declined'].includes(s),
    isValidEmail: (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || ''),
  },
}));

jest.mock('../../../models/SPVTimeline', () => ({ create: jest.fn() }));
jest.mock('../../../services/emailService', () => ({
  sendSPVWireInstructions: jest.fn().mockResolvedValue(undefined),
  sendSPVCommitmentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendSPVWireReceived: jest.fn().mockResolvedValue(undefined),
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
  sendSPVInvite: jest.fn().mockResolvedValue(undefined),
}));

const SPV = require('../../../models/SPV');
const SPVInvestor = require('../../../models/SPVInvestor');
const controller = require('../../../controllers/SPVWire');

function mockReqRes(overrides = {}) {
  const req = {
    params: {},
    body: {},
    query: {},
    user: { userId: 'inv_1', id: 'inv_1', role: 'investor', email: 'lp@example.com' },
    ...overrides,
  };
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return { req, res };
}

const WIRE = {
  bankName: 'First Republic',
  bankAddress: '111 Pine St, San Francisco CA',
  beneficiaryName: 'Alpha SPV LLC',
  routingNumber: '121000248',
  accountNumber: '1234567890',
  swiftCode: 'FRBBUS6S',
  reference: 'ALPHA-SPV',
  notes: 'Wire only — no ACH',
};

const SPV_ROW = {
  row_id: 'row_abc',
  SPVID: 'spv_1',
  Name: 'Alpha SPV',
  Status: 'raising',
  ParentCompanyID: 'comp_1',
  wireInstructions: WIRE,
};

const COMMITTED_LP = {
  row_id: 'lp_mine',
  spvId: 'spv_1',
  email: 'lp@example.com',
  userId: 'inv_1',
  name: 'LP One',
  status: 'committed',
  committedAmount: 50000,
  wiredAmount: 0,
};

const ADMIN = { userId: 'a_1', id: 'a_1', role: 'admin', companyId: 'comp_1', email: 'a@comp.com' };

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findBySPVID.mockResolvedValue(SPV_ROW);
  SPV.findById.mockResolvedValue(SPV_ROW);
});

// ─── PUT /spv/:id/wire-instructions ──────────────────────────────────────────

describe('setWireInstructions', () => {
  it('stores the whitelisted wire fields on the SPV', async () => {
    SPV.findOneAndUpdate.mockResolvedValue({ ...SPV_ROW, wireInstructions: WIRE });
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, body: { ...WIRE }, user: ADMIN });

    await controller.setWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const written = SPV.findOneAndUpdate.mock.calls[0][1].$set.wireInstructions;
    expect(written.bankName).toBe('First Republic');
    expect(written.routingNumber).toBe('121000248');
    expect(written.accountNumber).toBe('1234567890');
  });

  it('ignores fields outside the wire whitelist', async () => {
    SPV.findOneAndUpdate.mockResolvedValue(SPV_ROW);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { ...WIRE, Status: 'wired', ParentCompanyID: 'attacker_co', carryPercentage: 99 },
      user: ADMIN,
    });

    await controller.setWireInstructions(req, res);

    const update = SPV.findOneAndUpdate.mock.calls[0][1].$set;
    expect(Object.keys(update)).toEqual(['wireInstructions', 'updatedAt']);
    expect(update.wireInstructions.Status).toBeUndefined();
    expect(update.wireInstructions.ParentCompanyID).toBeUndefined();
  });

  it('requires the fields an LP actually needs to send a wire', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { bankName: 'First Republic' },
      user: ADMIN,
    });

    await controller.setWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a staff caller at another company', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { ...WIRE },
      user: { ...ADMIN, role: 'founder', companyId: 'other_co' },
    });

    await controller.setWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('404s on an unknown SPV', async () => {
    SPV.findBySPVID.mockResolvedValue(null);
    SPV.findById.mockResolvedValue(null);
    const { req, res } = mockReqRes({ params: { id: 'nope' }, body: { ...WIRE }, user: ADMIN });

    await controller.setWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

// ─── GET /spv/:id/wire-instructions ──────────────────────────────────────────

describe('getWireInstructions', () => {
  it('returns the instructions to a committed LP', async () => {
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: COMMITTED_LP });

    await controller.getWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.wireInstructions.bankName).toBe('First Republic');
    expect(body.wireInstructions.accountNumber).toBe('1234567890');
    expect(body.amountDue).toBe(50000);
  });

  it('includes a per-LP payment reference so an incoming wire is attributable', async () => {
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: COMMITTED_LP });

    await controller.getWireInstructions(req, res);

    const { wireInstructions } = res.json.mock.calls[0][0];
    // The SPV's own reference, then a token derived from THIS LP's row id, so
    // two LPs wiring the same round number are distinguishable on the bank
    // statement. Non-alphanumerics are stripped from the id so the reference
    // survives a bank's memo field.
    expect(wireInstructions.paymentReference).toBe('ALPHA-SPV-LPMINE');
  });

  it('gives two LPs on the same SPV different payment references', async () => {
    const refFor = async (lp) => {
      const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: lp });
      await controller.getWireInstructions(req, res);
      return res.json.mock.calls[0][0].wireInstructions.paymentReference;
    };

    const a = await refFor(COMMITTED_LP);
    const b = await refFor({ ...COMMITTED_LP, row_id: 'lp_other' });

    expect(a).not.toBe(b);
  });

  it('refuses an LP who has not committed yet', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      lpRecord: { ...COMMITTED_LP, status: 'invited', committedAmount: 0 },
    });

    await controller.getWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].message).toMatch(/commit/i);
  });

  it('refuses an LP who declined', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      lpRecord: { ...COMMITTED_LP, status: 'declined' },
    });

    await controller.getWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still serves an LP already marked wired, so they can see the record', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      lpRecord: { ...COMMITTED_LP, status: 'wired', wiredAmount: 50000 },
    });

    await controller.getWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].amountDue).toBe(0);
  });

  it('reports remaining amount due when a partial wire landed', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      lpRecord: { ...COMMITTED_LP, committedAmount: 50000, wiredAmount: 20000 },
    });

    await controller.getWireInstructions(req, res);

    expect(res.json.mock.calls[0][0].amountDue).toBe(30000);
  });

  it('404s with a clear message when the SPV has no wire instructions on file', async () => {
    SPV.findBySPVID.mockResolvedValue({ ...SPV_ROW, wireInstructions: undefined });
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: COMMITTED_LP });

    await controller.getWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json.mock.calls[0][0].message).toMatch(/not yet/i);
  });

  it('refuses a staff caller at another company', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      user: { ...ADMIN, role: 'founder', companyId: 'other_co' },
    });

    await controller.getWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('serves staff at the owning company without needing an LP record', async () => {
    SPVInvestor.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, user: ADMIN });

    await controller.getWireInstructions(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].amountDue).toBeNull();
  });
});

// ─── POST /spv/:id/investors/:investorId/confirm-wire ────────────────────────

/**
 * Issue #1566: confirmWireReceived now writes through `guardedMerge`, which
 * calls `model.updateOne` under a version guard and then re-reads via
 * `findOne` — replacing the unguarded `findOneAndUpdate` these cases were
 * written against. The ASSERTIONS are unchanged in intent; only the method
 * they inspect moved, so each case below reads the merged payload off
 * `updateOne` instead.
 *
 * `__v` is present on the fixture because guardedMerge's protection depends on
 * it — a versionless row would exercise #1550's heal-on-first-write path
 * rather than the guarded one this suite is about.
 */
function stubGuardedStore(initial) {
  let row = { ...initial, __v: initial.__v ?? 0 };
  SPVInvestor.findOne.mockImplementation(async () => ({ ...row }));
  SPVInvestor.updateOne.mockImplementation(async (_filter, update) => {
    row = { ...row, ...(update.$set || update), __v: row.__v + 1 };
    return { modifiedCount: 1 };
  });
  return { peek: () => ({ ...row }) };
}

/** The payload guardedMerge handed to updateOne. */
function mergedPayload() {
  expect(SPVInvestor.updateOne).toHaveBeenCalled();
  return SPVInvestor.updateOne.mock.calls[0][1].$set;
}

describe('confirmWireReceived', () => {
  it('records the received amount and moves the LP to wired', async () => {
    stubGuardedStore(COMMITTED_LP);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', investorId: 'lp_mine' },
      body: { amount: 50000 },
      user: ADMIN,
    });

    await controller.confirmWireReceived(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const update = mergedPayload();
    expect(update.wiredAmount).toBe(50000);
    expect(update.status).toBe('wired');
    expect(update.wiredAt).toBeDefined();
  });

  it('pins the update to this SPV so an LP id from elsewhere cannot be touched', async () => {
    stubGuardedStore(COMMITTED_LP);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', investorId: 'lp_mine' },
      body: { amount: 50000 },
      user: ADMIN,
    });

    await controller.confirmWireReceived(req, res);

    // The #883/#1174 pinning: still both ids, now on the guarded write.
    expect(SPVInvestor.updateOne.mock.calls[0][0]).toEqual({
      _id: 'lp_mine',
      spvId: 'spv_1',
    });
  });

  it('adds to any amount already wired rather than replacing it', async () => {
    stubGuardedStore({ ...COMMITTED_LP, wiredAmount: 20000 });
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', investorId: 'lp_mine' },
      body: { amount: 30000 },
      user: ADMIN,
    });

    await controller.confirmWireReceived(req, res);

    expect(mergedPayload().wiredAmount).toBe(50000);
  });

  it('does not promote the LP to wired when only part of the commitment arrived', async () => {
    stubGuardedStore(COMMITTED_LP);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', investorId: 'lp_mine' },
      body: { amount: 20000 },
      user: ADMIN,
    });

    await controller.confirmWireReceived(req, res);

    const update = mergedPayload();
    expect(update.wiredAmount).toBe(20000);
    // status is left untouched rather than rewritten to its current value —
    // a partial receipt is not a lifecycle transition, and writing the field
    // would stamp over an LP an admin had put in some other state.
    expect(update.status).toBeUndefined();
    expect(update.wiredAt).toBeUndefined();
    expect(res.json.mock.calls[0][0].amountOutstanding).toBe(30000);
  });

  it('reports a fully funded commitment as having nothing outstanding', async () => {
    stubGuardedStore(COMMITTED_LP);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', investorId: 'lp_mine' },
      body: { amount: 50000 },
      user: ADMIN,
    });

    await controller.confirmWireReceived(req, res);

    expect(res.json.mock.calls[0][0].amountOutstanding).toBe(0);
  });

  it('rejects a non-positive amount', async () => {
    for (const bad of [0, -5, 'abc', undefined]) {
      const { req, res } = mockReqRes({
        params: { id: 'spv_1', investorId: 'lp_mine' },
        body: { amount: bad },
        user: ADMIN,
      });
      await controller.confirmWireReceived(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    // Issue #1566: the guarded write is updateOne now.
    expect(SPVInvestor.updateOne).not.toHaveBeenCalled();
    expect(SPVInvestor.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a staff caller at another company', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', investorId: 'lp_mine' },
      body: { amount: 50000 },
      user: { ...ADMIN, role: 'founder', companyId: 'other_co' },
    });

    await controller.confirmWireReceived(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SPVInvestor.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('404s when the LP record is not on this SPV', async () => {
    SPVInvestor.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1', investorId: 'lp_elsewhere' },
      body: { amount: 50000 },
      user: ADMIN,
    });

    await controller.confirmWireReceived(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});
