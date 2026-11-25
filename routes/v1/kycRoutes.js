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

// Company-side roles (super_admin/admin/founder/manager) legitimately review
// any investor's KYC status within their remit — only the `investor` role
// itself must be confined to its own record. Without this, an investor could
// read another investor's accreditation status and verification history by
// substituting a different id in the URL.
const requireOwnInvestorId = (req, res, next) => {
  if (req.user?.role !== 'investor') {
    return next();
  }
  const ownInvestorId = req.user?.userId || req.user?.id;
  if (req.params.investorId !== ownInvestorId) {
    return res.status(403).json({ success: false, error: 'Access denied: you may only access your own KYC records' });
  }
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
  (req, res, next) => { req.params.investorId = req.user?.userId || req.user?.id; next(); },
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
  (req, res, next) => { req.params.investorId = req.user?.userId || req.user?.id; next(); },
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
