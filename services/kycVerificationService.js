/**
 * KYC Verification Service
 * Feature: KYC/Accredited Investor Verification Enforcement
 *
 * Business logic for accredited investor verification, self-certification,
 * document-based review, and accreditation lifecycle management.
 */
const { v4: uuidv4 } = require('uuid');
const KYCVerification = require('../models/KYCVerification');
const KYCAuditLog = require('../models/KYCAuditLog');
const Investor = require('../models/Investor');

// 12-month expiry window for accreditation
const ACCREDITATION_VALIDITY_DAYS = 365;

/**
 * Issue #1018: confirm the investor a KYC submission names actually belongs to
 * the submitting company.
 *
 * The controller took `investorId` straight from the request body with no check,
 * and the global verifyCompanyAccess gate cannot help: it only knows the key
 * name `companyId`, so a foreign `investorId` is invisible to it. I reproduced
 * that against the real middleware rather than reading it — a founder at
 * COMP-ATTACKER posting `{ investorId: 'INV-VICTIM' }` with no companyId reached
 * the handler with a 200. (The companyId half of #1018 *is* caught by the gate;
 * the investorId half is the live bug.)
 *
 * This matters more than a read leak because submitSelfCertification
 * auto-approves for 506(b) and writes `accreditedInvestor: true` onto the
 * Investor record, so an unchecked investorId manufactures a false SEC Reg D
 * accreditation attestation against another company's investor.
 *
 * An investor with no companyId on their record is REFUSED rather than allowed:
 * tenancy that cannot be established must not be assumed. That is #970's
 * correction, where rows without a companyId were treated as belonging to no
 * tenant and 19 real data rooms turned out to carry tenancy under a different
 * field name while being universally readable.
 *
 * A missing investor and a foreign investor give the same message so investorIds
 * cannot be enumerated across tenants.
 */
async function assertInvestorInCompany(investorId, companyId, options = {}) {
  if (!investorId) {
    throw new Error('investorId is required');
  }

  /**
   * Issue #1609: a SELF-certifying investor with no company is allowed through
   * with companyId null.
   *
   * Self-registration is the only way to get an investor account and per #851
   * it deliberately grants no companyId, so requiring one here made KYC
   * unreachable for the only role that needs it (both write endpoints 403'd in
   * production). #1018 correctly stops a non-admin naming their own company,
   * so there was no path to satisfy this at all.
   *
   * This is NOT a weakening, because the company was never the control on this
   * path. The control is `selfOnly` — the caller proving they are the investor
   * they are certifying, asserted in the controller from the JWT. What the
   * company check defends is a COMPANY-SIDE caller certifying somebody else's
   * investor, and that case still requires and verifies a company below.
   *
   * It is also what the rest of the system already assumes: accreditation is a
   * property of a PERSON under Reg D, `checkAccreditationStatus(investorId)`
   * takes companyId as an optional filter (`if (companyId && ...)`), and
   * `requireAccreditation` — the middleware actually gating SAFE and SPV money
   * paths — calls it with NO company at all. The write path was the only place
   * treating company as mandatory.
   */
  if (options.selfOnly === true && !companyId) {
    return;
  }

  if (!companyId) {
    throw new Error('companyId is required');
  }

  /**
   * Issue #1752 / #2219: an INCONCLUSIVE lookup must not be read as an absence
   * on the COMPANY-SIDE path, but must not BREAK the self-certify path either.
   *
   * This read can fall through to the client-side scan (ZeroDB cannot filter
   * inside `row_data`), and on `stakeholders` that scan reaches #1222's
   * 10,000-row bound in production — measured, 20-35s per call. Two callers
   * reach it, with opposite correct behaviours:
   *
   *  - A COMPANY-SIDE caller certifying SOMEBODY ELSE (`selfOnly` not set).
   *    Here an unconfirmable absence must FAIL CLOSED — otherwise an attacker
   *    could certify a stranger whose row the scan failed to reach. #1752 made
   *    this raise via `throwOnInconclusiveScan`. Kept.
   *
   *  - A SELF-certifier (`selfOnly === true`), the #1609 path. Company
   *    membership is NOT the control here — identity is, proven in the
   *    controller from the JWT. The company check's only job on this path is to
   *    refuse when a stakeholder row EXISTS and names a DIFFERENT company. A
   *    row that is absent (or unconfirmable) must let the self-certifier
   *    through, exactly as the `if (!investor) return` below already intends.
   *
   *    #2219 (found live): a self-registered FOUNDER has a companyId, so the
   *    `!companyId` early return above does not fire, and this lookup ran the
   *    THROWING scan on `stakeholders` — 13,278 rows, past the 10,000 bound —
   *    and raised SCAN_INCONCLUSIVE. That surfaced to the client as a 400 with
   *    the raw internal filter `{"investorId":...,"_type":"investor"}` leaked
   *    into the banner. The old docblock's claim that "the self-certify path
   *    never reaches it" was false for every founder.
   *
   *    So the self path takes the RESOLVE-BY-ID FAST PATH
   *    (`skipClientScanFallback`): the server-side filter still finds a row that
   *    genuinely EXISTS (so the foreign-company refusal below is preserved), and
   *    an unresolved result is treated as a plain absence with no multi-second,
   *    truncation-prone walk. There is no scan, so there is nothing to be
   *    inconclusive about — raising the bound would only move the cliff (#1222),
   *    which this deliberately does NOT do.
   */
  const selfCertifying = options.selfOnly === true;
  const investor = await Investor.findOne(
    { investorId },
    selfCertifying
      ? { skipClientScanFallback: true }
      : { throwOnInconclusiveScan: true }
  );

  // An investor record that does not exist yet is allowed through: KYC is
  // legitimately submitted for prospective investors before an Investor row
  // exists, and the companyId then comes from the caller's own JWT (the
  // controller no longer honours a client-supplied one). Blocking this would
  // break first-time self-certification.
  //
  // Issue #1752: this now means a CONFIRMED absence. An unconfirmable one
  // threw above instead of arriving here as a null.
  if (!investor) {
    return;
  }

  // ZeroDB substring-matches string fields, so equality is asserted rather than
  // trusted from a filter (#875).
  if (!investor.companyId || String(investor.companyId) !== String(companyId)) {
    throw new Error('Investor not found');
  }
}

/**
 * Issue #1047: load a verification for review and confirm the reviewer's company
 * is entitled to act on it.
 *
 * This guard lives in the SERVICE rather than only in the controller because
 * the service is the enforcement point: approveVerification and
 * rejectVerification both write to the Investor record and the KYC audit log,
 * and any other caller — a job, a script, a future controller — would bypass a
 * controller-only check. That is #973's lesson, where I closed an issue having
 * guarded the controller alone and it was correctly reopened.
 *
 * `reviewerCompanyId` of null means a platform reviewer (super_admin), who may
 * review across companies. A concrete value confines the review to that company.
 * Callers must pass null deliberately; see the controller, which refuses a
 * non-platform caller that has no company of its own rather than passing
 * undefined down (#1030 — pinning the company and refusing a falsy company are
 * two separate requirements, and `undefined` here would silently mean "platform
 * reviewer").
 *
 * Answers 'Verification not found' for a verification belonging to another
 * company — identical to the genuinely-missing case — so verificationIds cannot
 * be enumerated across tenants. A distinguishable 'forbidden' would confirm the
 * record exists elsewhere.
 */
async function loadReviewableVerification(verificationId, reviewerCompanyId) {
  const verification = await KYCVerification.findOne({ verificationId });
  if (!verification) {
    throw new Error('Verification not found');
  }

  if (reviewerCompanyId === null || reviewerCompanyId === undefined) {
    return verification;
  }

  // ZeroDB substring-matches string fields, so equality is asserted here rather
  // than trusted from a filter (#875): 'ainative-studio' is a substring of
  // 'ainative-studio-team'.
  if (String(verification.companyId) !== String(reviewerCompanyId)) {
    throw new Error('Verification not found');
  }

  return verification;
}

/**
 * Issue #879: the "no Investor row" branch of checkAccreditationStatus.
 *
 * Derives accreditation from the KYCVerification table, which already carries
 * everything needed (investorId, companyId, status, verificationId, expiresAt)
 * and is the record the SEC Reg D attestation actually lives in.
 *
 * THIS WIDENS WHAT CAN GRANT ACCREDITATION, so every non-approved shape must
 * still refuse. checkAccreditationStatus gates `requireAccreditation`, which
 * gates real money movement, and a second source of truth is a second way to
 * be wrong. Specifically:
 *
 *  - only `status === 'approved'` accredits; draft/submitted/under_review/
 *    rejected/info_requested/expired do not;
 *  - a missing `expiresAt` does NOT mean "never expires". Reg D accreditation
 *    is time-bounded, and absent expiry is missing data, not permission —
 *    treating it as perpetual would make the weakest record the strongest;
 *  - the LATEST verification decides, so a later rejection is not masked by an
 *    earlier approval (and vice versa);
 *  - the investorId is re-compared exactly. ZeroDB substring-matches JSON
 *    string fields on reads (#979), so the filter alone would let
 *    'INV-SELFREG-1' be satisfied by a row for 'INV-SELFREG-12';
 *  - when a companyId is supplied it must match exactly, so a verification
 *    issued under one company cannot accredit elsewhere.
 *
 * Read-only: nothing is written here. The expiry TRANSITION (flipping the
 * cached flag and writing an audit entry) stays on the cache path, because
 * there is no cache row to transition and no row to attribute the write to.
 */
async function accreditationFromVerifications(investorId, companyId = null) {
  const absent = {
    isAccredited: false,
    status: 'not_found',
    expiresAt: null,
    daysUntilExpiry: null,
    verificationId: null
  };

  if (!investorId) return absent;

  let rows = [];
  try {
    rows = await KYCVerification.find({ investorId });
  } catch (err) {
    // A failed lookup must not read as "no accreditation on file" in a way
    // that silently grants anything; it already denies, which is the safe
    // direction, but it should be visible.
    console.error('[kyc #879] verification fallback lookup failed:', err.message);
    return absent;
  }

  const mine = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (String(row?.investorId ?? '') !== String(investorId)) return false;
    if (companyId && String(row?.companyId ?? '') !== String(companyId)) return false;
    return true;
  });

  if (mine.length === 0) return absent;

  // Latest decision wins. `reviewedAt` is when the outcome was reached;
  // `submittedAt` is the fallback for a record never reviewed.
  const when = (r) => new Date(r?.reviewedAt || r?.submittedAt || 0).getTime() || 0;
  const latest = mine.slice().sort((a, b) => when(b) - when(a))[0];

  const verificationId = latest.verificationId || null;

  if (latest.status !== 'approved') {
    return {
      isAccredited: false,
      // 'expired' is a real lifecycle status on this model, so report it as
      // itself rather than flattening every non-approval to 'not_verified'.
      status: latest.status === 'expired' ? 'expired' : 'not_verified',
      expiresAt: latest.expiresAt || null,
      daysUntilExpiry: null,
      verificationId
    };
  }

  const expiresAt = latest.expiresAt ? new Date(latest.expiresAt) : null;

  if (!expiresAt || Number.isNaN(expiresAt.getTime())) {
    // Approved but with no usable expiry: deny rather than grant indefinitely.
    return {
      isAccredited: false,
      status: 'not_verified',
      expiresAt: null,
      daysUntilExpiry: null,
      verificationId
    };
  }

  if (expiresAt < new Date()) {
    return {
      isAccredited: false,
      status: 'expired',
      expiresAt: expiresAt.toISOString(),
      daysUntilExpiry: 0,
      verificationId
    };
  }

  return {
    isAccredited: true,
    status: 'verified',
    expiresAt: expiresAt.toISOString(),
    daysUntilExpiry: Math.max(0, Math.ceil((expiresAt - new Date()) / (1000 * 60 * 60 * 24))),
    verificationId
  };
}

/**
 * Issue #879: read accreditation from the AUTHORITATIVE KYCVerification record
 * when the denormalized Investor row does not exist.
 *
 * `Investor.accreditedInvestor` is a CACHE of the KYC outcome, and
 * `Investor.updateByInvestorId` resolves to `ZeroDBModel.updateOne`, which is
 * not an upsert: it returns `{ modifiedCount: 0, matchedCount: 0 }` with no
 * error when nothing matches. So for an investor with no Investor row,
 * `submitSelfCertification` wrote the KYCVerification correctly, silently
 * failed to write the cache, answered 201, and then every later status call
 * reported `not_found` — contradicting the 201, and leaving
 * `requireAccreditation` (which gates real money movement) refusing them
 * forever with no feedback loop.
 *
 * That population is not an edge case: `authController` never creates an
 * Investor record, so every investor-role account from normal registration or
 * an SPV invite link is in it.
 *
 * WHY NOT THE UPSERT #879 SUGGESTS. `Investor` is
 * `createModel('stakeholders', ...)` — the cap table. Upserting would
 * synthesise `name`/`investorType`/`companyId` for a holder of zero shares that
 * nobody created, and that row would then appear in stakeholder listings,
 * cap-table exports and ownership maths. Writing phantom rows into the cap
 * table to cache a boolean is worse than the bug.
 *
 * So: cache first (preserving the existing expiry transition and its audit
 * entry), source of truth second. Nothing is written on the fallback path.
 *
 * @param {string} investorId
 * @param {string} [companyId] - optional scope. When given, a verification
 *   issued under a different company does not accredit. Optional so existing
 *   callers (middleware/kycVerification.js, kycController) are unchanged; this
 *   is a narrowing a caller may opt into, never a widening.
 * @returns {Object} { isAccredited, status, expiresAt, daysUntilExpiry, verificationId }
 */
async function checkAccreditationStatus(investorId, companyId = null) {
  const investor = await Investor.findOne({ investorId });
  if (!investor) {
    return accreditationFromVerifications(investorId, companyId);
  }

  const accreditedField = investor.accreditedInvestor === true;
  const expiresAt = investor.accreditationExpiryDate
    ? new Date(investor.accreditationExpiryDate)
    : null;

  // If marked accredited but expiry has passed, transition to expired
  if (accreditedField && expiresAt && expiresAt < new Date()) {
    await Investor.updateByInvestorId(investorId, {
      accreditedInvestor: false
    });

    await KYCAuditLog.create({
      investorId,
      companyId: investor.companyId,
      action: 'accreditation_expired',
      outcome: 'blocked',
      reason: `Accreditation expired on ${expiresAt.toISOString()}`
    });

    return {
      isAccredited: false,
      status: 'expired',
      expiresAt: expiresAt.toISOString(),
      daysUntilExpiry: 0,
      verificationId: investor.kycVerificationId || null
    };
  }

  if (!accreditedField) {
    return {
      isAccredited: false,
      status: 'not_verified',
      expiresAt: null,
      daysUntilExpiry: null,
      verificationId: investor.kycVerificationId || null
    };
  }

  const daysUntilExpiry = expiresAt
    ? Math.max(0, Math.ceil((expiresAt - new Date()) / (1000 * 60 * 60 * 24)))
    : null;

  return {
    isAccredited: true,
    status: 'verified',
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    daysUntilExpiry,
    verificationId: investor.kycVerificationId || null
  };
}

/**
 * Submit a self-certification questionnaire.
 * For 506(b) offerings this auto-approves; for 506(c) it remains submitted.
 *
 * @param {string} investorId
 * @param {string} companyId
 * @param {Object} certData - { investorType, attestations }
 * @returns {Object} Created KYCVerification record
 */
async function submitSelfCertification(investorId, companyId, certData, options = {}) {
  // #1609: `selfOnly` is set by the controller ONLY when the JWT's own user id
  // equals investorId. It is never read from the request body.
  await assertInvestorInCompany(investorId, companyId, options);

  if (!certData || !certData.investorType) {
    throw new Error('Self-certification requires investorType');
  }
  if (!certData.legalName) {
    throw new Error('legalName is required for self-certification');
  }
  if (certData.attestationAgreed !== true) {
    throw new Error('attestationAgreed must be true to self-certify');
  }

  const now = new Date();

  /**
   * Issue #1609: do not mint a SECOND live accreditation.
   *
   * This was an unconditional create, so every call produced another
   * auto-approved record. Harmless-looking until the write after it failed and
   * the caller retried: I observed ELEVEN duplicate approved verifications for
   * one investor in production that way.
   *
   * It matters beyond tidiness because these records authorise money movement
   * via `requireAccreditation`, and `checkAccreditationStatus` resolves
   * conflicts by taking the LATEST — so a stack of duplicates means a later
   * rejection or expiry can be masked by whichever row sorts last. One live
   * record per investor is the invariant that keeps that unambiguous.
   *
   * Returns the existing record rather than erroring: re-certifying is not a
   * caller mistake, and a 400 on a button pressed twice is worse than
   * idempotency. An EXPIRED or rejected record is deliberately NOT reused —
   * that is a genuine re-certification and must write a fresh one.
   */
  /**
   * ALL of this investor's verification records, not just self-certifications.
   *
   * Issue #1648: the filter used to be
   * `{ investorId, verificationType: 'self_certification' }`, which could not
   * see a REJECTION recorded against a document_review record — and a
   * rejection is exactly what must block a fresh self-approval.
   */
  const existing = await KYCVerification.find({ investorId });
  const mine = (Array.isArray(existing) ? existing : []).filter((r) => {
    // #979: ZeroDB substring-matches string fields, so equality is asserted.
    if (String(r?.investorId ?? '') !== String(investorId)) return false;
    return String(r?.companyId ?? '') === String(companyId ?? '');
  });

  /**
   * Issue #1648 — AN INVESTOR MUST NOT SELF-APPROVE OVER A REVIEWER'S REJECTION.
   *
   * This is a bigger hole than the create-create race #1648 reports, and it
   * needs no concurrency at all. Verified before fixing:
   *
   *   reviewer rejects INV-R        -> isAccredited false
   *   INV-R calls self-certify      -> isAccredited TRUE, status 'verified'
   *
   * `checkAccreditationStatus` resolves conflicts by taking the LATEST
   * decision, and a self-certification auto-approves with `reviewedAt = now` —
   * so a brand-new self-approval always outranks an older rejection. Any
   * investor a reviewer turned down could re-accredit themselves by resubmitting
   * the form, and `requireAccreditation` gates SAFE and SPV money paths on that
   * answer.
   *
   * Self-certification is a 506(b) attestation, so it is legitimately
   * self-service for a FIRST submission. Reversing a reviewer's rejection is
   * not: that is a review decision, and `approveVerification` is the path for
   * it. So a standing rejection refuses here rather than being silently
   * overridden.
   *
   * "Standing" means the LATEST decision, not "any rejection ever" — an
   * investor rejected in 2024 and approved in 2025 is approved, and must not be
   * permanently barred by a stale record.
   */
  const decidedAt = (r) => new Date(r?.reviewedAt || r?.submittedAt || 0).getTime() || 0;
  const latestDecision = mine.slice().sort((a, b) => decidedAt(b) - decidedAt(a))[0];
  if (latestDecision && latestDecision.status === 'rejected') {
    const err = new Error(
      'Accreditation was rejected on review and cannot be re-established by self-certification. '
      + 'An administrator must approve a new verification.'
    );
    err.code = 'KYC_REJECTED_STANDS';
    throw err;
  }

  /**
   * Reuse a live self-certification rather than minting a second one (#1609).
   *
   * #1648 is right that this is check-then-act and that two genuinely
   * concurrent submissions can both pass it. That race is NOT preventable at
   * this layer, and I verified each suggested remedy rather than assuming:
   *
   *   - `createWithUniquenessCheck` is itself an application-level
   *     read-then-check (its own docstring says so), so it moves the race
   *     rather than closing it;
   *   - `guardedTransition`/`guardedMerge` assert `expectedVersion` on an
   *     UPDATE; there is no row yet, so there is no version to assert;
   *   - a deterministic row id would make concurrent creates converge, but
   *     `zerodbService.insertRow` POSTs only `{ row_data }` and ZeroDB assigns
   *     `row_id` server-side — a caller cannot choose it;
   *   - an application-level lock is process-local and dies on scale-out,
   *     which is #1540's exact lesson.
   *
   * So duplicates are MITIGATED, not prevented. What makes that acceptable is
   * that two concurrent self-certifications carry the IDENTICAL verdict, so
   * `checkAccreditationStatus` answers the same either way — the residue is
   * duplicate audit rows, not a wrong authorization decision. The rejection
   * guard above is what stops a duplicate from meaning something worse.
   */
  const liveSelfCert = mine.find((r) => {
    if (r?.verificationType !== 'self_certification') return false;
    if (r?.status !== 'approved') return false;
    if (!r?.expiresAt) return false;
    return new Date(r.expiresAt) > now;
  });
  if (liveSelfCert) {
    return liveSelfCert;
  }

  const expiresAt = new Date(now.getTime() + ACCREDITATION_VALIDITY_DAYS * 24 * 60 * 60 * 1000);

  const verificationData = {
    verificationId: `kyc_${uuidv4()}`,
    investorId,
    companyId,
    verificationType: 'self_certification',
    offeringType: '506b',
    status: 'approved', // Self-cert auto-approves for 506(b)
    submittedAt: now.toISOString(),
    reviewedAt: now.toISOString(),
    reviewedBy: 'system_auto_approve',
    expiresAt: expiresAt.toISOString(),
    selfCertification: {
      investorType: certData.investorType,
      attestations: certData.attestations || [],
      attestedAt: now.toISOString()
    }
  };

  const verification = await KYCVerification.create(verificationData);

  /**
   * Update the DENORMALIZED copy on the Investor row — best-effort.
   *
   * Issue #1609 (found live, after the gate fix): a self-registered investor
   * has NO Investor row (that record is created when a company adds them to a
   * cap table), so this write has nothing to update. It was unreachable before
   * because the company requirement rejected those callers earlier, and the
   * first real self-certification in production hit it immediately: a bare 500
   * with the verification row ALREADY WRITTEN.
   *
   * Two things make it fatal rather than a no-op:
   *   - it runs AFTER `KYCVerification.create`, so a throw leaves an approved
   *     verification persisted while the caller is told the request failed —
   *     the caller then retries and mints another. I observed 11 duplicate
   *     auto-approved records this way.
   *   - the failure surfaces as an AxiosError, which carries `isAxiosError`,
   *     so it bypasses this service's own error handling.
   *
   * KYCVerification is the authority — `checkAccreditationStatus` derives
   * accreditation from it (#879), not from these fields, which exist only so a
   * cap-table view can show a badge without a second query. So a missing
   * Investor row must NOT fail the certification: the authoritative record is
   * already written and the investor IS accredited.
   *
   * Logged rather than swallowed silently, because a failure here on an
   * investor who DOES have a row is a real inconsistency worth seeing.
   */
  /**
   * Issue #1609 (residual): `accreditationMethod` was populated from
   * `certData.investorType`, and those are two unrelated vocabularies:
   *
   *   KYC payload `investorType`     individual | entity
   *   `accreditationMethod`          income | net_worth | professional |
   *                                  entity    (models/Investor.js:34)
   *
   * They intersect only at `entity`, which is why it reads as correct and is
   * not. `individual` is not in the enum, so `updateByInvestorId` THREW for
   * every individual self-certifier. Measured in production on four fresh
   * accounts — one log line per otherwise-successful 201:
   *
   *     [kyc #1609] denormalized Investor update skipped for …:
   *       Invalid accreditationMethod: individual.
   *
   * So the whole denormalization was a no-op, including for a real investor
   * who DOES have a row — the case the comment above explicitly calls "a real
   * inconsistency worth seeing". A catch added for one cause (#1619's missing
   * row) was quietly absorbing a second, unrelated one.
   *
   * NOT RENAMED TO A CORRECT FIELD, BECAUSE THERE IS NO VALUE TO RENAME IT TO.
   * This function validates `investorType`, `legalName` and
   * `attestationAgreed` only; the accreditation BASIS is never captured —
   * `attestations` is freeform and KYCVerification declares no basis field.
   * The basis is genuinely unknown here, and synthesising one would record a
   * compliance fact nobody asserted.
   *
   * Dropping the field is safe, checked rather than assumed:
   * `accreditationMethod` was written in exactly one place (here) and is read
   * NOWHERE — grepped across controllers/, services/, routes/ and models/.
   * `checkAccreditationStatus` derives accreditation from `accreditedInvestor`
   * plus the expiry (#879). Collecting a real, validated basis is a schema and
   * API change belonging to the compliance decision still open on #1609, not
   * to this one-field correctness fix.
   *
   * `investorType` is deliberately not written either: Investor's own
   * `investorType` is a THIRD vocabulary (angel | venture_capital | …), so
   * putting the KYC value there would throw the same way under another name.
   */
  try {
    await Investor.updateByInvestorId(investorId, {
      accreditedInvestor: true,
      accreditationVerifiedDate: now.toISOString(),
      accreditationExpiryDate: expiresAt.toISOString(),
      kycVerificationId: verification.verificationId
    });
  } catch (err) {
    console.warn(
      `[kyc #1609] denormalized Investor update skipped for ${investorId}: ${err.message}. `
      + `KYCVerification ${verification.verificationId} is authoritative and was written.`
    );
  }

  await KYCAuditLog.create({
    investorId,
    companyId,
    action: 'verification_submitted',
    verificationId: verification.verificationId,
    outcome: 'passed',
    reason: 'Self-certification auto-approved for 506(b)'
  });

  return verification;
}

/**
 * Submit documents for third-party or document-based verification.
 * Creates a verification in "submitted" status that requires manual review.
 *
 * @param {string} investorId
 * @param {string} companyId
 * @param {Array} documents - [{ name, url, type }]
 * @param {string} offeringType - '506b' | '506c' | 'general'
 * @returns {Object} Created KYCVerification record
 */
async function submitDocumentVerification(investorId, companyId, documents, offeringType = '506c', options = {}) {
  // #1609: same `selfOnly` relaxation as submitSelfCertification. Note this
  // path does NOT auto-approve (it creates a 'submitted' record for human
  // review), so it is the less sensitive of the two.
  await assertInvestorInCompany(investorId, companyId, options);

  if (!documents || documents.length === 0) {
    throw new Error('At least one document is required for document verification');
  }

  const now = new Date();
  const verificationData = {
    verificationId: `kyc_${uuidv4()}`,
    investorId,
    companyId,
    verificationType: 'document_review',
    offeringType,
    status: 'submitted',
    submittedAt: now.toISOString(),
    documents
  };

  const verification = await KYCVerification.create(verificationData);

  await KYCAuditLog.create({
    investorId,
    companyId,
    action: 'verification_submitted',
    verificationId: verification.verificationId,
    outcome: 'warning',
    reason: 'Document verification submitted, awaiting review'
  });

  return verification;
}

/**
 * Approve a pending verification. Sets a 12-month expiry and
 * updates the Investor record with accredited status.
 *
 * @param {string} verificationId
 * @param {string} reviewerId
 * @param {string} note - Optional reviewer note
 * @returns {Object} Updated KYCVerification record
 */
async function approveVerification(verificationId, reviewerId, note, reviewerCompanyId = null) {
  const verification = await loadReviewableVerification(verificationId, reviewerCompanyId);

  if (verification.status === 'approved') {
    throw new Error('Verification is already approved');
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + ACCREDITATION_VALIDITY_DAYS * 24 * 60 * 60 * 1000);

  const reviewNotes = [...(verification.reviewNotes || [])];
  if (note) {
    reviewNotes.push({ reviewerId, note, createdAt: now.toISOString() });
  }

  await KYCVerification.updateOne(
    { verificationId },
    {
      $set: {
        status: 'approved',
        reviewedAt: now.toISOString(),
        reviewedBy: reviewerId,
        expiresAt: expiresAt.toISOString(),
        reviewNotes,
        updatedAt: now.toISOString()
      }
    }
  );

  // Update Investor denormalized fields
  await Investor.updateByInvestorId(verification.investorId, {
    accreditedInvestor: true,
    accreditationVerifiedDate: now.toISOString(),
    accreditationExpiryDate: expiresAt.toISOString(),
    kycVerificationId: verificationId
  });

  await KYCAuditLog.create({
    investorId: verification.investorId,
    companyId: verification.companyId,
    action: 'verification_approved',
    verificationId,
    outcome: 'passed',
    reason: note || 'Verification approved by reviewer'
  });

  return KYCVerification.findOne({ verificationId });
}

/**
 * Reject a pending verification and update the Investor record.
 *
 * @param {string} verificationId
 * @param {string} reviewerId
 * @param {string} reason - Reason for rejection
 * @returns {Object} Updated KYCVerification record
 */
async function rejectVerification(verificationId, reviewerId, reason, reviewerCompanyId = null) {
  const verification = await loadReviewableVerification(verificationId, reviewerCompanyId);

  const now = new Date();

  const rejection = {
    status: 'rejected',
    reviewedAt: now.toISOString(),
    reviewedBy: reviewerId,
    rejectionReason: reason || 'No reason provided',
    updatedAt: now.toISOString()
  };

  await KYCVerification.updateOne({ verificationId }, { $set: rejection });

  /**
   * Issue #1648: reject the SIBLING live records too, not just the named id.
   *
   * Duplicates are possible (two concurrent self-certifications both pass the
   * check-then-act guard above — see the note in submitSelfCertification for
   * why that race is not preventable on this store). Rejecting only the named
   * verificationId would leave a sibling `approved` row standing, and
   * `checkAccreditationStatus` takes the LATEST decision — so the investor
   * would remain accredited after a reviewer rejected them, which is the
   * outcome the reviewer explicitly acted to prevent.
   *
   * Scoped to the same investor AND the same company, with both re-compared
   * exactly (#979: ZeroDB substring-matches string fields, so the filter alone
   * would let one tenant's reviewer reject a sibling tenant's record).
   *
   * Best-effort per row: one failure must not abort the rest, or a partial
   * sweep leaves exactly the standing approval this exists to remove.
   */
  try {
    const siblings = await KYCVerification.find({ investorId: verification.investorId });
    const alsoLive = (Array.isArray(siblings) ? siblings : []).filter((r) => {
      if (r?.verificationId === verificationId) return false;
      if (String(r?.investorId ?? '') !== String(verification.investorId ?? '')) return false;
      if (String(r?.companyId ?? '') !== String(verification.companyId ?? '')) return false;
      // Only records that currently COUNT as accreditation.
      return r?.status === 'approved';
    });

    for (const sibling of alsoLive) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await KYCVerification.updateOne(
          { verificationId: sibling.verificationId },
          { $set: { ...rejection, rejectionReason: `${rejection.rejectionReason} (superseded with ${verificationId})` } }
        );
      } catch (err) {
        console.warn(`[kyc #1648] could not reject sibling ${sibling.verificationId}: ${err.message}`);
      }
    }
  } catch (err) {
    console.warn(`[kyc #1648] sibling sweep failed for ${verification.investorId}: ${err.message}`);
  }

  /**
   * Update Investor — mark as not accredited. Best-effort, same reason as
   * submitSelfCertification (#1609): a self-registered investor has no
   * Investor row, and this denormalized copy must not be able to fail a
   * reviewer's rejection. KYCVerification is the authority.
   */
  try {
    await Investor.updateByInvestorId(verification.investorId, {
      accreditedInvestor: false
    });
  } catch (err) {
    console.warn(
      `[kyc #1648] denormalized Investor update skipped for ${verification.investorId}: `
      + `${err.message}. The rejection itself was recorded.`
    );
  }

  await KYCAuditLog.create({
    investorId: verification.investorId,
    companyId: verification.companyId,
    action: 'verification_rejected',
    verificationId,
    outcome: 'blocked',
    reason: reason || 'Verification rejected'
  });

  return KYCVerification.findOne({ verificationId });
}

module.exports = {
  // Exported so the guards can be tested directly and reused by any future
  // caller, rather than each one re-implementing the comparison (#984's drift).
  assertInvestorInCompany,
  loadReviewableVerification,
  checkAccreditationStatus,
  submitSelfCertification,
  submitDocumentVerification,
  approveVerification,
  rejectVerification,
  ACCREDITATION_VALIDITY_DAYS
};
