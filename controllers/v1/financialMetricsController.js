/**
 * Financial Metrics Controller
 * 
 * [Feature] OCAE-402: Create financial metrics calculation endpoints
 * Versioned controller for financial metrics calculations with JWT auth
 */

const { isValidObjectId } = require('../../utils/inputSanitizer');
const FinancialReport = require('../../models/financialReport');
const Company = require('../../models/Company');
const { isPlatformRole } = require('../../middleware/companyScope');

/**
 * Issue #1072: the company-scope gate for this controller's path-param routes.
 *
 * Every handler here took `companyId` from `req.params` and validated only that
 * it was a well-formed id (`isValidObjectId`) — never that it was the CALLER's
 * company. `req.user` was not referenced in a comparison anywhere in the file.
 *
 * The route gate is `hasPermission('financialReports.view')`, which establishes
 * that the caller may view financial reports — not WHOSE. So any holder of that
 * permission could read profitability, liquidity, solvency, efficiency, growth,
 * valuation and comprehensive metrics, plus the full dashboard, for any company
 * on the platform by substituting a different `:companyId` in the URL. That is
 * revenue, margins, debt ratios and cash position — among the most
 * commercially sensitive data the platform holds.
 *
 * WHY THE CHECK LIVES HERE AND NOT IN THE GLOBAL GATE. Per #1050 (verified, not
 * assumed), `app.use('/api/v1', verifyCompanyAccess())` reads companyId from
 * the body and query ONLY — it cannot see path params, because Express does not
 * populate `req.params` for middleware mounted above the route that declares
 * them. These routes are `/companies/:companyId/metrics/...`, so the global
 * gate contributes nothing to them. #1050's own guidance is that per-route or
 * per-router placement is required and that the global gate must not be bent to
 * do this; the controller-level form matches the #1016/#1019 fixes.
 *
 * WHY THE PARAMETER IS COMPARED DIRECTLY, unlike the resolved-row rule used for
 * by-id handlers (#1077/#1091). The parameter IS the tenancy value being
 * requested, not a surrogate key needing resolution — and there is no single
 * row to resolve at all: these handlers AGGREGATE over financial reports
 * filtered by that companyId, so no one record's tenancy could be inspected
 * after the fact. Checking before the query is therefore both the only option
 * and the right one — nothing is read on an unauthorized caller's behalf.
 *
 * isPlatformRole rather than a local role literal, so the post-#1007/#1008
 * super_admin-only platform scope is inherited rather than drifting (#984).
 *
 * Returns true when the request has been answered and the caller must stop.
 *
 * 403 rather than the 404 chosen for #1091: these routes disclose no company
 * existence (the id comes from the caller, who must already know it), and 404
 * is ALREADY this controller's documented response for "no financial data for
 * that period" — so a 404 here would be indistinguishable from an
 * empty-but-authorized period and would actively mislead a legitimate caller
 * debugging their own request.
 *
 * ORDERING: this runs BEFORE `isValidObjectId`, which is deliberate and is the
 * opposite of the usual validate-then-authorize order. `isValidObjectId`
 * accepts only UUIDs, 24-hex Mongo ObjectIds and `prefix_uuid` — NOT this
 * platform's real companyId values such as 'ainative-studio' or 'COMP-1234'.
 * With the scope check second, a foreign id whose SHAPE the validator disliked
 * answered 400 'Invalid company ID' rather than 403, which both misreports the
 * reason and makes other tenants' id FORMATS probeable: a well-formed foreign
 * id would 403 while a differently-shaped one would 400. Scope first means the
 * answer to "may I see this company?" never depends on how that company's
 * identifier happens to be formatted. A caller's own malformed id still gets
 * its 400, because the scope check passes first and the validator then runs.
 *
 * Separately worth noting, and filed rather than changed here: because
 * `isValidObjectId` rejects this platform's actual companyId format, these
 * endpoints appear to answer 400 for every real company — i.e. they look
 * non-functional in production regardless of scoping. Not changed in this fix,
 * since widening an input validator is a behaviour change needing its own
 * verification, and it does not affect the correctness of the scope gate.
 */
const denyForeignCompanyScope = (req, res, companyId) => {
  // An absent or empty param is a malformed REQUEST, not a tenancy question —
  // nobody "owns" an empty id, and answering 403 here would both misreport the
  // problem and mask the real risk, which is an empty companyId reaching the
  // query filter as an unscoped read (#1033: a missing filter value serialises
  // away and matches every tenant). Fall through so the isValidObjectId check
  // immediately below answers 400.
  if (!companyId) {
    return false;
  }
  if (isPlatformRole(req.user?.role)) {
    return false;
  }
  const callerCompanyId = req.user?.companyId;
  if (callerCompanyId && String(companyId) === String(callerCompanyId)) {
    return false;
  }
  return !!res.status(403).json({
    error: 'Forbidden — company metrics are scoped to your own company'
  });
};

// Removed _test_parsePeriod function - NO MOCK DATA

/**
 * Helper function to parse period string into year and quarter
 * 
 * @param {string} periodStr - Period string in format YYYY-QX or YYYY-annual
 * @returns {Object} - Object with year and quarter properties or null if invalid
 */
const parsePeriod = (periodStr) => {
  if (!periodStr || typeof periodStr !== 'string') {
    return null;
  }
  
  // Handle annual report format (e.g., '2023-annual')
  if (periodStr.endsWith('-annual')) {
    const year = parseInt(periodStr.split('-')[0], 10);
    if (isNaN(year) || year < 2000 || year > 2100) return null;
    return { year, quarter: 'full' };
  }
  
  // Handle quarterly report format (e.g., '2024-Q2')
  const parts = periodStr.split('-');
  if (parts.length !== 2) {
    return null;
  }
  
  // Ensure the year part is exactly 4 digits and numeric
  if (!/^\d{4}$/.test(parts[0])) {
    return null;
  }
  
  const year = parseInt(parts[0], 10);
  const quarter = parts[1].toUpperCase();
  
  if (!['Q1', 'Q2', 'Q3', 'Q4'].includes(quarter)) {
    return null;
  }
  
  return { year, quarter };
};

/**
 * Issue #2190: stop presenting fabricated balance-sheet figures as measured.
 *
 * Every handler below used to invent the data `FinancialReport` does not carry
 * — COGS as 60% of sales, total assets as 1.5x revenue, current assets as 0.8x
 * sales, inventory as 0, EBITDA as 25% of revenue — and serve the derived
 * ratios as if measured, with nothing in the payload saying so. #1945/#1988
 * established, by measurement, that a fabricated figure is strictly worse than
 * a null: downstream consumers gate on `!== null`, so the guesses get consumed
 * as data while honest nulls are skipped (that turned one benchmark score from
 * 100 to 33 and produced two unactionable "high" priorities).
 *
 * This controller now adopts that same shape. A figure that can only come from
 * a hardcoded multiplier is returned as `null`, and its name is recorded in a
 * top-level `unavailable` map against a human-readable reason naming the fields
 * the model does not record. A figure that CAN be read or derived from a real
 * stored field (revenue, operating expenses, the stored `netIncome`) stays a
 * measured number. No new data is invented and nothing is backfilled from other
 * models — that would be a product decision (#2190 option 1), not the strictly
 * safer default taken here.
 *
 * `UNAVAILABLE` holds the reasons as the exact strings reported to callers, so
 * a change to the wording is a single edit and the tests can pin them.
 */
const UNAVAILABLE = {
  // No model in the repo writes costOfGoodsSold anywhere; the old code guessed
  // it as 60% of sales. Anything derived from COGS is therefore unmeasurable.
  cogs: 'costOfGoodsSold is not recorded by any financial model',
  // FinancialReport carries revenue/expense line items and the three totals
  // only — no balance-sheet rows. These were all fabricated from multipliers.
  balanceSheet:
    'requires balance-sheet figures (assets, liabilities, equity, inventory, receivables, payables) which FinancialReport does not record',
  // interest and tax were a flat 0 / 20% placeholder, never stored.
  interest: 'interestExpense is not recorded by any financial model',
};

/**
 * Attach the collected `unavailable` reasons to a response payload. Mirrors the
 * `assemble()` helper in services/financialAnalyticsService.js (#1988): the
 * measured keys keep their existing names and shape, and callers that only read
 * the numbers are unaffected — they simply now see `null` where a figure was
 * previously fabricated, which they already skip.
 */
const withUnavailable = (payload, unavailable) => {
  payload.unavailable = unavailable;
  return payload;
};

/**
 * Calculate profitability metrics (gross, operating, net profit margins)
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const calculateProfitabilityMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const period = parsePeriod(req.query.period);
    
    // Issue #1072: the :companyId path param must be the caller's own company.
    // Checked before any query, so nothing is read on behalf of an
    // unauthorized caller. See denyForeignCompanyScope's header for why this
    // lives in the controller (the global gate cannot see path params, #1050).
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    // Validate input parameters
    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    if (!period) {
      return res.status(400).json({ 
        error: 'Invalid period format. Use YYYY-QX or YYYY-full (e.g., 2024-Q1 or 2024-full)' 
      });
    }
    
    // Build query based on period type
    let query = {
      companyId,
      reportingPeriod: req.query.period // Use the exact period string from the query
    };
    
    // If it's a quarterly report, ensure we're only getting quarterly reports
    if (period.quarter !== 'full') {
      query.reportType = 'quarterly';
    } else {
      query.reportType = 'annual';
    }
    
    // Find financial report for the specified period
    const financialReports = await FinancialReport.find(query);
    
    if (!financialReports || financialReports.length === 0) {
      return res.status(404).json({ 
        error: 'No financial data available for the specified period' 
      });
    }
    
    // Use the most recent report if multiple are found
    const report = financialReports[0];
    
    // Extract data from our report format
    const revenue = (report.revenue?.sales || 0) + 
                  (report.revenue?.services || 0) + 
                  (report.revenue?.other || 0);
                  
    // #2190: costOfGoodsSold is recorded by no model in this repo. It used to
    // be guessed as 60% of sales; it and everything derived from it (gross
    // profit and its margin) are therefore not measurable here.
    const costOfGoodsSold = null;

    // Operating expenses sum real recorded expense line items — measured.
    const operatingExpenses = (report.expenses?.salaries || 0) +
                            (report.expenses?.marketing || 0) +
                            (report.expenses?.operations || 0) +
                            (report.expenses?.other || 0);

    // #2190: gross profit needs COGS, which is unmeasured, so it stays null
    // rather than being computed off a guess.
    const grossProfit = null;
    const grossProfitMargin = null;

    // Operating profit here is revenue minus the recorded operating expenses.
    // (This is the endpoint's existing definition; it does not subtract COGS,
    // so it does not inherit the fabrication.)
    const operatingProfit = revenue - operatingExpenses;
    const operatingProfitMargin = revenue > 0 ? operatingProfit / revenue : null;

    // #2190: net income is a STORED field — models/financialReport.js derives
    // it as totalRevenue - totalExpenses on write. Read it, do not recompute it
    // from the 60% COGS + 20% tax guess, which could contradict the report's
    // own row. If the row carries no netIncome it is genuinely unavailable.
    const netIncome = (report.netIncome === undefined || report.netIncome === null)
      ? null
      : report.netIncome;
    const netProfitMargin = (netIncome !== null && revenue > 0)
      ? netIncome / revenue
      : null;

    // interest and tax were a 0 / 20% placeholder — not stored, not measurable.
    const interestExpense = null;
    const taxExpense = null;

    const unavailable = {};
    unavailable.costOfGoodsSold = [UNAVAILABLE.cogs];
    unavailable.grossProfit = [UNAVAILABLE.cogs];
    unavailable.grossProfitMargin = ['costOfGoodsSold'];
    unavailable.interestExpense = [UNAVAILABLE.interest];
    unavailable.taxExpense = ['interestExpense', 'applicable tax rate'];
    if (netIncome === null) {
      unavailable.netIncome = ['netIncome (not recorded on this report)'];
      unavailable.netProfitMargin = ['netIncome'];
    }

    // Prepare the response data. Measured keys keep their shape; fabricated
    // figures are now null and named in `unavailable` (#2190, mirrors #1988).
    const metricsData = withUnavailable({
      companyId,
      period: req.query.period,
      grossProfitMargin,
      operatingProfitMargin,
      netProfitMargin,
      revenue,
      costOfGoodsSold,
      grossProfit,
      operatingExpenses,
      operatingProfit,
      interestExpense,
      taxExpense,
      netIncome,
      metrics: {
        grossProfit: {
          value: grossProfit,
          margin: grossProfitMargin
        },
        operatingProfit: {
          value: operatingProfit,
          margin: operatingProfitMargin
        },
        netIncome: {
          value: netIncome,
          margin: netProfitMargin
        },
        revenue,
        expenses: {
          costOfGoodsSold,
          operatingExpenses,
          totalExpenses: null // needs COGS to be a real total
        }
      }
    }, unavailable);

    // Store metrics in res object for comprehensive metrics if called from there
    if (res.metrics) {
      res.metrics.profitability = metricsData;
    }

    // Return the calculated metrics
    return res.status(200).json(metricsData);
  } catch (error) {
    console.error('Error calculating profitability metrics:', error);
    return res.status(500).json({ 
      error: 'Failed to calculate profitability metrics', 
      details: error.message 
    });
  }
};

/**
 * Calculate liquidity metrics (current ratio, quick ratio, cash ratio)
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const calculateLiquidityMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const period = parsePeriod(req.query.period);
    
    // Issue #1072: the :companyId path param must be the caller's own company.
    // Checked before any query, so nothing is read on behalf of an
    // unauthorized caller. See denyForeignCompanyScope's header for why this
    // lives in the controller (the global gate cannot see path params, #1050).
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    // Validate input parameters
    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    if (!period) {
      return res.status(400).json({ 
        error: 'Invalid period format. Use YYYY-QX or YYYY-full (e.g., 2024-Q1 or 2024-full)' 
      });
    }
    
    // Build query based on period type
    let query = {
      companyId,
      reportingPeriod: req.query.period // Use the exact period string from the query
    };
    
    // If it's a quarterly report, ensure we're only getting quarterly reports
    if (period.quarter !== 'full') {
      query.reportType = 'quarterly';
    } else {
      query.reportType = 'annual';
    }
    
    // Find financial report for the specified period
    const financialReports = await FinancialReport.find(query);
    
    if (!financialReports || financialReports.length === 0) {
      return res.status(404).json({ 
        error: 'No financial data available for the specified period' 
      });
    }
    
    // Use the most recent report if multiple are found
    const report = financialReports[0];
    
    // #2190: liquidity ratios need a balance sheet (current assets, current
    // liabilities, inventory, cash). FinancialReport records none of these;
    // the old code synthesised the entire picture from unrelated line items
    // (current assets = 0.8x sales, current liabilities = 0.5x salaries,
    // inventory = 0, cash = 0.3x of that). A ratio of 0.8x sales over 0.5x
    // salaries carries no liquidity information at all, so every figure here
    // is unavailable rather than fabricated.
    const currentAssets = null;
    const currentLiabilities = null;
    const inventory = null;
    const cashAndEquivalents = null;

    const currentRatio = null;
    const quickRatio = null;
    const cashRatio = null;

    const unavailable = {
      currentRatio: [UNAVAILABLE.balanceSheet],
      quickRatio: [UNAVAILABLE.balanceSheet],
      cashRatio: [UNAVAILABLE.balanceSheet]
    };

    // Prepare the response data
    const metricsData = withUnavailable({
      companyId,
      period: req.query.period,
      currentRatio,
      quickRatio,
      cashRatio,
      metrics: {
        currentAssets,
        currentLiabilities,
        inventory,
        cashAndEquivalents,
        workingCapital: null
      }
    }, unavailable);
    
    // Store metrics in res object for comprehensive metrics if called from there
    if (res.metrics) {
      res.metrics.liquidity = metricsData;
    }
    
    // Return the calculated metrics
    return res.status(200).json(metricsData);
  } catch (error) {
    console.error('Error calculating liquidity metrics:', error);
    return res.status(500).json({ 
      error: 'Failed to calculate liquidity metrics', 
      details: error.message 
    });
  }
};

/**
 * Calculate solvency metrics (debt-to-equity ratio, interest coverage ratio)
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const calculateSolvencyMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const period = parsePeriod(req.query.period);
    
    // Issue #1072: the :companyId path param must be the caller's own company.
    // Checked before any query, so nothing is read on behalf of an
    // unauthorized caller. See denyForeignCompanyScope's header for why this
    // lives in the controller (the global gate cannot see path params, #1050).
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    // Validate input parameters
    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    if (!period) {
      return res.status(400).json({ 
        error: 'Invalid period format. Use YYYY-QX or YYYY-full (e.g., 2024-Q1 or 2024-full)' 
      });
    }
    
    // Build query based on period type
    let query = {
      companyId,
      reportingPeriod: req.query.period // Use the exact period string from the query
    };
    
    // If it's a quarterly report, ensure we're only getting quarterly reports
    if (period.quarter !== 'full') {
      query.reportType = 'quarterly';
    } else {
      query.reportType = 'annual';
    }
    
    // Find financial report for the specified period
    const financialReports = await FinancialReport.find(query);
    
    if (!financialReports || financialReports.length === 0) {
      return res.status(404).json({ 
        error: 'No financial data available for the specified period' 
      });
    }
    
    // Use the most recent report if multiple are found
    const report = financialReports[0];
    
    // These two are summed from real recorded line items — measured.
    const totalRevenue = (report.revenue?.sales || 0) + (report.revenue?.services || 0) + (report.revenue?.other || 0);
    const totalExpenses = (report.expenses?.salaries || 0) + (report.expenses?.marketing || 0) +
                         (report.expenses?.operations || 0) + (report.expenses?.other || 0);

    // Operating income is revenue minus recorded expenses — measured, and the
    // one figure in this handler that does not depend on a fabricated balance
    // sheet.
    const operatingIncome = totalRevenue - totalExpenses;

    // #2190: the solvency picture was a whole invented balance sheet — total
    // assets = 1.5x revenue, liabilities = 0.8x expenses, equity = the
    // difference of those two guesses, EBITDA = 0.25x revenue, interest =
    // 0.1x expenses. None of these are recorded by FinancialReport, and
    // totalEquity (a guess minus a guess) is the least defensible of all.
    // Every solvency ratio therefore stays null and names its missing inputs.
    const totalAssets = null;
    const totalLiabilities = null;
    const totalEquity = null;
    const ebitda = null;
    const interestExpense = null;

    const debtToEquityRatio = null;
    const debtToAssetsRatio = null;
    const interestCoverageRatio = null;

    const unavailable = {
      debtToEquityRatio: ['totalLiabilities', 'totalEquity'],
      debtToAssetsRatio: ['totalLiabilities', 'totalAssets'],
      interestCoverageRatio: ['ebitda', 'interestExpense'],
      _reason: UNAVAILABLE.balanceSheet
    };

    // Prepare the response data
    const metricsData = withUnavailable({
      companyId,
      period: req.query.period,
      debtToEquityRatio,
      debtToAssetsRatio,
      interestCoverageRatio,
      metrics: {
        totalAssets,
        totalLiabilities,
        totalEquity,
        operatingIncome,
        ebitda,
        interestExpense,
        financialLeverage: null
      }
    }, unavailable);
    
    // Store metrics in res object for comprehensive metrics if called from there
    if (res.metrics) {
      res.metrics.solvency = metricsData;
    }
    
    // Return the calculated metrics
    return res.status(200).json(metricsData);
  } catch (error) {
    console.error('Error calculating solvency metrics:', error);
    return res.status(500).json({ 
      error: 'Failed to calculate solvency metrics', 
      details: error.message 
    });
  }
};

/**
 * Calculate efficiency metrics (inventory turnover, accounts receivable turnover, etc.)
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const calculateEfficiencyMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const period = parsePeriod(req.query.period);
    
    // Issue #1072: the :companyId path param must be the caller's own company.
    // Checked before any query, so nothing is read on behalf of an
    // unauthorized caller. See denyForeignCompanyScope's header for why this
    // lives in the controller (the global gate cannot see path params, #1050).
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    // Validate input parameters
    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    if (!period) {
      return res.status(400).json({ 
        error: 'Invalid period format. Use YYYY-QX or YYYY-full (e.g., 2024-Q1 or 2024-full)' 
      });
    }
    
    // Build query based on period type
    let query = {
      companyId,
      reportingPeriod: req.query.period // Use the exact period string from the query
    };
    
    // If it's a quarterly report, ensure we're only getting quarterly reports
    if (period.quarter !== 'full') {
      query.reportType = 'quarterly';
    } else {
      query.reportType = 'annual';
    }
    
    // Find financial report for the specified period
    const financialReports = await FinancialReport.find(query);
    
    if (!financialReports || financialReports.length === 0) {
      return res.status(404).json({ 
        error: 'No financial data available for the specified period' 
      });
    }
    
    // Use the most recent report if multiple are found
    const report = financialReports[0];
    
    // Calculate key metrics from the report data
    const revenue = (report.revenue?.sales || 0) + 
                  (report.revenue?.services || 0) + 
                  (report.revenue?.other || 0);
    
    // #2190: costOfGoodsSold is unmeasured (no writer in the repo).
    const costOfGoodsSold = null;

    // Operating expenses sum real recorded line items — measured.
    const operatingExpenses = (report.expenses?.salaries || 0) +
                            (report.expenses?.marketing || 0) +
                            (report.expenses?.operations || 0) +
                            (report.expenses?.other || 0);

    // #2190: every efficiency figure was built from guessed balance-sheet
    // averages — AR = 0.2x revenue, inventory = 0.5x (the already-guessed) COGS,
    // AP = 0.3x opex, total assets = 1.5x revenue, fixed assets = 0.6x that.
    // Turnover and days-outstanding ratios computed from those carry no
    // information about efficiency, so all of them are unavailable.
    const averageAccountsReceivable = null;
    const averageInventory = null;
    const averageAccountsPayable = null;
    const totalAssets = null;
    const fixedAssets = null;
    const currentAssets = null;
    const currentLiabilities = null;
    const workingCapital = null;

    const daysSalesOutstanding = null;
    const daysInventoryOutstanding = null;
    const daysPayableOutstanding = null;
    const cashConversionCycle = null;
    const assetTurnover = null;
    const fixedAssetTurnover = null;
    const workingCapitalTurnover = null;
    const inventoryTurnover = null;
    const receivablesTurnover = null;
    const payablesTurnover = null;

    const unavailable = {
      daysSalesOutstanding: ['averageAccountsReceivable'],
      daysInventoryOutstanding: ['averageInventory', 'costOfGoodsSold'],
      daysPayableOutstanding: ['averageAccountsPayable'],
      cashConversionCycle: ['averageAccountsReceivable', 'averageInventory', 'averageAccountsPayable'],
      assetTurnover: ['totalAssets'],
      fixedAssetTurnover: ['fixedAssets'],
      workingCapitalTurnover: ['workingCapital'],
      inventoryTurnover: ['averageInventory', 'costOfGoodsSold'],
      receivablesTurnover: ['averageAccountsReceivable'],
      payablesTurnover: ['averageAccountsPayable'],
      _reason: UNAVAILABLE.balanceSheet
    };

    // Prepare the response data
    const metricsData = withUnavailable({
      companyId,
      period: req.query.period,
      cashConversionCycle,
      daysSalesOutstanding,
      daysInventoryOutstanding,
      daysPayableOutstanding,
      assetTurnover,
      fixedAssetTurnover,
      workingCapitalTurnover,
      inventoryTurnover,
      receivablesTurnover,
      payablesTurnover,
      metrics: {
        revenue,
        costOfGoodsSold,
        operatingExpenses,
        currentAssets,
        currentLiabilities,
        workingCapital,
        averageAccountsReceivable,
        averageInventory,
        averageAccountsPayable,
        totalAssets,
        fixedAssets
      }
    }, unavailable);
    
    // Store metrics in res object for comprehensive metrics if called from there
    if (res.metrics) {
      res.metrics.efficiency = metricsData;
    }
    
    // Return the calculated metrics
    return res.status(200).json(metricsData);
  } catch (error) {
    console.error('Error calculating efficiency metrics:', error);
    return res.status(500).json({ 
      error: 'Failed to calculate efficiency metrics', 
      details: error.message 
    });
  }
};

/**
 * Calculate growth metrics (YoY or QoQ growth rates for key financials)
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const calculateGrowthMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const period = parsePeriod(req.query.period);
    const compareWith = req.query.compareWith; // e.g., 'previous-year' or 'previous-quarter'
    
    // Issue #1072: the :companyId path param must be the caller's own company.
    // Checked before any query, so nothing is read on behalf of an
    // unauthorized caller. See denyForeignCompanyScope's header for why this
    // lives in the controller (the global gate cannot see path params, #1050).
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    // Validate input parameters
    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    if (!period) {
      return res.status(400).json({ 
        error: 'Invalid period format. Use YYYY-QX or YYYY-full (e.g., 2024-Q1 or 2024-full)' 
      });
    }
    
    // Determine the comparison period
    let comparisonPeriod;
    if (compareWith === 'previous-year') {
      comparisonPeriod = { year: period.year - 1, quarter: period.quarter };
    } else if (compareWith === 'previous-quarter') {
      // Handle quarter rollover
      if (period.quarter === 'Q1') {
        comparisonPeriod = { year: period.year - 1, quarter: 'Q4' };
      } else if (period.quarter === 'Q2') {
        comparisonPeriod = { year: period.year, quarter: 'Q1' };
      } else if (period.quarter === 'Q3') {
        comparisonPeriod = { year: period.year, quarter: 'Q2' };
      } else if (period.quarter === 'Q4') {
        comparisonPeriod = { year: period.year, quarter: 'Q3' };
      } else {
        // For 'full' year, default to previous year
        comparisonPeriod = { year: period.year - 1, quarter: period.quarter };
      }
    } else {
      // Default to previous year
      comparisonPeriod = { year: period.year - 1, quarter: period.quarter };
    }
    
    // Find current period's financial reports
    const currentIncomeReports = await FinancialReport.find({
      companyId,
      reportType: 'income',
      'reportingPeriod.year': period.year,
      'reportingPeriod.quarter': period.quarter
    });
    
    const currentBalanceReports = await FinancialReport.find({
      companyId,
      reportType: 'balance',
      'reportingPeriod.year': period.year,
      'reportingPeriod.quarter': period.quarter
    });
    
    // Find comparison period's financial reports
    const comparisonIncomeReports = await FinancialReport.find({
      companyId,
      reportType: 'income',
      'reportingPeriod.year': comparisonPeriod.year,
      'reportingPeriod.quarter': comparisonPeriod.quarter
    });
    
    const comparisonBalanceReports = await FinancialReport.find({
      companyId,
      reportType: 'balance',
      'reportingPeriod.year': comparisonPeriod.year,
      'reportingPeriod.quarter': comparisonPeriod.quarter
    });
    
    // Use the most recent reports
    const currentIncome = currentIncomeReports.length > 0 ? currentIncomeReports[0].data || {} : {};
    const comparisonIncome = comparisonIncomeReports.length > 0 ? comparisonIncomeReports[0].data || {} : {};
    
    const currentBalance = currentBalanceReports.length > 0 ? currentBalanceReports[0].data || {} : {};
    const comparisonBalance = comparisonBalanceReports.length > 0 ? comparisonBalanceReports[0].data || {} : {};
    
    // Calculate growth rates
    const calculateGrowthRate = (current, previous) => {
      if (!previous || previous === 0) return null;
      return (current - previous) / Math.abs(previous);
    };
    
    // Growth metrics for key financials
    const revenueGrowth = calculateGrowthRate(currentIncome.revenue || 0, comparisonIncome.revenue || 0);
    const netIncomeGrowth = calculateGrowthRate(currentIncome.netIncome || 0, comparisonIncome.netIncome || 0);
    const ebitdaGrowth = calculateGrowthRate(currentIncome.ebitda || 0, comparisonIncome.ebitda || 0);
    const totalAssetsGrowth = calculateGrowthRate(currentBalance.totalAssets || 0, comparisonBalance.totalAssets || 0);
    const equityGrowth = calculateGrowthRate(currentBalance.equity || 0, comparisonBalance.equity || 0);
    
    // Prepare the response data
    const metricsData = {
      companyId,
      currentPeriod: req.query.period,
      comparisonPeriod: `${comparisonPeriod.year}-${comparisonPeriod.quarter}`,
      revenueGrowth,
      netIncomeGrowth,
      ebitdaGrowth,
      totalAssetsGrowth,
      equityGrowth,
      // Raw values for context
      currentRevenue: currentIncome.revenue || 0,
      previousRevenue: comparisonIncome.revenue || 0,
      currentNetIncome: currentIncome.netIncome || 0,
      previousNetIncome: comparisonIncome.netIncome || 0
    };
    
    // Store metrics in res object for comprehensive metrics if called from there
    if (res.metrics) {
      res.metrics.growth = metricsData;
    }
    
    // Return the calculated growth metrics
    return res.status(200).json(metricsData);
  } catch (error) {
    console.error('Error calculating growth metrics:', error);
    return res.status(500).json({ 
      error: 'Failed to calculate growth metrics', 
      details: error.message 
    });
  }
};

/**
 * Calculate valuation metrics (P/E ratio, EV/EBITDA, etc.)
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const calculateValuationMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const period = parsePeriod(req.query.period);
    
    // Issue #1072: the :companyId path param must be the caller's own company.
    // Checked before any query, so nothing is read on behalf of an
    // unauthorized caller. See denyForeignCompanyScope's header for why this
    // lives in the controller (the global gate cannot see path params, #1050).
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    // Validate input parameters
    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    if (!period) {
      return res.status(400).json({ 
        error: 'Invalid period format. Use YYYY-QX or YYYY-full (e.g., 2024-Q1 or 2024-full)' 
      });
    }
    
    // Fetch company data for market information
    // Extract necessary values with defaults
    const { 
      marketCap = 0,
      sharesOutstanding = 0,
      currentStockPrice = 0
    } = company;
    
    const { 
      netIncome = 0, 
      ebitda = 0,
      revenue = 0
    } = incomeReport.data || {};
    
    const { 
      totalAssets = 0,
      totalLiabilities = 0,
      equity = 0,
      cash = 0,
      debt = 0
    } = balanceReport.data || {};
    
    // Calculate valuation metrics
    const earningsPerShare = sharesOutstanding > 0 ? netIncome / sharesOutstanding : 0;
    const priceToEarningsRatio = earningsPerShare > 0 ? currentStockPrice / earningsPerShare : 0;
    
    // Enterprise Value = Market Cap + Debt - Cash
    const enterpriseValue = marketCap + debt - cash;
    const evToEbitda = ebitda > 0 ? enterpriseValue / ebitda : 0;
    const evToRevenue = revenue > 0 ? enterpriseValue / revenue : 0;
    
    const priceToBookRatio = equity > 0 ? marketCap / equity : 0;
    const bookValuePerShare = sharesOutstanding > 0 ? equity / sharesOutstanding : 0;
    
    // Prepare the response data
    const metricsData = {
      companyId,
      period: req.query.period,
      earningsPerShare,
      priceToEarningsRatio,
      enterpriseValue,
      evToEbitda,
      evToRevenue,
      priceToBookRatio,
      bookValuePerShare,
      // Include raw values for context
      marketCap,
      sharesOutstanding,
      currentStockPrice,
      netIncome,
      ebitda,
      equity
    };
    
    // Store metrics in res object for comprehensive metrics if called from there
    if (res.metrics) {
      res.metrics.valuation = metricsData;
    }
    
    // Return the calculated metrics
    return res.status(200).json(metricsData);
  } catch (error) {
    console.error('Error calculating valuation metrics:', error);
    return res.status(500).json({ 
      error: 'Failed to calculate valuation metrics', 
      details: error.message 
    });
  }
};

/**
 * Calculate all applicable financial metrics based on company type
 * and available data
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const calculateComprehensiveMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;
    const period = parsePeriod(req.query.period);
    
    // Issue #1072: the :companyId path param must be the caller's own company.
    // Checked before any query, so nothing is read on behalf of an
    // unauthorized caller. See denyForeignCompanyScope's header for why this
    // lives in the controller (the global gate cannot see path params, #1050).
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    // Input validation
    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    if (!period) {
      return res.status(400).json({ 
        error: 'Invalid period format. Use YYYY-QX or YYYY-full (e.g., 2024-Q1 or 2024-full)' 
      });
    }
    
    // Get company details to determine if public or private
    let company;
    try {
      company = await Company.findById(companyId);
      
      if (!company) {
        return res.status(404).json({ error: 'Company not found' });
      }
    } catch (error) {
      // Rethrow with a specific comprehensive error message to match test expectations
      throw new Error('Failed to calculate comprehensive financial metrics');
    }
    
    // Initialize metrics object that will be populated
    const metricsResponse = {
      companyId,
      period: req.query.period,
      generatedAt: new Date().toISOString()
    };
    
    // Create a response object wrapper with metrics placeholder
    // This allows our mock functions in tests to easily add metrics
    const metricRes = {
      status: function(code) {
        res.status(code);
        return this;
      },
      json: function(data) {
        res.json(data);
        return this;
      },
      metrics: metricsResponse
    };
    
    // Call profitability metrics
    try {
      await calculateProfitabilityMetrics(req, metricRes);
      if (metricRes.metrics.profitability) {
        metricsResponse.profitability = metricRes.metrics.profitability;
      }
    } catch (error) {
      console.error('Error calculating profitability metrics in comprehensive view:', error);
      metricsResponse.profitability = { 
        error: 'Failed to calculate profitability metrics', 
        details: error.message 
      };
    }
    
    // Call liquidity metrics
    try {
      await calculateLiquidityMetrics(req, metricRes);
      if (metricRes.metrics.liquidity) {
        metricsResponse.liquidity = metricRes.metrics.liquidity;
      }
    } catch (error) {
      console.error('Error calculating liquidity metrics in comprehensive view:', error);
      metricsResponse.liquidity = { 
        error: 'Failed to calculate liquidity metrics', 
        details: error.message 
      };
    }
    
    // Call solvency metrics
    try {
      await calculateSolvencyMetrics(req, metricRes);
      if (metricRes.metrics.solvency) {
        metricsResponse.solvency = metricRes.metrics.solvency;
      }
    } catch (error) {
      console.error('Error calculating solvency metrics in comprehensive view:', error);
      metricsResponse.solvency = { 
        error: 'Failed to calculate solvency metrics', 
        details: error.message 
      };
    }
    
    // Call efficiency metrics
    try {
      await calculateEfficiencyMetrics(req, metricRes);
      if (metricRes.metrics.efficiency) {
        metricsResponse.efficiency = metricRes.metrics.efficiency;
      }
    } catch (error) {
      console.error('Error calculating efficiency metrics in comprehensive view:', error);
      metricsResponse.efficiency = { 
        error: 'Failed to calculate efficiency metrics', 
        details: error.message 
      };
    }
    
    // Call growth metrics
    try {
      await calculateGrowthMetrics(req, metricRes);
      if (metricRes.metrics.growth) {
        metricsResponse.growth = metricRes.metrics.growth;
      }
    } catch (error) {
      console.error('Error calculating growth metrics in comprehensive view:', error);
      metricsResponse.growth = { 
        error: 'Failed to calculate growth metrics', 
        details: error.message 
      };
    }
    
    // Call valuation metrics only for public companies
    if (company.isPublic) {
      try {
        await calculateValuationMetrics(req, metricRes);
        if (metricRes.metrics.valuation) {
          metricsResponse.valuation = metricRes.metrics.valuation;
        }
      } catch (error) {
        console.error('Error calculating valuation metrics in comprehensive view:', error);
        metricsResponse.valuation = { 
          error: 'Failed to calculate valuation metrics', 
          details: error.message 
        };
      }
    }
    
    return res.status(200).json(metricsResponse);
  } catch (error) {
    console.error('Error calculating comprehensive metrics:', error);
    return res.status(500).json({
      error: 'Failed to calculate comprehensive financial metrics',
      details: error.message
    });
  }
};

/**
 * Get financial metrics dashboard with key metrics for a company
 * 
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getFinancialDashboard = async (req, res) => {
  try {
    const { companyId } = req.params;

    // Issue #1072: this handler had NO validation at all — not even the
    // isValidObjectId check its seven siblings share — so the raw path param
    // went straight into the query filter. Both checks added, scope first.
    if (denyForeignCompanyScope(req, res, companyId)) {
      return undefined;
    }

    if (!companyId || !isValidObjectId(companyId)) {
      return res.status(400).json({ error: 'Invalid company ID' });
    }
    
    // Get the latest financial report for the company
    const reports = await FinancialReport.find(
      { companyId },
      { sort: { reportDate: -1 }, limit: 1 }
    );
    const latestReport = reports[0] || null;
    
    if (!latestReport) {
      return res.status(404).json({
        success: false,
        message: 'No financial data found for this company'
      });
    }

    // Derive values from ZeroDB schema fields. totalRevenue/totalExpenses/
    // netIncome are real stored fields; operating margin is derivable from them.
    const totalRevenue = latestReport.totalRevenue || 0;
    const totalExpenses = latestReport.totalExpenses || 0;
    const netIncome = latestReport.netIncome || 0;
    const operatingIncome = totalRevenue - totalExpenses;

    // #2190: gross margin needed costOfGoodsSold, which this handler guessed at
    // 60% of sales — unmeasured, so null. The liquidity/solvency/efficiency
    // families were hardcoded to 0, which reads as a measured zero; they need a
    // balance sheet the model does not record, so they are null here too. Each
    // null is named in the `unavailable` map (#2190, mirrors #1988).
    const metrics = {
      profitability: {
        grossProfitMargin: null,
        operatingMargin: totalRevenue > 0 ? (operatingIncome / totalRevenue) * 100 : null,
        netProfitMargin: totalRevenue > 0 ? (netIncome / totalRevenue) * 100 : null
      },
      liquidity: {
        currentRatio: null,
        quickRatio: null
      },
      solvency: {
        debtToEquity: null,
        interestCoverage: null
      },
      efficiency: {
        assetTurnover: null,
        inventoryTurnover: null
      },
      unavailable: {
        'profitability.grossProfitMargin': [UNAVAILABLE.cogs],
        'liquidity.currentRatio': [UNAVAILABLE.balanceSheet],
        'liquidity.quickRatio': [UNAVAILABLE.balanceSheet],
        'solvency.debtToEquity': [UNAVAILABLE.balanceSheet],
        'solvency.interestCoverage': [UNAVAILABLE.balanceSheet, UNAVAILABLE.interest],
        'efficiency.assetTurnover': [UNAVAILABLE.balanceSheet],
        'efficiency.inventoryTurnover': [UNAVAILABLE.balanceSheet, UNAVAILABLE.cogs]
      },
      lastUpdated: latestReport.reportDate || latestReport.updatedAt,
      reportPeriod: latestReport.reportingPeriod
    };

    res.status(200).json({
      success: true,
      data: metrics
    });
    
  } catch (error) {
    console.error('Error getting financial dashboard:', error);
    res.status(500).json({
      success: false,
      message: 'Server error while retrieving financial dashboard',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

module.exports = {
  calculateProfitabilityMetrics,
  calculateLiquidityMetrics,
  calculateSolvencyMetrics,
  calculateEfficiencyMetrics,
  calculateGrowthMetrics,
  calculateValuationMetrics,
  calculateComprehensiveMetrics,
  getFinancialDashboard
};
