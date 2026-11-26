/**
 * KYC Controller
 * Feature: KYC/Accredited Investor Verification Enforcement
 *
 * Handles investor self-certification, document submission, verification
 * review, and audit log retrieval for SEC Regulation D compliance.
 */
const kycService = require('../services/kycVerificationService');
const KYCVerification = require('../models/KYCVerification');
const KYCAuditLog = require('../models/KYCAuditLog');

const ADMIN_ROLES = new Set(['admin', 'superadmin', 'super_admin']);

/**
 * Issue #878: decides whether the caller may read KYC for a given investorId,
 * and what company scope to apply.
 *
 * Returns one of:
 *   { mode: 'own' }                 — the caller is reading their own record
 *   { mode: 'admin' }               — platform-wide review, no company filter
 *   { mode: 'company', companyId }  — company-side review, confined to that company
 *   { mode: 'deny' }                — no legitimate basis for the read
 *
 * The company check cannot live in the route guard: the target investor's
 * companyId is only knowable after fetching their records, so it is applied
 * here, where the rows are in hand. A company-side caller sees a row only when
 * the row's companyId matches the caller's own.
 */
function resolveKycReadScope(req, investorId) {
  const role = (req.user?.role || '').toLowerCase();
  const callerId = req.user?.userId || req.user?.id;

  if (callerId && investorId === callerId) {
    return { mode: 'own' };
  }

  if (ADMIN_ROLES.has(role)) {
    return { mode: 'admin' };
  }

  // The `investor` role is confined to its own record; reaching here means it
  // asked for someone else's. The route guard already rejects this, but the
  // controller must not depend on the guard being mounted.
  if (role === 'investor') {
    return { mode: 'deny' };
  }

  const companyId = req.user?.companyId;
  if (!companyId) {
    return { mode: 'deny' };
  }

  return { mode: 'company', companyId };
}

/**
 * POST /kyc/self-certify
 * Submit a self-certification questionnaire (auto-approves for 506(b))
 */
exports.submitSelfCertification = async (req, res) => {
  try {
    const { investorId: bodyInvestorId, companyId, investorType, attestations, legalName, attestationAgreed } = req.body;
    const investorId = bodyInvestorId || req.user?.userId || req.user?.id;
    if (!investorId) {
      return res.status(400).json({ success: false, error: 'investorId is required' });
    }

    const effectiveCompanyId = companyId || req.user?.companyId;
    if (!effectiveCompanyId) {
      return res.status(400).json({ success: false, error: 'companyId is required' });
    }

    const verification = await kycService.submitSelfCertification(
      investorId,
      effectiveCompanyId,
      { investorType, attestations, legalName, attestationAgreed }
    );

    return res.status(201).json({ success: true, data: verification });
  } catch (err) {
    console.error('Self-certification error:', err.message);
    return res.status(400).json({ success: false, error: err.message });
  }
};

/**
 * POST /kyc/documents
 * Submit documents for verification (requires manual review)
 */
exports.submitDocuments = async (req, res) => {
  try {
    const { investorId: bodyInvestorId, companyId, documents, offeringType } = req.body;
    const investorId = bodyInvestorId || req.user?.userId || req.user?.id;
    if (!investorId) {
      return res.status(400).json({ success: false, error: 'investorId is required' });
    }

    const effectiveCompanyId = companyId || req.user?.companyId;
    if (!effectiveCompanyId) {
      return res.status(400).json({ success: false, error: 'companyId is required' });
    }

    const verification = await kycService.submitDocumentVerification(
      investorId,
      effectiveCompanyId,
      documents,
      offeringType
    );

    return res.status(201).json({ success: true, data: verification });
  } catch (err) {
    console.error('Document submission error:', err.message);
    return res.status(400).json({ success: false, error: err.message });
  }
};

/**
 * GET /kyc/status/:investorId
 * Check current accreditation status for an investor
 */
exports.getVerificationStatus = async (req, res) => {
  try {
    const { investorId } = req.params;
    if (!investorId) {
      return res.status(400).json({ success: false, error: 'investorId is required' });
    }

    // Issue #878: the route guard used to wave through every non-'investor'
    // role with no company check, and this handler applied none either.
    const scope = resolveKycReadScope(req, investorId);
    if (scope.mode === 'deny') {
      return res.status(403).json({ success: false, error: 'Access denied: investor belongs to another company' });
    }

    // A company-side caller may only ask about an investor in its own company.
    // Confirm that before returning any accreditation detail. The verification
    // records are the authority on which company an investor's KYC belongs to —
    // the same source /history is scoped by — so the two routes agree.
    if (scope.mode === 'company') {
      const records = await KYCVerification.find({ investorId });
      const inCallerCompany = (records || []).some((r) => r.companyId === scope.companyId);
      if (!inCallerCompany) {
        // Indistinguishable from "this investor has no KYC record", so a caller
        // cannot use this endpoint to enumerate other companies' investors.
        return res.status(404).json({ success: false, error: 'No KYC record found for this investor' });
      }
    }

    const status = await kycService.checkAccreditationStatus(investorId);
    return res.status(200).json({ success: true, data: status });
  } catch (err) {
    console.error('Status check error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};

/**
 * GET /kyc/history/:investorId
 * Get all verification records for an investor
 */
exports.getVerificationHistory = async (req, res) => {
  try {
    const { investorId } = req.params;
    if (!investorId) {
      return res.status(400).json({ success: false, error: 'investorId is required' });
    }

    // Issue #878: this used to query by investorId alone, with no company
    // filter, so a founder at company A received a company B investor's full
    // verification history.
    const scope = resolveKycReadScope(req, investorId);
    if (scope.mode === 'deny') {
      return res.status(403).json({ success: false, error: 'Access denied: investor belongs to another company' });
    }

    const filter = { investorId };
    if (scope.mode === 'company') {
      filter.companyId = scope.companyId;
    }

    const verifications = await KYCVerification.find(filter);

    // ZeroDB does substring matching on JSON fields, so a companyId filter
    // alone is not a guarantee of an exact match. Post-filter for equality —
    // the same precaution the rest of this codebase takes after a scoped read.
    const rows = scope.mode === 'company'
      ? (verifications || []).filter((v) => v.companyId === scope.companyId)
      : (verifications || []);

    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    console.error('History fetch error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};

/**
 * PATCH /kyc/review/:verificationId
 * Approve or reject a pending verification
 */
exports.reviewVerification = async (req, res) => {
  try {
    const { verificationId } = req.params;
    const { action, note, reason } = req.body;
    const reviewerId = req.user?.userId || req.user?.id;

    if (!verificationId) {
      return res.status(400).json({ success: false, error: 'verificationId is required' });
    }

    if (!action || !['approve', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, error: 'action must be "approve" or "reject"' });
    }

    let result;
    if (action === 'approve') {
      result = await kycService.approveVerification(verificationId, reviewerId, note);
    } else {
      if (!reason) {
        return res.status(400).json({ success: false, error: 'reason is required for rejection' });
      }
      result = await kycService.rejectVerification(verificationId, reviewerId, reason);
    }

    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error('Review error:', err.message);
    const statusCode = err.message.includes('not found') ? 404 : 400;
    return res.status(statusCode).json({ success: false, error: err.message });
  }
};

/**
 * GET /kyc/pending
 * List all verifications in submitted or under_review status
 */
exports.listPendingVerifications = async (req, res) => {
  try {
    // A falsy companyId must mean "return nothing" — applying it only when the
    // caller supplied it returned every company's KYC verifications, which
    // carry identity-document review data (#850).
    const companyId = req.query.companyId || req.user?.companyId;
    if (!companyId) {
      return res.status(200).json({ success: true, data: [] });
    }
    const filter = { companyId };

    const all = await KYCVerification.find(filter);
    const pending = all.filter(v => ['submitted', 'under_review'].includes(v.status));

    return res.status(200).json({ success: true, data: pending });
  } catch (err) {
    console.error('Pending list error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};

/**
 * GET /kyc/audit-log
 * Retrieve KYC audit log entries, optionally filtered by investorId or companyId
 */
exports.getAuditLog = async (req, res) => {
  try {
    const { investorId, companyId } = req.query;
    const filter = {};
    if (investorId) filter.investorId = investorId;
    if (companyId) filter.companyId = companyId;

    const logs = await KYCAuditLog.find(filter);
    return res.status(200).json({ success: true, data: logs });
  } catch (err) {
    console.error('Audit log error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};
