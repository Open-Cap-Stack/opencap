/**
 * Fundraising Analytics Routes
 *
 * Issue #196: Implement Fundraising Analytics Service
 * Issue #252: Fix Fundraising Model Page 401 Unauthorized Error
 * API endpoints for fundraising analytics features
 */

const express = require('express');
const router = express.Router();
const fundraisingAnalyticsController = require('../../controllers/fundraisingAnalyticsController');
const { authenticate } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');

// Apply authentication to all routes
router.use(authenticate);

/**
 * @route   GET /api/v1/fundraising-analytics
 * @desc    Get aggregated fundraising overview using companyId from auth token
 * @access  Private
 * Note: Alias for frontend that calls GET /fundraising-analytics without companyId param
 */
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), (req, res, next) => {
  // Derive companyId from authenticated user
  const companyId = req.user?.companyId || req.query.companyId;
  if (!companyId) {
    return res.status(400).json({ error: 'Company ID is required (pass as query param or via auth token)' });
  }
  req.params.companyId = companyId;
  return fundraisingAnalyticsController.getOverview(req, res, next);
});

/**
 * @route   GET /api/v1/fundraising/analytics/:companyId
 * @desc    Get aggregated fundraising overview
 * @access  Private
 */
router.get('/analytics/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), fundraisingAnalyticsController.getOverview);

/**
 * @route   GET /api/v1/fundraising/metrics/:companyId
 * @desc    Get key fundraising metrics
 * @access  Private
 */
router.get('/metrics/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), fundraisingAnalyticsController.getMetrics);

/**
 * @route   GET /api/v1/fundraising/timeline/:companyId
 * @desc    Get fundraising timeline
 * @access  Private
 */
router.get('/timeline/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), fundraisingAnalyticsController.getTimeline);

/**
 * @route   GET /api/v1/fundraising/investor-breakdown/:companyId
 * @desc    Get investor distribution analytics
 * @access  Private
 */
router.get('/investor-breakdown/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), fundraisingAnalyticsController.getInvestorBreakdown);

/**
 * @route   GET /api/v1/fundraising/dilution-history/:companyId
 * @desc    Get dilution history over time
 * @access  Private
 */
router.get('/dilution-history/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), fundraisingAnalyticsController.getDilutionHistory);

/**
 * @route   GET /api/v1/fundraising/benchmarks/:companyId
 * @desc    Get industry benchmarks and comparison
 * @access  Private
 */
router.get('/benchmarks/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), fundraisingAnalyticsController.getBenchmarks);

/**
 * @route   GET /api/v1/fundraising/projections/:companyId
 * @desc    Get fundraising projections and recommendations
 * @access  Private
 */
router.get('/projections/:companyId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), fundraisingAnalyticsController.getProjections);

module.exports = router;
