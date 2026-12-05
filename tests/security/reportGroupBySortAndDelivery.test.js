/**
 * Issue #2051 — "top N by shares" returned the WRONG N ROWS.
 *
 * (#2189: this file originally also carried a "part 2" for the 'sent' delivery
 * status on models/ReportExecution, read from services/reportSchedulingService
 * source. That report-scheduling subsystem was dead code and has been deleted,
 * so part 2 went with it. Only the aggregation-sorting half remains.)
 *
 * `performGroupedAggregation` reconstructed each group's values with
 * `groupKey.split('|')`, which yields strings unconditionally. When
 * `sortBy.field` is one of the `groupBy` fields, the comparator then compared
 * share counts lexicographically:
 *
 *     '9000000' < '10000000'  ->  false
 *      9000000  <  10000000   ->  true
 *
 * And `limit` slices AFTER the sort, so this is not a cosmetic ordering bug.
 * Measured on the real method before the fix — top 2 by shares over
 * 9,000,000 / 10,000,000 / 2,000,000:
 *
 *     returned [9000000, 2000000]      <- largest holder EXCLUDED
 *     correct  [10000000, 9000000]
 *
 * THE NON-VACUITY HAZARD. A test that sorts [1,2,3] and finds them ordered
 * passes with the bug present, and so does one asserting `results.sort` was
 * called. The assertion has to be the specific inversion AND the membership
 * of the limited slice, because membership is the customer-visible half.
 *
 * WHY `calculateAggregation` BEING CLEAN MATTERS. It wraps everything in
 * `parseFloat`, so aggregate aliases (`sum_x`) always sorted correctly. That
 * is a visible control which stops a reader looking further — the #1094/#1147
 * shape — and is why the groupBy path survived review.
 */

const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

const svcModule = require(path.join(repoRoot, 'services/reportAggregationService'));
const aggregationService = svcModule.default || svcModule;

// #2189: the #2051 part-2 delivery-status half of this file exercised
// models/ReportExecution and read services/reportSchedulingService.js source.
// That whole report-scheduling subsystem is dead (no route, no job, no caller)
// and was deleted, so part 2 and the ReportExecution require are removed with
// it. Part 1 below tests reportAggregationService, which is live and unchanged.

/** Count aggregation, so every config below is a valid report. */
const COUNT_H = [{ function: 'COUNT', field: 'holder', alias: 'n' }];

const group = (data, config) =>
  aggregationService.performGroupedAggregation(data, { aggregations: COUNT_H, ...config });

describe('#2051 part 1 — grouped report sorting', () => {
  const HOLDERS = [
    { holder: 'Alice', shares: 9000000 },
    { holder: 'Bob', shares: 10000000 },
    { holder: 'Carol', shares: 2000000 },
  ];

  it('a top-2-by-shares report returns the two LARGEST holders', () => {
    // THE TEST THAT MATTERS. Pre-fix this returned [9000000, 2000000] — the
    // largest holder excluded outright, not merely mis-ordered.
    const out = group(HOLDERS, {
      groupBy: ['shares'],
      sortBy: { field: 'shares', order: 'DESC' },
      limit: 2,
    });
    expect(out.map((r) => r.shares)).toEqual([10000000, 9000000]);
  });

  it('preserves the group value TYPE, so downstream consumers see a number', () => {
    // Fixing only the comparator would leave every rendered report cell a
    // string. The original `row[field]` is in scope at the grouping site, so
    // the real value is kept rather than coerced — no guess about whether a
    // column is numeric, and a textual group stays textual.
    const out = group(HOLDERS, { groupBy: ['shares'], sortBy: { field: 'shares', order: 'DESC' } });
    for (const row of out) expect(typeof row.shares).toBe('number');
  });

  it('orders ASCENDING correctly too, not just DESC', () => {
    const out = group(HOLDERS, { groupBy: ['shares'], sortBy: { field: 'shares', order: 'ASC' } });
    expect(out.map((r) => r.shares)).toEqual([2000000, 9000000, 10000000]);
  });

  it('sorts numeric STRINGS numerically, which type preservation alone cannot fix', () => {
    // ZeroDB has no column types, so a stored value can arrive as '9000000'
    // even though the writer meant a number (#1811/#1784). There was never a
    // number to preserve here, so the comparator has to carry this case.
    const out = group([
      { holder: 'A', shares: '9000000' },
      { holder: 'B', shares: '10000000' },
      { holder: 'C', shares: '2000000' },
    ], { groupBy: ['shares'], sortBy: { field: 'shares', order: 'DESC' }, limit: 2 });
    expect(out.map((r) => r.shares)).toEqual(['10000000', '9000000']);
  });

  it('still sorts NAMES lexicographically — the numeric path must not capture text', () => {
    // A comparator that coerced everything would make every name NaN and
    // collapse the order. This is the cry-wolf direction.
    const out = group([{ holder: 'Carol' }, { holder: 'alice' }, { holder: 'Bob' }], {
      groupBy: ['holder'], sortBy: { field: 'holder', order: 'ASC' },
    });
    expect(out.map((r) => r.holder)).toEqual(['Bob', 'Carol', 'alice']);
  });

  describe('a MIXED column keeps a coherent order', () => {
    const MIXED = [
      { holder: 'A', shares: 9000000 },
      { holder: 'B', shares: 'unknown' },
      { holder: 'C', shares: 10000000 },
    ];

    /**
     * My FIRST fix compared numerically when both operands were numeric and
     * lexicographically otherwise. That is not transitive, so the three
     * pairwise verdicts on this input cannot all be satisfied and `sort`
     * returned the array unchanged:
     *
     *     [9000000, 'unknown', 10000000]  DESC  ->  unchanged
     *
     * Caught by this test, not by reading. An incoherent comparator is the
     * quiet version of the original bug.
     */
    it('numerics are correctly ordered among themselves, DESC', () => {
      const out = group(MIXED, { groupBy: ['shares'], sortBy: { field: 'shares', order: 'DESC' } });
      const numerics = out.map((r) => r.shares).filter((v) => typeof v === 'number');
      expect(numerics).toEqual([10000000, 9000000]);
    });

    it('numerics are correctly ordered among themselves, ASC', () => {
      const out = group(MIXED, { groupBy: ['shares'], sortBy: { field: 'shares', order: 'ASC' } });
      const numerics = out.map((r) => r.shares).filter((v) => typeof v === 'number');
      expect(numerics).toEqual([9000000, 10000000]);
    });

    it('a non-numeric group never occupies a ranked slot, in EITHER direction', () => {
      // The reason numerics lead both ways: 'unknown' must not displace a real
      // figure from the top of a "top N by shares" report.
      for (const order of ['ASC', 'DESC']) {
        const out = group(MIXED, { groupBy: ['shares'], sortBy: { field: 'shares', order }, limit: 2 });
        expect(out.map((r) => r.shares)).not.toContain('unknown');
        expect(out).toHaveLength(2);
      }
    });
  });

  it('sorting by an AGGREGATION ALIAS still works — the path that was already correct', () => {
    // `calculateAggregation` wraps in parseFloat, so this never broke. Pinned
    // so the fix cannot regress the half that was fine.
    const out = aggregationService.performGroupedAggregation([
      { holder: 'A', v: 1 }, { holder: 'A', v: 2 }, { holder: 'B', v: 9 },
    ], {
      groupBy: ['holder'],
      aggregations: [{ function: 'SUM', field: 'v', alias: 'sum_v' }],
      sortBy: { field: 'sum_v', order: 'DESC' },
    });
    expect(out.map((r) => r.sum_v)).toEqual([9, 3]);
  });

  it('groups on a MULTI-field groupBy without losing either value', () => {
    // The captured-values map is keyed by the joined string, so a multi-field
    // group has to round-trip both positions.
    const out = group([
      { holder: 'A', shares: 10, cls: 'Common' },
      { holder: 'B', shares: 2, cls: 'Preferred' },
    ], { groupBy: ['cls', 'shares'], sortBy: { field: 'shares', order: 'DESC' } });
    expect(out.map((r) => [r.cls, r.shares])).toEqual([['Common', 10], ['Preferred', 2]]);
  });
});
