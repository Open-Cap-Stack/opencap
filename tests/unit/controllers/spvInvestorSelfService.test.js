/**
 * Investor-facing SPV self-service endpoints
 *
 * Issue #885 — GET /api/v1/spv/:id/investors/me
 *   Read-side counterpart to the PATCH that already shipped. Returns ONLY the
 *   calling investor's own LP record (status/committedAmount/wiredAmount and
 *   the lifecycle timestamps), never any other LP's.
 *
 * Issue #748 — GET /api/v1/spv/:id/public and
 *              POST /api/v1/spv/:id/investors/me/commit
 *   Investor-scoped SPV detail with admin-only fields withheld, and a
 *   commitment submission that records amount + acceptance of LP terms.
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
  findBySPV: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: {
    isValidStatus: (s) => ['invited', 'applied', 'committed', 'wired', 'declined'].includes(s),
    isValidEmail: (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || ''),
  },
  generateInviteToken: jest.fn(() => 'tok'),
}));

jest.mock('../../../models/SPVTimeline', () => ({ create: jest.fn() }));
jest.mock('../../../services/emailService', () => ({
  sendSPVInvite: jest.fn().mockResolvedValue(undefined),
  sendSPVCommitmentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendSPVWireInstructions: jest.fn().mockResolvedValue(undefined),
  sendSPVWireReceived: jest.fn().mockResolvedValue(undefined),
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
}));

const SPV = require('../../../models/SPV');
const SPVInvestor = require('../../../models/SPVInvestor');
const controller = require('../../../controllers/SPVInvestor');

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

const RAISING_SPV = {
  row_id: 'row_abc',
  SPVID: 'spv_1',
  Name: 'Alpha SPV',
  Purpose: 'Invest in Acme',
  Status: 'raising',
  ParentCompanyID: 'comp_1',
  memo: 'Deal memo text',
  valuationCap: 10000000,
  allocation: 2000000,
  lpMinimumInvestment: 25000,
  instrument: 'safe',
  // Admin-only fields that must never reach an investor
  carryPercentage: 20,
  carryRecipientEntity: 'GP LLC',
  dealPartners: [{ userId: 'u1', carryPercentage: 10 }],
  platformCarryPercentage: 5,
  gpCommitmentAmount: 50000,
  totalRaised: 400000,
  statusHistory: [{ status: 'draft', changedBy: 'admin_1' }],
};

const MY_LP = {
  row_id: 'lp_mine',
  spvId: 'spv_1',
  email: 'lp@example.com',
  userId: 'inv_1',
  name: 'LP One',
  status: 'invited',
  committedAmount: 0,
  wiredAmount: 0,
  invitedAt: '2026-01-01T00:00:00.000Z',
  inviteToken: 'secret-token-never-leak',
  notes: 'internal admin note',
  tags: ['warm'],
};

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findBySPVID.mockResolvedValue(RAISING_SPV);
  SPV.findById.mockResolvedValue(RAISING_SPV);
});

// ─── Issue #885: GET /spv/:id/investors/me ───────────────────────────────────

describe('getMyInvestorRecord (#885)', () => {
  it('returns the caller own LP record with the commitment amounts', async () => {
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: MY_LP });

    await controller.getMyInvestorRecord(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.status).toBe('invited');
    expect(body.committedAmount).toBe(0);
    expect(body.wiredAmount).toBe(0);
    expect(body.invitedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(body.spvId).toBe('spv_1');
  });

  it('never leaks the invite token', async () => {
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: MY_LP });
    await controller.getMyInvestorRecord(req, res);
    expect(res.json.mock.calls[0][0].inviteToken).toBeUndefined();
  });

  it('falls back to a userId lookup when no middleware record is attached', async () => {
    SPVInvestor.findOne.mockResolvedValue(MY_LP);
    const { req, res } = mockReqRes({ params: { id: 'spv_1' } });

    await controller.getMyInvestorRecord(req, res);

    expect(SPVInvestor.findOne).toHaveBeenCalledWith({ spvId: 'spv_1', userId: 'inv_1' });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('falls back to an email lookup when the userId lookup misses', async () => {
    SPVInvestor.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(MY_LP);
    const { req, res } = mockReqRes({ params: { id: 'spv_1' } });

    await controller.getMyInvestorRecord(req, res);

    expect(SPVInvestor.findOne).toHaveBeenLastCalledWith({ spvId: 'spv_1', email: 'lp@example.com' });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('404s when the caller has no LP record in this SPV', async () => {
    SPVInvestor.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes({ params: { id: 'spv_1' } });

    await controller.getMyInvestorRecord(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('400s on a missing SPV id', async () => {
    const { req, res } = mockReqRes({ params: { id: '   ' } });
    await controller.getMyInvestorRecord(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('refuses a staff caller at another company', async () => {
    // Staff skip requireLPMembership, so the handler itself must check
    // tenancy. Without it a founder at company A whose email matched one of
    // company B's invited LPs would read B's row. Caught by
    // tests/security/companyScopingRouteGuard before this shipped.
    SPVInvestor.findOne.mockResolvedValue(MY_LP);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      user: { userId: 'f_1', role: 'founder', email: 'lp@example.com', companyId: 'other_co' },
    });

    await controller.getMyInvestorRecord(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('allows a staff caller at the owning company', async () => {
    SPVInvestor.findOne.mockResolvedValue(MY_LP);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      user: { userId: 'f_1', role: 'founder', email: 'lp@example.com', companyId: 'comp_1' },
    });

    await controller.getMyInvestorRecord(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('resolves a staff caller own record rather than an arbitrary LP', async () => {
    // requireLPMembership passes staff straight through without an lpRecord,
    // so the handler must resolve by the caller's own identity, not by index.
    SPVInvestor.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      user: { userId: 'admin_1', role: 'admin', email: 'admin@comp.com', companyId: 'comp_1' },
    });

    await controller.getMyInvestorRecord(req, res);

    expect(SPVInvestor.findBySPV).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

// ─── Issue #748: GET /spv/:id/public ─────────────────────────────────────────

describe('getInvestorSPVDetail (#748)', () => {
  it('returns the investor-facing terms, memo and allocation', async () => {
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: MY_LP });

    await controller.getInvestorSPVDetail(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.spv.name).toBe('Alpha SPV');
    expect(body.spv.memo).toBe('Deal memo text');
    expect(body.spv.valuationCap).toBe(10000000);
    expect(body.spv.allocation).toBe(2000000);
    expect(body.spv.minimumCommitment).toBe(25000);
    expect(body.spv.instrument).toBe('safe');
  });

  it('withholds every admin-only field', async () => {
    const { req, res } = mockReqRes({ params: { id: 'spv_1' }, lpRecord: MY_LP });

    await controller.getInvestorSPVDetail(req, res);

    const { spv } = res.json.mock.calls[0][0];
    for (const forbidden of [
      'carryPercentage',
      'carryRecipientEntity',
      'dealPartners',
      'platformCarryPercentage',
      'gpCommitmentAmount',
      'statusHistory',
      'totalRaised',
      'founderEmails',
      'notes',
    ]) {
      expect(spv[forbidden]).toBeUndefined();
    }
  });

  it('includes the caller own commitment alongside the SPV terms', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      lpRecord: { ...MY_LP, status: 'committed', committedAmount: 50000 },
    });

    await controller.getInvestorSPVDetail(req, res);

    const body = res.json.mock.calls[0][0];
    expect(body.myCommitment.status).toBe('committed');
    expect(body.myCommitment.committedAmount).toBe(50000);
    expect(body.myCommitment.inviteToken).toBeUndefined();
  });

  it('omits myCommitment for a staff caller who is not an LP', async () => {
    SPVInvestor.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      user: { userId: 'admin_1', role: 'admin', email: 'admin@comp.com', companyId: 'comp_1' },
    });

    await controller.getInvestorSPVDetail(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].myCommitment).toBeNull();
  });

  it('404s when the SPV does not exist', async () => {
    SPV.findBySPVID.mockResolvedValue(null);
    SPV.findById.mockResolvedValue(null);
    const { req, res } = mockReqRes({ params: { id: 'nope' }, lpRecord: MY_LP });

    await controller.getInvestorSPVDetail(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

// ─── Issue #748: POST /spv/:id/investors/me/commit ───────────────────────────

describe('submitCommitment (#748)', () => {
  it('records the amount, sets status committed and stamps committedAt', async () => {
    SPVInvestor.findOneAndUpdate.mockImplementation(async (_f, update) => ({
      ...MY_LP,
      ...update.$set,
    }));
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 50000, acceptLPTerms: true },
      lpRecord: MY_LP,
    });

    await controller.submitCommitment(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const update = SPVInvestor.findOneAndUpdate.mock.calls[0][1].$set;
    expect(update.committedAmount).toBe(50000);
    expect(update.status).toBe('committed');
    expect(update.committedAt).toBeDefined();
    expect(update.lpTermsAcceptedAt).toBeDefined();
  });

  it('pins the update to the caller own record id and this SPV', async () => {
    SPVInvestor.findOneAndUpdate.mockResolvedValue({ ...MY_LP, status: 'committed' });
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 50000, acceptLPTerms: true },
      lpRecord: MY_LP,
    });

    await controller.submitCommitment(req, res);

    expect(SPVInvestor.findOneAndUpdate.mock.calls[0][0]).toEqual({
      _id: 'lp_mine',
      spvId: 'spv_1',
    });
  });

  it('rejects a commitment below the SPV minimum', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 1000, acceptLPTerms: true },
      lpRecord: MY_LP,
    });

    await controller.submitCommitment(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toMatch(/minimum/i);
    expect(SPVInvestor.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('requires acceptance of the LP terms', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 50000 },
      lpRecord: MY_LP,
    });

    await controller.submitCommitment(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toMatch(/terms/i);
  });

  it('rejects a non-numeric or negative amount', async () => {
    for (const bad of ['abc', -1, null]) {
      const { req, res } = mockReqRes({
        params: { id: 'spv_1' },
        body: { committedAmount: bad, acceptLPTerms: true },
        lpRecord: MY_LP,
      });
      await controller.submitCommitment(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });

  it('refuses a commitment once the SPV is no longer raising', async () => {
    SPV.findBySPVID.mockResolvedValue({ ...RAISING_SPV, Status: 'wired' });
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 50000, acceptLPTerms: true },
      lpRecord: MY_LP,
    });

    await controller.submitCommitment(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(SPVInvestor.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses to overwrite a commitment already wired', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 99000, acceptLPTerms: true },
      lpRecord: { ...MY_LP, status: 'wired', wiredAmount: 50000 },
    });

    await controller.submitCommitment(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(SPVInvestor.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('404s when the caller has no LP record for this SPV', async () => {
    SPVInvestor.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 50000, acceptLPTerms: true },
    });

    await controller.submitCommitment(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('never returns the invite token in the commitment response', async () => {
    SPVInvestor.findOneAndUpdate.mockResolvedValue({ ...MY_LP, status: 'committed' });
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { committedAmount: 50000, acceptLPTerms: true },
      lpRecord: MY_LP,
    });

    await controller.submitCommitment(req, res);

    expect(res.json.mock.calls[0][0].investor.inviteToken).toBeUndefined();
  });
});

// ─── Issue #752: invite delivery, and the token leak that fixing it exposed ──

describe('inviteInvestors delivery (#752)', () => {
  const emailService = require('../../../services/emailService');

  const ADMIN = { userId: 'a_1', id: 'a_1', role: 'admin', companyId: 'comp_1', email: 'a@comp.com' };

  beforeEach(() => {
    SPVInvestor.findBySPV.mockResolvedValue([]);
    SPVInvestor.create = jest.fn(async (d) => ({
      ...d, row_id: `lp_${d.email}`, inviteToken: `tok-${d.email}`,
    }));
  });

  it('emails each newly invited LP a link carrying their own token', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { emails: ['a@x.com', 'b@x.com'], message: 'Join us' },
      user: ADMIN,
    });

    await controller.inviteInvestors(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(emailService.sendSPVInvite).toHaveBeenCalledTimes(2);
    const tokens = emailService.sendSPVInvite.mock.calls.map((c) => c[0].inviteToken);
    expect(tokens).toEqual(['tok-a@x.com', 'tok-b@x.com']);
    expect(res.json.mock.calls[0][0].emailed).toBe(2);
  });

  it('never returns an invite token in the response body', async () => {
    // The token is the credential for the UNAUTHENTICATED GET /spv/join/:token
    // route, so one leaked row is one stranger able to join as that LP. The
    // handler returned raw model rows before #752 added the email path.
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { emails: ['a@x.com'] },
      user: ADMIN,
    });

    await controller.inviteInvestors(req, res);

    const { created } = res.json.mock.calls[0][0];
    expect(created).toHaveLength(1);
    expect(created[0].inviteToken).toBeUndefined();
    expect(created[0].email).toBe('a@x.com');
  });

  it('still reports the records as created when delivery fails', async () => {
    emailService.sendSPVInvite.mockRejectedValueOnce(new Error('smtp down'));
    const { req, res } = mockReqRes({
      params: { id: 'spv_1' },
      body: { emails: ['a@x.com'] },
      user: ADMIN,
    });

    await controller.inviteInvestors(req, res);

    // The row is committed by this point; answering an error would misreport
    // the write and invite a retry that duplicates nothing but confuses.
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].created).toHaveLength(1);
    expect(res.json.mock.calls[0][0].emailed).toBe(0);
  });
});
