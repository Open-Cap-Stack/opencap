/**
 * Financial Analytics Service
 *
 * [Feature] Issue #44: Implement Enhanced Financial Services
 * Provides comprehensive financial analytics features including:
 * - Financial trend analysis (revenue, expenses, profitability)
 * - Ratio calculations (liquidity, profitability, efficiency)
 * - Performance benchmarking against industry standards and goals
 */

const databaseAdapter = require('./databaseAdapter');
const { numericField } = require('../utils/numericField');

/**
 * Issue #1945: a stored operand, or `undefined` when the row does not carry it.
 *
 * The three ratio calculators below destructure 13 field names off a
 * `FinancialReport` row. `models/financialReport.js` declares only two of them
 * — `totalRevenue` and `netIncome` — and no writer anywhere sets the other
 * eleven (`shareholdersEquity` and `costOfGoodsSold` have zero writers in the
 * repo under ANY model; the rest live on BalanceSheet/IncomeStatement, which
 * this service never loads).
 *
 * The original code destructured them with `= 0` defaults. For nine of the
 * eleven ratios that was harmless, because the absent field was the
 * DENOMINATOR and the `> 0` guard collapsed the ratio to `null`. But
 * `grossMargin` and `operatingMargin` guard on `totalRevenue` — real, declared
 * and always written — while dividing an ABSENT numerator defaulted to 0. The
 * guard passed, the division ran, and both reported a hard `0`:
 *
 *     grossMargin: totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : null
 *                  ^^^^ real, passes             ^^^^ absent -> 0
 *
 * Measured on a real row (revenue $1.25M, net income $350K): grossMargin 0,
 * operatingMargin 0, netMargin 28. Net margin cannot exceed gross margin, so
 * the pair is arithmetically impossible — but each number alone looks fine,
 * which is why it survived.
 *
 * And a fabricated zero is strictly worse than a null here, because every
 * downstream consumer gates on `!== null`: the zeros were consumed as data
 * while honest nulls were skipped. Measured against benchmarks of
 * {grossMargin:60, operatingMargin:20, netMargin:15, currentRatio:2}, the same
 * company scored **33** instead of **100**, was reported "below" two
 * benchmarks it had never measured, and was handed two priority-"high"
 * improvement areas it could not act on. That is #1873's lesson — a fabricated
 * figure beats no figure only until someone relies on it.
 *
 * `undefined` rather than `null` as the absent marker, so the `= 0` destructure
 * defaults are removed and a missing field stays missing all the way to the
 * guard. `numericField(value, undefined)` is the shared helper's documented way
 * to ask for "absent stays absent" (#1779 added the `arguments.length` check
 * precisely so an explicit `undefined` is not silently turned into 0).
 *
 * A GENUINE ZERO IS STILL A ZERO. Revenue exactly equal to COGS is a real 0%
 * gross margin, and a company really can post a 0 operating income. This is a
 * presence check, not a truthiness check, so `0` computes and only absence
 * abstains — the distinction `||` would destroy.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO. It does not invent a source for the
 * eleven missing fields. Whether they should be read from BalanceSheet (whose
 * `currentAssets` is a nested object, not the flat number these formulas
 * expect), added to FinancialReport with a real writer, or left unmodelled is a
 * product decision, and `shareholdersEquity` has no counterpart anywhere to
 * derive from. Those nine ratios stay `null`, which was already the correct
 * answer; what changes is that they now say WHICH field they needed.
 */
const operand = (value) => numericField(value, undefined);

/**
 * Issue #1945: `{ value, unavailable }` for one ratio.
 *
 * A ratio is computed only when every operand it needs is present. Otherwise it
 * is `null` AND the names of the missing fields are recorded, so the caller can
 * tell "not measurable, because the row carries no totalAssets" from
 * "measured, and it came out null" — the distinction #1945 asks for and the
 * one #1913 established the pattern for.
 */
const ratio = (operands, compute, denominatorName) => {
  const missing = Object.entries(operands)
    .filter(([, v]) => v === undefined)
    .map(([k]) => k);

  if (missing.length > 0) return { value: null, missing };

  // The original guards were all `denominator > 0`, which did double duty: it
  // stood in for a presence check (the job now done above) AND it kept a zero
  // denominator from yielding Infinity. That second job is still real — a
  // company genuinely can carry 0 current liabilities, or 0 revenue — so it is
  // kept explicitly rather than lost in the refactor.
  //
  // The denominator is named rather than matched by value: two operands can
  // legitimately hold the same number, and identifying it by value would then
  // report the wrong field name.
  if (denominatorName !== undefined && !(operands[denominatorName] > 0)) {
    return { value: null, missing: [denominatorName] };
  }

  const value = compute();
  // Belt and braces: operands are present and the denominator is positive, so
  // this should be unreachable. A non-finite ratio must never be reported as a
  // measured one.
  if (!Number.isFinite(value)) return { value: null, missing: [] };
  return { value, missing: null };
};

/**
 * Issue #1945: assemble one category's ratios into the flat shape callers
 * already consume, plus an `unavailable` map naming what each null needed.
 *
 * The flat keys are unchanged, so `_compareWithBenchmarks`,
 * `_calculatePerformanceScore` and `_identifyImprovementAreas` keep working
 * against `metrics[key]` exactly as before — they already skip `null`, which is
 * what makes nulling the two fabricated zeros sufficient to fix the benchmark
 * verdict without touching any of them.
 */
const assemble = (entries) => {
  const out = {};
  const unavailable = {};

  for (const [name, { value, missing }] of Object.entries(entries)) {
    out[name] = value;
    if (missing) unavailable[name] = missing;
  }

  out.unavailable = unavailable;
  return out;
};

/**
 * Issue #1945 (remaining part): the SOURCE of the eleven fields the ratio
 * calculators read.
 *
 * #1988 made the calculators compute-when-present and name what they miss, but
 * left the source a product decision. This is that source, wired without
 * inventing one.
 *
 * WHERE EACH OPERAND REALLY LIVES, measured against the models rather than
 * assumed:
 *
 *   FinancialReport  totalRevenue, netIncome            (the two it declares)
 *   IncomeStatement  grossProfit, operatingIncome,      (declared & derived
 *                    costOfGoodsSold  <- cogsTotal        on IncomeStatement.js)
 *   BalanceSheet     currentAssets      <- totalCurrentAssets      (computed)
 *                    currentLiabilities <- totalCurrentLiabilities (computed)
 *                    totalAssets        <- totalAssets             (computed)
 *                    shareholdersEquity <- totalEquity             (computed)
 *                    inventory          <- currentAssets.inventory          (NESTED)
 *                    cash               <- currentAssets.cash               (NESTED)
 *                    accountsReceivable <- currentAssets.accountsReceivable (NESTED)
 *                    accountsPayable    <- currentLiabilities.accountsPayable (NESTED)
 *
 * THE TRAP #1945 FLAGGED, handled here rather than flattened blindly:
 * `BalanceSheet.currentAssets` is an OBJECT, not a number. The flat
 * liquidity/asset operands the formulas want are the model's computed TOTALS
 * (`totalCurrentAssets` etc.); the four per-line operands come from INSIDE the
 * two nested objects. Reading `balance.currentAssets` as a number — the naive
 * flatten — would hand the ratio an object and produce NaN, silently
 * re-introducing the confident-wrong-answer this issue is about.
 *
 * NO FABRICATION. A field is set only when its source row exists and carries
 * it; otherwise it stays absent and #1988's `ratio()` reports it unavailable.
 * Both source models are orphaned today (nothing writes a `balance_sheet` or
 * `income_statement` row — the sole writer of the shared `financial_reports`
 * table stamps only `financial_report`), so in current production every
 * balance-sheet- and income-statement-backed ratio is honestly unavailable.
 * This change makes them compute the moment a writer lands, with no further
 * edit — the opposite of #2190's hardcoded-multiplier fabrication.
 *
 * `operand` routes every value through the shared numeric helper (#1779),
 * because ZeroDB returns numeric fields as strings for real rows (#1220) and a
 * bare `balance.totalCurrentAssets / balance.totalCurrentLiabilities` on two
 * strings is NaN. `undefined` in / `undefined` out: a field the source does
 * not carry must stay absent, not become 0, so `ratio()` can still name it.
 */
const flattenRatioSources = (financial, balance, income) => {
  const out = {};
  const set = (name, value) => {
    if (value === undefined || value === null) return;
    const n = operand(value);
    if (n !== undefined) out[name] = n;
  };

  // FinancialReport — the two declared fields, authoritative for themselves.
  if (financial) {
    set('totalRevenue', financial.totalRevenue);
    set('netIncome', financial.netIncome);
  }

  // IncomeStatement — grossProfit / operatingIncome are declared and derived;
  // costOfGoodsSold is the model's `cogsTotal`.
  if (income) {
    set('grossProfit', income.grossProfit);
    set('operatingIncome', income.operatingIncome);
    set('costOfGoodsSold', income.cogsTotal);
  }

  // BalanceSheet — computed totals map to the flat operands; the four per-line
  // operands come from inside the nested objects, never from the objects
  // themselves.
  if (balance) {
    set('currentAssets', balance.totalCurrentAssets);
    set('currentLiabilities', balance.totalCurrentLiabilities);
    set('totalAssets', balance.totalAssets);
    set('shareholdersEquity', balance.totalEquity);

    const ca = balance.currentAssets;
    if (ca && typeof ca === 'object') {
      set('inventory', ca.inventory);
      set('cash', ca.cash);
      set('accountsReceivable', ca.accountsReceivable);
    }
    const cl = balance.currentLiabilities;
    if (cl && typeof cl === 'object') {
      set('accountsPayable', cl.accountsPayable);
    }
  }

  return out;
};

class FinancialAnalyticsService {
  constructor() {
    // Threshold for determining trend direction
    this.trendThreshold = 0.05; // 5% change is considered significant
  }

  /**
   * Analyze financial trends over time
   * @param {string} companyId - Company identifier
   * @param {Object} options - Analysis options
   * @param {string} options.metric - Metric to analyze (revenue, expenses, profitability)
   * @param {Date} options.startDate - Start date for analysis
   * @param {Date} options.endDate - End date for analysis
   * @returns {Object} Trend analysis results
   */
  async analyzeTrends(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const { metric = 'revenue', startDate, endDate } = options;

    // Validate date range
    if (startDate && endDate && startDate > endDate) {
      throw new Error('End date must be after start date');
    }

    // Build query for financial reports
    const query = { companyId };
    if (startDate || endDate) {
      query.reportDate = {};
      if (startDate) query.reportDate.$gte = startDate;
      if (endDate) query.reportDate.$lte = endDate;
    }

    // Fetch financial data
    const financialData = await databaseAdapter.find('FinancialReport', query, {
      sort: { reportDate: 1 }
    });

    // Handle insufficient data
    if (!financialData || financialData.length === 0) {
      return {
        companyId,
        metric,
        trend: { direction: 'insufficient_data', growthRate: 0 },
        dataPoints: [],
        periodChanges: [],
        generatedAt: new Date()
      };
    }

    /**
     * Issue #1945 follow-up: coerce the stored metric, don't concatenate it.
     *
     * ZeroDB returns numeric columns as STRINGS for real rows (#1220, measured
     * against live production data), and `report.totalRevenue || 0` passed that
     * string straight through. Two `+` accumulations downstream then
     * concatenated instead of adding:
     *
     *   summary.average   dataPoints.reduce((sum, dp) => sum + dp.value, 0)
     *   _calculateTrend   values.reduce((a, b) => a + b, 0)  -> sumY -> slope
     *
     * Measured on three real quarters of rising revenue ($1.0M, $1.2M, $1.5M):
     *
     *   summary.average   3.33e+19                  instead of  1,233,333.33
     *   sumY              "0100000012000001500000"  instead of  3,700,000
     *   slope             -1.0e+20                  instead of  +250,000
     *   trend.strength    3.0                       instead of  0.2027
     *
     * So a company whose revenue grew 50% was reported as averaging $33
     * quintillion a quarter, on a NEGATIVE regression slope. `trend.direction`
     * still read 'up' because `growthRate` uses `-`, which coerces — and
     * `summary.min`/`max` were right for the same reason. Only `+` is the
     * hazard, which is exactly why this looked plausible: the headline
     * direction was correct while the magnitude was off by fourteen orders of
     * magnitude, and a reader checking "is revenue up?" got the right answer.
     *
     * `numericField(x, 0)` rather than `Number(x) || 0`: the shared helper
     * (#1779) rejects the trailing garbage `parseFloat` would silently accept,
     * and collapses `undefined`/`NaN`/`Infinity` to the fallback instead of
     * letting NaN poison every subsequent sum. The `0` fallback is NOT a new
     * default — `|| 0` already established it, and #1189 means a declared field
     * really can arrive absent, since the ZeroDB base model enforces neither
     * declared types nor `required`. A NON-zero fallback here would be the
     * #1973 trap; 0 is what `numericField` returns for absence anyway, so it is
     * stated explicitly rather than relied upon implicitly.
     *
     * A GENUINE ZERO SURVIVES: a company really can post $0 revenue in a
     * quarter, and `numericField('0', 0)` is 0 — this changes the type, not the
     * value.
     *
     * All three metric arms are coerced, not just `revenue`. A fix that
     * coerced one arm would leave `expenses` and `profitability` concatenating
     * on live paths; `getFinancialSummary` calls this with `revenue`, but the
     * controller passes the caller's `metric` straight through.
     *
     * This also makes `_calculatePeriodChanges`' `prev.value > 0` guard mean
     * what it reads as. On strings that comparison is LEXICOGRAPHIC (#1220) —
     * it happened to give the right answer on these rows, but it was right by
     * accident, not by construction.
     */
    const metricField = (report) => {
      switch (metric) {
        case 'expenses':
          return report.totalExpenses;
        case 'profitability':
          return report.netIncome;
        case 'revenue':
        default:
          return report.totalRevenue;
      }
    };

    const dataPoints = financialData.map(report => ({
      date: report.reportDate,
      value: numericField(metricField(report), 0)
    }));

    // Calculate trend
    const trend = this._calculateTrend(dataPoints.map(dp => dp.value));

    // Calculate period-over-period changes
    const periodChanges = this._calculatePeriodChanges(dataPoints);

    return {
      companyId,
      metric,
      trend,
      dataPoints,
      periodChanges,
      summary: {
        first: dataPoints[0]?.value || 0,
        last: dataPoints[dataPoints.length - 1]?.value || 0,
        min: Math.min(...dataPoints.map(dp => dp.value)),
        max: Math.max(...dataPoints.map(dp => dp.value)),
        average: dataPoints.reduce((sum, dp) => sum + dp.value, 0) / dataPoints.length
      },
      generatedAt: new Date()
    };
  }

  /**
   * Calculate financial ratios
   * @param {string} companyId - Company identifier
   * @param {Object} options - Ratio calculation options
   * @param {string} options.category - Category of ratios (liquidity, profitability, efficiency)
   * @returns {Object} Calculated ratios
   */
  async calculateRatios(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const { category } = options;

    // Issue #1945: assemble the ratio operands from every real source, not just
    // the FinancialReport. The latest FinancialReport is still required (it is
    // the primary record and carries the two declared operands); the latest
    // BalanceSheet and IncomeStatement supply the rest when they exist.
    const ratioData = await this._loadRatioInputs(companyId);

    if (!ratioData.financial) {
      throw new Error('Financial data not found');
    }

    const data = ratioData.data;
    const result = { companyId, calculatedAt: new Date() };

    // Calculate requested category or all categories
    if (!category || category === 'liquidity') {
      result.liquidity = this._calculateLiquidityRatios(data);
    }

    if (!category || category === 'profitability') {
      result.profitability = this._calculateProfitabilityRatios(data);
    }

    if (!category || category === 'efficiency') {
      result.efficiency = this._calculateEfficiencyRatios(data);
    }

    return result;
  }

  /**
   * Issue #1945: load the three source rows and flatten them into the single
   * operand object the ratio calculators read.
   *
   * The FinancialReport is fetched by its own `documentType`; BalanceSheet and
   * IncomeStatement share the `financial_reports` table behind their own
   * discriminators and are sorted by their own period fields
   * (`reportingDate` / `periodEnd`), matching each model's `getLatest`. All
   * three go through `databaseAdapter` so the whole service keeps a single,
   * mockable data-access path.
   *
   * The flattened sources are layered OVER the raw FinancialReport row rather
   * than replacing it: a real production row carries none of the eleven extra
   * names, so this adds nothing false, but it preserves the historical
   * hypothetical-row contract (a caller or fixture that hands a flat
   * `currentAssets` on the report still computes), which #1988 kept as an
   * explicit ratchet.
   *
   * @param {string} companyId
   * @returns {Promise<{financial: Object|null, balance: Object|null, income: Object|null, data: Object}>}
   */
  async _loadRatioInputs(companyId) {
    const [financial, balance, income] = await Promise.all([
      databaseAdapter.findOne('FinancialReport',
        { companyId, documentType: 'financial_report' },
        { sort: { reportDate: -1 } }
      ),
      databaseAdapter.findOne('BalanceSheet',
        { companyId, documentType: 'balance_sheet' },
        { sort: { reportingDate: -1 } }
      ),
      databaseAdapter.findOne('IncomeStatement',
        { companyId, documentType: 'income_statement' },
        { sort: { periodEnd: -1 } }
      )
    ]);

    const data = { ...(financial || {}), ...flattenRatioSources(financial, balance, income) };

    return { financial, balance, income, data };
  }

  /**
   * Benchmark performance against industry standards or goals
   * @param {string} companyId - Company identifier
   * @param {Object} options - Benchmarking options
   * @param {string} options.industry - Industry for comparison
   * @param {string} options.period - Period to benchmark
   * @param {string} options.compareAgainst - Compare against 'industry' or 'goals'
   * @param {Object} options.goals - Company goals if comparing against goals
   * @returns {Object} Benchmark comparison results
   */
  async benchmarkPerformance(companyId, options = {}) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const { industry, compareAgainst = 'industry', goals } = options;

    // Issue #1945: same source assembly as calculateRatios — benchmark a
    // company on operands drawn from every real source, not only the
    // FinancialReport, so the metrics it is scored on are the ones
    // calculateRatios would report rather than a thinner set.
    const ratioData = await this._loadRatioInputs(companyId);
    const companyData = ratioData.financial;

    if (!companyData) {
      throw new Error('Company financial data not found');
    }

    // Calculate company metrics from the flattened operand set.
    const companyMetrics = this._calculateCompanyMetrics(ratioData.data);

    const result = {
      companyId,
      companyMetrics,
      benchmarkedAt: new Date()
    };

    if (compareAgainst === 'goals' && goals) {
      // Compare against company goals
      const historicalData = await databaseAdapter.find('FinancialReport',
        { companyId },
        { sort: { reportDate: 1 } }
      );

      result.goalComparison = this._compareWithGoals(companyData, historicalData, goals);
    } else {
      // Compare against industry benchmarks
      const benchmarkData = await databaseAdapter.findOne('IndustryBenchmark',
        { industry: industry || 'default' }
      );

      if (benchmarkData) {
        result.industryBenchmarks = benchmarkData.benchmarks;
        result.comparison = this._compareWithBenchmarks(companyMetrics, benchmarkData.benchmarks);
        result.performanceScore = this._calculatePerformanceScore(companyMetrics, benchmarkData.benchmarks);
        result.improvementAreas = this._identifyImprovementAreas(companyMetrics, benchmarkData.benchmarks);
      } else {
        result.industryBenchmarks = null;
        result.comparison = null;
        result.performanceScore = null;
        result.improvementAreas = [];
      }
    }

    return result;
  }

  /**
   * Get comprehensive financial summary
   * @param {string} companyId - Company identifier
   * @returns {Object} Financial summary
   */
  async getFinancialSummary(companyId) {
    if (!companyId) {
      throw new Error('Company ID is required');
    }

    const [trends, ratios] = await Promise.all([
      this.analyzeTrends(companyId, { metric: 'revenue' }),
      this.calculateRatios(companyId)
    ]);

    // Generate highlights
    const highlights = this._generateHighlights(trends, ratios);

    return {
      companyId,
      trends,
      ratios,
      highlights,
      generatedAt: new Date()
    };
  }

  // Private helper methods

  /**
   * Calculate trend direction and growth rate
   * @param {Array} values - Array of numeric values
   * @returns {Object} Trend information
   */
  _calculateTrend(values) {
    if (values.length < 2) {
      return { direction: 'insufficient_data', growthRate: 0, strength: 0 };
    }

    const first = values[0];
    const last = values[values.length - 1];

    // Calculate growth rate
    const growthRate = first > 0 ? ((last - first) / first) : 0;

    // Calculate linear regression slope for trend strength
    const n = values.length;
    const sumX = (n * (n + 1)) / 2;
    const sumY = values.reduce((a, b) => a + b, 0);
    const sumXY = values.reduce((sum, val, idx) => sum + val * (idx + 1), 0);
    const sumX2 = (n * (n + 1) * (2 * n + 1)) / 6;

    const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
    const avgValue = sumY / n;
    const strength = avgValue > 0 ? Math.abs(slope / avgValue) : 0;

    // Determine direction
    let direction;
    if (Math.abs(growthRate) < this.trendThreshold) {
      direction = 'stable';
    } else if (growthRate > 0) {
      direction = 'up';
    } else {
      direction = 'down';
    }

    return { direction, growthRate, strength };
  }

  /**
   * Calculate period-over-period changes
   * @param {Array} dataPoints - Array of data points with date and value
   * @returns {Array} Period changes
   */
  _calculatePeriodChanges(dataPoints) {
    const changes = [];
    for (let i = 1; i < dataPoints.length; i++) {
      const prev = dataPoints[i - 1];
      const curr = dataPoints[i];
      const change = prev.value > 0
        ? ((curr.value - prev.value) / prev.value) * 100
        : 0;

      changes.push({
        fromDate: prev.date,
        toDate: curr.date,
        fromValue: prev.value,
        toValue: curr.value,
        change,
        changeAmount: curr.value - prev.value
      });
    }
    return changes;
  }

  /**
   * Calculate liquidity ratios
   * @param {Object} data - Financial data
   * @returns {Object} Liquidity ratios
   */
  _calculateLiquidityRatios(data) {
    // Issue #1945: no `= 0` defaults. None of these four is declared on
    // FinancialReport, so every one of them is absent on every real row and a
    // zero default would be a fabricated operand, not a neutral one.
    const currentAssets = operand(data.currentAssets);
    const currentLiabilities = operand(data.currentLiabilities);
    const inventory = operand(data.inventory);
    const cash = operand(data.cash);

    return assemble({
      currentRatio: ratio(
        { currentAssets, currentLiabilities },
        () => currentAssets / currentLiabilities,
        'currentLiabilities'
      ),
      quickRatio: ratio(
        { currentAssets, inventory, currentLiabilities },
        () => (currentAssets - inventory) / currentLiabilities,
        'currentLiabilities'
      ),
      cashRatio: ratio(
        { cash, currentLiabilities },
        () => cash / currentLiabilities,
        'currentLiabilities'
      )
    });
  }

  /**
   * Calculate profitability ratios
   * @param {Object} data - Financial data
   * @returns {Object} Profitability ratios
   */
  _calculateProfitabilityRatios(data) {
    // Issue #1945: THIS is where the fabricated zero lived. `totalRevenue` and
    // `netIncome` are real, declared, always-written fields; the other four are
    // declared nowhere and written by nothing. Defaulting `grossProfit` and
    // `operatingIncome` to 0 while guarding on the REAL `totalRevenue` is what
    // produced a confident 0% gross margin on every company.
    const totalRevenue = operand(data.totalRevenue);
    const grossProfit = operand(data.grossProfit);
    const operatingIncome = operand(data.operatingIncome);
    const netIncome = operand(data.netIncome);
    const totalAssets = operand(data.totalAssets);
    const shareholdersEquity = operand(data.shareholdersEquity);

    return assemble({
      grossMargin: ratio(
        { grossProfit, totalRevenue },
        () => (grossProfit / totalRevenue) * 100,
        'totalRevenue'
      ),
      operatingMargin: ratio(
        { operatingIncome, totalRevenue },
        () => (operatingIncome / totalRevenue) * 100,
        'totalRevenue'
      ),
      netMargin: ratio(
        { netIncome, totalRevenue },
        () => (netIncome / totalRevenue) * 100,
        'totalRevenue'
      ),
      returnOnAssets: ratio(
        { netIncome, totalAssets },
        () => (netIncome / totalAssets) * 100,
        'totalAssets'
      ),
      returnOnEquity: ratio(
        { netIncome, shareholdersEquity },
        () => (netIncome / shareholdersEquity) * 100,
        'shareholdersEquity'
      )
    });
  }

  /**
   * Calculate efficiency ratios
   * @param {Object} data - Financial data
   * @returns {Object} Efficiency ratios
   */
  _calculateEfficiencyRatios(data) {
    // Issue #1945: of these six, only `totalRevenue` is declared. The other
    // five are absent on every real row — and `costOfGoodsSold` has no writer
    // anywhere in the repo under any model, so it is not even drift.
    //
    // These four ratios all guarded on their DENOMINATOR, which is why they
    // already returned null rather than a fabricated number. The change here
    // is that they now name the field they needed instead of being silently
    // indistinguishable from a measured null.
    const totalRevenue = operand(data.totalRevenue);
    const costOfGoodsSold = operand(data.costOfGoodsSold);
    const totalAssets = operand(data.totalAssets);
    const inventory = operand(data.inventory);
    const accountsReceivable = operand(data.accountsReceivable);
    const accountsPayable = operand(data.accountsPayable);

    return assemble({
      assetTurnover: ratio(
        { totalRevenue, totalAssets },
        () => totalRevenue / totalAssets,
        'totalAssets'
      ),
      inventoryTurnover: ratio(
        { costOfGoodsSold, inventory },
        () => costOfGoodsSold / inventory,
        'inventory'
      ),
      receivablesTurnover: ratio(
        { totalRevenue, accountsReceivable },
        () => totalRevenue / accountsReceivable,
        'accountsReceivable'
      ),
      payablesTurnover: ratio(
        { costOfGoodsSold, accountsPayable },
        () => costOfGoodsSold / accountsPayable,
        'accountsPayable'
      )
    });
  }

  /**
   * Calculate company metrics from financial data
   * @param {Object} data - Financial data
   * @returns {Object} Company metrics
   */
  _calculateCompanyMetrics(data) {
    const profitability = this._calculateProfitabilityRatios(data);
    const liquidity = this._calculateLiquidityRatios(data);
    const efficiency = this._calculateEfficiencyRatios(data);

    return {
      ...profitability,
      ...liquidity,
      ...efficiency,
      totalRevenue: data.totalRevenue,
      netIncome: data.netIncome
    };
  }

  /**
   * Compare company metrics with industry benchmarks
   * @param {Object} metrics - Company metrics
   * @param {Object} benchmarks - Industry benchmarks
   * @returns {Object} Comparison results
   */
  _compareWithBenchmarks(metrics, benchmarks) {
    const comparison = {};

    for (const [key, benchmark] of Object.entries(benchmarks)) {
      if (metrics[key] !== undefined && metrics[key] !== null) {
        const difference = metrics[key] - benchmark;
        comparison[key] = {
          company: metrics[key],
          benchmark,
          difference,
          performance: difference > 0 ? 'above' : difference < 0 ? 'below' : 'at'
        };
      }
    }

    return comparison;
  }

  /**
   * Compare with company goals
   * @param {Object} currentData - Current financial data
   * @param {Array} historicalData - Historical financial data
   * @param {Object} goals - Company goals
   * @returns {Object} Goal comparison
   */
  _compareWithGoals(currentData, historicalData, goals) {
    const comparison = {};

    // Revenue growth comparison
    if (goals.revenueGrowth !== undefined && historicalData.length >= 2) {
      const previousRevenue = historicalData[historicalData.length - 2]?.totalRevenue || 0;
      const currentRevenue = currentData.totalRevenue || 0;
      const actualGrowth = previousRevenue > 0
        ? ((currentRevenue - previousRevenue) / previousRevenue) * 100
        : 0;

      comparison.revenueGrowth = {
        goal: goals.revenueGrowth,
        actual: actualGrowth,
        achieved: actualGrowth >= goals.revenueGrowth
      };
    }

    // Net margin comparison
    if (goals.netMargin !== undefined) {
      const actualMargin = currentData.totalRevenue > 0
        ? (currentData.netIncome / currentData.totalRevenue) * 100
        : 0;

      comparison.netMargin = {
        goal: goals.netMargin,
        actual: actualMargin,
        achieved: actualMargin >= goals.netMargin
      };
    }

    // ROE comparison
    if (goals.returnOnEquity !== undefined) {
      const actualROE = currentData.shareholdersEquity > 0
        ? (currentData.netIncome / currentData.shareholdersEquity) * 100
        : 0;

      comparison.returnOnEquity = {
        goal: goals.returnOnEquity,
        actual: actualROE,
        achieved: actualROE >= goals.returnOnEquity
      };
    }

    return comparison;
  }

  /**
   * Calculate overall performance score
   * @param {Object} metrics - Company metrics
   * @param {Object} benchmarks - Industry benchmarks
   * @returns {number} Performance score (0-100)
   */
  _calculatePerformanceScore(metrics, benchmarks) {
    const comparisons = [];

    for (const [key, benchmark] of Object.entries(benchmarks)) {
      if (metrics[key] !== undefined && metrics[key] !== null && benchmark > 0) {
        const ratio = metrics[key] / benchmark;
        comparisons.push(Math.min(ratio, 1.5)); // Cap at 150% to avoid outliers
      }
    }

    if (comparisons.length === 0) return null;

    const avgRatio = comparisons.reduce((sum, r) => sum + r, 0) / comparisons.length;
    return Math.min(Math.round(avgRatio * 66.67), 100); // Scale to 0-100
  }

  /**
   * Identify areas for improvement
   * @param {Object} metrics - Company metrics
   * @param {Object} benchmarks - Industry benchmarks
   * @returns {Array} Areas needing improvement
   */
  _identifyImprovementAreas(metrics, benchmarks) {
    const areas = [];

    const metricLabels = {
      grossMargin: 'Gross Margin',
      operatingMargin: 'Operating Margin',
      netMargin: 'Net Profit Margin',
      returnOnAssets: 'Return on Assets',
      returnOnEquity: 'Return on Equity',
      currentRatio: 'Current Ratio',
      quickRatio: 'Quick Ratio',
      assetTurnover: 'Asset Turnover'
    };

    for (const [key, benchmark] of Object.entries(benchmarks)) {
      if (metrics[key] !== undefined && metrics[key] !== null) {
        const difference = metrics[key] - benchmark;
        if (difference < 0) {
          areas.push({
            metric: key,
            label: metricLabels[key] || key,
            current: metrics[key],
            target: benchmark,
            gap: Math.abs(difference),
            priority: Math.abs(difference / benchmark) > 0.2 ? 'high' : 'medium'
          });
        }
      }
    }

    // Sort by priority and gap
    return areas.sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority === 'high' ? -1 : 1;
      }
      return b.gap - a.gap;
    });
  }

  /**
   * Generate financial highlights
   * @param {Object} trends - Trend analysis results
   * @param {Object} ratios - Ratio calculations
   * @returns {Array} Financial highlights
   */
  _generateHighlights(trends, ratios) {
    const highlights = [];

    // Revenue trend highlight
    if (trends.trend.direction === 'up') {
      highlights.push({
        type: 'positive',
        category: 'revenue',
        message: `Revenue showing upward trend with ${(trends.trend.growthRate * 100).toFixed(1)}% growth`
      });
    } else if (trends.trend.direction === 'down') {
      highlights.push({
        type: 'warning',
        category: 'revenue',
        message: `Revenue declining with ${(Math.abs(trends.trend.growthRate) * 100).toFixed(1)}% decrease`
      });
    }

    // Liquidity highlight
    if (ratios.liquidity) {
      if (ratios.liquidity.currentRatio >= 2) {
        highlights.push({
          type: 'positive',
          category: 'liquidity',
          message: `Strong liquidity position with current ratio of ${ratios.liquidity.currentRatio.toFixed(2)}`
        });
      } else if (ratios.liquidity.currentRatio < 1) {
        highlights.push({
          type: 'warning',
          category: 'liquidity',
          message: `Liquidity concern: current ratio below 1 at ${ratios.liquidity.currentRatio.toFixed(2)}`
        });
      }
    }

    // Profitability highlight
    if (ratios.profitability) {
      if (ratios.profitability.netMargin > 15) {
        highlights.push({
          type: 'positive',
          category: 'profitability',
          message: `Healthy profit margin at ${ratios.profitability.netMargin.toFixed(1)}%`
        });
      } else if (ratios.profitability.netMargin < 5) {
        highlights.push({
          type: 'warning',
          category: 'profitability',
          message: `Low profit margin at ${ratios.profitability.netMargin.toFixed(1)}%`
        });
      }
    }

    return highlights;
  }
}

// Export singleton instance
module.exports = new FinancialAnalyticsService();
