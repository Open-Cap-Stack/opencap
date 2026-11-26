/**
 * Issue #1509 — three more data-forge API errors in
 * dataProcessing.processFinancialData, unmasked once #1480 fixed the
 * DataFrame construction.
 *
 * All three had never executed before, because the `DataFrame.fromArray`
 * TypeError fired first. They are asserted here against REAL data-forge, not
 * the mock in dataProcessing.test.js — that mock's `groupBy` returns a
 * DataFrame-shaped object where the library returns a SERIES, so it would
 * certify a non-fix. (Which is the same mock-mirrors-the-code problem #1480
 * exposed, in a second place.)
 *
 * 1. `.parseFloats(['revenue', 'expenses', 'assets', 'liabilities'])` requires
 *    every value to be a string, and financial data arrives as numbers:
 *
 *        new DataFrame([{revenue:'100'}]).parseFloats(['revenue'])  -> works
 *        new DataFrame([{revenue:100}]).parseFloats(['revenue'])    -> throws
 *
 *    WHY DROPPING IT IS THE RIGHT CALL, not a guess. #1509 flagged that
 *    `loadCSVData` produces string-valued rows, so `parseFloats` might be
 *    correct for a CSV-sourced caller. Traced it: `loadCSVData` feeds
 *    `processCSVFile`, which NEVER calls `processFinancialData`. This method
 *    only ever receives a caller-supplied array, with no string guarantee —
 *    so the coercion is unconditionally wrong here, and no real source depends
 *    on it. Numeric fields are instead coerced defensively, which handles both
 *    a numeric caller and a string-valued one.
 *
 * 2/3. `aggregateByMonth` / `aggregateByQuarter` return
 *    `data.groupBy(...).select(...)` — a Series of objects, not a DataFrame.
 *    The summary block then calls `processedData.getSeries('date')`, which
 *    does not exist on a Series.
 *
 *    AND `getSeries('date')` IS WRONG FOR A SECOND REASON the issue did not
 *    name: the aggregate's rows are `{period, revenue, expenses,
 *    record_count}` — there is NO `date` field left. So wrapping the Series
 *    back into a DataFrame would fix the TypeError and still produce
 *    `dateRange: {start: undefined, end: undefined}`. That settles #1509's
 *    open design question: the summary must be computed from the
 *    PRE-aggregation frame, where `date` still exists, rather than from the
 *    aggregate.
 *
 *    `totalRecords` moves with it, and that is the correct reading too: the
 *    caller asked how many records were processed, not how many monthly
 *    buckets they fell into — and `record_count` already carries the
 *    per-bucket figure.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('axios', () => {
  const instance = {
    get: jest.fn(), post: jest.fn(), put: jest.fn(),
    patch: jest.fn(), delete: jest.fn(),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  };
  return { ...instance, create: jest.fn(() => instance) };
});
jest.mock('../../../services/streamingService', () => ({
  publishEvent: jest.fn(async () => ({})),
}));

const dataProcessing = require('../../../services/dataProcessing');

/** Numeric rows — the normal shape for financial data, and defect #1. */
const NUMERIC_ROWS = [
  { revenue: 1000, expenses: 400, assets: 5000, liabilities: 2000, equity: 3000, date: '2026-01-15' },
  { revenue: 1500, expenses: 600, assets: 6000, liabilities: 2200, equity: 3800, date: '2026-02-20' },
  { revenue: 2000, expenses: 900, assets: 7000, liabilities: 2500, equity: 4500, date: '2026-03-10' },
];

describe('#1509 defect 1: numeric financial fields must not crash parseFloats', () => {
  it('processes number-valued rows, which is the normal case', async () => {
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS);

    expect(result).toBeDefined();
    expect(Array.isArray(result.processedData)).toBe(true);
  });

  it('still processes string-valued rows, so a CSV-shaped caller keeps working', async () => {
    // The coercion must be defensive, not simply deleted: a caller handing
    // over CSV-sourced strings must still get numbers out.
    const result = await dataProcessing.processFinancialData([
      { revenue: '1000', expenses: '400', assets: '5000', liabilities: '2000', equity: '3000', date: '2026-01-15' },
    ]);

    expect(result).toBeDefined();
    expect(typeof result.processedData[0].revenue).toBe('number');
    expect(result.processedData[0].revenue).toBe(1000);
  });

  it('tolerates a mixed and a null-valued row rather than throwing', async () => {
    const result = await dataProcessing.processFinancialData([
      { revenue: 1000, expenses: '400', assets: null, liabilities: undefined, date: '2026-01-15' },
    ]);
    expect(result).toBeDefined();
  });

  it('drops a negative-revenue row, preserving the existing where() rule', async () => {
    // The method already filtered `row.revenue !== null && row.revenue >= 0`.
    // That rule had never run; it must survive the fix rather than being lost
    // with the parseFloats chain it was attached to.
    const result = await dataProcessing.processFinancialData([
      ...NUMERIC_ROWS,
      { revenue: -50, expenses: 10, date: '2026-04-01' },
    ]);

    expect(result.processedData.every((r) => r.revenue >= 0)).toBe(true);
  });
});

describe('#1509 defects 2/3: the summary survives aggregation', () => {
  it('returns a usable dateRange for monthly aggregation', async () => {
    /**
     * The headline failure: previously
     * `TypeError: processedData.getSeries is not a function`.
     *
     * And asserting the VALUES, not just the absence of a throw — the
     * aggregate has no `date` field, so a fix that merely wrapped the Series
     * back into a DataFrame would return `{start: undefined, end: undefined}`
     * and pass a weaker test.
     */
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS, {
      aggregationLevel: 'monthly',
    });

    expect(result.summary.dateRange.start).toBeDefined();
    expect(result.summary.dateRange.end).toBeDefined();
    expect(new Date(result.summary.dateRange.start).getTime())
      .toBeLessThanOrEqual(new Date(result.summary.dateRange.end).getTime());
  });

  it('returns a usable dateRange for quarterly aggregation', async () => {
    // Defect 3 is structurally identical, and fixing only the monthly path
    // would leave it — the partial-fix trap #1164 recorded for this class.
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS, {
      aggregationLevel: 'quarterly',
    });

    expect(result.summary.dateRange.start).toBeDefined();
    expect(result.summary.dateRange.end).toBeDefined();
  });

  it('counts RECORDS processed, not aggregation buckets', async () => {
    /**
     * Three rows across three distinct months. If `totalRecords` were taken
     * from the aggregate it would also be 3 and this would pass vacuously —
     * so the fixture is built so the two numbers DIFFER: four rows, two
     * months.
     */
    const result = await dataProcessing.processFinancialData([
      { revenue: 100, expenses: 10, date: '2026-01-05' },
      { revenue: 200, expenses: 20, date: '2026-01-20' },
      { revenue: 300, expenses: 30, date: '2026-02-05' },
      { revenue: 400, expenses: 40, date: '2026-02-25' },
    ], { aggregationLevel: 'monthly' });

    expect(result.summary.totalRecords).toBe(4);
    // ...and the aggregate really did collapse them, so the distinction is real.
    expect(result.processedData).toHaveLength(2);
  });

  it('aggregates into the right number of monthly buckets', async () => {
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS, {
      aggregationLevel: 'monthly',
    });
    // Jan, Feb, Mar.
    expect(result.processedData).toHaveLength(3);
  });

  it('aggregates into the right number of quarterly buckets', async () => {
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS, {
      aggregationLevel: 'quarterly',
    });
    // All three dates are Q1 2026.
    expect(result.processedData).toHaveLength(1);
  });

  it('sums the aggregated values rather than losing them', async () => {
    // A fix that returns the right SHAPE but wrong numbers would pass every
    // assertion above.
    const result = await dataProcessing.processFinancialData([
      { revenue: 100, expenses: 10, date: '2026-01-05' },
      { revenue: 200, expenses: 20, date: '2026-01-20' },
    ], { aggregationLevel: 'monthly' });

    expect(result.processedData).toHaveLength(1);
    expect(result.processedData[0].revenue).toBe(300);
    expect(result.processedData[0].expenses).toBe(30);
    expect(result.processedData[0].record_count).toBe(2);
  });

  it('works with no aggregation at all', async () => {
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS, {
      aggregationLevel: 'none',
    });

    expect(result.processedData).toHaveLength(3);
    expect(result.summary.totalRecords).toBe(3);
    expect(result.summary.dateRange.start).toBeDefined();
  });

  it('tolerates rows with no date rather than producing an Invalid Date', async () => {
    const result = await dataProcessing.processFinancialData([
      { revenue: 100, expenses: 10 },
    ], { aggregationLevel: 'none' });

    expect(result).toBeDefined();
    // Either a null range or a valid one — never the string "Invalid Date",
    // which serialises into an API response looking like real data.
    const { start } = result.summary.dateRange;
    expect(String(start)).not.toBe('Invalid Date');
  });

  it('returns an empty-but-valid result for no rows', async () => {
    const result = await dataProcessing.processFinancialData([]);

    expect(result.processedData).toEqual([]);
    expect(result.summary.totalRecords).toBe(0);
  });

  it('includes the ratio series when asked', async () => {
    // `includeRatios` runs generateSeries before aggregation; it must not be
    // broken by moving the summary computation.
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS, {
      includeRatios: true,
      aggregationLevel: 'none',
    });

    expect(result.processedData[0]).toHaveProperty('profit_margin');
  });

  it('echoes currency and aggregationLevel back in the summary', async () => {
    const result = await dataProcessing.processFinancialData(NUMERIC_ROWS, {
      aggregationLevel: 'quarterly',
    });
    expect(result.summary.aggregationLevel).toBe('quarterly');
    expect(result.summary.currency).toBe('USD');
  });
});

describe('#1509 the #1480 boundary assertion is now obsolete', () => {
  it('no longer fails on getSeries', async () => {
    // tests/unit/services/dataProcessingDataFrame asserted
    // `rejects.toThrow(/getSeries is not a function/)` as the deliberate
    // boundary of #1480's fix. That assertion is updated there rather than
    // deleted, per the instruction it carried; this pins the new reality.
    await expect(
      dataProcessing.processFinancialData([{ revenue: '100', expenses: '50', date: '2026-01-01' }])
    ).resolves.toBeDefined();
  });
});
