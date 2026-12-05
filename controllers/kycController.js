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

const {
  resolveTargetCompanyId,
  isPlatformRole,
  PLATFORM_ROLES,
  // Issue #984: the shared alias list, so "did this caller name a company?"
  // recognises every spelling resolveTargetCompanyId itself honours
  // (#999/#1001). Checking only the literal `companyId` would mean a platform
  // caller naming `ownerCompanyId` got the unfiltered cross-company list
  // instead of the single company they asked for.
  COMPANY_ID_ALIASES,
} = require('../middleware/companyScope');

// Issue #1007/#1008: this was a local
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])` — the 24th copy
// of that literal, re-introduced by #1070 after the consolidation. Narrowing
// the platform tier centrally would NOT have reached it, which is the #984
// drift pattern on the role set. Now imported, so there is one definition:
// super_admin only, since rbacMiddleware reserves platform:manage_tenants to
// super_admin alone.
//
// Note resolveKycReadScope's no-company refusal sits BELOW this exemption, so
// a plain admin losing it lands on `{ mode: 'deny' }` rather than falling
// through to a query filtered by undefined. That ordering is load-bearing and
// is asserted in tests/security/platformRoleBoundary.test.js.
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Enforce exact equality on a filter that was already passed to ZeroDB.
 *
 * Issue #875: ZeroDB substring-matches string fields in row_data, and
 * ZeroDBModel.find() — unlike updateRows/deleteRows, which both post-filter and
 * say so in a comment (services/zerodbService.js:398, :499) — returns whatever
 * ZeroDB matched. So filtering by companyId 'ainative-studio' also returned
 * 'ainative-studio-team' rows: a cross-tenant read that looks scoped.
 *
 * Applied at the call site rather than inside find(), because find() is used by
 * every model in the codebase and silently narrowing all of its results is a
 * much larger behavioural change than this issue should make. Tracked for a
 * systemic fix separately.
 */
function exactMatch(rows, filter) {
  if (!Array.isArray(rows)) return rows;
  const keys = Object.keys(filter || {}).filter((k) => {
    const v = filter[k];
    return v !== null && v !== undefined && typeof v !== 'object';
  });
  if (keys.length === 0) return rows;
  return rows.filter((row) => keys.every((k) => {
    // Issue #984: this returned TRUE for an absent value, so a row whose
    // companyId was null satisfied EVERY company's filter — returned to
    // everyone rather than withheld from everyone. That is #970's "null matches
    // everything" bug surviving inside the very helper written to fix the
    // SUBSTRING half of the same problem (#875). The helper was right about
    // substrings and wrong about absence.
    //
    // PR #1029 closed this for the five sibling controllers #984 named by
    // delegating to isCompanyScopeSatisfied. This file was not in that PR's
    // changed-file list and kept the original conditional — under a comment
    // that had been updated to read as though it were fixed. A comment
    // claiming a fix that is not there is worse than no comment: it suppresses
    // the next reader's suspicion, which is how this survived a sweep aimed
    // directly at it.
    //
    // The previous comment defended keep-on-absent as safe because such rows
    // "in production are test artifacts". That was asserted, not established:
    // #970's equivalent claim was backed by a real production audit (710 rows
    // sampled; 44 of 48 null-companyId rows resolved via field-name aliases,
    // which is precisely what proved keep-on-absent unsafe there), and no such
    // audit exists for the KYC tables. Denying removes the need to answer the
    // question at all, which beats answering it.
    //
    // Deliberately NOT delegated to isCompanyScopeSatisfied: that decides
    // single-record ownership against a caller, whereas this is a generic list
    // post-filter over arbitrary filter keys — investorId as well as
    // companyId — so there is no single resource to hand it, and no company to
    // compare against for the non-tenancy keys. The rule needed here is
    // narrower and holds for every key: an absent value satisfies no requested
    // value.
    //
    // ONE CONSEQUENCE WORTH NAMING. listPendingVerifications applies a
    // companyId filter unconditionally — including for a platform role, since
    // it uses resolveTargetCompanyId (which returns the operator's OWN company)
    // rather than resolveKycReadScope's { mode: 'admin' } branch. So denying
    // here makes an untenanted KYC row invisible to everyone through THIS
    // endpoint, losing the recovery path #970 deliberately kept.
    //
    // That is the right trade for a table holding identity-document review
    // state: a row readable by every tenant is a live disclosure, while a row
    // readable by none is a data-quality problem, and those are not equally
    // bad. The recovery path is restored at the call site instead — see
    // listPendingVerifications, where a platform caller omits the company
    // filter entirely — rather than by weakening this rule, so the fix cannot
    // be undone by someone later deciding the orphan rows look harmless.
    if (row?.[k] === undefined || row?.[k] === null) return false;
    return String(row[k]) === String(filter[k]);
  }));
}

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
 * Sentinel for "this caller has no legitimate review scope", kept distinct from
 * null, which means "platform reviewer, no company filter".
 *
 * These are two different things and conflating them is how #1030 happened:
 * passing a falsy company downstream let the service skip its own check, since
 * the service treats absent-company as platform-wide. Pinning the company and
 * refusing a falsy company are separate requirements.
 */
const DENY = Symbol('deny');

/**
 * Issue #1047: which company's verifications may this caller review?
 *
 * Returns null for a platform reviewer (cross-company review preserved), the
 * caller's own companyId for a company-side reviewer, or DENY for a company-side
 * caller with no company at all — such a token cannot have a review remit.
 *
 * Deliberately delegates the platform-vs-company question to
 * middleware/companyScope.js rather than re-testing req.user.role here, so the
 * #1007/#1008 decision ("admin is company-scoped; only super_admin crosses")
 * propagates here with no edit to this file. It did exactly that when d29647d
 * landed: the narrowing reached this controller and only the test expectations
 * moved. A local role copy is #984's drift, which is why the decision was
 * centralised in the first place.
 *
 * Uses isPlatformRole, added by #1007. The first version of this asked
 * isCompanyScopeSatisfied with a resource stamped with an impossible companyId
 * — a workaround for the absence of a direct predicate, and one that silently
 * wrote a NUL byte into this file, which made git classify it as binary and
 * hid it from every grep. isPlatformRole is the honest expression of the
 * question, and it normalises case: roles come from a DB record rather than a
 * validated enum, and the bare Set membership test was case-SENSITIVE, so a
 * stored 'SUPER_ADMIN' would have been denied platform scope.
 */
function resolveReviewerCompanyId(req) {
  if (isPlatformRole(req.user?.role)) {
    return null;
  }

  return req.user?.companyId || DENY;
}

/**
 * POST /kyc/self-certify
 * Submit a self-certification questionnaire (auto-approves for 506(b))
 */
/**
 * Issue #1609: is this caller certifying THEMSELVES?
 *
 * The entire relaxation of the company requirement rests on this, so it is
 * derived from the JWT and compared exactly — never read from the body, and
 * never inferred from the absence of a companyId.
 *
 * `investorId` here is already the resolved value (body-or-token), so an
 * investor who names someone else in the body is NOT self-certifying and keeps
 * the full company requirement. That is the case #1018 was about.
 */
function isSelfCertifying(req, investorId) {
  const own = req.user?.userId || req.user?.id || req.user?._id;
  if (!own || !investorId) return false;
  return String(own) === String(investorId);
}

/**
 * Issue #2219: turn a thrown error into a SAFE client response.
 *
 * Two classes of failure reach these handlers' catch blocks:
 *
 *  - CALLER errors — bad input the caller can fix (missing legalName,
 *    attestationAgreed false, a resolvable validation message). These are
 *    actionable and non-sensitive, so they keep their real message and a 400.
 *
 *  - INTERNAL errors — a data-access failure the caller cannot fix by changing
 *    their input. The live #2219 case was `SCAN_INCONCLUSIVE`, whose message
 *    embeds the raw internal filter `{"investorId":...,"_type":"investor"}`,
 *    the queried table name and a row count. That was returned VERBATIM into a
 *    user-facing banner — leaking internal field names and the query shape, and
 *    as a 400 it also invited the retry loop that minted #1609's duplicates.
 *
 * Internal errors are logged in full server-side (for diagnosis) and answered
 * with a clean, generic message and a 5xx. The allowlist of safe codes is
 * explicit, so a new internal error class defaults to SANITIZED rather than
 * leaked — fail-safe, the #1550 direction.
 *
 * @param {Error} err
 * @param {object} res
 * @param {string} logLabel
 */
function respondToKycSubmissionError(err, res, logLabel) {
  // A standing reviewer rejection is a well-formed 409 with a safe message.
  if (err && err.code === 'KYC_REJECTED_STANDS') {
    return res.status(409).json({ success: false, error: err.message, code: err.code });
  }

  // Internal failures the caller cannot act on: never expose the detail.
  const INTERNAL_CODES = new Set(['SCAN_INCONCLUSIVE']);
  if (err && INTERNAL_CODES.has(err.code)) {
    // Full technical detail server-side only.
    console.error(`${logLabel} [internal ${err.code}]:`, err.message, err.stack || '');
    return res.status(503).json({
      success: false,
      error: 'We could not verify your account right now. Please try again in a few minutes, '
        + 'and contact support if the problem continues.',
    });
  }

  // Ordinary validation / caller errors: actionable and non-sensitive.
  console.error(`${logLabel}:`, err.message);
  return res.status(400).json({ success: false, error: err.message });
}

exports.submitSelfCertification = async (req, res) => {
  try {
    const { investorId: bodyInvestorId, investorType, attestations, legalName, attestationAgreed } = req.body;
    const investorId = bodyInvestorId || req.user?.userId || req.user?.id;
    if (!investorId) {
      return res.status(400).json({ success: false, error: 'investorId is required' });
    }

    // Issue #1018: the company came from `req.body.companyId || req.user.companyId`.
    // resolveTargetCompanyId honours a client-supplied target for admin-tier
    // callers only and otherwise returns the JWT's company, so the override is
    // gone for every other role. (The override half of #1018 was in fact already
    // blocked by the global gate, which does read body.companyId — this closes
    // the pattern rather than a live hole. The investorId half below is the live
    // one; details on the issue.)
    //
    // The service additionally verifies the named investor belongs to this
    // company, which is the check the gate structurally cannot do: it only knows
    // the key name `companyId` and cannot see a foreign `investorId` at all.
    const effectiveCompanyId = resolveTargetCompanyId(req);

    /**
     * Issue #1609: a self-registered investor has NO companyId (#851), and
     * #1018 correctly refuses to honour one from the body — so this used to
     * answer 400 and KYC was unreachable for the only role that needs it.
     *
     * An investor certifying THEMSELVES may proceed with a null company. A
     * caller certifying anyone else still must resolve one, which is the case
     * the company check actually defends.
     */
    const selfOnly = isSelfCertifying(req, investorId);
    if (!effectiveCompanyId && !selfOnly) {
      return res.status(400).json({ success: false, error: 'companyId is required' });
    }

    const verification = await kycService.submitSelfCertification(
      investorId,
      effectiveCompanyId || null,
      { investorType, attestations, legalName, attestationAgreed },
      { selfOnly }
    );

    return res.status(201).json({ success: true, data: verification });
  } catch (err) {
    /**
     * Issue #1648: a standing rejection is a 409, not a 400.
     * Issue #2219: an internal lookup failure (e.g. SCAN_INCONCLUSIVE) must be
     * sanitized before it reaches the client — its message embeds the raw
     * internal query shape. Both handled centrally.
     */
    return respondToKycSubmissionError(err, res, 'Self-certification error');
  }
};

/**
 * POST /kyc/documents
 * Submit documents for verification (requires manual review)
 */
exports.submitDocuments = async (req, res) => {
  try {
    const { investorId: bodyInvestorId, documents, offeringType } = req.body;
    const investorId = bodyInvestorId || req.user?.userId || req.user?.id;
    if (!investorId) {
      return res.status(400).json({ success: false, error: 'investorId is required' });
    }

    // Issue #1018, same as submitSelfCertification above: the client-supplied
    // companyId override is gone, and the service checks that the named investor
    // belongs to the resolved company.
    const effectiveCompanyId = resolveTargetCompanyId(req);

    // Issue #1609: same self-service relaxation as submitSelfCertification.
    const selfOnly = isSelfCertifying(req, investorId);
    if (!effectiveCompanyId && !selfOnly) {
      return res.status(400).json({ success: false, error: 'companyId is required' });
    }

    const verification = await kycService.submitDocumentVerification(
      investorId,
      effectiveCompanyId || null,
      documents,
      offeringType,
      { selfOnly }
    );

    return res.status(201).json({ success: true, data: verification });
  } catch (err) {
    // Issue #2219: same sanitization as self-certify — the document path also
    // reaches assertInvestorInCompany and can raise an internal lookup error.
    return respondToKycSubmissionError(err, res, 'Document submission error');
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

    // Issue #1047: this approved or rejected by verificationId alone. The global
    // verifyCompanyAccess gate does not help here — a review body has no reason
    // to carry a companyId, so the gate takes its "no companyId in the request"
    // branch, injects the caller's own company into req.query (which this
    // handler never reads) and allows the call. Confirmed by reproduction
    // against the real middleware rather than by reading it.
    //
    // Validation above deliberately runs FIRST, so a malformed request still
    // answers 400 rather than having the scope check convert it into a 403.
    // Ordering a scope refusal before validation broke legitimate SPV creation
    // earlier in this sweep.
    const reviewerCompanyId = resolveReviewerCompanyId(req);
    if (reviewerCompanyId === DENY) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    let result;
    if (action === 'approve') {
      result = await kycService.approveVerification(verificationId, reviewerId, note, reviewerCompanyId);
    } else {
      if (!reason) {
        return res.status(400).json({ success: false, error: 'reason is required for rejection' });
      }
      result = await kycService.rejectVerification(verificationId, reviewerId, reason, reviewerCompanyId);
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
    const companyId = resolveTargetCompanyId(req);
    const isPlatform = ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

    // Issue #984: a platform caller who named no company reviews across
    // companies, with NO company filter — which is also what restores #970's
    // recovery path for a row whose tenancy is indeterminable. exactMatch now
    // denies such a row to any company-scoped caller, so without this branch an
    // untenanted KYC row would be invisible to everyone through this endpoint
    // and could never be diagnosed.
    //
    // A platform caller who DOES name a company still gets that company only,
    // using the shared alias list so every spelling resolveTargetCompanyId
    // honours is recognised here too (#999/#1001).
    const namedACompany = COMPANY_ID_ALIASES.some(
      (alias) => req.query?.[alias] || req.body?.[alias]
    );

    if (!isPlatform && !companyId) {
      return res.status(200).json({ success: true, data: [] });
    }

    const filter = (isPlatform && !namedACompany) ? {} : { companyId };

    // exactMatch guards the same ZeroDB substring behaviour described in #875:
    // a caller-supplied companyId that is a prefix of another tenant's id would
    // otherwise match that tenant's rows too.
    const all = exactMatch(await KYCVerification.find(filter), filter);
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
    const { investorId } = req.query;

    // Issue #875: the companyId filter was applied only when the CALLER supplied
    // it, with no fallback to the caller's own company and no rejection when
    // absent — so the ordinary request (no query params) built an unconstrained
    // {} filter and returned every company's KYC audit trail. Live: 20 rows
    // across ainative-studio-team and ainative-studio to a scopeless account.
    //
    // A falsy companyId means "return nothing", matching listPendingVerifications
    // above (#850). Admins keep platform-wide visibility.
    const role = (req.user?.role || '').toLowerCase();
    const isAdmin = ADMIN_ROLES.has(role);
    const companyId = isAdmin
      ? (resolveTargetCompanyId(req))
      : req.user?.companyId;

    if (!companyId && !isAdmin) {
      return res.status(200).json({ success: true, data: [] });
    }

    const filter = {};
    if (investorId) filter.investorId = investorId;
    if (companyId) filter.companyId = companyId;

    const logs = await KYCAuditLog.find(filter);

    // Issue #875 (the "bonus finding"): passing an explicitly WRONG company
    // still returned the victim's rows, because ZeroDB substring-matches JSON
    // fields and ZeroDBModel.find() — unlike updateRows/deleteRows — does not
    // post-filter for exact equality. "ainative-studio" is a substring of
    // "ainative-studio-team". Enforce exact equality here.
    return res.status(200).json({ success: true, data: exactMatch(logs, filter) });
  } catch (err) {
    console.error('Audit log error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};
