'use strict';

/**
 * Issue #1904 — the custom report builder aggregated WRAPPED ZeroDB rows, so
 * every SUM/AVG/MIN/MAX reported 0 or null while COUNT reported the correct
 * number of rows.
 *
 * `zerodbService.queryTable` returns the raw response body:
 *
 *     { data: [ { row_id, table_name, row_data: { ...fields } } ], total }
 *
 * Field values live inside `row_data`. The aggregation engine reads
 * `row[agg.field]` and `row[groupByField]` at the top level, which on a wrapped
 * row is `undefined`. `calculateAggregation` then drops undefined values before
 * reducing, so `SUM` reduced an empty array to its `0` seed — no throw, no
 * warning, just zeros.
 *
 * WHY THESE FIXTURES AND NOT THE EXISTING ONES
 *
 * tests/security/customReportScoping.test.js (#916) is 16 passing tests over
 * these same two functions, including one named "post-filters another tenant
 * rows out of the result". It passes on this bug because its fixture is
 * idealized — bare `{ companyId, name, shares }` rows, a shape ZeroDB never
 * returns. The `r?.row_data || r` fallback in the post-filter makes a flat
 * fixture work for the question that suite asks (which rows survive), so the
 * suite is a correct test of scoping and structurally silent about payload
 * depth.
 *
 * So every fixture below is in the REAL wrapped shape, and every assertion is
 * on a specific measured number rather than on "not zero" — a `toBeTruthy()`
 * here would pass against a `"075000"`-style concatenation (#1811's family) and
 * against a partially-correct unwrap.
 *
 * The flat-row cases are kept deliberately too: this service is called with
 * already-flat rows elsewhere (`performInMemoryAggregation` is reachable
 * directly), so accepting both shapes is the contract, not a convenience.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  initialize: jest.fn(),
}));

jest.mock('../../services/queryBuilderService', () => ({
  validateField: jest.fn(() => true),
  buildFilterQuery: jest.fn(() => ({})),
}));

const zeroDbService = require('../../services/zerodbService');
const aggregation = require('../../services/reportAggregationService');

const CO = 'COMP-1904';
const OTHER_CO = 'COMP-1904-OTHER';

/**
 * Two real ISO grants — 75,000 and 25,000 shares — plus one RSU, in the shape
 * ZeroDB actually returns. 75,000 is #1873's own example grant size.
 */
const wrappedGrants = {
  data: [
    {
      row_id: 'f1b2c3d4',
      table_name: 'equity_grants',
      row_data: {
        companyId: CO, grantId: 'GRANT-A', grantType: 'ISO',
        numberOfShares: 75000, strikePrice: 0.25,
      },
    },
    {
      row_id: 'a9b8c7d6',
      table_name: 'equity_grants',
      row_data: {
        companyId: CO, grantId: 'GRANT-B', grantType: 'ISO',
        numberOfShares: 25000, strikePrice: 0.25,
      },
    },
    {
      row_id: 'e5f6a7b8',
      table_name: 'equity_grants',
      row_data: {
        companyId: CO, grantId: 'GRANT-C', grantType: 'RSU',
        numberOfShares: 10000, strikePrice: 0,
      },
    },
  ],
  total: 3,
};

const sumReport = {
  reportId: 'r-1904',
  dataSources: ['equity_grants'],
  fields: ['grantType', 'numberOfShares'],
  aggregations: [{ function: 'SUM', field: 'numberOfShares', alias: 'totalShares' }],
};

describe('Issue #1904 — aggregation reads row_data, not the ZeroDB wrapper', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zeroDbService.queryTable.mockResolvedValue(wrappedGrants);
  });

  describe('executeReport over real wrapped rows', () => {
    it('SUMs the real share counts instead of reporting 0', async () => {
      const results = await aggregation.executeReport(sumReport, {}, CO);

      // 75,000 + 25,000 + 10,000. Was 0.
      expect(results).toEqual([{ totalShares: 110000 }]);
    });

    it('AVGs over the real values', async () => {
      const results = await aggregation.executeReport(
        { ...sumReport, aggregations: [{ function: 'AVG', field: 'numberOfShares', alias: 'avgShares' }] },
        {}, CO
      );

      expect(results).toEqual([{ avgShares: 110000 / 3 }]);
    });

    it('MIN and MAX return real values, not null', async () => {
      const results = await aggregation.executeReport(
        {
          ...sumReport,
          aggregations: [
            { function: 'MIN', field: 'numberOfShares', alias: 'smallest' },
            { function: 'MAX', field: 'numberOfShares', alias: 'largest' },
          ],
        },
        {}, CO
      );

      // Both were null, because every value was filtered out as undefined.
      expect(results[0].smallest).toBe(10000);
      expect(results[0].largest).toBe(75000);
    });

    it('DISTINCT_COUNT counts real distinct values, not one undefined', async () => {
      const results = await aggregation.executeReport(
        { ...sumReport, aggregations: [{ function: 'DISTINCT_COUNT', field: 'grantType', alias: 'types' }] },
        {}, CO
      );

      // ISO and RSU. Was 0 — every value dropped before the Set was built.
      expect(results).toEqual([{ types: 2 }]);
    });

    it('GROUP BY keys on the real field instead of collapsing to one "" group', async () => {
      const results = await aggregation.executeReport(
        { ...sumReport, groupBy: ['grantType'] }, {}, CO
      );

      // Was a single [{ grantType: "", totalShares: 0 }].
      expect(results).toHaveLength(2);

      const byType = Object.fromEntries(results.map((r) => [r.grantType, r.totalShares]));
      expect(byType).toEqual({ ISO: 100000, RSU: 10000 });
    });

    it('COUNT keeps reporting the right number of rows', async () => {
      // COUNT was the one aggregation that always worked — it counts rows and
      // never reads a field — which is why the broken report looked healthy.
      // Pinned so the unwrap cannot regress it in the other direction.
      const results = await aggregation.executeReport(
        { ...sumReport, aggregations: [{ function: 'COUNT', field: 'grantId', alias: 'n' }] },
        {}, CO
      );

      expect(results).toEqual([{ n: 3 }]);
    });

    it('a report with no aggregations is not a list of empty objects', async () => {
      const results = await aggregation.executeReport(
        { ...sumReport, aggregations: [] }, {}, CO
      );

      // performGlobalAggregation returns one object; with no aggregations
      // configured there is nothing to put in it. The point of this assertion
      // is the GROUP BY variant below — a projection path that returned [{}].
      const grouped = await aggregation.executeReport(
        { ...sumReport, aggregations: [], groupBy: ['grantId'] }, {}, CO
      );

      expect(results).toEqual([{}]);
      expect(grouped.map((r) => r.grantId).sort())
        .toEqual(['GRANT-A', 'GRANT-B', 'GRANT-C']);
    });
  });

  describe('the platform-wide (admin-resolved) scope', () => {
    it('no longer throws on a grouped report', async () => {
      // `undefined` means platform-wide. That branch passed the raw
      // `{ data, total }` object straight through, so performGroupedAggregation's
      // `data.map` threw "data.map is not a function", surfacing as a 500.
      await expect(
        aggregation.executeReport({ ...sumReport, groupBy: ['grantType'] }, {}, undefined)
      ).resolves.toBeDefined();
    });

    it('aggregates the same real values as a scoped read', async () => {
      const results = await aggregation.executeReport(sumReport, {}, undefined);

      expect(results).toEqual([{ totalShares: 110000 }]);
    });
  });

  describe('scoping is unchanged (#916 must still hold on wrapped rows)', () => {
    it('drops another tenant rows before aggregating them', async () => {
      zeroDbService.queryTable.mockResolvedValue({
        data: [
          {
            row_id: 'mine',
            row_data: { companyId: CO, grantType: 'ISO', numberOfShares: 1000 },
          },
          {
            row_id: 'victim',
            row_data: { companyId: OTHER_CO, grantType: 'ISO', numberOfShares: 500000 },
          },
        ],
        total: 2,
      });

      const results = await aggregation.executeReport(sumReport, {}, CO);

      // The foreign 500,000 must not be in the total. Before the fix this read
      // 0, which "passed" the exfiltration question for the wrong reason.
      expect(results).toEqual([{ totalShares: 1000 }]);
    });

    it('still REFUSES a null scope', async () => {
      await expect(aggregation.executeReport(sumReport, {}, null))
        .rejects.toThrow(/company scope/i);
      expect(zeroDbService.queryTable).not.toHaveBeenCalled();
    });
  });

  describe('executeAggregation returns flat rows', () => {
    it('unwraps row_data for a scoped read', async () => {
      const rows = await aggregation.executeAggregation('equity_grants', [], CO);

      expect(rows).toHaveLength(3);
      expect(rows[0].numberOfShares).toBe(75000);
      expect(rows[0].row_data).toBeUndefined();
    });

    it('returns an array, not the raw response object, for a platform-wide read', async () => {
      const rows = await aggregation.executeAggregation('equity_grants', [], undefined);

      expect(Array.isArray(rows)).toBe(true);
      expect(rows.map((r) => r.grantId)).toEqual(['GRANT-A', 'GRANT-B', 'GRANT-C']);
    });

    it('still REFUSES a null scope', async () => {
      await expect(aggregation.executeAggregation('equity_grants', [], null))
        .rejects.toThrow(/company scope/i);
    });
  });

  describe('already-flat rows keep working', () => {
    // The shape #916 fixtures use, and the shape a direct
    // performInMemoryAggregation caller passes. Must pass through untouched.
    const flatRows = [
      { companyId: CO, grantType: 'ISO', numberOfShares: 4000 },
      { companyId: CO, grantType: 'RSU', numberOfShares: 1000 },
    ];

    it('aggregates a bare array of flat rows', async () => {
      zeroDbService.queryTable.mockResolvedValue(flatRows);

      const results = await aggregation.executeReport(sumReport, {}, CO);

      expect(results).toEqual([{ totalShares: 5000 }]);
    });

    it('aggregates a { data } envelope of flat rows', async () => {
      zeroDbService.queryTable.mockResolvedValue({ data: flatRows, total: 2 });

      const results = await aggregation.executeReport(sumReport, {}, CO);

      expect(results).toEqual([{ totalShares: 5000 }]);
    });

    it('groups flat rows on the real key', async () => {
      zeroDbService.queryTable.mockResolvedValue(flatRows);

      const results = await aggregation.executeReport(
        { ...sumReport, groupBy: ['grantType'] }, {}, CO
      );

      expect(Object.fromEntries(results.map((r) => [r.grantType, r.totalShares])))
        .toEqual({ ISO: 4000, RSU: 1000 });
    });
  });

  describe('degenerate reads', () => {
    it('an empty result set aggregates to an empty report, not a throw', async () => {
      zeroDbService.queryTable.mockResolvedValue({ data: [], total: 0 });

      await expect(aggregation.executeReport(sumReport, {}, CO)).resolves.toEqual([]);
    });

    it('a row with no row_data is passed through rather than dropped', async () => {
      zeroDbService.queryTable.mockResolvedValue({
        data: [{ companyId: CO, grantType: 'ISO', numberOfShares: 7 }],
        total: 1,
      });

      const results = await aggregation.executeReport(sumReport, {}, CO);

      expect(results).toEqual([{ totalShares: 7 }]);
    });
  });
});
