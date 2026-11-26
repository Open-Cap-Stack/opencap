/**
 * Cross-tenant access on controllers/SPV.js's by-ID endpoints — #911 / #919
 *
 * Both issues describe the same gap from two angles; #919 is the superset (it
 * also names getSPVsByParentCompany). routes/v1/spvRoutes.js gates every one of
 * these with hasRole([...]) and nothing else. hasRole checks the role NAME
 * globally — it never asks which company owns the target SPV — so a founder,
 * manager or service_provider at company A clears it and reaches company B's
 * SPV by id.
 *
 * requireLPMembership (middleware/spvAccessMiddleware.js) is the only
 * ownership-aware middleware in this area and it is attached to GET /:id alone,
 * where it explicitly returns next() for every non-investor role with the
 * comment "they are governed by hasRole() upstream." That comment is the bug:
 * hasRole is a role gate, not a tenancy gate, so for the five roles in those
 * arrays there is no tenant check anywhere on the path.
 *
 * The write and delete sides matter more than the read. #919's own framing:
 * "unlike GET it also covers writes and deletes" — an attacker can force
 * another company's SPV to `canceled` or `wired`, rewrite its terms, or delete
 * the record of a real financial entity outright.
 *
 * Asserted at the STORE level as well as the response level: a handler that
 * returns 403 after already having issued findOneAndDelete has still deleted
 * the row, so "did the response refuse" and "did the write reach the store" are
 * separate questions and both are checked.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  findByIdAndDelete: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  VALID_SPV_TYPES: ['fund_lead', 'founder_self_raise', 'syndicate_lead'],
  REQUIRED_STEPS_FOR_REVIEW: [],
  normalizeStatus: jest.fn((s) => s),
  normalizeSpvType: jest.fn((t) => t || 'fund_lead'),
  validateTransition: jest.fn(() => ({ valid: true })),
}));

jest.mock('../../models/SPVInvestor', () => ({ find: jest.fn(() => []), findOne: jest.fn() }));
jest.mock('../../services/emailService', () => ({
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
}));

const SPV = require('../../models/SPV');
const controller = require('../../controllers/SPV');

// The SPV belongs to victim_co. Every caller below is at attacker_co.
const VICTIM_SPV = {
  row_id: 'row_v',
  SPVID: 'SPV_VICTIM',
  Name: 'Victim Co Series A SPV',
  Status: 'in_review',
  ParentCompanyID: 'victim_co',
  statusHistory: [],
  wizardCompletedSteps: [],
};

// Exactly the roles routes/v1/spvRoutes.js lets through on these paths, minus
// super_admin — which is the platform tier and legitimately crosses companies.
const ATTACKER_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

function mockReqRes(overrides = {}) {
  const req = {
    params: {},
    query: {},
    body: {},
    user: { userId: 'u_att', id: 'u_att', role: 'founder', companyId: 'attacker_co', email: 'a@attacker.com' },
    ...overrides,
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return { req, res };
}

const attacker = (role) => ({
  userId: 'u_att', id: 'u_att', role, companyId: 'attacker_co', email: `${role}@attacker.com`,
});

const statusOf = (res) => res.status.mock.calls[0]?.[0];

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findOne.mockResolvedValue(VICTIM_SPV);
  SPV.findById.mockResolvedValue(VICTIM_SPV);
  SPV.findOneAndUpdate.mockResolvedValue({ ...VICTIM_SPV, Name: 'pwned' });
  SPV.findByIdAndUpdate.mockResolvedValue({ ...VICTIM_SPV, Name: 'pwned' });
  SPV.findOneAndDelete.mockResolvedValue(VICTIM_SPV);
  SPV.findByIdAndDelete.mockResolvedValue(VICTIM_SPV);
  SPV.validateTransition.mockReturnValue({ valid: true });
  SPV.normalizeStatus.mockImplementation((s) => s);
});

describe('getSPVById — read-side IDOR (#911, #919)', () => {
  it.each(ATTACKER_ROLES)('refuses a %s at another company', async (role) => {
    const { req, res } = mockReqRes({ params: { id: 'SPV_VICTIM' }, user: attacker(role) });

    await controller.getSPVById(req, res);

    expect(statusOf(res)).toBe(403);
  });

  it('does not leak the SPV body in the refusal', async () => {
    const { req, res } = mockReqRes({ params: { id: 'SPV_VICTIM' } });

    await controller.getSPVById(req, res);

    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('Victim Co Series A SPV');
  });

  it('still serves the owning company', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' },
      user: { userId: 'u_own', role: 'founder', companyId: 'victim_co' },
    });

    await controller.getSPVById(req, res);

    expect(statusOf(res)).toBe(200);
  });

  it('still serves super_admin, the platform tier', async () => {
    // Narrowing must not remove the platform operator's cross-company reach —
    // the taxDocumentController/SPV.js trap of removing a path a role relied on.
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' },
      user: { userId: 'sa', role: 'super_admin', companyId: 'other' },
    });

    await controller.getSPVById(req, res);

    expect(statusOf(res)).toBe(200);
  });

  it('refuses a row carrying no tenancy under any known field', async () => {
    // #970: indeterminable tenancy is DENIED, not allowed. Otherwise a row with
    // no company field is readable by every authenticated caller.
    SPV.findOne.mockResolvedValue({ SPVID: 'SPV_ORPHAN', Name: 'Orphan' });
    const { req, res } = mockReqRes({ params: { id: 'SPV_ORPHAN' } });

    await controller.getSPVById(req, res);

    expect(statusOf(res)).toBe(403);
  });
});

describe('updateSPV — write-side IDOR (#911, #919)', () => {
  it.each(ATTACKER_ROLES)('refuses a %s at another company', async (role) => {
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' }, body: { Name: 'pwned' }, user: attacker(role),
    });

    await controller.updateSPV(req, res);

    expect(statusOf(res)).toBe(403);
  });

  it('issues no write to the store', async () => {
    // The response code is not the whole question: a 403 sent after the update
    // already went out has still rewritten the victim's row.
    const { req, res } = mockReqRes({ params: { id: 'SPV_VICTIM' }, body: { Name: 'pwned' } });

    await controller.updateSPV(req, res);

    expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a status write routed through the generic update', async () => {
    // updateSPV can write Status (#881), so it is a second path to the
    // lifecycle and needs the same tenancy gate as transitionStatus.
    const { req, res } = mockReqRes({ params: { id: 'SPV_VICTIM' }, body: { status: 'canceled' } });

    await controller.updateSPV(req, res);

    expect(statusOf(res)).toBe(403);
    expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('still lets the owning company update', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' },
      body: { Name: 'Renamed' },
      user: { userId: 'u_own', role: 'founder', companyId: 'victim_co' },
    });

    await controller.updateSPV(req, res);

    expect(statusOf(res)).toBe(200);
    expect(SPV.findOneAndUpdate).toHaveBeenCalled();
  });
});

describe('deleteSPV — delete-side IDOR (#911, #919)', () => {
  it.each(ATTACKER_ROLES)('refuses a %s at another company', async (role) => {
    const { req, res } = mockReqRes({ params: { id: 'SPV_VICTIM' }, user: attacker(role) });

    await controller.deleteSPV(req, res);

    expect(statusOf(res)).toBe(403);
  });

  it('issues no delete to the store', async () => {
    const { req, res } = mockReqRes({ params: { id: 'SPV_VICTIM' } });

    await controller.deleteSPV(req, res);

    expect(SPV.findOneAndDelete).not.toHaveBeenCalled();
    expect(SPV.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('still lets the owning company delete', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' },
      user: { userId: 'u_own', role: 'admin', companyId: 'victim_co' },
    });

    await controller.deleteSPV(req, res);

    expect(statusOf(res)).toBe(200);
    expect(SPV.findOneAndDelete).toHaveBeenCalled();
  });
});

describe('transitionStatus — lifecycle IDOR (#911, #919)', () => {
  it.each(ATTACKER_ROLES)('refuses a %s at another company', async (role) => {
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' }, body: { status: 'raising' }, user: attacker(role),
    });

    await controller.transitionStatus(req, res);

    expect(statusOf(res)).toBe(403);
  });

  it('refuses before the per-edge role guards are consulted', async () => {
    // The existing guards answer "may this ROLE make this transition"; none of
    // them compares companies. An attacker whose role happens to satisfy the
    // edge would otherwise sail through, so tenancy must be settled first.
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' },
      body: { status: 'canceled' },
      user: attacker('admin'),
    });

    await controller.transitionStatus(req, res);

    expect(statusOf(res)).toBe(403);
    expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('still lets the owning company transition', async () => {
    const { req, res } = mockReqRes({
      params: { id: 'SPV_VICTIM' },
      body: { status: 'raising' },
      user: { userId: 'u_own', role: 'founder', companyId: 'victim_co' },
    });

    await controller.transitionStatus(req, res);

    expect(statusOf(res)).not.toBe(403);
  });
});

describe('getSPVsByParentCompany — cross-tenant enumeration (#919)', () => {
  it.each(ATTACKER_ROLES)('refuses a %s naming another company', async (role) => {
    SPV.find.mockResolvedValue([VICTIM_SPV]);
    const { req, res } = mockReqRes({ params: { id: 'victim_co' }, user: attacker(role) });

    await controller.getSPVsByParentCompany(req, res);

    expect(statusOf(res)).toBe(403);
  });

  it('never reaches the store with the attacker-supplied company', async () => {
    // This endpoint takes the tenant straight off the URL, so the refusal has
    // to land before the query — a filtered-after-the-fact read still ran it.
    SPV.find.mockResolvedValue([VICTIM_SPV]);
    const { req, res } = mockReqRes({ params: { id: 'victim_co' } });

    await controller.getSPVsByParentCompany(req, res);

    expect(SPV.find).not.toHaveBeenCalled();
  });

  it('still serves a caller naming their own company', async () => {
    SPV.find.mockResolvedValue([VICTIM_SPV]);
    const { req, res } = mockReqRes({
      params: { id: 'victim_co' },
      user: { userId: 'u_own', role: 'founder', companyId: 'victim_co' },
    });

    await controller.getSPVsByParentCompany(req, res);

    expect(statusOf(res)).toBe(200);
  });

  it('still lets super_admin enumerate any company', async () => {
    SPV.find.mockResolvedValue([VICTIM_SPV]);
    const { req, res } = mockReqRes({
      params: { id: 'victim_co' },
      user: { userId: 'sa', role: 'super_admin', companyId: 'other' },
    });

    await controller.getSPVsByParentCompany(req, res);

    expect(statusOf(res)).toBe(200);
  });
});
