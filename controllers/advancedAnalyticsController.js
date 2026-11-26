/**
 * Advanced Analytics Controller
 *
 * [Feature] Issue #31: Implement advanced analytics with ZeroDB
 * REST API endpoints for advanced analytics features
 */

const advancedAnalyticsService = require('../services/advancedAnalyticsService');


const { assertCompanyOwnership } = require('../middleware/companyScope');

const PLATFORM_ROLES = new Set(['superadmin', 'super_admin']);
const isPlatformCaller = (req) =>
  PLATFORM_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Confirm the caller may act for a company named in the request (#1019).
 *
 * IMPORTANT CONTEXT, so this is not mistaken for the only protection: these
 * routes already sit behind a global `app.use('/api/v1', verifyCompanyAccess())`
 * (app.js:719) which reads `req.params.companyId` and 403s on mismatch. For
 * the thirteen handlers taking a singular `companyId`, that gate is what
 * actually blocks cross-tenant access today, and this check is defence in
 * depth — the global protection is one `app.use` or skip-list entry away from
 * vanishing, with nothing in the controller to catch it.
 *
 * batchGetMetrics is the exception and the real bug: it takes `companyIds`
 * (PLURAL), and extractRequestCompanyId (middleware/companyAuth.js:16) reads
 * only the singular key. So the global gate resolves null, takes its
 * "no company in request" branch, and allows the call — a genuine live
 * cross-tenant read reachable by `manager`. Same field-name asymmetry as
 * #1001: a shared resolver is only as good as the key names it knows.
 *
 * `admin` is deliberately NOT treated as platform-wide here. #1007/#1008
 * decided admin is company-scoped (rbacMiddleware reserves
 * platform:manage_tenants to super_admin alone).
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
 * Get cap table summary
 * GET /api/v1/analytics/cap-table/:companyId
 */
const getCapTableSummary = async (req, res) => {
  try {
    const { companyId } = req.params;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const useCache = req.query.useCache === 'true';
    const result = await advancedAnalyticsService.getCapTableSummary(companyId, { useCache });

    res.status(200).json(result);
  } catch (error) {
    console.error('Cap table summary error:', error);
    res.status(500).json({
      error: 'Failed to get cap table summary',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get dilution analysis
 * POST /api/v1/analytics/dilution
 */
const getDilutionAnalysis = async (req, res) => {
  try {
    const { companyId, newInvestment } = req.body;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    if (!newInvestment) {
      return res.status(400).json({ error: 'Investment data is required' });
    }

    const result = await advancedAnalyticsService.getDilutionAnalysis(companyId, newInvestment);

    res.status(200).json(result);
  } catch (error) {
    console.error('Dilution analysis error:', error);
    res.status(500).json({
      error: 'Failed to calculate dilution analysis',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get investment trends
 * GET /api/v1/analytics/investment-trends/:companyId
 */
const getInvestmentTrends = async (req, res) => {
  try {
    const { companyId } = req.params;

    const { startDate, endDate } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    // Default to last 12 months if not specified
    const timeRange = {
      start: startDate ? new Date(startDate) : new Date(Date.now() - 365 * 24 * 60 * 60 * 1000),
      end: endDate ? new Date(endDate) : new Date()
    };

    const result = await advancedAnalyticsService.getInvestmentTrends(companyId, timeRange);

    res.status(200).json(result);
  } catch (error) {
    console.error('Investment trends error:', error);
    res.status(500).json({
      error: 'Failed to get investment trends',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get stakeholder insights
 * GET /api/v1/analytics/stakeholder-insights/:companyId
 */
const getStakeholderInsights = async (req, res) => {
  try {
    const { companyId } = req.params;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await advancedAnalyticsService.getStakeholderInsights(companyId);

    res.status(200).json(result);
  } catch (error) {
    console.error('Stakeholder insights error:', error);
    res.status(500).json({
      error: 'Failed to get stakeholder insights',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get document analytics
 * GET /api/v1/analytics/documents/:companyId
 */
const getDocumentAnalytics = async (req, res) => {
  try {
    const { companyId } = req.params;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await advancedAnalyticsService.getDocumentAnalytics(companyId);

    res.status(200).json(result);
  } catch (error) {
    console.error('Document analytics error:', error);
    res.status(500).json({
      error: 'Failed to get document analytics',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get predictive insights
 * POST /api/v1/analytics/predictive-insights
 */
const getPredictiveInsights = async (req, res) => {
  try {
    const { companyId } = req.body;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await advancedAnalyticsService.getPredictiveInsights(companyId);

    res.status(200).json(result);
  } catch (error) {
    console.error('Predictive insights error:', error);
    res.status(500).json({
      error: 'Failed to get predictive insights',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Predict investment outcome
 * POST /api/v1/analytics/predict-investment
 */
const predictInvestmentOutcome = async (req, res) => {
  try {
    const { companyId, investmentScenario } = req.body;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    if (!investmentScenario) {
      return res.status(400).json({ error: 'Investment scenario is required' });
    }

    const result = await advancedAnalyticsService.predictInvestmentOutcome(companyId, investmentScenario);

    res.status(200).json(result);
  } catch (error) {
    console.error('Investment prediction error:', error);
    res.status(500).json({
      error: 'Failed to predict investment outcome',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get time-series analysis
 * GET /api/v1/analytics/time-series/:companyId
 */
const getTimeSeriesAnalysis = async (req, res) => {
  try {
    const { companyId } = req.params;

    const { metric } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await advancedAnalyticsService.getTimeSeriesAnalysis(
      companyId,
      metric || 'revenue'
    );

    res.status(200).json(result);
  } catch (error) {
    console.error('Time-series analysis error:', error);
    res.status(500).json({
      error: 'Failed to get time-series analysis',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get stakeholder cohorts
 * GET /api/v1/analytics/stakeholder-cohorts/:companyId
 */
const getStakeholderCohorts = async (req, res) => {
  try {
    const { companyId } = req.params;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await advancedAnalyticsService.getStakeholderCohorts(companyId);

    res.status(200).json(result);
  } catch (error) {
    console.error('Stakeholder cohorts error:', error);
    res.status(500).json({
      error: 'Failed to get stakeholder cohorts',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Generate custom report
 * POST /api/v1/analytics/custom-report
 */
const generateCustomReport = async (req, res) => {
  try {
    const { companyId, reportConfig } = req.body;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    if (!reportConfig) {
      return res.status(400).json({ error: 'Report configuration is required' });
    }

    const result = await advancedAnalyticsService.generateCustomReport(companyId, reportConfig);

    res.status(200).json(result);
  } catch (error) {
    console.error('Custom report generation error:', error);
    res.status(500).json({
      error: 'Failed to generate custom report',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Forecast revenue
 * GET /api/v1/analytics/forecast/:companyId
 */
const forecastRevenue = async (req, res) => {
  try {
    const { companyId } = req.params;

    const { periods } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await advancedAnalyticsService.forecastRevenue(
      companyId,
      parseInt(periods) || 4
    );

    res.status(200).json(result);
  } catch (error) {
    console.error('Revenue forecast error:', error);
    res.status(500).json({
      error: 'Failed to forecast revenue',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Find similar companies
 * GET /api/v1/analytics/similar-companies/:companyId
 */
const findSimilarCompanies = async (req, res) => {
  try {
    const { companyId } = req.params;

    const { limit } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await advancedAnalyticsService.findSimilarPerformingCompanies(
      companyId,
      parseInt(limit) || 5
    );

    res.status(200).json(result);
  } catch (error) {
    console.error('Similar companies error:', error);
    res.status(500).json({
      error: 'Failed to find similar companies',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Store analytics snapshot
 * POST /api/v1/analytics/store-snapshot
 */
const storeAnalyticsSnapshot = async (req, res) => {
  try {
    const { companyId, analyticsData } = req.body;


    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER required-param validation, so a malformed
    // request still answers 400 rather than 403.
    if (!assertCompanyParam(req, res, companyId)) return;

    if (!analyticsData) {
      return res.status(400).json({ error: 'Analytics data is required' });
    }

    const result = await advancedAnalyticsService.storeAnalyticsSnapshot(companyId, analyticsData);

    res.status(201).json(result);
  } catch (error) {
    console.error('Store snapshot error:', error);
    res.status(500).json({
      error: 'Failed to store analytics snapshot',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Batch get metrics
 * POST /api/v1/analytics/batch-metrics
 */
const batchGetMetrics = async (req, res) => {
  try {
    const { companyIds, metric } = req.body;

    if (!companyIds || companyIds.length === 0) {
      return res.status(400).json({ error: 'Company IDs are required' });
    }

    if (!metric) {
      return res.status(400).json({ error: 'Metric is required' });
    }

    // Issue #1019: THIS is the genuinely exploitable handler. `companyIds` is
    // plural, and the global verifyCompanyAccess gate reads only the singular
    // `companyId` — so it resolves null, takes its "no company in request"
    // branch, and allows any list of companies through. Every id must belong
    // to the caller.
    if (!isPlatformCaller(req)) {
      const callerCompanyId = req.user?.companyId;
      if (!callerCompanyId) {
        return res.status(403).json({ error: 'Access denied: no company scope' });
      }
      const foreign = companyIds.filter((id) => id !== callerCompanyId);
      if (foreign.length > 0) {
        return res.status(403).json({
          error: 'Access denied: one or more companies belong to another tenant'
        });
      }
    }

    const result = await advancedAnalyticsService.batchGetMetrics(companyIds, metric);

    res.status(200).json(result);
  } catch (error) {
    console.error('Batch metrics error:', error);
    res.status(500).json({
      error: 'Failed to get batch metrics',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

module.exports = {
  getCapTableSummary,
  getDilutionAnalysis,
  getInvestmentTrends,
  getStakeholderInsights,
  getDocumentAnalytics,
  getPredictiveInsights,
  predictInvestmentOutcome,
  getTimeSeriesAnalysis,
  getStakeholderCohorts,
  generateCustomReport,
  forecastRevenue,
  findSimilarCompanies,
  storeAnalyticsSnapshot,
  batchGetMetrics
};
