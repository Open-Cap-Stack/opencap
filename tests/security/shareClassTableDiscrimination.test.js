/**
 * Issue #1398 — ShareClass reads return SAFEs, SAFE conversions and equity
 * plans as if they were share classes.
 *
 * FOUR models are backed by the one physical `securities` table:
 *
 *   models/ShareClass.js:67       shareClassId    carries companyId
 *   models/SAFE.js:115            safeId          carries companyId
 *   models/SAFEConversion.js:107  conversionId    carries companyId
 *   models/EquityPlanModel.js:32  planId          filters _type on read
 *
 * `EquityPlanModel` stamps and filters a `_type` discriminator. The other three
 * do not use `_type` at all, so a `{ companyId }` filter matches every row any
 * of them wrote. `ShareClass.findByCompany(companyId)` therefore returns SAFEs,
 * SAFE conversions and equity-plan rows alongside real share classes.
 *
 * That feeds two compliance artifacts:
 *   controllers/valuation409AExportController.js:236, :590, :777
 *   services/ocfExportService.js:301
 *
 * A 409A is relied on for strike-price defensibility and an OCF export is a
 * cap-table interchange format consumed by other systems, so foreign row types
 * in the share-class section are not cosmetic.
 *
 * Within-tenant, so NOT a cross-company leak — the companyId filter still
 * works. This is a row-TYPE correctness bug.
 *
 * `findByType` already survives, but by accident: it post-filters on
 * `classType`, which SAFE and conversion rows do not carry. That is luck, not a
 * boundary, so it is pinned here too — the next caller that forgets the
 * post-filter must not silently inherit the bug.
 *
 * This suite covers the READ-SIDE guard. A `_type` backfill across existing
 * rows is deliberately separate (see the issue): inferring an existing row's
 * type means reading its key field, and row counts from zerodbService cannot be
 * trusted until #1082's swallowed-404 marker is checked.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const zerodbService = require('../../services/zerodbService');
const ShareClass = require('../../models/ShareClass');

const COMPANY = 'COMP-1398';

/** A real share class, as models/ShareClass.js writes one. */
const shareClassRow = (overrides = {}) => ({
  shareClassId: 'SC-1',
  companyId: COMPANY,
  name: 'Series A Preferred',
  classType: 'preferred',
  authorizedShares: 1000000,
  dilutedShares: 250000,
  pricePerShare: 2.5,
  ...overrides
});

/** A SAFE, written by models/SAFE.js into the SAME table. */
const safeRow = (overrides = {}) => ({
  safeId: 'SAFE-1',
  companyId: COMPANY,
  investorName: 'Right Side Capital Management',
  investmentAmount: 250000,
  status: 'funded',
  safeType: 'valuation_cap',
  ...overrides
});

/** A SAFE conversion, written by models/SAFEConversion.js into the SAME table. */
const conversionRow = (overrides = {}) => ({
  conversionId: 'CONV-1',
  companyId: COMPANY,
  safeId: 'SAFE-1',
  sharesIssued: 100000,
  pricePerShare: 2.5,
  status: 'approved',
  ...overrides
});

/** An equity plan, written by models/EquityPlanModel.js into the SAME table. */
const equityPlanRow = (overrides = {}) => ({
  planId: 'PLAN-1',
  companyId: COMPANY,
  _type: 'equity_plan',
  planName: '2026 Stock Plan',
  totalShares: 2000000,
  ...overrides
});

/** Serve a fixed row set through the model's own find(), honouring the filter. */
const serve = (rows) => {
  zerodbService.queryTable.mockImplementation(async (_table, { filter = {} } = {}) => {
    const matched = rows.filter((row) =>
      Object.entries(filter).every(([k, v]) => {
        if (v && typeof v === 'object' && Array.isArray(v.$in)) return v.$in.includes(row[k]);
        if (v && typeof v === 'object' && '$ne' in v) return row[k] !== v.$ne;
        return row[k] === v;
      })
    );
    return {
      data: matched.map((row, i) => ({ row_id: `row-${i}`, row_data: { ...row } })),
      total: matched.length
    };
  });
};

/** The mixed table from the issue's reproduction: four rows, one company. */
const mixedTable = () => ([
  shareClassRow(),
  safeRow(),
  conversionRow(),
  equityPlanRow()
]);

describe('Issue #1398: ShareClass reads must return only share classes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('findByCompany', () => {
    it('returns only the share class from a mixed table', async () => {
      // The issue's exact reproduction: four rows for one company written
      // through four models. Pre-fix this returned all four.
      serve(mixedTable());

      const result = await ShareClass.findByCompany(COMPANY);

      expect(result).toHaveLength(1);
      expect(result[0].shareClassId).toBe('SC-1');
    });

    it('excludes SAFEs', async () => {
      serve([shareClassRow(), safeRow()]);

      const result = await ShareClass.findByCompany(COMPANY);

      expect(result.map(r => r.safeId).filter(Boolean)).toHaveLength(0);
      expect(result).toHaveLength(1);
    });

    it('excludes SAFE conversions', async () => {
      serve([shareClassRow(), conversionRow()]);

      const result = await ShareClass.findByCompany(COMPANY);

      expect(result.map(r => r.conversionId).filter(Boolean)).toHaveLength(0);
      expect(result).toHaveLength(1);
    });

    it('excludes equity plans', async () => {
      // #1188's comment credited EquityPlanModel with isolating itself. True of
      // its own reads; it does nothing to stop ShareClass reading its rows.
      serve([shareClassRow(), equityPlanRow()]);

      const result = await ShareClass.findByCompany(COMPANY);

      expect(result.map(r => r.planId).filter(Boolean)).toHaveLength(0);
      expect(result).toHaveLength(1);
    });

    it('returns every real share class, not just the first', async () => {
      // The guard must not become an outage: multiple genuine share classes is
      // the normal case for any company past its first round.
      serve([
        shareClassRow({ shareClassId: 'SC-1', name: 'Common' }),
        safeRow(),
        shareClassRow({ shareClassId: 'SC-2', name: 'Series A Preferred' }),
        conversionRow(),
        shareClassRow({ shareClassId: 'SC-3', name: 'Series B Preferred' })
      ]);

      const result = await ShareClass.findByCompany(COMPANY);

      expect(result).toHaveLength(3);
      expect(result.map(r => r.shareClassId).sort()).toEqual(['SC-1', 'SC-2', 'SC-3']);
    });

    it('still scopes to the requested company', async () => {
      // The tenancy filter must survive the type guard — #1156 converted three
      // `find({})` calls to findByCompany precisely to close a cross-company
      // leak, and that must not regress.
      serve([
        shareClassRow({ shareClassId: 'SC-MINE' }),
        shareClassRow({ shareClassId: 'SC-THEIRS', companyId: 'OTHER-CO' }),
        safeRow()
      ]);

      const result = await ShareClass.findByCompany(COMPANY);

      expect(result).toHaveLength(1);
      expect(result[0].shareClassId).toBe('SC-MINE');
    });

    it('returns an empty array for a company with only foreign row types', async () => {
      // A company that has raised only on SAFEs has no share classes. Honest
      // empty is correct; it must not report the SAFEs as classes.
      serve([safeRow(), conversionRow(), equityPlanRow()]);

      const result = await ShareClass.findByCompany(COMPANY);

      expect(result).toEqual([]);
    });
  });

  describe('findByType', () => {
    it('still filters by classType, and now by row type explicitly', async () => {
      // This survived by accident pre-fix (SAFE rows carry no classType). Pinned
      // so the boundary is deliberate rather than incidental.
      serve([
        shareClassRow({ shareClassId: 'SC-P', classType: 'preferred' }),
        shareClassRow({ shareClassId: 'SC-C', classType: 'common' }),
        safeRow(),
        conversionRow()
      ]);

      const result = await ShareClass.findByType(COMPANY, 'preferred');

      expect(result).toHaveLength(1);
      expect(result[0].shareClassId).toBe('SC-P');
    });

    it('does not return a foreign row that happens to carry a classType', async () => {
      // The accident, made explicit: if any SAFE row ever gains a `classType`
      // field, the old post-filter would have admitted it.
      serve([
        shareClassRow({ shareClassId: 'SC-P', classType: 'preferred' }),
        safeRow({ classType: 'preferred' })
      ]);

      const result = await ShareClass.findByType(COMPANY, 'preferred');

      expect(result).toHaveLength(1);
      expect(result[0].shareClassId).toBe('SC-P');
      expect(result.map(r => r.safeId).filter(Boolean)).toHaveLength(0);
    });
  });

  describe('findByName', () => {
    it('does not return a foreign row sharing a name', async () => {
      serve([
        shareClassRow({ name: 'Series A Preferred' }),
        safeRow({ name: 'Series A Preferred' })
      ]);

      const result = await ShareClass.findByName('Series A Preferred');

      expect(result).toHaveLength(1);
      expect(result[0].shareClassId).toBe('SC-1');
    });
  });

  describe('search', () => {
    it('does not match foreign row types', async () => {
      // `search` read the table with an EMPTY filter, so it saw every row of
      // every type (and every company).
      serve([
        shareClassRow({ name: 'Series A Preferred' }),
        safeRow({ name: 'Series A SAFE' }),
        conversionRow({ name: 'Series A Conversion' })
      ]);

      const result = await ShareClass.search('Series A');

      expect(result).toHaveLength(1);
      expect(result[0].shareClassId).toBe('SC-1');
    });
  });

  describe('findPreferredByCompany', () => {
    it('does not return foreign row types', async () => {
      serve([
        shareClassRow({ shareClassId: 'SC-P', classType: 'preferred', seniorityRank: 1 }),
        safeRow(),
        conversionRow()
      ]);

      const result = await ShareClass.findPreferredByCompany(COMPANY);

      expect(result.every(r => Boolean(r.shareClassId))).toBe(true);
      expect(result.map(r => r.safeId).filter(Boolean)).toHaveLength(0);
    });
  });

  describe('cap-table math', () => {
    it('calculateFullyDiluted does not count SAFE or plan rows as shares', async () => {
      // This feeds fully-diluted share counts, which every ownership
      // percentage and the 409A per-share math divide by. Counting a SAFE's
      // or an equity plan's share figures here inflates the denominator and
      // understates every real holder's ownership.
      serve([
        shareClassRow({ shareClassId: 'SC-1', outstandingShares: 500000, reservedShares: 100000 }),
        safeRow({ outstandingShares: 999999, reservedShares: 999999 }),
        equityPlanRow({ outstandingShares: 2000000, reservedShares: 2000000 })
      ]);

      const total = await ShareClass.calculateFullyDiluted(COMPANY);

      expect(total).toBe(600000);
    });

    it('getOwnershipBreakdown percentages are computed from share classes only', async () => {
      serve([
        shareClassRow({ shareClassId: 'SC-C', classType: 'common', outstandingShares: 800000, reservedShares: 0 }),
        shareClassRow({ shareClassId: 'SC-P', classType: 'preferred', outstandingShares: 200000, reservedShares: 0 }),
        safeRow({ classType: 'preferred', outstandingShares: 1000000, reservedShares: 0 })
      ]);

      const result = await ShareClass.getOwnershipBreakdown(COMPANY);

      // Without the guard the SAFE's 1,000,000 would both inflate
      // fullyDiluted and be attributed to the preferred bucket.
      expect(result.fullyDiluted).toBe(1000000);
      expect(result.breakdown.common.shares).toBe(800000);
      expect(result.breakdown.common.percentage).toBeCloseTo(80, 1);
      expect(result.breakdown.preferred.shares).toBe(200000);
      expect(result.breakdown.preferred.percentage).toBeCloseTo(20, 1);
    });
  });

  describe('findByShareClassId', () => {
    it('still finds a real share class by its id', async () => {
      serve(mixedTable());

      const result = await ShareClass.findByShareClassId('SC-1');

      expect(result).toBeTruthy();
      expect(result.shareClassId).toBe('SC-1');
    });
  });
});
