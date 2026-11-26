'use strict';

/**
 * Mercury Banking Integration Routes
 * Issues #671-#675: Mercury API routes
 * Issues #674, #679: SAFE funding verification + Mercury snapshots
 *
 * Base path: /api/v1/integrations/mercury
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const mercuryImportController = require('../../controllers/mercuryImportController');
const mercuryController = require('../../controllers/mercuryController');
const mercuryPaymentController = require('../../controllers/mercuryPaymentController');

// STOPGAP for #853: 'founder' removed.
//
// Every route below touches real banking data — balances, ACH recipients with
// unmasked account and routing numbers, and payment initiation. 'founder' is
// also the default role assigned to a brand-new self-registered account
// (#851), which arrives with companyId: null. Combined with
// mercuryService._getToken returning the global MERCURY_API_KEY for any
// caller, that let an anonymous signup read a real production bank connection.
//
// Narrowing the allow-list blocks the documented exploit path immediately
// without disabling the integration for legitimate admin-tier users. The root
// cause in _getToken is fixed separately.
const ALLOWED_ROLES = ['super_admin', 'admin'];

// All Mercury routes require authentication
router.use(authenticateToken);

/**
 * Require a real company scope on every Mercury route, on top of the role
 * check below.
 *
 * Defense in depth for #853. The role allow-list and the owner-bound shared
 * key in mercuryService._getToken each block the documented exploit on their
 * own; this guard means a token with no company can never reach the Mercury
 * service at all, whatever role it claims. Applied at the router level
 * deliberately — it covers all 14 routes including the payment-initiating
 * ones, and cannot be forgotten on a route added later.
 */
router.use((req, res, next) => {
    // Preserve 401-vs-403 semantics: an unauthenticated caller is not
    // authenticated, not merely unscoped.
    if (!req.user) {
        return res.status(401).json({ message: 'Authentication required' });
    }
    if (!req.user.companyId) {
        return res.status(403).json({
            error: 'Company association required to access banking data',
        });
    }
    return next();
});

// GET  /status          — Mercury connection status (#671)
router.get('/status', hasRole(ALLOWED_ROLES), mercuryController.getStatus);

// GET  /accounts        — List connected Mercury bank accounts (#671)
router.get('/accounts', hasRole(ALLOWED_ROLES), mercuryController.getAccounts);

// GET  /balance         — Aggregated balance, burn rate, runway (#672)
router.get('/balance', hasRole(ALLOWED_ROLES), mercuryController.getBalance);

// GET  /activity         — Transaction activity feed (#677)
router.get('/activity', hasRole(ALLOWED_ROLES), mercuryController.getActivityFeed);

// GET  /financial-summary — Financial metrics for investor updates (#676)
router.get('/financial-summary', hasRole(ALLOWED_ROLES), mercuryController.getFinancialSummary);

// POST /verify-funding  — Verify SAFE funding via Mercury wire (#674)
router.post('/verify-funding', hasRole(ALLOWED_ROLES), mercuryController.verifyFunding);

// POST /snapshots       — Create a Mercury balance snapshot (#679)
router.post('/snapshots', hasRole(ALLOWED_ROLES), mercuryController.createSnapshot);

// POST /import-statements — Import bank statements from Mercury (#675)
router.post(
    '/import-statements',
    hasRole(ALLOWED_ROLES),
    mercuryImportController.importStatements
);

// POST /recipients       — Add a payment recipient
router.post('/recipients', hasRole(ALLOWED_ROLES), mercuryPaymentController.addRecipient);

// GET  /recipients       — List payment recipients
router.get('/recipients', hasRole(ALLOWED_ROLES), mercuryPaymentController.getRecipients);

// POST /payments         — Send a wire/ACH payment
router.post('/payments', hasRole(ALLOWED_ROLES), mercuryPaymentController.sendPayment);

// POST /transfers        — Create an internal transfer
router.post('/transfers', hasRole(ALLOWED_ROLES), mercuryPaymentController.createTransfer);

// GET  /transactions/:id — Get a single transaction by ID
router.get('/transactions/:id', hasRole(ALLOWED_ROLES), mercuryPaymentController.getTransaction);

module.exports = router;
