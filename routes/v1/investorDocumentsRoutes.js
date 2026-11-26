'use strict';

/**
 * Investor Documents Self-Service Routes
 * Issue #1393 (follow-up to #896 / PR #1367)
 *
 * Mounted at /api/v1/investors/me by app.js, so the route below is
 * GET /api/v1/investors/me/documents.
 *
 * A /me-SHAPED ROUTE, DELIBERATELY. The alternative,
 * `/investors/:id/documents`, would need an ownership check on the path param,
 * and that check is the thing that keeps being forgotten — it is the shape
 * behind #911, #919, #1103, #1139 and a dozen others tonight. A /me route
 * cannot be pointed at another subject by construction: there is no id to
 * check, and the controller resolves the caller's entitlement from their own
 * JWT identity only.
 *
 * `investor` is the primary audience. The staff roles are included so a
 * founder or admin can preview what their investors see without needing an
 * investor account, matching employeeSelfServiceRoutes' own reasoning — and it
 * is safe here because the controller derives its company set from the
 * CALLER's own stakeholder rows, so a staff caller sees only companies they
 * personally hold a stake in, not every company they administer.
 */

const express = require('express');
const router = express.Router();

const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const { getMyInvestorDocuments } = require('../../controllers/investorDocumentsController');

const INVESTOR_SELF_SERVICE_ROLES = [
  'investor',
  'super_admin',
  'admin',
  'founder',
  'manager'
];

router.use(authenticateToken);

/**
 * @route GET /api/v1/investors/me/documents
 * @desc Documents the caller may read as an investor STAKEHOLDER, across every
 *       company in which they hold a stake. Narrowed to
 *       INVESTOR_READABLE_CATEGORIES. Distinct from GET /spv/:id/documents,
 *       which serves SPV LP positions.
 * @access Private (investor primarily; staff may preview their own)
 */
router.get('/documents', hasRole(INVESTOR_SELF_SERVICE_ROLES), getMyInvestorDocuments);

module.exports = router;
