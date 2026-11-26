/**
 * Fundraising Analytics Controller
 *
 * Issue #196: Implement Fundraising Analytics Service
 * REST API endpoints for fundraising analytics features
 */

const fundraisingAnalyticsService = require('../services/fundraisingAnalyticsService');
// Issue #1148: the shared path-param ownership check.
const { assertCompanyParam } = require('../middleware/companyScope');

// Issue #1148: the local `PLATFORM_ROLES = new Set(['superadmin','super_admin'])`
// that stood here is gone with the local assertCompanyParam that was its only
// reader. #1519 removed the caller but left the declaration standing; a DEAD
// tenancy role set is a trap, because the next person needing a platform check
// in this file finds a local one already here and uses it instead of the shared
// one. Use isPlatformRole from middleware/companyScope.

// Issue #1148: the local assertCompanyParam that stood here is now imported
// from middleware/companyScope. It was one of NINE byte-equivalent copies
// across 53 call sites, so a correction to the role set or the
// case-normalisation had to be made nine times by hand — the drift shape
// #1007/#1008 eliminated for ADMIN_ROLES, recurring one layer up.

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
