/**
 * KYC Routes
 * Feature: KYC/Accredited Investor Verification Enforcement
 *
 * API routes for investor accreditation self-certification,
 * document submission, review workflow, and audit trail.
 */
const express = require('express');
const router = express.Router();
const kycController = require('../../controllers/kycController');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');

// All KYC routes require authentication
router.use(authenticateToken);

// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const { PLATFORM_ROLES } = require('../../middleware/companyScope');
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Gate for the :investorId variants of /status and /history.
 *
 * Two different callers reach these routes and need different rules:
 *
 *   - role 'investor' may only ever read its OWN record.
 *   - company-side roles (founder/manager, and admins) legitimately review any
 *     investor's KYC **within their own company**. That remit is enforced in the
 *     controller, which is the only place the target investor's companyId is
 *     known — it takes a DB read to discover, so it cannot be checked here.
 *
 * Issue #878: this used to `return next()` for every role that was not the
 * literal string 'investor', with no company check anywhere downstream. A
 * founder at company A could read a company B investor's complete KYC file —
 * document types, self-certification basis, reviewer identity, review notes,
 * rejection reasons — by substituting the investorId in the URL. Reproduced
 * live against production before fixing.
 *
 * What this guard still does is refuse a company-side caller that has NO
 * company at all. Such a token cannot have a remit to review anyone, so it is
 * rejected here rather than being handed to a controller that would then have
 * no companyId to filter by. This matches the pattern used for the other
 * cross-tenant read fixes this session (#845/#846/#847/#848).
 */
const requireOwnInvestorId = (req, res, next) => {
  const role = req.user?.role;

  if (role === 'investor') {
    const ownInvestorId = req.user?.userId || req.user?.id;
    if (req.params.investorId !== ownInvestorId) {
      return res.status(403).json({ success: false, error: 'Access denied: you may only access your own KYC records' });
    }
    return next();
  }

  // Admins have platform-wide review access and are deliberately exempt from
  // the company-scope requirement, consistent with middleware/companyScope.js.
  if (ADMIN_ROLES.has((role || '').toLowerCase())) {
    return next();
  }

  // Any other company-side role must actually belong to a company.
  if (!req.user?.companyId) {
    return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
  }

  return next();
};

/**
 * Issue #1609: resolve the paramless self-lookup routes (`/status`, `/history`)
 * to the caller, and REFUSE a client-supplied `investorId` instead of silently
 * discarding it.
 *
 * THE BUG. These two routes used an inline shim that overwrote
 * `req.params.investorId` from the token:
 *
 *   (req, res, next) => { req.params.investorId = req.user?.userId || req.user?.id; next(); }
 *
 * So `GET /kyc/status?investorId=<someone else>` answered **200 with the
 * CALLER's own record**. No data leaked — #793's `requireOwnInvestorId` governs
 * the `/:investorId` routes and that was verified live against two real
 * accounts — but the caller could not distinguish "your parameter was ignored"
 * from "your parameter was honoured". That is precisely the response a
 * genuinely broken scoping would produce, so a real regression here would be
 * indistinguishable from correct behaviour in a log. A boundary that cannot be
 * observed is a boundary whose failure nobody notices.
 *
 * `requireOwnInvestorId` above already answers 403 for exactly this attempt on
 * the `/:investorId` form, so these two routes were the outliers rather than
 * the house style — the #1560/#1581 shape, where one handler is right and its
 * siblings are not.
 *
 * This changes NO authorization outcome: nothing permitted becomes forbidden
 * and nothing forbidden becomes permitted. A silently-ignored input becomes an
 * explicit refusal. Naming your OWN id is still accepted, since it agrees with
 * what the route does anyway and must not become a new failure for an honest
 * client. Every role is treated alike, admins included: this route means "me",
 * and a reviewer wanting someone else has the dedicated `/:investorId` route.
 *
 * Deliberately NOT addressed here: #1609's headline bug (a self-registered
 * investor can never complete KYC, because self-registration grants no
 * companyId while the KYC writes require one). That is a compliance question —
 * whether an accreditation record is scoped to a person or to an issuer — and
 * resolving it by choosing the smallest diff would undo #851 or #1018.
 */
const resolveOwnInvestorId = (req, res, next) => {
  const ownInvestorId = req.user?.userId || req.user?.id;
  const requested = req.query?.investorId;

  if (requested !== undefined && requested !== ownInvestorId) {
    return res.status(400).json({
      success: false,
      error: 'investorId is not accepted on this endpoint; it always returns your own KYC records. Use /status/:investorId or /history/:investorId to look up another investor.'
    });
  }

  req.params.investorId = ownInvestorId;
  return next();
};

// ── Investor-facing endpoints ──────────────────────────────────────────────

// Submit self-certification questionnaire
router.post(
  '/self-certify',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'investor']),
  kycController.submitSelfCertification
);

// Submit documents for verification
router.post(
  '/documents',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'investor']),
  kycController.submitDocuments
);

// Check own verification status (logged-in user)
router.get(
  '/status',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'investor']),
  resolveOwnInvestorId,
  kycController.getVerificationStatus
);

// Check verification status for a specific investor
router.get(
  '/status/:investorId',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'investor']),
  requireOwnInvestorId,
  kycController.getVerificationStatus
);

// Get own verification history
router.get(
  '/history',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'investor']),
  resolveOwnInvestorId,
  kycController.getVerificationHistory
);

// Get verification history for a specific investor
router.get(
  '/history/:investorId',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'investor']),
  requireOwnInvestorId,
  kycController.getVerificationHistory
);

// ── Admin / reviewer endpoints ─────────────────────────────────────────────

// Review (approve/reject) a verification
router.patch(
  '/review/:verificationId',
  hasRole(['super_admin', 'admin', 'founder']),
  kycController.reviewVerification
);

// List all pending verifications
router.get(
  '/pending',
  hasRole(['super_admin', 'admin', 'founder']),
  kycController.listPendingVerifications
);

// Get audit log
router.get(
  '/audit-log',
  hasRole(['super_admin', 'admin', 'founder']),
  kycController.getAuditLog
);

module.exports = router;
