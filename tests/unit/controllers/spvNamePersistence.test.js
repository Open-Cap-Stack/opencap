/**
 * SPV name persistence — Issue #2279
 *
 * POST /api/v1/spvs accepts a `name` (it is required — 400 without) but the
 * create response and GET /spvs/:id came back with `name: null`. The row DOES
 * persist the name — it is stored as PascalCase `Name` (createSPV writes that,
 * and spvType/SPVID alongside it persist fine). The defect was purely in the
 * response shape: the frontend and API consumers read `spv.name` (lowercase),
 * and only the LIST handler aliased `name` from `Name`. The create response
 * and the detail read returned the raw row, which carries `Name` but no
 * `name`, so reading `.name` yielded null on a correctly-saved SPV.
 *
 * Verified live on prod before the fix (2026-12-10):
 *   POST /spvs {spvType:'founder_self_raise', name:'...'} -> 201, Name set,
 *     name absent (null when read as `name`)
 *   GET  /spvs/:id -> Name set, name: null      <- the bug
 *   GET  /spvs     -> name present (already aliased inline)
 *
 * The fix resolves the `name` alias in withFounderLedShape — the one helper
 * every read path runs through — and applies that helper to the create
 * response, so create, detail and list all agree.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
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
}));

// The detail read resolves through resolveSPVForLPOrStaff; stub it to hand back
// whatever SPV.findOne returns so these tests exercise the response shaping, not
// the (separately tested) LP/ownership gate.
jest.mock('../../../middleware/spvAccessMiddleware', () => ({
  resolveSPVForLPOrStaff: jest.fn(async (req) => {
    const SPVmodel = require('../../../models/SPV');
    const spv = await SPVmodel.findOne({ SPVID: req.params.id });
    return { spv, error: spv ? null : 'not found' };
  }),
}));

jest.mock('../../../models/SPVInvestor', () => ({
  // No committed LP rows, so withComputedTotals leaves the row's own fields and
  // does not touch name/Name.
  findBySPV: jest.fn().mockResolvedValue([]),
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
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

const body = (res) => res.json.mock.calls[0][0];

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findOne.mockResolvedValue(null);
  // The model echoes back the full field set it was asked to write, as the real
  // ZeroDBModel.create does (it persists and returns row_data verbatim).
  SPV.create.mockImplementation(async (d) => ({ ...d, row_id: 'row_new' }));
});

describe('createSPV — name is returned in the create response (#2279)', () => {
  it('persists the name to the row under Name', async () => {
    const { req, res } = mockReqRes({
      body: { name: 'Persist Me SPV', spvType: 'founder_self_raise' },
    });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(SPV.create.mock.calls[0][0].Name).toBe('Persist Me SPV');
  });

  it('returns the name under the lowercase key clients read', async () => {
    const { req, res } = mockReqRes({
      body: { name: 'Persist Me SPV', spvType: 'founder_self_raise' },
    });

    await controller.createSPV(req, res);

    // This is the exact regression: a correctly-saved SPV used to come back
    // with name: null because the raw row carried Name but no name.
    expect(body(res).name).toBe('Persist Me SPV');
    expect(body(res).Name).toBe('Persist Me SPV');
  });

  it('works for the syndicate_lead path too', async () => {
    const { req, res } = mockReqRes({
      body: { name: 'Syndicate Deal', spvType: 'syndicate_lead' },
    });

    await controller.createSPV(req, res);

    expect(body(res).name).toBe('Syndicate Deal');
  });

  it('accepts a PascalCase Name and still returns lowercase name', async () => {
    const { req, res } = mockReqRes({ body: { Name: 'Legacy Cased' } });

    await controller.createSPV(req, res);

    expect(body(res).name).toBe('Legacy Cased');
  });

  it('still 400s when no name is supplied', async () => {
    const { req, res } = mockReqRes({ body: { spvType: 'founder_self_raise' } });

    await controller.createSPV(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(SPV.create).not.toHaveBeenCalled();
  });
});

describe('getSPVById — the saved name comes back non-null (#2279)', () => {
  it('returns the stored name under `name`', async () => {
    SPV.findOne.mockResolvedValue({
      SPVID: 'S1', Name: 'Saved SPV', ParentCompanyID: 'comp_1', Status: 'draft',
    });
    const { req, res } = mockReqRes({ params: { id: 'S1' } });

    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(body(res).name).toBe('Saved SPV');
  });

  it('does not clobber a lowercase name the row already carries', async () => {
    SPV.findOne.mockResolvedValue({
      SPVID: 'S1', name: 'Already Lower', Name: 'Pascal Version', ParentCompanyID: 'comp_1',
    });
    const { req, res } = mockReqRes({ params: { id: 'S1' } });

    await controller.getSPVById(req, res);

    expect(body(res).name).toBe('Already Lower');
  });

  it('preserves an intentionally empty name rather than masking it', async () => {
    SPV.findOne.mockResolvedValue({
      SPVID: 'S1', name: '', Name: 'Pascal', ParentCompanyID: 'comp_1',
    });
    const { req, res } = mockReqRes({ params: { id: 'S1' } });

    await controller.getSPVById(req, res);

    // `??` (not `||`) means an explicit '' survives.
    expect(body(res).name).toBe('');
  });
});

describe('getSPVs — the list shows the name on each SPV (#2279)', () => {
  it('exposes name for every listed SPV', async () => {
    SPV.find.mockImplementation(async (q) =>
      q.ParentCompanyID === 'comp_1'
        ? [
            { SPVID: 'S1', Name: 'First SPV', ParentCompanyID: 'comp_1' },
            { SPVID: 'S2', Name: 'Second SPV', ParentCompanyID: 'comp_1' },
          ]
        : []
    );
    const { req, res } = mockReqRes();

    await controller.getSPVs(req, res);

    const names = body(res).spvs.map((s) => s.name);
    expect(names).toEqual(['First SPV', 'Second SPV']);
  });
});
