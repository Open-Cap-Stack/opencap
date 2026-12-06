'use strict';

/**
 * Issue #2233 — the dashboard Cap Table Health scorecard reported
 * `shareClassCount: 0` and "No share classes defined" for companies that DO
 * have share classes.
 *
 * Root cause: `gatherCompanyData` split the shared `securities` table on a
 * `shareClassId` field that real share-class rows do not carry.
 *
 *     const shareClasses = securities.filter(r => r && r.shareClassId && !r.safeId);
 *
 * The canonical `GET /api/v1/share-classes` endpoint
 * (controllers/shareClassController.getAllShareClasses) loads rows with a raw
 * `databaseAdapter.find('ShareClass', { companyId })` and applies NO
 * `shareClassId` post-filter, so it returns the real rows. Those rows — as
 * written by that controller's create path and as observed live — are shaped:
 *
 *     { name, type, classType, companyId, authorizedShares, issuedShares,
 *       pricePerShare, votesPerShare, parValue, row_id }   // NO shareClassId
 *
 * so the health service's `r.shareClassId && ...` predicate dropped every one
 * of them and counted zero.
 *
 * WHY A NEW FIXTURE
 *
 * tests/unit/routes/capTableHealthServerSideData.test.js already feeds share
 * classes through `gatherCompanyData`, but every one of its fixtures carries
 * `shareClassId: 'sc_N'` — the one field real rows lack. Those fixtures encode
 * the bug as the input shape (the same trap documented in
 * capTableHealthFieldNames.test.js), so they pass against the buggy filter.
 * This fixture uses the LIVE shape with no `shareClassId`, so it is RED on
 * pre-fix code.
 *
 * These tests drive the real `gatherCompanyData` with the data layer stubbed,
 * so the actual split logic runs rather than a reimplementation of it.
 */

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn().mockResolvedValue(null)
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const svc = require('../../../services/capTableHealthService');

const COMPANY = 'COMP-2233';

// Two share classes shaped exactly as the live `/share-classes` rows are:
// NO shareClassId, NO safeId. ZeroDB returns numerics as strings (#1220),
// so the share counts are strings here on purpose.
const liveShareClasses = [
  {
    row_id: 'row-sc-1',
    name: 'Series A Preferred',
    type: 'preferred',
    classType: 'preferred',
    companyId: COMPANY,
    authorizedShares: '2000000',
    issuedShares: '1500000',
    pricePerShare: '1.5',
    votesPerShare: '1',
    parValue: '0.0001'
  },
  {
    row_id: 'row-sc-2',
    name: 'Common',
    type: 'common',
    classType: 'common',
    companyId: COMPANY,
    authorizedShares: '8000000',
    issuedShares: '6000000',
    pricePerShare: '0.1',
    votesPerShare: '1',
    parValue: '0.0001'
  }
];

// A SAFE in the same shared `securities` table. It carries safeId/safeType and
// NO authorizedShares — it must be split into `safes`, never counted as a
// share class.
const liveSafe = {
  row_id: 'row-safe-1',
  safeId: 'SAFE-1',
  safeType: 'post-money',
  companyId: COMPANY,
  investorName: 'Acme Ventures',
  investmentAmount: 500000,
  valuationCap: 5000000,
  discountRate: 0.2,
  status: 'funded'
};

// Route the stubbed adapter by model name. The `ShareClass` read returns BOTH
// the share classes AND the SAFE interleaved, because that is what the real
// read of the shared `securities` table does.
const stubSecurities = (rows) => {
  databaseAdapter.find.mockImplementation(async (model) => {
    switch (model) {
      case 'ShareClass':
        return rows;
      default:
        return [];
    }
  });
};

describe('Issue #2233 — gatherCompanyData detects share classes by real row shape', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.find.mockResolvedValue([]);
  });

  it('counts real share-class rows that carry no shareClassId', async () => {
    stubSecurities([...liveShareClasses, liveSafe]);

    const data = await svc.gatherCompanyData(COMPANY);

    // Pre-fix: 0, because every row was dropped by `row.shareClassId && ...`.
    expect(data.shareClasses).toHaveLength(2);
    expect(data.shareClasses.map((sc) => sc.name).sort())
      .toEqual(['Common', 'Series A Preferred']);
  });

  it('splits the SAFE out and never counts it as a share class', async () => {
    stubSecurities([...liveShareClasses, liveSafe]);

    const data = await svc.gatherCompanyData(COMPANY);

    expect(data.safes).toHaveLength(1);
    expect(data.safes[0].safeId).toBe('SAFE-1');
    // The SAFE must not leak into the share-class bucket.
    expect(data.shareClasses.some((sc) => sc.safeId)).toBe(false);
    expect(data.shareClasses.map((sc) => sc.row_id)).not.toContain('row-safe-1');
  });

  it('produces no "No share classes defined" issue for a company with share classes', async () => {
    stubSecurities([...liveShareClasses, liveSafe]);

    const data = await svc.gatherCompanyData(COMPANY);
    const result = svc.computeHealthScore(data);

    expect(result.dimensions.structuralCleanliness.shareClassCount).toBe(2);
    expect(result.dimensions.structuralCleanliness.issues)
      .not.toContain('No share classes defined');
  });

  it('counts share classes in octaCompliance.shareClassCount when stakeholders exist', async () => {
    // octaCompliance only reports shareClassCount once there is at least one
    // stakeholder (it returns early with score 0 otherwise). This is the live
    // field the dashboard renders as "share classes defined" alongside the
    // stakeholder count, so assert it on a populated company.
    databaseAdapter.find.mockImplementation(async (model) => {
      switch (model) {
        case 'ShareClass':
          return [...liveShareClasses, liveSafe];
        case 'Stakeholder':
          return [{ stakeholderId: 'sh-1', companyId: COMPANY, name: 'A', email: 'a@x.com', role: 'founder', shares: '1000' }];
        default:
          return [];
      }
    });

    const data = await svc.gatherCompanyData(COMPANY);
    const result = svc.computeHealthScore(data);

    expect(result.dimensions.octaCompliance.shareClassCount).toBe(2);
  });

  it('still reports no share classes when the company genuinely has none', async () => {
    // Guard against replacing a false-zero with an always-nonzero: a table
    // holding only a SAFE must still yield zero share classes.
    stubSecurities([liveSafe]);

    const data = await svc.gatherCompanyData(COMPANY);

    expect(data.shareClasses).toHaveLength(0);
    expect(data.safes).toHaveLength(1);

    const result = svc.computeHealthScore(data);
    expect(result.dimensions.structuralCleanliness.issues)
      .toContain('No share classes defined');
  });

  it('does not count a SAFE-conversion row (safeId + conversionId) as a share class', async () => {
    // models/SAFEConversion.js also writes to the shared `securities` table and
    // carries safeId; it must not be mistaken for a share class even though it
    // sits alongside them.
    const conversionRow = {
      row_id: 'row-conv-1',
      conversionId: 'CONV-1',
      safeId: 'SAFE-1',
      shareClassId: 'row-sc-1',
      companyId: COMPANY
    };
    stubSecurities([...liveShareClasses, conversionRow]);

    const data = await svc.gatherCompanyData(COMPANY);

    expect(data.shareClasses).toHaveLength(2);
    expect(data.shareClasses.map((sc) => sc.row_id)).not.toContain('row-conv-1');
  });

  it('does not count an equity-plan row (_type: equity_plan) as a share class', async () => {
    // models/EquityPlanModel.js stamps `_type: 'equity_plan'` on its rows in
    // the shared table; those must not inflate the share-class count.
    const planRow = {
      row_id: 'row-plan-1',
      planId: 'PLAN-1',
      _type: 'equity_plan',
      companyId: COMPANY,
      authorizedShares: '1000000'
    };
    stubSecurities([...liveShareClasses, planRow]);

    const data = await svc.gatherCompanyData(COMPANY);

    expect(data.shareClasses).toHaveLength(2);
    expect(data.shareClasses.map((sc) => sc.row_id)).not.toContain('row-plan-1');
  });
});
