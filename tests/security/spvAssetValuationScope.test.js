/**
 * Cross-tenant reads in controllers/SPVasset.js — #912
 *
 * This file already uses the shared assertCompanyOwnership correctly in
 * getSPVAssetById, updateSPVAsset and deleteSPVAsset. Three siblings behind the
 * identical hasRole([...]) gate in routes/v1/spvAssetRoutes.js skip it:
 *
 *   getAssetsBySPVId      returns every asset of any SPVID named
 *   getSPVValuation       returns the total valuation of any SPVID named
 *   getAssetTypeValuation aggregates across EVERY company's assets of a type
 *
 * The third is the serious one and is a different shape from the other two. It
 * is not keyed by an SPV at all, so there is nothing to enumerate and nothing
 * to guess: any authenticated caller gets a cross-tenant financial aggregate,
 * broken down per spvId, by asking. The first two need a known or guessed
 * SPVID, which is the same bar as the protected siblings next to them.
 *
 * Also covered: #912's secondary finding, that createSPVAsset derives tenancy
 * as `req.user?.companyId || req.body.companyId`. A client-supplied fallback on
 * a create path is the #834/#950/#988/#989 shape, and here it is worse than a
 * plain override — an asset written with an attacker-named companyId then
 * SATISFIES the ownership check on the three protected endpoints, so the row
 * legitimises itself and no later refusal ever fires.
 *
 * Reads are asserted at the QUERY level, not only the response level. A handler
 * that fetches cross-tenant rows and filters them afterwards has still read
 * them, and for an aggregate the response is a derived number — so checking
 * only the response body cannot tell a scoped query from a filtered one.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPVasset', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findByAssetID: jest.fn(),
  findBySPVID: jest.fn(),
  findByType: jest.fn(),
  findByFilters: jest.fn(),
  getTotalValueBySPVID: jest.fn(),
  getValidTypes: jest.fn(() => ['Real Estate', 'Financial Instrument']),
  findOneAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
}));

jest.mock('../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
}));

const SPVAsset = require('../../models/SPVasset');
const SPV = require('../../models/SPV');
const controller = require('../../controllers/SPVasset');

// The SPV and its assets belong to victim_co; every caller below is attacker_co.
const VICTIM_SPV = { SPVID: 'SPV_VICTIM', Name: 'Victim SPV', ParentCompanyID: 'victim_co' };
const VICTIM_ASSETS = [
  { AssetID: 'A1', SPVID: 'SPV_VICTIM', Type: 'Real Estate', Value: 4000000, companyId: 'victim_co' },
  { AssetID: 'A2', SPVID: 'SPV_VICTIM', Type: 'Real Estate', Value: 1500000, companyId: 'victim_co' },
];
const OWN_ASSETS = [
  { AssetID: 'B1', SPVID: 'SPV_MINE', Type: 'Real Estate', Value: 250000, companyId: 'attacker_co' },
];

// Exactly the roles routes/v1/spvAssetRoutes.js admits, minus super_admin —
// the platform tier legitimately crosses companies.
const ROLES = ['admin', 'founder', 'manager', 'service_provider'];

function mockReqRes(overrides = {}) {
  const req = {
    params: {},
    query: {},
    body: {},
    user: { userId: 'u_att', id: 'u_att', role: 'founder', companyId: 'attacker_co' },
    ...overrides,
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return { req, res };
}

const attacker = (role) => ({ userId: 'u_att', id: 'u_att', role, companyId: 'attacker_co' });
const statusOf = (res) => res.status.mock.calls[0]?.[0];
const bodyOf = (res) => res.json.mock.calls[0]?.[0];

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findOne.mockResolvedValue(VICTIM_SPV);
  SPVAsset.findBySPVID.mockResolvedValue(VICTIM_ASSETS);
  SPVAsset.getTotalValueBySPVID.mockResolvedValue(5500000);
  // findByType is the unscoped model method — it takes no company filter, which
  // is precisely why the controller cannot rely on it for a non-platform caller.
  SPVAsset.findByType.mockResolvedValue([...VICTIM_ASSETS, ...OWN_ASSETS]);
  // find() honours the filter it is given, so a query missing companyId returns
  // every tenant's rows — the real store's behaviour, and what makes the
  // query-level assertions below meaningful rather than circular.
  SPVAsset.find.mockImplementation(async (q = {}) =>
    [...VICTIM_ASSETS, ...OWN_ASSETS].filter((a) => {
      if (q.Type !== undefined && a.Type !== q.Type) return false;
      if (q.companyId !== undefined && a.companyId !== q.companyId) return false;
      return true;
    })
  );
  SPVAsset.create.mockImplementation(async (d) => ({ ...d, row_id: 'row_new' }));
});

describe('getAssetsBySPVId — cross-tenant asset read (#912)', () => {
  it.each(ROLES)('refuses a %s at another company', async (role) => {
    const { req, res } = mockReqRes({ params: { spvId: 'SPV_VICTIM' }, user: attacker(role) });

    await controller.getAssetsBySPVId(req, res);

    expect(statusOf(res)).toBe(403);
  });

  it('does not return the victim assets', async () => {
    const { req, res } = mockReqRes({ params: { spvId: 'SPV_VICTIM' } });

    await controller.getAssetsBySPVId(req, res);

    expect(JSON.stringify(bodyOf(res) || {})).not.toContain('4000000');
  });

  it('still serves the owning company', async () => {
    const { req, res } = mockReqRes({
      params: { spvId: 'SPV_VICTIM' },
      user: { userId: 'u_own', role: 'founder', companyId: 'victim_co' },
    });

    await controller.getAssetsBySPVId(req, res);

    expect(statusOf(res)).toBe(200);
  });

  it('still serves super_admin', async () => {
    const { req, res } = mockReqRes({
      params: { spvId: 'SPV_VICTIM' },
      user: { userId: 'sa', role: 'super_admin', companyId: 'other' },
    });

    await controller.getAssetsBySPVId(req, res);

    expect(statusOf(res)).toBe(200);
  });

  it('refuses an SPV carrying no resolvable tenancy', async () => {
    // #970: indeterminable tenancy is denied, not allowed.
    SPV.findOne.mockResolvedValue({ SPVID: 'SPV_ORPHAN', Name: 'Orphan' });
    const { req, res } = mockReqRes({ params: { spvId: 'SPV_ORPHAN' } });

    await controller.getAssetsBySPVId(req, res);

    expect(statusOf(res)).toBe(403);
  });
});

describe('getSPVValuation — cross-tenant valuation read (#912)', () => {
  it.each(ROLES)('refuses a %s at another company', async (role) => {
    const { req, res } = mockReqRes({ params: { spvId: 'SPV_VICTIM' }, user: attacker(role) });

    await controller.getSPVValuation(req, res);

    expect(statusOf(res)).toBe(403);
  });

  it('never computes the victim total', async () => {
    // The response is a derived number, so the refusal has to land before the
    // aggregate runs — a computed-then-withheld total was still read.
    const { req, res } = mockReqRes({ params: { spvId: 'SPV_VICTIM' } });

    await controller.getSPVValuation(req, res);

    expect(SPVAsset.getTotalValueBySPVID).not.toHaveBeenCalled();
  });

  it('still serves the owning company', async () => {
    const { req, res } = mockReqRes({
      params: { spvId: 'SPV_VICTIM' },
      user: { userId: 'u_own', role: 'founder', companyId: 'victim_co' },
    });

    await controller.getSPVValuation(req, res);

    expect(statusOf(res)).toBe(200);
    expect(bodyOf(res).totalValuation).toBe(5500000);
  });
});

describe('getAssetTypeValuation — untargeted cross-tenant aggregate (#912)', () => {
  it('scopes the aggregate to the caller company', async () => {
    // The headline finding: no SPVID, no enumeration, no guessing. Any
    // authenticated caller got a figure covering every company's assets.
    const { req, res } = mockReqRes({ params: { type: 'Real Estate' } });

    await controller.getAssetTypeValuation(req, res);

    expect(statusOf(res)).toBe(200);
    expect(bodyOf(res).totalValuation).toBe(250000);
    expect(bodyOf(res).assetCount).toBe(1);
  });

  it('leaks no other company spvId in the breakdown', async () => {
    const { req, res } = mockReqRes({ params: { type: 'Real Estate' } });

    await controller.getAssetTypeValuation(req, res);

    const ids = (bodyOf(res).assetBreakdown || []).map((b) => b.spvId);
    expect(ids).toEqual(['SPV_MINE']);
    expect(ids).not.toContain('SPV_VICTIM');
  });

  it('asks the store for the caller company only', async () => {
    // Asserted at the query level: filtering a cross-tenant result set after
    // the fact has still read every company's rows.
    const { req, res } = mockReqRes({ params: { type: 'Real Estate' } });

    await controller.getAssetTypeValuation(req, res);

    const queried = [
      ...SPVAsset.find.mock.calls.map((c) => c[0]),
      ...SPVAsset.findByFilters.mock.calls.map((c) => c[0]),
    ];
    expect(queried.length).toBeGreaterThan(0);
    for (const q of queried) {
      expect(q).toMatchObject({ companyId: 'attacker_co' });
    }
  });

  it('refuses a caller with no company scope rather than returning everything', async () => {
    // #1033: an undefined filter value serialises away and matches every
    // tenant, so a scopeless caller must be refused, never passed through.
    const { req, res } = mockReqRes({
      params: { type: 'Real Estate' },
      user: { userId: 'u', role: 'founder' },
    });

    await controller.getAssetTypeValuation(req, res);

    expect(statusOf(res)).toBe(403);
    expect(SPVAsset.find).not.toHaveBeenCalled();
    expect(SPVAsset.findByType).not.toHaveBeenCalled();
  });

  it('lets super_admin see the cross-company aggregate', async () => {
    const { req, res } = mockReqRes({
      params: { type: 'Real Estate' },
      user: { userId: 'sa', role: 'super_admin', companyId: 'other' },
    });

    await controller.getAssetTypeValuation(req, res);

    expect(statusOf(res)).toBe(200);
    expect(bodyOf(res).assetCount).toBe(3);
  });

  it('still 400s a missing type', async () => {
    const { req, res } = mockReqRes({ params: {} });

    await controller.getAssetTypeValuation(req, res);

    expect(statusOf(res)).toBe(400);
  });

  it('still 404s when the caller company has no assets of the type', async () => {
    SPVAsset.find.mockResolvedValue([]);
    SPVAsset.findByType.mockResolvedValue([]);
    const { req, res } = mockReqRes({ params: { type: 'Real Estate' } });

    await controller.getAssetTypeValuation(req, res);

    expect(statusOf(res)).toBe(404);
  });
});

describe('createSPVAsset — client-supplied tenancy fallback (#912)', () => {
  it('ignores a companyId in the body when the session carries one', async () => {
    const { req, res } = mockReqRes({
      body: {
        SPVID: 'SPV_MINE', Type: 'Real Estate', Value: 1, Description: 'd',
        AcquisitionDate: '2026-01-01', companyId: 'victim_co',
      },
    });

    await controller.createSPVAsset(req, res);

    expect(SPVAsset.create.mock.calls[0][0].companyId).toBe('attacker_co');
  });

  it('refuses a scopeless caller rather than taking the body value', async () => {
    // The original `req.user?.companyId || req.body.companyId` made this the
    // path to mint an asset inside any company — and because the three
    // protected siblings check that same field, the row then passed their
    // ownership check too.
    const { req, res } = mockReqRes({
      body: {
        SPVID: 'SPV_X', Type: 'Real Estate', Value: 1, Description: 'd',
        AcquisitionDate: '2026-01-01', companyId: 'victim_co',
      },
      user: { userId: 'u', role: 'founder' },
    });

    await controller.createSPVAsset(req, res);

    expect(statusOf(res)).toBe(403);
    expect(SPVAsset.create).not.toHaveBeenCalled();
  });

  it('lets super_admin name a target company', async () => {
    const { req, res } = mockReqRes({
      body: {
        SPVID: 'SPV_V', Type: 'Real Estate', Value: 1, Description: 'd',
        AcquisitionDate: '2026-01-01', companyId: 'victim_co',
      },
      user: { userId: 'sa', role: 'super_admin', companyId: 'other' },
    });

    await controller.createSPVAsset(req, res);

    expect(statusOf(res)).toBe(201);
    expect(SPVAsset.create.mock.calls[0][0].companyId).toBe('victim_co');
  });

  it('still 400s a payload missing required fields', async () => {
    const { req, res } = mockReqRes({ body: { SPVID: 'SPV_MINE' } });

    await controller.createSPVAsset(req, res);

    expect(statusOf(res)).toBe(400);
  });
});
