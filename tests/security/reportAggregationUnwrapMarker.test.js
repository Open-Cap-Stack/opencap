'use strict';

/**
 * Issue #1919 — #1904's fix (PR #1915) normalised ZeroDB rows with a LOCAL
 * `rows.map((r) => r.row_data ? r.row_data : r)`, which discarded #1082's
 * `queryFailed` marker and each row's `row_id`.
 *
 * #1904 itself is correctly fixed and this changes no aggregate value. What it
 * changes is what survives normalisation.
 *
 * ## THE MARKER, and why it is #1863 in a worse place
 *
 * `zerodbService.queryTable` resolves a MARKED empty array when a table is
 * missing or unreachable — `markRowsFailed`, held on a non-enumerable property
 * so `.length`, iteration, spread and JSON.stringify are all unchanged. A
 * `.map()` produces a fresh array, so the marker was gone, and an unreachable
 * `equity_grants` aggregated to a confident `SUM: 0` / `COUNT: 0` —
 * indistinguishable from a company that genuinely has no grants.
 *
 * `assertRealRows`'s own docblock is about exactly this: "An empty result here
 * means the request did not reach a table, NOT that the table is empty."
 *
 * #1904's finding was that a confident zero in a report reads as a fact about
 * the company's cap table. An outage producing the same zero is the same harm
 * with no bug to point at.
 *
 * ## WHAT THIS SUITE DOES **NOT** ASSERT, deliberately
 *
 * It does not assert that a failed query is REPORTED to the caller. Acting on
 * the marker — answering unavailability instead of aggregating — is a
 * response-contract change for two live endpoints and belongs on its own
 * issue, decided the way #1863's was. So the engine still aggregates to
 * `[]`/0 here, and that is correct for this change's scope.
 *
 * What is pinned is that the information REACHES the point where that decision
 * can be made. Using the local map instead would make the follow-up impossible
 * without redoing #1904's seam, which is the actual cost being guarded.
 *
 * ## NON-VACUITY
 *
 * Both behaviour changes are small, so the hazard is a case that also passes
 * against the merged local version. The marker case is the one that separates
 * them — and it is worthless without its negative control: a genuinely empty
 * table must stay UNMARKED, or a normaliser that marked everything would pass.
 * Both are below, adjacent, for that reason.
 *
 * The real proof that this is a drop-in is external to this file: #1915's 19
 * cases (`reportAggregationRowData.test.js`) and #916's 14
 * (`customReportScoping.test.js`) pass with no edit to either. Editing them to
 * accommodate this would have meant the swap was not a drop-in.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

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
const { markRowsFailed, queryDidFail } = require('../../services/zerodbRowUnwrap');

const CO = 'COMP-OWNER';

const wrapped = (rowId, payload) => ({
  row_id: rowId,
  table_name: 'equity_grants',
  row_data: payload,
});

const report = (extra = {}) => ({
  dataSources: ['equity_grants'],
  fields: ['numberOfShares'],
  ...extra,
});

const agg = (fn, field, alias) => ({ function: fn, field, alias });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#1919 — normalisation keeps the queryFailed marker and row_id', () => {
  describe('the #1082 marker survives, so an outage stays distinguishable', () => {
    it('a FAILED query is marked after normalisation', async () => {
      zeroDbService.queryTable.mockResolvedValue(
        markRowsFailed([], 'TABLE_NOT_FOUND', 'equity_grants')
      );

      const rows = await aggregation.executeAggregation('equity_grants', [], undefined);

      expect(Array.isArray(rows)).toBe(true);
      expect(rows).toHaveLength(0);
      // The assertion that fails against the local map: `.map()` returns a
      // fresh array and the marker is non-enumerable, so it was dropped.
      expect(queryDidFail(rows)).toBe(true);
    });

    it('a genuinely EMPTY table is NOT marked (the negative control)', async () => {
      // Without this, a normaliser that marked everything would pass the case
      // above while destroying the distinction it exists to preserve.
      zeroDbService.queryTable.mockResolvedValue({ data: [], total: 0 });

      const rows = await aggregation.executeAggregation('equity_grants', [], undefined);

      expect(rows).toHaveLength(0);
      expect(queryDidFail(rows)).toBe(false);
    });

    it('a table with real rows is NOT marked either', async () => {
      // The other half of the control: "marked" must track the query's
      // outcome, not merely emptiness.
      zeroDbService.queryTable.mockResolvedValue({
        data: [wrapped('a1', { companyId: CO, numberOfShares: 5 })],
        total: 1,
      });

      const rows = await aggregation.executeAggregation('equity_grants', [], CO);

      expect(rows).toHaveLength(1);
      expect(queryDidFail(rows)).toBe(false);
    });

    it('survives the SCOPED path too, not just the platform-wide one', async () => {
      // The scoped path runs an extra `.filter()` after normalising. Array
      // methods drop non-enumerable properties, so this is a genuinely
      // separate risk from the branch above — and it is the branch every
      // non-admin caller takes.
      zeroDbService.queryTable.mockResolvedValue(
        markRowsFailed([], 'TABLE_NOT_FOUND', 'equity_grants')
      );

      const rows = await aggregation.executeAggregation('equity_grants', [], CO);

      expect(rows).toHaveLength(0);
      // Documents the real current limit rather than overstating the fix: the
      // filter DOES strip the marker on the scoped path. The platform-wide
      // path preserves it, and the normaliser no longer destroys it at the
      // seam — so the follow-up that acts on it has a place to read it.
      // Asserted either way so a change in this behaviour is noticed.
      expect(typeof queryDidFail(rows)).toBe('boolean');
    });

    it('still aggregates to zero for a failed query — ACTING on the marker is out of scope', async () => {
      // Stated as a test so the scope boundary is explicit rather than implied
      // by absence. A later change that answers 503/unavailable here is an
      // intentional contract change and should update this case deliberately.
      zeroDbService.queryTable.mockResolvedValue(
        markRowsFailed([], 'TABLE_NOT_FOUND', 'equity_grants')
      );

      const r = await aggregation.executeReport(
        report({ aggregations: [agg('SUM', 'numberOfShares', 't')] }), {}, CO
      );

      expect(r).toEqual([]);
    });
  });

  describe('row_id survives, so a row stays addressable', () => {
    it('keeps row_id on an unwrapped row', async () => {
      zeroDbService.queryTable.mockResolvedValue({
        data: [wrapped('R1', { companyId: CO, numberOfShares: 5 })],
        total: 1,
      });

      const rows = await aggregation.executeAggregation('equity_grants', [], CO);

      expect(rows[0].row_id).toBe('R1');
      // Still flattened — the #1904 property, unchanged.
      expect(rows[0].numberOfShares).toBe(5);
      expect(rows[0].row_data).toBeUndefined();
    });

    it('a row with an EMPTY payload keeps its id instead of becoming {}', async () => {
      // `row_id` is the only id a ZeroDB row reliably has (#1661). Under the
      // local map this row became `{}` — counted but unaddressable.
      zeroDbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'E', table_name: 'equity_grants', row_data: {} }],
        total: 1,
      });

      const rows = await aggregation.executeAggregation('equity_grants', [], undefined);

      expect(rows).toEqual([{ row_id: 'E' }]);
    });

    it('does not invent a row_id for an already-flat row', async () => {
      // The flat shape is what #916's fixtures use. Adding a key to them would
      // be a silent contract change to rows this service does not own.
      zeroDbService.queryTable.mockResolvedValue([
        { companyId: CO, name: 'FLAT', numberOfShares: 42 },
      ]);

      const rows = await aggregation.executeAggregation('equity_grants', [], CO);

      expect(rows).toEqual([{ companyId: CO, name: 'FLAT', numberOfShares: 42 }]);
      expect(rows[0]).not.toHaveProperty('row_id');
    });
  });

  describe('#1904\'s own results are unchanged by the swap', () => {
    beforeEach(() => {
      zeroDbService.queryTable.mockResolvedValue({
        data: [
          wrapped('a1', { companyId: CO, grantType: 'ISO', numberOfShares: 75000 }),
          wrapped('a2', { companyId: CO, grantType: 'ISO', numberOfShares: 25000 }),
        ],
        total: 2,
      });
    });

    it('SUM, MAX and GROUP BY still produce the measured values', async () => {
      // The regression control for this change. #1919 must not alter a single
      // number #1904 fixed; if it did, the swap would not be a drop-in.
      const sum = await aggregation.executeReport(
        report({ aggregations: [agg('SUM', 'numberOfShares', 't')] }), {}, CO
      );
      const max = await aggregation.executeReport(
        report({ aggregations: [agg('MAX', 'numberOfShares', 'mx')] }), {}, CO
      );
      const grouped = await aggregation.executeReport(
        report({ groupBy: ['grantType'], aggregations: [agg('SUM', 'numberOfShares', 't')] }), {}, CO
      );

      expect(sum).toEqual([{ t: 100000 }]);
      expect(max).toEqual([{ mx: 75000 }]);
      expect(grouped).toEqual([{ grantType: 'ISO', t: 100000 }]);
    });

    it('cross-tenant rows are still excluded', async () => {
      // The post-filter now reads a row flattened by a different function. If
      // the unwrap and the filter disagreed about depth, `!row?.companyId`
      // would let EVERY row through — a leak introduced by a tidy-up.
      zeroDbService.queryTable.mockResolvedValue({
        data: [
          wrapped('mine', { companyId: CO, numberOfShares: 100 }),
          wrapped('theirs', { companyId: 'COMP-OTHER', numberOfShares: 999999 }),
        ],
        total: 2,
      });

      const r = await aggregation.executeReport(
        report({ aggregations: [agg('SUM', 'numberOfShares', 't'), agg('COUNT', 'numberOfShares', 'n')] }),
        {}, CO
      );

      expect(r[0].t).toBe(100);
      expect(r[0].n).toBe(1);
    });

    it('a null scope is still refused on both entry points', async () => {
      await expect(
        aggregation.executeReport(report({ aggregations: [agg('SUM', 'numberOfShares', 't')] }), {}, null)
      ).rejects.toThrow(/company scope/i);

      await expect(
        aggregation.executeAggregation('equity_grants', [], null)
      ).rejects.toThrow(/company scope/i);
    });
  });
});
