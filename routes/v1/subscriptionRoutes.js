/**
 * Subscription Routes
 * Issue #115: Implement Subscription System
 *
 * API routes for subscription and plan management
 */
const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const subscriptionController = require('../../controllers/subscriptionController');

// Apply authentication middleware to all routes
router.use(authenticateToken);

// Subscription CRUD operations
router.post('/subscriptions', hasRole(['super_admin', 'admin']), subscriptionController.createSubscription);
router.get('/subscriptions', hasRole(['super_admin', 'admin']), subscriptionController.getSubscriptions);
router.get('/subscriptions/status', hasRole(['super_admin', 'admin']), subscriptionController.getSubscriptionStatus);
router.get('/subscriptions/feature-access', hasRole(['super_admin', 'admin']), subscriptionController.checkFeatureAccess);
router.get('/subscriptions/usage-limit', hasRole(['super_admin', 'admin']), subscriptionController.checkUsageLimit);
router.get('/subscriptions/:id', hasRole(['super_admin', 'admin']), subscriptionController.getSubscription);
router.put('/subscriptions/:id', hasRole(['super_admin', 'admin']), subscriptionController.updateSubscription);

// Subscription lifecycle operations
router.post('/subscriptions/:id/cancel', hasRole(['super_admin', 'admin']), subscriptionController.cancelSubscription);
router.post('/subscriptions/:id/pause', hasRole(['super_admin', 'admin']), subscriptionController.pauseSubscription);
router.post('/subscriptions/:id/resume', hasRole(['super_admin', 'admin']), subscriptionController.resumeSubscription);
router.post('/subscriptions/:id/reactivate', hasRole(['super_admin', 'admin']), subscriptionController.reactivateSubscription);
router.post('/subscriptions/:id/renew', hasRole(['super_admin', 'admin']), subscriptionController.processRenewal);

// Plan management operations
//
// Issue #921: PLANS ARE PLATFORM-WIDE PRICING OBJECTS, NOT TENANT DATA. The
// `subscription_plans` table has no companyId field at all (models/
// SubscriptionPlan.js), and every tenant's subscription references the same
// rows by planId. So no company-ownership check is possible here, and none is
// the answer — the answer is the ROLE TIER, which was wrong: writes were gated
// at `admin`, and since #1007/#1008 `admin` is a per-company role.
//
// That meant any one company's admin could rewrite the price of the plan every
// other tenant is billed on, deactivate it, or DELETE it outright. Same class
// as #1118/#1181/#1191 (a platform-wide destructive action behind
// company-scoped `admin`), and the reason this is a role change rather than a
// scoping change is worth stating: adding a companyId comparison to these
// handlers would be meaningless, so a reviewer looking for the usual fix finds
// nothing to add and moves on — #1094's shape.
//
// READS stay at `admin`: a tenant admin legitimately needs the plan catalogue
// to choose or display a plan, and the public catalogue is already served
// unauthenticated at GET /api/v1/billing/plans (app.js:405), so restricting
// reads here would protect nothing while breaking a real need.
router.get('/plans', hasRole(['super_admin', 'admin']), subscriptionController.getPlans);
router.post('/plans', hasRole(['super_admin']), subscriptionController.createPlan);
router.get('/plans/:id', hasRole(['super_admin', 'admin']), subscriptionController.getPlan);
router.put('/plans/:id', hasRole(['super_admin']), subscriptionController.updatePlan);
router.delete('/plans/:id', hasRole(['super_admin']), subscriptionController.deletePlan);

module.exports = router;
