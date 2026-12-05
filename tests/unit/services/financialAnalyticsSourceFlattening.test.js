'use strict';

/**
 * Issue #1945 (remaining part): wire the REAL source of the eleven fields the
 * ratio calculators read, handling the nested shape the issue flagged as a trap.
 *
 * BACKGROUND. #1988 (commit 178991fb) did two of this issue's three parts:
 * it removed the `= 0` destructure defaults so an absent operand stays absent,
 * and it made every ratio return `null` plus a machine-readable `unavailable`
 * map naming the fields it needed. What it deliberately deferred — calling it a
 * product decision — was the SOURCE of those eleven fields.
 *
 * MEASURED REALITY this part is built on, not assumed:
 *
 *   - `models/financialReport.js` declares only `totalRevenue` and `netIncome`
 *     of the thirteen names the calculators read.
 *   - The other eleven live on `models/BalanceSheet.js` and
 *     `models/IncomeStatement.js`, which share the `financial_reports` table
 *     behind a `documentType` discriminator.
 *   - `BalanceSheet.currentAssets` is a NESTED OBJECT
 *     (`{cash, accountsReceivable, inventory, ...}`, BalanceSheet.js:28), not
 *     the flat number the formulas expect — the trap #1945 called out. The
 *     flat liquidity/asset figures live on the model's computed totals
 *     (`totalCurrentAssets`, `totalCurrentLiabilities`, `totalAssets`,
 *     `totalEquity`); the per-line nested numbers are what `inventory`, `cash`,
 *     `accountsReceivable` and `accountsPayable` must be read from.
 *   - Today BOTH source models are ORPHANED: the sole writer of
 *     `financial_reports`
 *     (controllers/v1/financialReportController.zerodb.js) stamps only
 *     `documentType: 'financial_report'`, so no balance-sheet or
 *     income-statement row can exist through the running app yet. That is why
 *     the honest answer is still `unavailable` for every real company — and why
 *     this change fabricates no source and adds no fake writer. It reads the
 *     source WHEN A ROW EXISTS and reports unavailable when it does not, so the
 *     moment a writer lands (a balance-sheet ingest endpoint, an import) the
 *     ratios compute with no further code change.
 *
 * WHAT IS NOT DONE, and why. Declaring the eleven fields on `FinancialReport`
 * was measured net-negative by the issue thread: the base model's schema is
 * report-only (it does not gate writes), and `allDeclared` in
 * scripts/lib/undeclared-field-reads.js is a union across every model, so
 * declaring `shareholdersEquity` on FinancialReport would blind the
 * undeclared-field detector to that read on EVERY model. The source already
 * exists on the right models; this wires it rather than duplicating it.
 */

process.env.SKIP_DB_SETUP = 'true';

const financialAnalyticsService = require('../../../services/financialAnalyticsService');
const databaseAdapter = require('../../../services/databaseAdapter');

jest.mock('../../../services/databaseAdapter');

/** A real financial_reports row — only the two declared numeric fields. */
const financialReportRow = () => ({
  companyId: 'COMP-1945',
  documentType: 'financial_report',
  reportingPeriod: '2026-Q3',
  reportDate: '2026-09-30T00:00:00.000Z',
  reportType: 'quarterly',
  totalRevenue: 1250000,
  totalExpenses: 900000,
  netIncome: 350000
});

/**
 * A real balance_sheet row, with the NESTED shape the model actually stores.
 * Computed totals plus per-line nested numbers — exactly what BalanceSheet.js
 * writes. The flat liquidity operands come from the totals; inventory/cash/
 * accountsReceivable/accountsPayable come from inside the nested objects.
 */
const balanceSheetRow = () => ({
  companyId: 'COMP-1945',
  documentType: 'balance_sheet',
  reportingDate: '2026-09-30T00:00:00.000Z',
  reportingPeriod: '2026-Q3',
  currentAssets: {
    cash: 150000,
    accountsReceivable: 80000,
    inventory: 100000,
    prepaidExpenses: 20000,
    shortTermInvestments: 50000,
    other: 100000
  },
  currentLiabilities: {
    accountsPayable: 60000,
    shortTermDebt: 40000,
    accruedExpenses: 50000,
    deferredRevenue: 30000,
    currentTaxLiabilities: 10000,
    other: 10000
  },
  totalCurrentAssets: 500000,
  totalCurrentLiabilities: 200000,
  totalAssets: 1000000,
  totalEquity: 600000
});

/** A real income_statement row. */
const incomeStatementRow = () => ({
  companyId: 'COMP-1945',
  documentType: 'income_statement',
  periodEnd: '2026-09-30T00:00:00.000Z',
  periodType: 'QUARTER',
  revenueTotal: 1250000,
  cogsTotal: 500000,
  grossProfit: 750000,
  operatingIncome: 400000,
  netIncome: 350000
});

/**
 * Route databaseAdapter.findOne by the documentType in the query, so one mock
 * answers all three model reads the service makes. A model with no row returns
 * null, which is the orphaned-production case.
 */
function mockSources({ financial = null, balance = null, income = null } = {}) {
  databaseAdapter.initialized = true;
  databaseAdapter._checkInitialized = jest.fn();
  databaseAdapter.findOne = jest.fn(async (modelName, query = {}) => {
    const dt = query.documentType;
    if (modelName === 'FinancialReport' || dt === 'financial_report') return financial;
    if (modelName === 'BalanceSheet' || dt === 'balance_sheet') return balance;
    if (modelName === 'IncomeStatement' || dt === 'income_statement') return income;
    return null;
  });
  databaseAdapter.find = jest.fn().mockResolvedValue([]);
}

describe('#1945 source flattening: ratios compute from BalanceSheet / IncomeStatement when present', () => {
  beforeEach(() => jest.clearAllMocks());

  it('computes liquidity ratios from the balance sheet nested shape', async () => {
    mockSources({ financial: financialReportRow(), balance: balanceSheetRow() });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945', {
      category: 'liquidity'
    });

    // currentRatio = totalCurrentAssets / totalCurrentLiabilities = 500000/200000
    expect(result.liquidity.currentRatio).toBeCloseTo(2.5, 6);
    // quickRatio = (500000 - inventory 100000) / 200000 = 2.0, inventory from the
    // NESTED currentAssets.inventory, not a flat field.
    expect(result.liquidity.quickRatio).toBeCloseTo(2.0, 6);
    // cashRatio = cash 150000 / 200000 = 0.75, cash from nested currentAssets.cash.
    expect(result.liquidity.cashRatio).toBeCloseTo(0.75, 6);
    expect(result.liquidity.unavailable).toEqual({});
  });

  it('computes profitability ratios from the income statement and balance sheet', async () => {
    mockSources({
      financial: financialReportRow(),
      balance: balanceSheetRow(),
      income: incomeStatementRow()
    });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945', {
      category: 'profitability'
    });

    // grossMargin = grossProfit 750000 / totalRevenue 1250000 * 100 = 60
    expect(result.profitability.grossMargin).toBeCloseTo(60, 6);
    // operatingMargin = 400000 / 1250000 * 100 = 32
    expect(result.profitability.operatingMargin).toBeCloseTo(32, 6);
    // netMargin = 350000 / 1250000 * 100 = 28 (two real FinancialReport fields)
    expect(result.profitability.netMargin).toBeCloseTo(28, 6);
    // returnOnAssets = 350000 / totalAssets 1000000 * 100 = 35
    expect(result.profitability.returnOnAssets).toBeCloseTo(35, 6);
    // returnOnEquity = 350000 / totalEquity 600000 * 100 = 58.33
    expect(result.profitability.returnOnEquity).toBeCloseTo(58.3333, 3);
    expect(result.profitability.unavailable).toEqual({});
  });

  it('computes efficiency ratios, reading cogs/receivables/payables from the right places', async () => {
    mockSources({
      financial: financialReportRow(),
      balance: balanceSheetRow(),
      income: incomeStatementRow()
    });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945', {
      category: 'efficiency'
    });

    // assetTurnover = totalRevenue 1250000 / totalAssets 1000000 = 1.25
    expect(result.efficiency.assetTurnover).toBeCloseTo(1.25, 6);
    // inventoryTurnover = cogsTotal 500000 / inventory 100000 = 5
    expect(result.efficiency.inventoryTurnover).toBeCloseTo(5, 6);
    // receivablesTurnover = totalRevenue 1250000 / accountsReceivable 80000 = 15.625
    expect(result.efficiency.receivablesTurnover).toBeCloseTo(15.625, 6);
    // payablesTurnover = cogsTotal 500000 / accountsPayable 60000 = 8.333
    expect(result.efficiency.payablesTurnover).toBeCloseTo(8.3333, 3);
    expect(result.efficiency.unavailable).toEqual({});
  });
});

describe('#1945 source flattening: no fabrication when the source is absent (the production case)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reports liquidity ratios unavailable when no balance sheet exists', async () => {
    // The orphaned reality: a FinancialReport row, but no balance_sheet row.
    mockSources({ financial: financialReportRow() });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945', {
      category: 'liquidity'
    });

    expect(result.liquidity.currentRatio).toBeNull();
    expect(result.liquidity.quickRatio).toBeNull();
    expect(result.liquidity.cashRatio).toBeNull();
    expect(result.liquidity.unavailable.currentRatio).toEqual(
      expect.arrayContaining(['currentAssets', 'currentLiabilities'])
    );
  });

  it('still fabricates no margins when the income statement is absent', async () => {
    mockSources({ financial: financialReportRow(), balance: balanceSheetRow() });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945', {
      category: 'profitability'
    });

    // grossMargin/operatingMargin need the income statement, which is absent.
    expect(result.profitability.grossMargin).toBeNull();
    expect(result.profitability.operatingMargin).toBeNull();
    expect(result.profitability.unavailable.grossMargin).toEqual(['grossProfit']);
    expect(result.profitability.unavailable.operatingMargin).toEqual(['operatingIncome']);
    // netMargin and the balance-sheet-backed ratios still compute.
    expect(result.profitability.netMargin).toBeCloseTo(28, 6);
    expect(result.profitability.returnOnAssets).toBeCloseTo(35, 6);
  });

  it('does not throw when only the FinancialReport exists and nothing is computable', async () => {
    mockSources({ financial: financialReportRow() });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945');

    // netMargin is the one ratio that needs neither source model.
    expect(result.profitability.netMargin).toBeCloseTo(28, 6);
    expect(result.liquidity.currentRatio).toBeNull();
    expect(result.efficiency.assetTurnover).toBeNull();
  });

  it('still requires a FinancialReport row (the primary record)', async () => {
    mockSources({ balance: balanceSheetRow(), income: incomeStatementRow() });

    await expect(financialAnalyticsService.calculateRatios('COMP-1945'))
      .rejects.toThrow('Financial data not found');
  });
});

describe('#1945 source flattening: a present-but-zero nested field is a zero, not missing', () => {
  beforeEach(() => jest.clearAllMocks());

  it('treats a nested currentAssets.inventory of 0 as a real zero', async () => {
    const balance = balanceSheetRow();
    balance.currentAssets.inventory = 0; // a company genuinely carrying no inventory
    mockSources({ financial: financialReportRow(), balance });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945', {
      category: 'liquidity'
    });

    // quickRatio = (500000 - 0) / 200000 = 2.5, computed, not unavailable.
    expect(result.liquidity.quickRatio).toBeCloseTo(2.5, 6);
    expect(result.liquidity.unavailable.quickRatio).toBeUndefined();
  });

  it('coerces ZeroDB string numerics from the source rows (#1220)', async () => {
    const balance = balanceSheetRow();
    balance.totalCurrentAssets = '500000';
    balance.totalCurrentLiabilities = '200000';
    mockSources({ financial: financialReportRow(), balance });

    const result = await financialAnalyticsService.calculateRatios('COMP-1945', {
      category: 'liquidity'
    });

    // '500000' / '200000' would be NaN or lexicographic nonsense uncoerced.
    expect(result.liquidity.currentRatio).toBeCloseTo(2.5, 6);
  });
});
