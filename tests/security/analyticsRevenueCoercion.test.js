/**
 * `advancedAnalyticsService` read FinancialReport numerics with a bare
 * `r.totalRevenue || 0` and then added them with `+`.
 *
 * `models/financialReport.js` declares `totalRevenue`, `totalExpenses` and
 * `netIncome` as `type: 'number'`, but ZeroDB hands declared-numeric columns
 * back as STRINGS for real rows (#1220), and `|| 0` guards absence, not type.
 * So every `+` downstream of those reads concatenated. #2107 fixed the same
 * shape in financialAnalyticsService; this is the sibling file.
 *
 * The rows below are shaped the way `FinancialReport.find` returns them from
 * the `financial_reports` table: string numerics, ISO date strings.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/financialReport', () => ({ find: jest.fn() }));

const FinancialReport = require('../../models/financialReport');
const service = require('../../services/advancedAnalyticsService');

const row = (q, date, revenue, expenses) => ({
  _id: `fr-${q}`,
  reportId: `fr-${q}`,
  _type: 'financial_report',
  companyId: 'c1',
  userId: 'u1',
  reportingPeriod: q,
  reportType: 'quarterly',
  reportDate: date,
  revenue: { sales: String(revenue), services: '0', other: '0' },
  expenses: { salaries: String(expenses), marketing: '0', operations: '0', other: '0' },
  totalRevenue: String(revenue),
  totalExpenses: String(expenses),
  netIncome: String(revenue - expenses),
  createdAt: date,
  updatedAt: date,
});

// $1.0M -> $1.2M -> $1.5M rising revenue; correct total 3,700,000.
const STRING_ROWS = [
  row('2026-Q1', '2026-01-15T00:00:00.000Z', 1000000, 600000),
  row('2026-Q2', '2026-04-15T00:00:00.000Z', 1200000, 700000),
  row('2026-Q3', '2026-07-15T00:00:00.000Z', 1500000, 800000),
];

const asNumbers = (rows) => rows.map((r) => ({
  ...r,
  totalRevenue: Number(r.totalRevenue),
  totalExpenses: Number(r.totalExpenses),
  netIncome: Number(r.netIncome),
}));

describe('advancedAnalyticsService: stored revenue is added, not concatenated', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    if (service.cache && typeof service.cache.clear === 'function') service.cache.clear();
  });

  describe.each([
    ['string-stored (as ZeroDB returns them)', STRING_ROWS],
    ['number-stored (control)', asNumbers(STRING_ROWS)],
  ])('%s rows', (_label, rows) => {
    beforeEach(() => FinancialReport.find.mockResolvedValue(rows));

    it('generateCustomReport revenue.total is the numeric sum', async () => {
      const r = await service.generateCustomReport('c1', { metrics: ['revenue'] });
      expect(r.report.revenue.total).toBe(3700000);
    });

    it('getInvestmentTrends moving average is the mean of the last three quarters', async () => {
      const r = await service.getInvestmentTrends('c1', {
        start: new Date('2026-01-01'), end: new Date('2026-12-31'),
      });
      expect(r.movingAverage.threeQuarter).toBeCloseTo(3700000 / 3, 2);
    });

    it('forecastRevenue predicts continued growth from the last quarter', async () => {
      const r = await service.forecastRevenue('c1', 1);
      // slope of 1.0M, 1.2M, 1.5M over x=1..3 is 250,000
      expect(r.forecasts[0].predictedRevenue).toBeCloseTo(1750000, 2);
    });
  });

  describe.each([
    ['string-stored (as ZeroDB returns them)', (rows) => rows],
    ['number-stored (control)', asNumbers],
  ])('%s rows, four quarters', (_label, shape) => {
    // Two quarters in the same year-quarter so getInvestmentCohorts averages them.
    const FOUR = [
      ...STRING_ROWS,
      row('2026-Q4', '2026-10-15T00:00:00.000Z', 1800000, 900000),
      row('2026-Q4b', '2026-11-15T00:00:00.000Z', 2200000, 1100000),
    ];
    beforeEach(() => FinancialReport.find.mockResolvedValue(shape(FOUR)));

    it('getTimeSeriesAnalysis reports rising revenue with a sane strength', async () => {
      const r = await service.getTimeSeriesAnalysis('c1', 'revenue');
      expect(r.trend.direction).toBe('up');
      // values 1.0,1.2,1.5,1.8,2.2M: slope 300k, mean 1.54M -> ~0.195
      expect(r.trend.strength).toBeCloseTo(300000 / 1540000, 6);
      expect(typeof r.volatility).toBe('number');
      expect(Number.isFinite(r.volatility)).toBe(true);
    });

    it('getInvestmentCohorts averages revenue and net income per quarter', async () => {
      const r = await service.getInvestmentCohorts('c1');
      expect(r.cohorts['2026-Q4'].avgRevenue).toBe(2000000);
      expect(r.cohorts['2026-Q4'].avgNetIncome).toBe(1000000);
    });
  });

  it('an absent or non-numeric stored total contributes zero rather than NaN', async () => {
    FinancialReport.find.mockResolvedValue([
      row('2026-Q1', '2026-01-15T00:00:00.000Z', 1000000, 600000),
      { ...row('2026-Q2', '2026-04-15T00:00:00.000Z', 0, 0), totalRevenue: undefined },
      { ...row('2026-Q3', '2026-07-15T00:00:00.000Z', 0, 0), totalRevenue: 'n/a' },
    ]);
    const r = await service.generateCustomReport('c1', { metrics: ['revenue'] });
    expect(r.report.revenue.total).toBe(1000000);
  });
});
