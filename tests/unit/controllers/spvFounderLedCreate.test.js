/**
 * Founder-led SPV creation — Issues #789 / #790
 *
 * #790 asks for ParentCompanyID to stop being required when the creator is a
 * syndicate lead investing in someone else's round, and for dealLeadUserId to
 * be set from the session in that case.
 *
 * The issue's literal instruction — make ParentCompanyID optional — cannot be
 * implemented as written, and these tests pin the reason. ParentCompanyID is
 * the SPV table's TENANCY field: middleware/companyScope.js lists it in
 * COMPANY_ID_ALIASES, resourceCompanyId reads it, and getSPVs queries it. Post
 * #970 a row whose tenancy cannot be resolved under any known field is DENIED
 * to every non-super_admin — including whoever created it — and it matches no
 * list query either. So an SPV created with no ParentCompanyID would be
 * invisible to its own creator from the moment it was written. That is not the
 * feature #790 wants; it is a row that falls down a hole.
 *
 * What #790 actually needs is for the creator to stop having to supply a
 * SPONSOR company they do not have. Those are two different things wearing one
 * field name:
 *
 *   tenancy  — which OpenCap Stack tenant owns this row. Always available from
 *              the caller's JWT, never user-supplied, always set.
 *   sponsor  — which company is sponsoring the raise. Genuinely absent for a
 *              syndicate lead, and now genuinely optional.
 *
 * So: tenancy is pinned from the session as before, and the thing that becomes
 * conditional is the REQUIREMENT that the caller name a sponsor — plus
 * dealLeadUserId identifying the individual running the deal, which is what
 * the UI shows where a company name would otherwise go.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  VALID_COMPANY_STAGES: ['pre-seed', 'seed', 'series-a', 'series-b', 'post-revenue', 'other'],
  VALID_INCORPORATION_TYPES: ['c-corp', 'llc', 's-corp', 'other'],
  VALID_MONTHS_OF_RUNWAY: ['less-than-12', '12-or-more'],
  VALID_TRANSACTION_TYPES: ['primary', 'secondary'],
  VALID_INSTRUMENTS: ['safe', 'convertible-note', 'preferred-equity', 'common-equity', 'other'],
  VALID_VALUATIONS: ['capped', 'uncapped'],
  VALID_ADVISER_TYPES: ['platform-advisor', 'self-advised'],
  VALID_SPV_TYPES: ['fund_lead', 'founder_self_raise', 'syndicate_lead'],
  normalizeStatus: jest.fn((s) => s || 'draft'),
  normalizeSpvType: jest.fn((t) => {
    if (!t) return 'fund_lead';
    const lower = String(t).toLowerCase();
    return ['fund_lead', 'founder_self_raise', 'syndicate_lead'].includes(lower) ? lower : 'fund_lead';
  }),
  validateTransition: jest.fn(),
}));

jest.mock('../../../models/SPVInvestor', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../services/emailService', () => ({
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
}));

const SPV = require('../../../models/SPV');
const controller = require('../../../controllers/SPV');

function mockReqRes(overrides = {}) {
  const req = {
    params: {},
    query: {},
    body: {},
    user: { userId: 'u_1', id: 'u_1', role: 'founder', companyId: 'comp_1', email: 'f@comp.com' },
    ...overrides,
  };
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return { req, res };
}

const BASE = { Name: 'Alpha SPV', Purpose: 'Invest in Acme' };

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findOne.mockResolvedValue(null);
  SPV.create.mockImplementation(async (d) => ({ ...d, row_id: 'row_new' }));
});

const created = () => SPV.create.mock.calls[0][0];

describe('createSPV — syndicate_lead (#790)', () => {
  it('creates without the caller naming any sponsor company', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'syndicate_lead' },
    });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(created().spvType).toBe('syndicate_lead');
  });

  it('still tenants the row to the creator own company', async () => {
    // The feature is "no sponsor company", NOT "no tenancy". An untenanted row
    // is denied to its own creator by #970's rule and matches no list query.
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'syndicate_lead' },
    });

    await controller.createSPV(req, res);

    expect(created().ParentCompanyID).toBe('comp_1');
  });

  it('records the creator as the deal lead', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'syndicate_lead' },
    });

    await controller.createSPV(req, res);

    expect(created().dealLeadUserId).toBe('u_1');
  });

  it('marks the sponsor as absent so a UI can show the lead instead of a company', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'syndicate_lead' },
    });

    await controller.createSPV(req, res);

    expect(created().hasSponsorCompany).toBe(false);
  });

  it('does not overwrite a dealLeadUserId the caller supplied explicitly', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'syndicate_lead', dealLeadUserId: 'u_partner' },
    });

    await controller.createSPV(req, res);

    expect(created().dealLeadUserId).toBe('u_partner');
  });

  it('refuses a caller with no company scope at all', async () => {
    // Tenancy comes from the session, so a session carrying none still cannot
    // create — otherwise this path would be the way to mint an untenanted row.
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'syndicate_lead' },
      user: { userId: 'u_1', role: 'founder', email: 'f@x.com' },
    });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SPV.create).not.toHaveBeenCalled();
  });
});

describe('createSPV — founder_self_raise (#789)', () => {
  it('creates with the caller own company as both tenant and sponsor', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'founder_self_raise' },
    });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(created().ParentCompanyID).toBe('comp_1');
    expect(created().hasSponsorCompany).toBe(true);
  });

  it('records the founder as the deal lead — they are running their own raise', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'founder_self_raise' },
    });

    await controller.createSPV(req, res);

    expect(created().dealLeadUserId).toBe('u_1');
  });

  it('defaults founderEmails to the creator rather than asking who the founder is', async () => {
    // #789: the wizard asks for "Founder emails" regardless of who is running
    // the deal, so a founder raising for their own company has to fill it in
    // as though someone else were the founder. For an own-raise the creator IS
    // the founder, so the backend supplies it and the UI can hide the field.
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'founder_self_raise' },
    });

    await controller.createSPV(req, res);

    expect(created().founderEmails).toEqual(['f@comp.com']);
  });

  it('respects founderEmails the caller did supply', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'founder_self_raise', founderEmails: ['cofounder@comp.com'] },
    });

    await controller.createSPV(req, res);

    expect(created().founderEmails).toEqual(['cofounder@comp.com']);
  });
});

describe('createSPV — fund_lead and absent spvType are unchanged', () => {
  it('a missing spvType behaves exactly as before', async () => {
    const { req, res } = mockReqRes({ body: { ...BASE } });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(created().ParentCompanyID).toBe('comp_1');
    // Not written at all, so no row gains a field it did not have. Every SPV
    // predating #787 has no spvType and that absence has always meant
    // fund_lead — normalizeSpvType is the reader-side contract for it.
    expect(created().spvType).toBeUndefined();
  });

  it('does not invent a deal lead for a fund-lead SPV', async () => {
    const { req, res } = mockReqRes({ body: { ...BASE, spvType: 'fund_lead' } });

    await controller.createSPV(req, res);

    expect(created().dealLeadUserId).toBeUndefined();
  });

  it('does not invent founderEmails for a fund-lead SPV', async () => {
    const { req, res } = mockReqRes({ body: { ...BASE, spvType: 'fund_lead' } });

    await controller.createSPV(req, res);

    expect(created().founderEmails).toBeUndefined();
  });

  it('still refuses a fund-lead create with no company scope', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE },
      user: { userId: 'u_1', role: 'founder', email: 'f@x.com' },
    });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still 400s a missing Name before any scope decision', async () => {
    const { req, res } = mockReqRes({ body: { spvType: 'syndicate_lead' } });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('still rejects an unrecognised spvType', async () => {
    const { req, res } = mockReqRes({ body: { ...BASE, spvType: 'own_raise' } });

    await controller.createSPV(req, res);

    // 'own_raise' is #790's own pre-#787 placeholder wording; the shipped enum
    // is fund_lead / founder_self_raise / syndicate_lead, and an unknown value
    // must be refused rather than silently coerced on a WRITE. (normalizeSpvType
    // coerces on READ, which is a different contract — it exists so rows with no
    // value at all stay readable.)
    expect(res.status).toHaveBeenCalledWith(400);
    expect(SPV.create).not.toHaveBeenCalled();
  });
});

describe('createSPV — platform role targeting another company', () => {
  it('lets super_admin name a sponsor company for a fund-lead SPV', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, ParentCompanyID: 'other_co' },
      user: { userId: 'sa', role: 'super_admin', companyId: 'comp_1', email: 'sa@x.com' },
    });

    await controller.createSPV(req, res);

    expect(created().ParentCompanyID).toBe('other_co');
  });

  it('still pins a plain admin to their own company', async () => {
    // #1007/#1008: `admin` is company-scoped; only super_admin crosses.
    const { req, res } = mockReqRes({
      body: { ...BASE, ParentCompanyID: 'other_co' },
      user: { userId: 'a', role: 'admin', companyId: 'comp_1', email: 'a@x.com' },
    });

    await controller.createSPV(req, res);

    expect(created().ParentCompanyID).toBe('comp_1');
  });

  it('pins a non-platform caller to their own company even for a syndicate lead', async () => {
    const { req, res } = mockReqRes({
      body: { ...BASE, spvType: 'syndicate_lead', ParentCompanyID: 'other_co' },
    });

    await controller.createSPV(req, res);

    expect(created().ParentCompanyID).toBe('comp_1');
  });
});

/**
 * #790's third bullet: "SPV list/detail views for a syndicate-lead SPV show the
 * deal lead's identity instead of a company name where a company would normally
 * appear." The view can only do that if the read tells it which case it is
 * looking at. Today getSPVs/getSPVById hand back the raw row, so a client has
 * to re-derive the rule — including the pre-#787 rule that an ABSENT spvType
 * means fund_lead (models/SPV.js normalizeSpvType). Two clients deriving that
 * independently is how the two drift. The read resolves it once.
 */
const body = (res) => res.json.mock.calls[0][0];

describe('SPV reads expose the founder-led shape (#790)', () => {
  it('resolves spvType on list so an absent value reads as fund_lead', async () => {
    SPV.find.mockImplementation(async (q) =>
      q.ParentCompanyID === 'comp_1' ? [{ SPVID: 'S1', Name: 'Legacy', ParentCompanyID: 'comp_1' }] : []
    );
    const { req, res } = mockReqRes();

    await controller.getSPVs(req, res);

    expect(body(res).spvs[0].spvType).toBe('fund_lead');
  });

  it('reports a sponsoring company for a fund-lead SPV', async () => {
    SPV.find.mockImplementation(async (q) =>
      q.ParentCompanyID === 'comp_1' ? [{ SPVID: 'S1', Name: 'Legacy', ParentCompanyID: 'comp_1' }] : []
    );
    const { req, res } = mockReqRes();

    await controller.getSPVs(req, res);

    expect(body(res).spvs[0].hasSponsorCompany).toBe(true);
  });

  it('reports no sponsoring company for a syndicate-lead SPV', async () => {
    SPV.find.mockImplementation(async (q) =>
      q.ParentCompanyID === 'comp_1'
        ? [{ SPVID: 'S2', Name: 'Syn', ParentCompanyID: 'comp_1', spvType: 'syndicate_lead', dealLeadUserId: 'u_7' }]
        : []
    );
    const { req, res } = mockReqRes();

    await controller.getSPVs(req, res);

    const row = body(res).spvs[0];
    expect(row.hasSponsorCompany).toBe(false);
    expect(row.dealLeadUserId).toBe('u_7');
  });

  it('does not override a hasSponsorCompany the row already carries', async () => {
    // Rows written post-fix carry the flag; the read must not second-guess it.
    SPV.find.mockImplementation(async (q) =>
      q.ParentCompanyID === 'comp_1'
        ? [{ SPVID: 'S3', Name: 'Own', ParentCompanyID: 'comp_1', spvType: 'founder_self_raise', hasSponsorCompany: true }]
        : []
    );
    const { req, res } = mockReqRes();

    await controller.getSPVs(req, res);

    expect(body(res).spvs[0].hasSponsorCompany).toBe(true);
  });

  it('resolves the same fields on the detail read', async () => {
    SPV.findOne.mockResolvedValue({
      SPVID: 'S2', Name: 'Syn', ParentCompanyID: 'comp_1', spvType: 'syndicate_lead', dealLeadUserId: 'u_7',
    });
    const { req, res } = mockReqRes({ params: { id: 'S2' } });

    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).spvType).toBe('syndicate_lead');
    expect(body(res).hasSponsorCompany).toBe(false);
  });

  it('resolves spvType on a detail read of a pre-#787 row', async () => {
    SPV.findOne.mockResolvedValue({ SPVID: 'S1', Name: 'Legacy', ParentCompanyID: 'comp_1' });
    const { req, res } = mockReqRes({ params: { id: 'S1' } });

    await controller.getSPVById(req, res);

    expect(body(res).spvType).toBe('fund_lead');
    expect(body(res).hasSponsorCompany).toBe(true);
  });

  it('leaves every other field on the row untouched', async () => {
    SPV.findOne.mockResolvedValue({
      SPVID: 'S1', Name: 'Legacy', ParentCompanyID: 'comp_1', Status: 'raising', allocation: 500000,
    });
    const { req, res } = mockReqRes({ params: { id: 'S1' } });

    await controller.getSPVById(req, res);

    expect(body(res).Status).toBe('raising');
    expect(body(res).allocation).toBe(500000);
    expect(body(res).ParentCompanyID).toBe('comp_1');
  });
});
