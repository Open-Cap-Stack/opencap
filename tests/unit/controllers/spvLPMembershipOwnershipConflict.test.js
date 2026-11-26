/**
 * Issue #892 — a legitimate LP is 403'd (or silently given an empty list) on the
 * SPV endpoints that exist for them, because a company-ownership check runs
 * behind requireLPMembership and does not know about the LP identity path.
 *
 * An SPV's tenancy (`ParentCompanyID`) is the SPONSOR's company. An LP is by
 * definition at a different company — and a self-registered investor (#851)
 * has no `companyId` at all. So comparing the caller's company to the SPV's
 * denies every real LP. `requireLPMembership` is the correct gate for the
 * investor role and has already run on each of these routes.
 *
 * #885's work (commit 4dc003a6) established exactly this carve-out on the
 * newer `/investors/me`-family endpoints and on `downloadDocument`. The three
 * endpoints #892 names never got it:
 *
 *   GET /api/v1/spv/:id/documents   (SPVDocument.listDocuments)
 *   GET /api/v1/spv/:id/timeline    (SPVTimeline.listEvents)
 *   GET /api/v1/spv/:id/investors   (SPVInvestor.listInvestors)
 *
 * TWO INDEPENDENT BLOCKERS per endpoint, both asserted here — fixing only the
 * 403 leaves an LP with a permanent empty list, which reads as "this SPV has no
 * documents" rather than as a bug:
 *
 *   1. verifySPVOwnership 403s the LP (no companyId, or a different one).
 *   2. the row filter is built from `req.user.companyId`, so even on a pass an
 *      LP sees only rows carrying THEIR company — and these rows carry the
 *      sponsor's. undefined companyId in a filter is the #1033 shape.
 *
 * The staff direction is asserted too: the carve-out must not become a hole.
 * A founder/admin at another company must still be refused, and `super_admin`
 * must still cross companies.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/SPV', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  find: jest.fn(),
  findBySPVID: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  normalizeStatus: jest.fn((s) => s || 'draft'),
  normalizeSpvType: jest.fn((t) => t || 'fund_lead'),
}));

jest.mock('../../../models/SPVDocument', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findBySPV: jest.fn(),
  create: jest.fn(),
}));

jest.mock('../../../models/SPVTimeline', () => ({
  find: jest.fn(),
  findBySPV: jest.fn(),
  create: jest.fn(),
}));

jest.mock('../../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findBySPV: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: {
    isValidStatus: (s) => ['invited', 'applied', 'committed', 'wired', 'declined'].includes(s),
    isValidEmail: (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || ''),
  },
  generateInviteToken: jest.fn(() => 'tok'),
}));

jest.mock('../../../services/emailService', () => ({
  sendSPVInvite: jest.fn().mockResolvedValue(undefined),
  sendSPVCommitmentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendSPVWireInstructions: jest.fn().mockResolvedValue(undefined),
  sendSPVWireReceived: jest.fn().mockResolvedValue(undefined),
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
}));

const SPV = require('../../../models/SPV');
const SPVDocument = require('../../../models/SPVDocument');
const SPVTimeline = require('../../../models/SPVTimeline');
const SPVInvestor = require('../../../models/SPVInvestor');

const documentController = require('../../../controllers/SPVDocument');
const timelineController = require('../../../controllers/SPVTimeline');
const investorController = require('../../../controllers/SPVInvestor');

// The SPV belongs to the SPONSOR's company. Every LP in it is elsewhere.
const SPONSOR_COMPANY = 'comp_sponsor';
const SPV_ROW = {
  row_id: 'row_spv_1',
  SPVID: 'spv_1',
  Name: 'Acme SPV I',
  ParentCompanyID: SPONSOR_COMPANY,
  Status: 'raising',
};

// Document and timeline rows carry the SPONSOR's companyId, not the LP's.
const DOC_ROWS = [
  { row_id: 'doc_1', spvId: 'spv_1', companyId: SPONSOR_COMPANY, name: 'Subscription Agreement', category: 'subscription' },
  { row_id: 'doc_2', spvId: 'spv_1', companyId: SPONSOR_COMPANY, name: 'Operating Agreement', category: 'formation' },
];
const EVENT_ROWS = [
  { row_id: 'ev_1', spvId: 'spv_1', companyId: SPONSOR_COMPANY, eventType: 'spv_created' },
  { row_id: 'ev_2', spvId: 'spv_1', companyId: SPONSOR_COMPANY, eventType: 'lp_committed' },
];
const LP_ROWS = [
  { row_id: 'lp_1', spvId: 'spv_1', email: 'lp@example.com', userId: 'inv_1', status: 'committed', committedAmount: 50000 },
  { row_id: 'lp_2', spvId: 'spv_1', email: 'other@example.com', userId: 'inv_2', status: 'invited', committedAmount: 0 },
];

/**
 * A self-registered investor as #851 now creates them: role `investor`, NO
 * companyId. `req.lpRecord` is what requireLPMembership attached on the route.
 */
function lpReqRes(overrides = {}) {
  const req = {
    params: { id: 'spv_1' },
    body: {},
    query: {},
    user: { userId: 'inv_1', id: 'inv_1', role: 'investor', email: 'lp@example.com' },
    lpRecord: LP_ROWS[0],
    ...overrides,
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return { req, res };
}

function staffReqRes(user, overrides = {}) {
  const req = {
    params: { id: 'spv_1' },
    body: {},
    query: {},
    user,
    ...overrides,
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findBySPVID.mockResolvedValue(SPV_ROW);
  SPV.findOne.mockResolvedValue(SPV_ROW);
  SPV.findById.mockResolvedValue(SPV_ROW);
  SPVDocument.findBySPV.mockResolvedValue(DOC_ROWS);
  SPVDocument.find.mockResolvedValue(DOC_ROWS);
  SPVTimeline.findBySPV.mockResolvedValue(EVENT_ROWS);
  SPVTimeline.find.mockResolvedValue(EVENT_ROWS);
  SPVInvestor.findBySPV.mockResolvedValue(LP_ROWS);
  SPVInvestor.find.mockResolvedValue([LP_ROWS[0]]);
});

describe('#892 GET /spv/:id/documents — a real LP can list the SPV documents', () => {
  it('does not 403 a companyId-less investor who already passed requireLPMembership', async () => {
    const { req, res } = lpReqRes();
    await documentController.listDocuments(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('returns the sponsor-owned document rows rather than an empty list', async () => {
    const { req, res } = lpReqRes();
    await documentController.listDocuments(req, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.documents).toHaveLength(2);
    expect(payload.documents.map((d) => d.name)).toEqual(
      expect.arrayContaining(['Subscription Agreement', 'Operating Agreement'])
    );
  });

  it('does not narrow the row query by the LP\'s own (absent) companyId', async () => {
    const { req, res } = lpReqRes();
    await documentController.listDocuments(req, res);

    // #1033: a filter carrying `companyId: undefined` serialises away and is
    // indistinguishable from no filter — so assert on the key's absence, which
    // is what makes this test non-vacuous.
    const passedFilter = SPVDocument.findBySPV.mock.calls[0][1] || {};
    expect(Object.prototype.hasOwnProperty.call(passedFilter, 'companyId')).toBe(false);
  });

  it('still 403s an investor whose companyId coincidentally matches nothing, if LP membership was never proved', async () => {
    // No req.lpRecord: requireLPMembership did not run or did not resolve one.
    // The carve-out must key on proved membership, not merely on the role name,
    // or `role: 'investor'` becomes a self-asserted bypass of all tenancy.
    const { req, res } = lpReqRes({ lpRecord: undefined });
    await documentController.listDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#892 GET /spv/:id/timeline — a real LP can read the SPV timeline', () => {
  it('does not 403 a companyId-less investor who already passed requireLPMembership', async () => {
    const { req, res } = lpReqRes();
    await timelineController.listEvents(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('returns the sponsor-owned events rather than filtering them all away', async () => {
    // This is the second, independent blocker: listEvents post-filters with
    // `e.companyId === req.user.companyId`. For an LP that is
    // `SPONSOR_COMPANY === undefined` -> every row dropped -> a 200 with an
    // empty array, which reads as "nothing has happened in this SPV".
    const { req, res } = lpReqRes();
    await timelineController.listEvents(req, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.events).toHaveLength(2);
    expect(payload.events.map((e) => e.eventType)).toEqual(
      expect.arrayContaining(['spv_created', 'lp_committed'])
    );
  });

  it('still 403s an investor with no proved LP membership', async () => {
    const { req, res } = lpReqRes({ lpRecord: undefined });
    await timelineController.listEvents(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#892 GET /spv/:id/investors — a real LP can see the SPV\'s LP list', () => {
  it('does not 403 a companyId-less investor who already passed requireLPMembership', async () => {
    const { req, res } = lpReqRes();
    await investorController.listInvestors(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('returns the co-investor list', async () => {
    const { req, res } = lpReqRes();
    await investorController.listInvestors(req, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.investors).toHaveLength(2);
  });

  it('withholds every co-investor\'s amounts, email and notes from a fellow LP', async () => {
    // Letting the LP in must not also hand them the sponsor's view of the
    // raise. `sanitizeInvestor` strips only inviteToken, so the LP path needs
    // its own projection.
    const { req, res } = lpReqRes();
    await investorController.listInvestors(req, res);

    const rows = res.json.mock.calls[0][0].investors;
    for (const row of rows) {
      expect(row).not.toHaveProperty('committedAmount');
      expect(row).not.toHaveProperty('wiredAmount');
      expect(row).not.toHaveProperty('email');
      expect(row).not.toHaveProperty('notes');
      expect(row).not.toHaveProperty('inviteToken');
      expect(row).not.toHaveProperty('userId');
    }
    // ...while still being useful: status is what tells an LP how the raise is going.
    expect(rows.map((r) => r.status)).toEqual(expect.arrayContaining(['committed', 'invited']));
  });

  it('still gives the sponsor\'s own staff the full records', async () => {
    const { req, res } = staffReqRes({
      userId: 'u_s', id: 'u_s', role: 'founder', companyId: SPONSOR_COMPANY, email: 's@sponsor.com',
    });
    await investorController.listInvestors(req, res);

    const rows = res.json.mock.calls[0][0].investors;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveProperty('committedAmount', 50000);
    expect(rows[0]).toHaveProperty('email', 'lp@example.com');
    // inviteToken stays stripped for staff too — that was already correct.
    expect(rows[0]).not.toHaveProperty('inviteToken');
  });

  it('still 403s an investor with no proved LP membership', async () => {
    const { req, res } = lpReqRes({ lpRecord: undefined });
    await investorController.listInvestors(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#892 the LP carve-out must not become a cross-tenant hole for staff', () => {
  const OTHER_COMPANY_FOUNDER = { userId: 'u_f', id: 'u_f', role: 'founder', companyId: 'comp_other', email: 'f@other.com' };
  const OTHER_COMPANY_ADMIN = { userId: 'u_a', id: 'u_a', role: 'admin', companyId: 'comp_other', email: 'a@other.com' };
  const SPONSOR_FOUNDER = { userId: 'u_s', id: 'u_s', role: 'founder', companyId: SPONSOR_COMPANY, email: 's@sponsor.com' };
  const PLATFORM = { userId: 'u_p', id: 'u_p', role: 'super_admin', companyId: 'comp_hq', email: 'p@hq.com' };

  it.each([
    ['documents', documentController.listDocuments],
    ['timeline', timelineController.listEvents],
    ['investors', investorController.listInvestors],
  ])('403s another company\'s founder on /%s', async (_name, handler) => {
    const { req, res } = staffReqRes(OTHER_COMPANY_FOUNDER);
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it.each([
    ['documents', documentController.listDocuments],
    ['timeline', timelineController.listEvents],
    ['investors', investorController.listInvestors],
  ])('403s another company\'s admin on /%s — admin is company-scoped since #1007', async (_name, handler) => {
    const { req, res } = staffReqRes(OTHER_COMPANY_ADMIN);
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it.each([
    ['documents', documentController.listDocuments],
    ['timeline', timelineController.listEvents],
    ['investors', investorController.listInvestors],
  ])('a staff user who claims role investor but has no LP record is still refused on /%s', async (_name, handler) => {
    const { req, res } = staffReqRes({
      userId: 'u_x', id: 'u_x', role: 'investor', companyId: 'comp_other', email: 'x@other.com',
    });
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('lets the sponsor\'s own founder list documents, scoped to their company', async () => {
    const { req, res } = staffReqRes(SPONSOR_FOUNDER);
    await documentController.listDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const passedFilter = SPVDocument.findBySPV.mock.calls[0][1] || {};
    expect(passedFilter.companyId).toBe(SPONSOR_COMPANY);
  });

  it('lets the sponsor\'s own founder read the timeline', async () => {
    const { req, res } = staffReqRes(SPONSOR_FOUNDER);
    await timelineController.listEvents(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].events).toHaveLength(2);
  });

  it('lets super_admin cross companies on the timeline', async () => {
    const { req, res } = staffReqRes(PLATFORM);
    await timelineController.listEvents(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    // A platform role must not be narrowed to its own comp_hq rows either.
    expect(res.json.mock.calls[0][0].events).toHaveLength(2);
  });

  it('lets super_admin cross companies on documents', async () => {
    const { req, res } = staffReqRes(PLATFORM);
    await documentController.listDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].documents).toHaveLength(2);
  });
});
