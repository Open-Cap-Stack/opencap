/**
 * Fundraising Analytics Controller
 *
 * Issue #196: Implement Fundraising Analytics Service
 * REST API endpoints for fundraising analytics features
 */

const fundraisingAnalyticsService = require('../services/fundraisingAnalyticsService');

const PLATFORM_ROLES = new Set(['superadmin', 'super_admin']);

/**
 * Confirm the caller may act for the company named in the path (#1016).
 *
 * Context so this is not mistaken for the only protection: these routes sit
 * behind a global `app.use('/api/v1', verifyCompanyAccess())` (app.js:719)
 * which reads `req.params.companyId` and 403s on mismatch, and `/fundraising`
 * is not on its skip-list — so cross-tenant access was already blocked. The
 * issue's "missing authentication entirely" reading does not hold; an
 * unauthenticated probe of all seven endpoints returns 401 from that gate.
 *
 * This check is defence in depth, for two reasons that are not theoretical:
 * the global protection is one `app.use` or skip-list entry away from
 * vanishing with nothing here to catch it, and this router is mounted at TWO
 * prefixes (`/api/v1/fundraising` and `/api/v1/fundraising-analytics` via
 * app.js:992), so any future mount or skip-list change has to be reasoned
 * about twice.
 *
 * `admin` is deliberately NOT platform-wide here, per #1007/#1008.
 *
 * @returns {boolean} true if allowed; false once a 403 was sent
 */
const assertCompanyParam = (req, res, companyId) => {
  if (PLATFORM_ROLES.has(String(req.user?.role || '').toLowerCase())) return true;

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
 * Get aggregated fundraising overview
 * GET /api/v1/fundraising/analytics/:companyId
 */
const getOverview = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER the required-param validation, so a malformed
    // request still answers 400 rather than 403 — the scope check is about
    // which company may be asked about, not whether the request is
    // well-formed. Same ordering lesson as #1034's SPV create path.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await fundraisingAnalyticsService.getOverview(companyId);
    res.status(200).json(result);
  } catch (error) {
    console.error('Fundraising overview error:', error);
    res.status(500).json({
      error: 'Failed to get fundraising overview',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get key fundraising metrics
 * GET /api/v1/fundraising/metrics/:companyId
 */
const getMetrics = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER the required-param validation, so a malformed
    // request still answers 400 rather than 403 — the scope check is about
    // which company may be asked about, not whether the request is
    // well-formed. Same ordering lesson as #1034's SPV create path.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {};
    if (req.query.period) {
      options.period = req.query.period;
    }

    const result = await fundraisingAnalyticsService.getKeyMetrics(companyId, options);
    res.status(200).json(result);
  } catch (error) {
    console.error('Fundraising metrics error:', error);
    res.status(500).json({
      error: 'Failed to get fundraising metrics',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get fundraising timeline
 * GET /api/v1/fundraising/timeline/:companyId
 */
const getTimeline = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER the required-param validation, so a malformed
    // request still answers 400 rather than 403 — the scope check is about
    // which company may be asked about, not whether the request is
    // well-formed. Same ordering lesson as #1034's SPV create path.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await fundraisingAnalyticsService.getTimeline(companyId);
    res.status(200).json(result);
  } catch (error) {
    console.error('Fundraising timeline error:', error);
    res.status(500).json({
      error: 'Failed to get fundraising timeline',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get investor breakdown and distribution
 * GET /api/v1/fundraising/investor-breakdown/:companyId
 */
const getInvestorBreakdown = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER the required-param validation, so a malformed
    // request still answers 400 rather than 403 — the scope check is about
    // which company may be asked about, not whether the request is
    // well-formed. Same ordering lesson as #1034's SPV create path.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await fundraisingAnalyticsService.getInvestorBreakdown(companyId);
    res.status(200).json(result);
  } catch (error) {
    console.error('Investor breakdown error:', error);
    res.status(500).json({
      error: 'Failed to get investor breakdown',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get dilution history over time
 * GET /api/v1/fundraising/dilution-history/:companyId
 */
const getDilutionHistory = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER the required-param validation, so a malformed
    // request still answers 400 rather than 403 — the scope check is about
    // which company may be asked about, not whether the request is
    // well-formed. Same ordering lesson as #1034's SPV create path.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await fundraisingAnalyticsService.getDilutionHistory(companyId);
    res.status(200).json(result);
  } catch (error) {
    console.error('Dilution history error:', error);
    res.status(500).json({
      error: 'Failed to get dilution history',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get industry benchmarks and comparison
 * GET /api/v1/fundraising/benchmarks/:companyId
 */
const getBenchmarks = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER the required-param validation, so a malformed
    // request still answers 400 rather than 403 — the scope check is about
    // which company may be asked about, not whether the request is
    // well-formed. Same ordering lesson as #1034's SPV create path.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {};
    if (req.query.industry) {
      options.industry = req.query.industry;
    }

    const result = await fundraisingAnalyticsService.getBenchmarks(companyId, options);
    res.status(200).json(result);
  } catch (error) {
    console.error('Benchmarks error:', error);
    res.status(500).json({
      error: 'Failed to get benchmarks',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get fundraising projections and recommendations
 * GET /api/v1/fundraising/projections/:companyId
 */
const getProjections = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Ownership check AFTER the required-param validation, so a malformed
    // request still answers 400 rather than 403 — the scope check is about
    // which company may be asked about, not whether the request is
    // well-formed. Same ordering lesson as #1034's SPV create path.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {};
    if (req.query.scenario) {
      options.scenario = req.query.scenario;
    }

    const result = await fundraisingAnalyticsService.getProjections(companyId, options);
    res.status(200).json(result);
  } catch (error) {
    console.error('Projections error:', error);
    res.status(500).json({
      error: 'Failed to get projections',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

module.exports = {
  getOverview,
  getMetrics,
  getTimeline,
  getInvestorBreakdown,
  getDilutionHistory,
  getBenchmarks,
  getProjections
};
