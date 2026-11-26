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
const { resolveTargetCompanyId } = require('../../middleware/companyScope');

// Apply authentication to all routes
router.use(authenticate);

/**
 * @route   GET /api/v1/fundraising-analytics
 * @desc    Get aggregated fundraising overview using companyId from auth token
 * @access  Private
 * Note: Alias for frontend that calls GET /fundraising-analytics without companyId param
 */
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), (req, res, next) => {
  // Issue #1203: this line matches the `req.user?.companyId || req.query.companyId`
  // grep #1203 sweeps, and it is a TRUE NEGATIVE — it was never exploitable.
  // Recorded explicitly, because #996 documents two sites of this same shape
  // that were already safe, one of them carrying a stale comment claiming the
  // dangerous behaviour. The pattern produces false positives in both
  // directions, so "matched the grep" is not by itself evidence of a bug.
  //
  // Reproduced before touching it: a `{ userId, role: 'manager' }` token with
  // no companyId plus `?companyId=spacetime-industries` returned
  //
  //     403 { error: 'Access denied: no company scope' }
  //
  // because the fallback only sets req.params.companyId, and getOverview then
  // runs assertCompanyParam (controllers/fundraisingAnalyticsController.js),
  // which compares that param against req.user.companyId and refuses when the
  // caller has none. So the `||` arm fed a value straight into a check that
  // rejects it — it could never reach a query. The global
  // `verifyCompanyAccess()` on /api/v1 reads the same param and is a second,
  // earlier refusal.
  //
  // Normalised anyway, so the expression stops appearing in this grep at all.
  // The next person sweeping it should not have to re-derive that this one is
  // safe; that rediscovery cost is a large part of what makes a recurring grep
  // expensive. Behaviour is unchanged for every caller — a platform role may
  // still name a company, everyone else is pinned to their JWT, no-scope still
  // 403s, just from here rather than one frame deeper. The status code for
  // no-scope changes from 400 to 403, which is the more accurate of the two:
  // the request was well-formed and unauthorised, not malformed.
  const companyId = resolveTargetCompanyId(req);
  if (!companyId) {
    return res.status(403).json({ error: 'Access denied: no company scope' });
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
