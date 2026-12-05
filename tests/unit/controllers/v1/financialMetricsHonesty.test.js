/**
 * Financial Metrics Controller — fabricated-figure honesty (#2190)
 *
 * #1945/#1988 established that a ratio the row cannot support must be returned
 * as `null` with the names of the missing fields, NOT fabricated — because
 * downstream consumers gate on `!== null`, so a fabricated figure is consumed
 * as data while an honest null is skipped.
 *
 * `controllers/v1/financialMetricsController.js` had the opposite behaviour on
 * its five LIVE routes (`/api/v1/metrics`): it invented a whole balance sheet
 * from hardcoded multipliers (COGS = 60% of sales, total assets = 1.5x
 * revenue, current assets = 0.8x sales, inventory = 0, ...) and served the
 * derived ratios as measured values, with no estimate marker anywhere in the
 * payload. These tests pin the honest shape:
 *
 *  - a value that can only come from a hardcoded multiplier is `null`, and its
 *    name appears in a top-level `unavailable` map with a human reason;
 *  - a value that CAN be read/derived from a real stored field stays a number;
 *  - `netIncome` is READ from the stored row, never recomputed from the 60%
 *    COGS + 20% tax guess, so this endpoint can no longer contradict the
 *    report's own net income.
 *
 * Refs #2190, #1988, #1945.
 */

jest.mock('../../../../models/financialReport');
jest.mock('../../../../models/Company');

const financialMetricsController = require('../../../../controllers/v1/financialMetricsController');
const FinancialReport = require('../../../../models/financialReport');

const validCompanyId = '507f1f77bcf86cd799439011';

const makeReqRes = () => {
  const req = {
    body: {},
    params: { companyId: validCompanyId },
    query: { period: '2024-Q1' },
    user: { id: 'user-123', userId: 'user-123', role: 'founder', companyId: validCompanyId }
  };
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    metrics: {}
  };
  return { req, res };
};

// A report with the real stored totals populated, so we can prove netIncome is
// READ rather than recomputed from the COGS guess.
const reportWithStoredTotals = {
  companyId: validCompanyId,
  reportingPeriod: '2024-Q1',
  reportType: 'quarterly',
  revenue: { sales: 100000, services: 50000, other: 5000 },
  expenses: { salaries: 60000, marketing: 20000, operations: 15000, other: 5000 },
  totalRevenue: 155000,
  totalExpenses: 100000,
  netIncome: 55000 // totalRevenue - totalExpenses; NOT the 60%-COGS/20%-tax figure
};

const lastResponse = (res) => res.json.mock.calls[res.json.mock.calls.length - 1][0];

beforeEach(() => jest.clearAllMocks());

describe('#2190 profitability — no fabricated COGS, real netIncome', () => {
  it('marks costOfGoodsSold / grossProfit / grossProfitMargin unavailable instead of fabricating from 60%', async () => {
    const { req, res } = makeReqRes();
    FinancialReport.find.mockResolvedValue([reportWithStoredTotals]);

    await financialMetricsController.calculateProfitabilityMetrics(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = lastResponse(res);

    // COGS is modelled nowhere (zero writers in the repo) — must not be guessed.
    expect(body.costOfGoodsSold).toBeNull();
    expect(body.grossProfit).toBeNull();
    expect(body.grossProfitMargin).toBeNull();

    // The response must SAY why, naming the missing input.
    expect(body.unavailable).toEqual(expect.any(Object));
    expect(body.unavailable.grossProfitMargin).toEqual(expect.arrayContaining(['costOfGoodsSold']));
    expect(body.unavailable.costOfGoodsSold).toEqual(expect.any(Array));
  });

  it('reads netIncome from the stored row rather than recomputing it from the guess', async () => {
    const { req, res } = makeReqRes();
    FinancialReport.find.mockResolvedValue([reportWithStoredTotals]);

    await financialMetricsController.calculateProfitabilityMetrics(req, res);

    const body = lastResponse(res);
    // The old code returned earningsBeforeTax*(1-0.2) off a 60% COGS guess,
    // which for this fixture is NOT 55000. The honest endpoint returns the row.
    expect(body.netIncome).toBe(55000);
    expect(body.netProfitMargin).toBeCloseTo(55000 / 155000, 6);
  });

  it('keeps genuinely-derivable figures (revenue, operating expenses) as measured numbers', async () => {
    const { req, res } = makeReqRes();
    FinancialReport.find.mockResolvedValue([reportWithStoredTotals]);

    await financialMetricsController.calculateProfitabilityMetrics(req, res);

    const body = lastResponse(res);
    expect(body.revenue).toBe(155000);
    expect(body.operatingExpenses).toBe(100000);
  });
});

describe('#2190 liquidity — the whole picture is unmodelled, so nulls not guesses', () => {
  it('returns null ratios with an unavailable map instead of 0.8x sales / 0.5x salaries', async () => {
    const { req, res } = makeReqRes();
    FinancialReport.find.mockResolvedValue([reportWithStoredTotals]);

    await financialMetricsController.calculateLiquidityMetrics(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = lastResponse(res);

    expect(body.currentRatio).toBeNull();
    expect(body.quickRatio).toBeNull();
    expect(body.cashRatio).toBeNull();
    expect(body.unavailable).toEqual(expect.any(Object));
    expect(body.unavailable.currentRatio).toEqual(expect.any(Array));
  });
});

describe('#2190 solvency — the invented balance sheet becomes nulls', () => {
  it('returns null debt ratios with an unavailable map instead of 1.5x revenue / 0.8x expenses', async () => {
    const { req, res } = makeReqRes();
    FinancialReport.find.mockResolvedValue([reportWithStoredTotals]);

    await financialMetricsController.calculateSolvencyMetrics(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = lastResponse(res);

    expect(body.debtToEquityRatio).toBeNull();
    expect(body.debtToAssetsRatio).toBeNull();
    expect(body.interestCoverageRatio).toBeNull();
    expect(body.unavailable.debtToEquityRatio).toEqual(
      expect.arrayContaining(['totalEquity'])
    );
  });
});

describe('#2190 efficiency — turnover from guessed AR/inventory/AP becomes nulls', () => {
  it('returns null turnover/days ratios with an unavailable map', async () => {
    const { req, res } = makeReqRes();
    FinancialReport.find.mockResolvedValue([reportWithStoredTotals]);

    await financialMetricsController.calculateEfficiencyMetrics(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = lastResponse(res);

    expect(body.inventoryTurnover).toBeNull();
    expect(body.receivablesTurnover).toBeNull();
    expect(body.assetTurnover).toBeNull();
    expect(body.unavailable).toEqual(expect.any(Object));
  });
});

describe('#2190 dashboard — real totals kept, guessed slices nulled', () => {
  it('reads real netIncome/margin but marks gross margin and empty liquidity/solvency/efficiency unavailable', async () => {
    const { req, res } = makeReqRes();
    FinancialReport.find.mockResolvedValue([reportWithStoredTotals]);

    await financialMetricsController.getFinancialDashboard(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = lastResponse(res);
    expect(body.success).toBe(true);

    // netProfitMargin is from real totals -> a real number.
    expect(body.data.profitability.netProfitMargin).toBeCloseTo((55000 / 155000) * 100, 4);
    // grossProfitMargin depended on the 60% COGS guess -> must be null now.
    expect(body.data.profitability.grossProfitMargin).toBeNull();
    // The three families the handler hardcoded to 0 are not measured -> null.
    expect(body.data.liquidity.currentRatio).toBeNull();
    expect(body.data.solvency.debtToEquity).toBeNull();
    expect(body.data.efficiency.assetTurnover).toBeNull();
    expect(body.data.unavailable).toEqual(expect.any(Object));
  });
});
