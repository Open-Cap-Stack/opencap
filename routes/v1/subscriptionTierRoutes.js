/**
 * Subscription Tier Routes
 * Issue #114: Define Subscription Tiers for OpenCap Stack
 *
 * API endpoints for subscription tier management
 */

const express = require('express');
const router = express.Router();
const subscriptionTierController = require('../../controllers/subscriptionTierController');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const { isPlatformRole } = require('../../middleware/companyScope');

// Public routes
router.get('/', subscriptionTierController.getAllTiers);
router.get('/compare/:tier1/:tier2', subscriptionTierController.compareTiers);
router.get('/:name/features', subscriptionTierController.getTierFeatures);
router.get('/:name', subscriptionTierController.getTierByName);

// Authenticated routes
router.get('/company/:companyId/feature/:featureName', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']), subscriptionTierController.checkFeatureAccess);
router.get('/company/:companyId/limit/:limitName', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']), subscriptionTierController.checkUsageLimit);
router.get('/company/:companyId/upgrades', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']), subscriptionTierController.getUpgradeOptions);
router.get('/company/:companyId/limits', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']), subscriptionTierController.getCompanyLimits);

/**
 * Platform-only routes.
 *
 * Issue #1229: this gate used to be `req.user.role === 'admin'`, which was
 * wrong in BOTH directions at once.
 *
 * Subscription tiers are genuinely platform-wide shared rows — tierId, name,
 * features, limits, isPublic — read by every tenant's billing and
 * feature-gating. (The controller's own checkFeatureAccess / checkUsageLimit /
 * getUpgradeOptions take a :companyId and then look up tier data that is not
 * itself company-scoped, which is what establishes that these rows are shared
 * rather than per-tenant.) So:
 *
 *   OVER-GRANTED  — per #1007/#1008 `admin` is an ordinary PER-COMPANY role,
 *                   so an admin at any single company could rewrite the
 *                   feature and limit definitions every other tenant on the
 *                   platform depends on. Same class as #1166.
 *
 *   UNDER-GRANTED — the comparison was a literal `=== 'admin'`, and a real
 *                   platform operator's role string is `'super_admin'`. The
 *                   only role that could pass was the one that should not,
 *                   and the one that should was refused 403. Exactly backwards.
 *
 * The `hasRole` gate on these three routes admits every role down to `client`,
 * so this middleware is the only thing narrowing them.
 *
 * Uses the shared `isPlatformRole` rather than a local role list: it is the
 * single definition of "may act across companies", and it normalises casing —
 * roles come from a DB user record rather than a validated enum, so a bare
 * `=== 'super_admin'` would have swapped one silent denial for another. A
 * file-local copy is the #984 drift that produced this bug.
 */
const requirePlatformRole = (req, res, next) => {
  if (req.user && isPlatformRole(req.user.role)) {
    return next();
  }
  // Message kept deliberately non-specific about which role is required, so a
  // refused caller does not learn the shape of the privilege they lack.
  return res.status(403).json({ error: 'Admin access required' });
};

router.post('/', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']), requirePlatformRole, subscriptionTierController.createTier);
router.put('/:tierId', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']), requirePlatformRole, subscriptionTierController.updateTier);
router.delete('/:tierId', authenticateToken, hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']), requirePlatformRole, subscriptionTierController.deleteTier);

module.exports = router;
