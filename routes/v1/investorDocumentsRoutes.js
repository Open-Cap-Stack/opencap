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
const {
  getMyInvestorDocuments,
  downloadMyInvestorDocument
} = require('../../controllers/investorDocumentsController');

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

/**
 * @route GET /api/v1/investors/me/documents/:docId/download
 * @desc The bytes behind a row the listing above returned.
 * @access Private (same roles as the listing; entitlement re-derived per request)
 *
 * ISSUE #1725 — WHY THIS ROUTE EXISTS. The listing handed every document a
 * `downloadUrl` pointing at `/api/v1/documents/:id/download`, whose hasRole
 * gate excludes `investor`. So the feature's own audience got a 403 from the
 * only action the page offered. This is the missing sibling, and it mirrors
 * the SPV side, which already had the pair:
 * `GET /spv/:id/documents/:docId/download` sits beside its list behind
 * `requireLPMembership` (routes/v1/spvRoutes.js:322).
 *
 * The alternative — add `investor` to `/documents/:id/download` — was the
 * wrong fix and is worth recording as such. That handler scopes through
 * `resolveTargetCompanyId`, so it would not honour the stakeholder entitlement
 * this controller computes, and an investor may have no companyId at all
 * (#851). It is the same mistake #896's original suggestion made for the list
 * route, one route over.
 *
 * Deliberately NOT given a narrower role list than the listing: a row a caller
 * may see in the list is a row they may open, and two different allowlists for
 * one entitlement is how they drift apart. The real control is in the handler,
 * which re-derives the caller's stakeholder companies rather than trusting
 * that the id came from a narrowed list.
 */
router.get(
  '/documents/:docId/download',
  hasRole(INVESTOR_SELF_SERVICE_ROLES),
  downloadMyInvestorDocument
);

module.exports = router;
