/**
 * Financial Analytics Controller
 *
 * [Feature] Issue #44: Implement Enhanced Financial Services
 * REST API endpoints for financial analytics features
 */

const financialAnalyticsService = require('../services/financialAnalyticsService');


const PLATFORM_ROLES = new Set(['superadmin', 'super_admin']);
const isPlatformCaller = (req) =>
  PLATFORM_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Confirm the caller may act for the company named in the request.
 *
 * Context, so this is not mistaken for the only protection: these routes sit
 * behind a global `app.use('/api/v1', verifyCompanyAccess())` (app.js:719)
 * which reads req.params/body/query `companyId` and 403s on mismatch. For the
 * handlers taking a singular `companyId`, that gate is what blocks cross-tenant
 * access today and this is defence in depth — the global protection is one
 * `app.use` or skip-list entry away from vanishing, with nothing here to catch
 * it, and `extractRequestCompanyId` reads only that one key name.
 *
 * `admin` is deliberately NOT platform-wide, per #1007/#1008: rbacMiddleware
 * reserves platform:manage_tenants to super_admin alone.
 *
 * @returns {boolean} true if allowed; false once a 403 was sent
 */
const assertCompanyParam = (req, res, companyId) => {
  if (isPlatformCaller(req)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }
  if (companyId !== callerCompanyId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another company' });
    return false;
  }
  return true;
};
/**
 * Analyze financial trends
 * POST /api/v1/financial-analytics/trends
 */
const analyzeTrends = async (req, res) => {
  try {
    const { companyId, metric, startDate, endDate } = req.body;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {
      metric: metric || 'revenue',
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined
    };

    const result = await financialAnalyticsService.analyzeTrends(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Trend analysis error:', error);
    res.status(500).json({
      error: 'Failed to analyze trends',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get financial trends for a company
 * GET /api/v1/financial-analytics/trends/:companyId
 */
const getTrends = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { metric, startDate, endDate } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {
      metric: metric || 'revenue',
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined
    };

    const result = await financialAnalyticsService.analyzeTrends(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Get trends error:', error);
    res.status(500).json({
      error: 'Failed to get trends',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Calculate financial ratios
 * GET /api/v1/financial-analytics/ratios/:companyId
 */
const calculateRatios = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { category } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = { category };

    const result = await financialAnalyticsService.calculateRatios(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Calculate ratios error:', error);

    if (error.message === 'Financial data not found') {
      return res.status(404).json({ error: error.message });
    }

    res.status(500).json({
      error: 'Failed to calculate ratios',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Benchmark performance
 * POST /api/v1/financial-analytics/benchmark
 */
const benchmarkPerformance = async (req, res) => {
  try {
    const { companyId, industry, compareAgainst, goals, period } = req.body;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {
      industry,
      compareAgainst: compareAgainst || 'industry',
      goals,
      period
    };

    const result = await financialAnalyticsService.benchmarkPerformance(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Benchmark performance error:', error);

    if (error.message === 'Company financial data not found') {
      return res.status(404).json({ error: error.message });
    }

    res.status(500).json({
      error: 'Failed to benchmark performance',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get performance benchmark for a company
 * GET /api/v1/financial-analytics/benchmark/:companyId
 */
const getBenchmark = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { industry } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = { industry };

    const result = await financialAnalyticsService.benchmarkPerformance(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Get benchmark error:', error);

    if (error.message === 'Company financial data not found') {
      return res.status(404).json({ error: error.message });
    }

    res.status(500).json({
      error: 'Failed to get benchmark',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get comprehensive financial summary
 * GET /api/v1/financial-analytics/summary/:companyId
 */
const getFinancialSummary = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await financialAnalyticsService.getFinancialSummary(companyId);

    res.status(200).json(result);
  } catch (error) {
    console.error('Financial summary error:', error);
    res.status(500).json({
      error: 'Failed to get financial summary',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

module.exports = {
  analyzeTrends,
  getTrends,
  calculateRatios,
  benchmarkPerformance,
  getBenchmark,
  getFinancialSummary
};
