/**
 * Exercise Controller
 * Feature: Issue #79 - Build Exercise Management System
 *
 * API controller for managing stock option exercise requests.
 */
const ExerciseService = require('../services/exerciseService');
const TaxWithholdingService = require('../services/taxWithholdingService');
// #1763: the Form 3921 duplicate guard reads the form rows directly, because
// the `form3921Generated` flag on the exercise could disagree with them.
const Form3921 = require('../models/Form3921');
const { assertCompanyOwnership, resolveTargetCompanyId,
  PLATFORM_ROLES,
  assertCompanyParam,
  // Issue #1821: the deny/allow DECISION without a response opinion (#984), so
  // assertStakeholderInCompany can answer 404 for anti-enumeration while still
  // sharing one definition of "belongs to this company".
  isCompanyScopeSatisfied,
} = require('../middleware/companyScope');
// Issue #1821: `stakeholderId` arrives from the request body and is stored on
// the exercise request, so it is resolved and compared rather than trusted.
//
// Required LAZILY, inside assertStakeholderInCompany, not here. A top-level
// require broke 5 tests in tests/security/form3921DuplicateFiling.test.js
// (#1763): that suite re-requires this controller under partial `createModel`
// mocks and only exercises `generateForm3921`, so loading `models/Stakeholder`
// threw `Cannot read properties of undefined (reading 'bind')` at its
// `findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel)` line — a
// failure with nothing to do with that suite's subject.
//
// Fixing the suite's mocks instead would have been the wrong repair: a new
// guard on ONE handler should not oblige every suite that loads this
// controller for an unrelated handler to satisfy a model it never calls. The
// lazy require keeps the dependency where it is actually used.
// Issue #1761: the shared "what id do I address this row by?" resolver (#1661),
// rather than a local copy — utils/rowKey's own docblock records that three
// separate local copies of this expression are how the fifth instance of this
// bug class gets written.
const { rowKey } = require('../utils/rowKey');

// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;
const isAdminCaller = (req) => ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

// Issue #1148: the local assertCompanyParam that stood here is now imported
// from middleware/companyScope. It was one of NINE byte-equivalent copies
// across 53 call sites, so a correction to the role set or the
// case-normalisation had to be made nine times by hand — the drift shape
// #1007/#1008 eliminated for ADMIN_ROLES, recurring one layer up.

/**
 * Resolve the exercise request named by :id and confirm the caller's company
 * owns it, before any read or state transition (issue #909).
 *
 * These handlers drive the option-exercise workflow — approve, reject,
 * process, complete, cancel — and completion issues real shares against a cap
 * table. A cross-tenant write here approves another company's equity
 * transaction.
 *
 * Returns the record, or null once a 404/403 has been sent — callers must bail
 * out immediately on null. Delegates to the SHARED assertCompanyOwnership()
 * rather than reimplementing the comparison, so this file cannot drift out of
 * sync with that helper the way the six local copies in #984 did.
 */
/**
 * Confirm the caller's company owns the EquityGrant named by the request
 * (issue #909). FOUR endpoints are keyed off a grant id — the grant itself
 * carries the authoritative company, so resolve it and compare.
 *
 * Issue #1821 corrected this docblock: it said "Three endpoints", and that
 * undercount was the bug. #909 applied this helper to the three READS keyed
 * off a grantId (getExerciseSummaryByGrant, getExercisesByGrant,
 * validatePartialExercise) and missed `createExerciseRequest` — the one WRITE,
 * and the only one whose `equityGrantId` is later handed to
 * `EquityGrant.recordExercise`. The comment then documented the gap as if it
 * were the complete set, so the file read as finished.
 *
 * @returns {Promise<boolean>} true if allowed; false once a 404/403 was sent
 */
const assertGrantOwnership = async (req, res, equityGrantId) => {
  const resolved = await ExerciseService.resolveGrantExercisableShares(equityGrantId)
    .catch(() => null);
  if (!resolved) {
    res.status(404).json({ error: 'Equity grant not found' });
    return false;
  }
  return assertCompanyOwnership(req, res, resolved.grant);
};

/**
 * Issue #1821 — the THIRD caller-supplied id on `createExerciseRequest`.
 *
 * `stakeholderId` was stored verbatim on the exercise request and never
 * resolved, so a request could name a stakeholder at any company or one that
 * does not exist. #1064 is this product's live example of an equity record
 * referencing a nonexistent stakeholder; this was a mechanism for producing
 * more of them.
 *
 * 404, and the SAME message for "not found" and "another company's", so this
 * check cannot be used as an oracle for which stakeholderIds exist at other
 * companies.
 *
 * Note this does NOT match assertGrantOwnership above, which delegates to the
 * shared `assertCompanyOwnership` — "only the 403 wrapper" per that helper's
 * own docblock. So the grant path answers 403 for cross-tenant and 404 for
 * nonexistent, which IS distinguishable. That asymmetry is pre-existing and
 * deliberately left alone here: collapsing it means changing a helper used
 * across 53+ call sites (#1148), which is a repo-wide response-contract change
 * rather than part of a cross-tenant write fix. Pinned as known in
 * tests/security/exerciseCreateGrantOwnership.test.js and filed separately.
 * This new check was free to make the better choice, so it does.
 *
 * Delegates to `isCompanyScopeSatisfied` (#984) rather than comparing
 * `stakeholder.companyId` directly, so it inherits the #970 alias list and
 * #970's deny-on-undeterminable-tenancy rule. Deliberately called WITHOUT a
 * role: that helper short-circuits to true for a platform role, which is right
 * for an authorization check and wrong here — a super_admin creating an
 * exercise request still needs the stakeholder to actually belong to the
 * company the request is being filed under, or the row is simply inconsistent.
 * This is a consistency check, not an access check.
 *
 * @returns {Promise<boolean>} true if allowed; false once a 404 was sent
 */
const assertStakeholderInCompany = async (req, res, stakeholderId, companyId) => {
  // Lazy — see the note at the top of this file for why this is not a
  // module-level require.
  // eslint-disable-next-line global-require
  const Stakeholder = require('../models/Stakeholder');

  const stakeholder = await Promise.resolve(Stakeholder.findByStakeholderId(stakeholderId))
    .catch(() => null);

  if (!stakeholder || !isCompanyScopeSatisfied(stakeholder, { companyId })) {
    res.status(404).json({ error: 'Stakeholder not found' });
    return false;
  }
  return true;
};

const resolveOwnedRequest = async (req, res) => {
  const exerciseRequest = await ExerciseService.getExerciseRequestById(req.params.id);
  if (!exerciseRequest) {
    res.status(404).json({ error: 'Exercise request not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, exerciseRequest)) return null;
  return exerciseRequest;
};

/**
 * Create a new exercise request
 * POST /api/v1/exercise-requests
 */
exports.createExerciseRequest = async (req, res) => {
  try {
    const {
      companyId,
      stakeholderId,
      equityGrantId,
      optionType,
      sharesRequested,
      exercisePrice,
      currentFMV,
      paymentMethod,
      employeeProfile,
      exerciseWindow,
      notes
    } = req.body;

    // Validate required fields
    if (!companyId || !stakeholderId || !equityGrantId || !optionType) {
      return res.status(400).json({
        error: 'Missing required fields: companyId, stakeholderId, equityGrantId, and optionType are required'
      });
    }

    if (!sharesRequested || sharesRequested <= 0) {
      return res.status(400).json({
        error: 'sharesRequested must be a positive number'
      });
    }

    if (exercisePrice === undefined || exercisePrice < 0) {
      return res.status(400).json({
        error: 'exercisePrice is required and cannot be negative'
      });
    }

    if (currentFMV === undefined || currentFMV < 0) {
      return res.status(400).json({
        error: 'currentFMV is required and cannot be negative'
      });
    }

    // Issue #909: companyId arrived from the body and was never checked, so a
    // manager could open an exercise request under another tenant.
    if (!assertCompanyParam(req, res, companyId)) return;

    // Issue #1821: the check above proves `companyId` matches the CALLER. It
    // says nothing about the other two ids in the same body, and
    // `equityGrantId` is the one `completeExerciseRequest` later hands to
    // `EquityGrant.recordExercise` (exerciseService.js:609) — advancing the
    // named grant's `exercisedShares` and flipping it to 'exercised' once used
    // up. The completion endpoint's own guard (`resolveOwnedRequest`) asserts
    // ownership of the REQUEST, a row the caller created under their own
    // companyId, so it passes; nothing downstream ever re-resolves the grant's
    // company. Reproduced end to end before fixing: an attacker could consume
    // another tenant's grant and lock its real holder out of their options.
    //
    // Ordered BEFORE the service call deliberately. The price and
    // available-shares checks inside `createExerciseRequest`
    // (exerciseService.js:232/:254) report another tenant's grant data in their
    // error text ("Only N shares available"), so guarding after the fact would
    // still leak it. Same reasoning as #898's note that a post-hoc check on an
    // equity write is worthless.
    if (!(await assertGrantOwnership(req, res, equityGrantId))) return;
    if (!(await assertStakeholderInCompany(req, res, stakeholderId, companyId))) return;

    const requestData = {
      companyId,
      stakeholderId,
      equityGrantId,
      optionType,
      sharesRequested,
      exercisePrice,
      currentFMV,
      paymentMethod,
      employeeProfile,
      exerciseWindow,
      notes,
      requestedBy: req.user?.userId
    };

    const exerciseRequest = await ExerciseService.createExerciseRequest(requestData);
    res.status(201).json(exerciseRequest);
  } catch (error) {
    console.error('Error creating exercise request:', error);
    res.status(500).json({ error: 'Error creating exercise request' });
  }
};

/**
 * Get exercise request by ID
 * GET /api/v1/exercise-requests/:id
 */
exports.getExerciseRequestById = async (req, res) => {
  try {
    // Issue #909: resolveOwnedRequest performs the lookup and the ownership
    // check together, so there is no second fetch here.
    const exerciseRequest = await resolveOwnedRequest(req, res);
    if (!exerciseRequest) return;

    res.status(200).json(exerciseRequest);
  } catch (error) {
    console.error('Error fetching exercise request:', error);
    res.status(500).json({ error: 'Error fetching exercise request' });
  }
};

/**
 * Get exercise requests by company
 * GET /api/v1/exercise-requests/company/:companyId
 */
exports.getExerciseRequestsByCompany = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { status } = req.query;

    // Issue #909: the :companyId path param was trusted outright, so a manager
    // could list another company's entire exercise pipeline.
    if (!assertCompanyParam(req, res, companyId)) return;

    const exerciseRequests = await ExerciseService.getExerciseRequestsByCompany(
      companyId,
      status
    );

    res.status(200).json(exerciseRequests);
  } catch (error) {
    console.error('Error fetching exercise requests:', error);
    res.status(500).json({ error: 'Error fetching exercise requests' });
  }
};

/**
 * Get exercise requests by stakeholder
 * GET /api/v1/exercise-requests/stakeholder/:stakeholderId
 */
exports.getExerciseRequestsByStakeholder = async (req, res) => {
  try {
    const { stakeholderId } = req.params;

    const exerciseRequests = await ExerciseService.getExerciseRequestsByStakeholder(
      stakeholderId
    );

    // Issue #909: this queried by stakeholderId alone with no company term, so
    // any privileged caller could read another tenant's stakeholder's exercise
    // history. The service has no company parameter, so filter the result to
    // the caller's own company rather than changing its signature.
    const callerCompanyId = resolveTargetCompanyId(req);
    const scoped = isAdminCaller(req)
      ? exerciseRequests
      : (exerciseRequests || []).filter(
          (r) => r && callerCompanyId && r.companyId === callerCompanyId
        );

    res.status(200).json(scoped);
  } catch (error) {
    console.error('Error fetching exercise requests:', error);
    res.status(500).json({ error: 'Error fetching exercise requests' });
  }
};

/**
 * Approve an exercise request
 * POST /api/v1/exercise-requests/:id/approve
 */
exports.approveExerciseRequest = async (req, res) => {
  try {
    // Issue #909: confirm the request belongs to the caller's company
    //  before reading it or transitioning its state.
    if (!(await resolveOwnedRequest(req, res))) return;

    const { id } = req.params;
    const { notes } = req.body;
    const approvedBy = req.user?.userId;

    const exerciseRequest = await ExerciseService.approveExerciseRequest(
      id,
      approvedBy,
      notes
    );

    res.status(200).json(exerciseRequest);
  } catch (error) {
    console.error('Error approving exercise request:', error);

    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('Can only approve')) {
      return res.status(400).json({ error: error.message });
    }

    res.status(500).json({ error: 'Error approving exercise request' });
  }
};

/**
 * Reject an exercise request
 * POST /api/v1/exercise-requests/:id/reject
 */
exports.rejectExerciseRequest = async (req, res) => {
  try {
    // Issue #909: confirm the request belongs to the caller's company
    //  before reading it or transitioning its state.
    if (!(await resolveOwnedRequest(req, res))) return;

    const { id } = req.params;
    const { reason } = req.body;
    const rejectedBy = req.user?.userId;

    if (!reason || reason.trim() === '') {
      return res.status(400).json({ error: 'Rejection reason is required' });
    }

    const exerciseRequest = await ExerciseService.rejectExerciseRequest(
      id,
      rejectedBy,
      reason
    );

    res.status(200).json(exerciseRequest);
  } catch (error) {
    console.error('Error rejecting exercise request:', error);

    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('Can only reject')) {
      return res.status(400).json({ error: error.message });
    }

    res.status(500).json({ error: 'Error rejecting exercise request' });
  }
};

/**
 * Process an approved exercise request
 * POST /api/v1/exercise-requests/:id/process
 */
exports.processExerciseRequest = async (req, res) => {
  try {
    // Issue #909: confirm the request belongs to the caller's company
    //  before reading it or transitioning its state.
    if (!(await resolveOwnedRequest(req, res))) return;

    const { id } = req.params;
    const processedBy = req.user?.userId;

    const exerciseRequest = await ExerciseService.processExerciseRequest(
      id,
      processedBy
    );

    res.status(200).json(exerciseRequest);
  } catch (error) {
    console.error('Error processing exercise request:', error);

    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('Can only process')) {
      return res.status(400).json({ error: error.message });
    }

    res.status(500).json({ error: 'Error processing exercise request' });
  }
};

/**
 * Complete a processed exercise request
 * POST /api/v1/exercise-requests/:id/complete
 */
exports.completeExerciseRequest = async (req, res) => {
  try {
    // Issue #909: confirm the request belongs to the caller's company
    //  before reading it or transitioning its state.
    if (!(await resolveOwnedRequest(req, res))) return;

    const { id } = req.params;
    const { certificateNumber, paymentReceived } = req.body;
    const completedBy = req.user?.userId;

    if (!certificateNumber) {
      return res.status(400).json({ error: 'Certificate number is required' });
    }

    const exerciseRequest = await ExerciseService.completeExerciseRequest(
      id,
      completedBy,
      { certificateNumber, paymentReceived }
    );

    res.status(200).json(exerciseRequest);
  } catch (error) {
    console.error('Error completing exercise request:', error);

    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('Can only complete')) {
      return res.status(400).json({ error: error.message });
    }

    res.status(500).json({ error: 'Error completing exercise request' });
  }
};

/**
 * Cancel an exercise request
 * POST /api/v1/exercise-requests/:id/cancel
 */
exports.cancelExerciseRequest = async (req, res) => {
  try {
    // Issue #909: confirm the request belongs to the caller's company
    //  before reading it or transitioning its state.
    if (!(await resolveOwnedRequest(req, res))) return;

    const { id } = req.params;
    const { reason } = req.body;
    const cancelledBy = req.user?.userId;

    const exerciseRequest = await ExerciseService.cancelExerciseRequest(
      id,
      cancelledBy,
      reason
    );

    res.status(200).json(exerciseRequest);
  } catch (error) {
    console.error('Error cancelling exercise request:', error);

    if (error.message.includes('not found')) {
      return res.status(404).json({ error: error.message });
    }
    if (error.message.includes('Cannot cancel')) {
      return res.status(400).json({ error: error.message });
    }

    res.status(500).json({ error: 'Error cancelling exercise request' });
  }
};

/**
 * Check exercise window validity
 * POST /api/v1/exercise-requests/check-window
 */
exports.checkExerciseWindow = async (req, res) => {
  try {
    // No company scoping here, deliberately (issue #909): this is a
    // stateless calculator over the exerciseWindow object supplied in the body.
    // It reads no stored record, so there is no tenant to compare
    // against. Stated explicitly so a later sweep does not read the
    // absence of a check as the same bug.
    const { exerciseWindow } = req.body;

    if (!exerciseWindow) {
      return res.status(400).json({ error: 'exerciseWindow is required' });
    }

    const result = ExerciseService.checkExerciseWindow(exerciseWindow);
    res.status(200).json(result);
  } catch (error) {
    console.error('Error checking exercise window:', error);
    res.status(500).json({ error: 'Error checking exercise window' });
  }
};

/**
 * Calculate exercise preview (tax estimates, costs)
 * POST /api/v1/exercise-requests/preview
 */
exports.calculateExercisePreview = async (req, res) => {
  try {
    // No company scoping here, deliberately (issue #909): this is a
    // stateless calculator over the share counts and prices supplied in the body.
    // It reads no stored record, so there is no tenant to compare
    // against. Stated explicitly so a later sweep does not read the
    // absence of a check as the same bug.
    const {
      sharesRequested,
      exercisePrice,
      currentFMV,
      optionType,
      employeeProfile
    } = req.body;

    // Validate required fields
    if (!sharesRequested || exercisePrice === undefined || currentFMV === undefined) {
      return res.status(400).json({
        error: 'sharesRequested, exercisePrice, and currentFMV are required'
      });
    }

    // Calculate exercise details
    const exerciseDetails = ExerciseService.calculateExerciseDetails({
      sharesRequested,
      exercisePrice,
      currentFMV
    });

    // Calculate tax estimate if employee profile provided
    let taxEstimate = null;
    if (employeeProfile && optionType) {
      const taxParams = {
        exercisePrice,
        fmvAtExercise: currentFMV,
        sharesExercised: sharesRequested,
        employeeProfile,
        ytdWages: employeeProfile.ytdWages || 0,
        ytdSocialSecurity: employeeProfile.ytdSocialSecurity || 0
      };

      if (optionType === 'ISO') {
        taxEstimate = TaxWithholdingService.calculateISOExerciseWithholding(taxParams);
      } else if (optionType === 'NSO') {
        taxEstimate = TaxWithholdingService.calculateNSOExerciseWithholding(taxParams);
      }
    }

    res.status(200).json({
      exerciseDetails,
      taxEstimate,
      preview: {
        totalCost: exerciseDetails.totalExerciseCost,
        estimatedTax: taxEstimate?.summary?.totalWithholding || 0,
        netValue: exerciseDetails.totalValue - exerciseDetails.totalExerciseCost -
          (taxEstimate?.summary?.totalWithholding || 0)
      }
    });
  } catch (error) {
    console.error('Error calculating exercise preview:', error);
    res.status(500).json({ error: 'Error calculating exercise preview' });
  }
};

/**
 * Get exercise summary by equity grant
 * GET /api/v1/exercise-requests/grant/:equityGrantId/summary
 */
exports.getExerciseSummaryByGrant = async (req, res) => {
  try {
    const { equityGrantId } = req.params;

    // Issue #909: keyed purely off the grant id, so a manager could read
    // another company's grant's exercise totals. The grant carries the
    // authoritative company, so resolve it and compare.
    if (!(await assertGrantOwnership(req, res, equityGrantId))) return;

    const summary = await ExerciseService.getExerciseSummaryByGrant(equityGrantId);

    res.status(200).json(summary);
  } catch (error) {
    console.error('Error fetching exercise summary:', error);
    res.status(500).json({ error: 'Error fetching exercise summary' });
  }
};

/**
 * Get exercises by equity grant
 * GET /api/v1/exercise-requests/grant/:equityGrantId
 */
exports.getExercisesByGrant = async (req, res) => {
  try {
    const { equityGrantId } = req.params;
    const { status } = req.query;

    // Issue #909: same grant-keyed gap as getExerciseSummaryByGrant.
    if (!(await assertGrantOwnership(req, res, equityGrantId))) return;

    const exercises = await ExerciseService.getExercisesByGrant(equityGrantId, status);

    res.status(200).json(exercises);
  } catch (error) {
    console.error('Error fetching exercises by grant:', error);
    res.status(500).json({ error: 'Error fetching exercises by grant' });
  }
};

/**
 * Validate partial exercise
 * POST /api/v1/exercise-requests/validate-partial
 */
exports.validatePartialExercise = async (req, res) => {
  try {
    const { equityGrantId, sharesRequested, vestedShares } = req.body;

    if (!equityGrantId || !sharesRequested || !vestedShares) {
      return res.status(400).json({
        error: 'equityGrantId, sharesRequested, and vestedShares are required'
      });
    }

    // Issue #909: the grant id came from the body with no company check.
    if (!(await assertGrantOwnership(req, res, equityGrantId))) return;

    const validation = await ExerciseService.validatePartialExercise(
      equityGrantId,
      sharesRequested,
      vestedShares
    );

    res.status(200).json(validation);
  } catch (error) {
    console.error('Error validating partial exercise:', error);
    res.status(500).json({ error: 'Error validating partial exercise' });
  }
};

/**
 * Get ISO exercises requiring Form 3921 for tax year
 * GET /api/v1/exercise-requests/company/:companyId/iso-exercises/:taxYear
 */
exports.getISOExercisesForTaxYear = async (req, res) => {
  try {
    const { companyId, taxYear } = req.params;

    // Issue #909: unchecked :companyId path param. This returns the ISO
    // exercises a company must file IRS Form 3921 for — employee names,
    // share counts and FMVs.
    if (!assertCompanyParam(req, res, companyId)) return;

    const exercises = await ExerciseService.getISOExercisesForTaxYear(
      companyId,
      parseInt(taxYear, 10)
    );

    res.status(200).json({
      companyId,
      taxYear: parseInt(taxYear, 10),
      exerciseCount: exercises.length,
      exercises
    });
  } catch (error) {
    console.error('Error fetching ISO exercises:', error);
    res.status(500).json({ error: 'Error fetching ISO exercises' });
  }
};

/**
 * Generate Form 3921 for completed ISO exercise
 * POST /api/v1/exercise-requests/:id/generate-form-3921
 */
exports.generateForm3921 = async (req, res) => {
  try {
    // Issue #909: confirm the request belongs to the caller's company
    //  before reading it or transitioning its state.
    if (!(await resolveOwnedRequest(req, res))) return;

    const { id } = req.params;
    const formData = req.body;
    const userId = req.user?.userId;

    const exerciseRequest = await ExerciseService.getExerciseRequestById(id);

    if (!exerciseRequest) {
      return res.status(404).json({ error: 'Exercise request not found' });
    }

    if (exerciseRequest.status !== 'completed') {
      return res.status(400).json({
        error: 'Form 3921 can only be generated for completed exercises'
      });
    }

    if (exerciseRequest.optionType !== 'ISO') {
      return res.status(400).json({
        error: 'Form 3921 is only required for ISO exercises'
      });
    }

    /**
     * Issue #1763: guard on the FORM ROWS, not only on the denormalised flag.
     *
     * `form3921Generated` can disagree with reality, and it did: the
     * write-back below used `exerciseRequest._id`, which is `undefined` on a
     * ZeroDB row (#1650/#1661/#1700), and `updateExerciseRequest` resolves the
     * record from that id and returns null on a falsy one. So the write-back
     * was DEAD CODE — the flag was never set, this guard could never arm, and
     * the endpoint minted a NEW federal tax information return on every single
     * call. No concurrency required.
     *
     * #1700 fixed exactly these two expressions on the service's own Form 3921
     * path and left this controller's copies, which is why it survived that
     * sweep.
     *
     * The row check is kept ALONGSIDE the flag rather than replacing it: the
     * flag is a free read on a record already in hand, so it short-circuits
     * the common case, while the row read is what makes the answer true.
     * Neither is a race guard — `generateForm3921` now derives a deterministic
     * formId so concurrent calls converge on one row (#1736's deterministic-id
     * branch). These two only avoid pointless work and give an accurate refusal.
     */
    const existingForms = await Form3921.findByExercise(
      exerciseRequest.exerciseRequestId || exerciseRequest.row_id
    );

    if (exerciseRequest.form3921Generated || existingForms.length > 0) {
      return res.status(400).json({
        error: 'Form 3921 has already been generated for this exercise',
        form3921Id: exerciseRequest.form3921Id || existingForms[0]?.formId || null
      });
    }

    const form3921 = await ExerciseService.generateForm3921(
      exerciseRequest,
      userId,
      formData
    );

    // Issue #1761: this write records the filing, and BOTH of its ids used to
    // be `undefined`.
    //
    // `exerciseRequest._id` — a ZeroDB row carries `row_id` and a business
    // `exerciseRequestId`, never `_id` (CLAUDE.md lesson 1). `form3921._id` —
    // `Form3921` is a ZeroDB model whose business id is `formId`
    // (`models/Form3921.js:17`, generated `f3921_${uuid}` at `:120`).
    //
    // WHY THIS WAS WORSE THAN A LOST LINK. The duplicate guard 14 lines up
    // (`if (exerciseRequest.form3921Generated)`) reads the field THIS write is
    // the only thing that sets. The write never landed, so the flag stayed
    // falsy forever, the guard never tripped, and `generateForm3921` above —
    // which succeeds, being called before the broken write — filed another
    // Form 3921 on every call. Unbounded duplicate IRS filings for one ISO
    // exercise, each answered 201.
    //
    // #1700 fixed the identical `form3921Id` link on the service's own path
    // (`services/exerciseService.js`), but this controller assembles it
    // independently — the #984/#1148 duplicated-logic shape, where a
    // correction to one copy never reaches the other.
    const recorded = await ExerciseService.updateExerciseRequest(
      rowKey(exerciseRequest, ['exerciseRequestId']),
      {
        form3921Id: rowKey(form3921, ['formId']),
        form3921Generated: true,
        form3921GeneratedAt: new Date()
      }
    );

    // #1761: do NOT report success for a filing that was not recorded. #1700
    // made `updateExerciseRequest` resolve first and return null on a miss, so
    // a failed record is now detectable here — and answering 201 anyway is
    // precisely what kept the duplicate-filing loop invisible. The `updateSAFE`
    // lesson from #1560: a save the caller is told happened and that did not.
    //
    // 500 rather than 404: the Form 3921 row HAS been created at this point, so
    // the request did not fail cleanly. The caller must know the system is in a
    // state needing attention, not retry into another duplicate filing.
    if (!recorded) {
      console.error(
        `[#1761] Form 3921 ${rowKey(form3921, ['formId'])} was created for exercise `
        + `${rowKey(exerciseRequest, ['exerciseRequestId'])} but could NOT be recorded on the `
        + 'exercise request; the duplicate guard will not trip on a retry'
      );
      return res.status(500).json({
        error: 'Form 3921 was generated but could not be recorded on the exercise request',
        form3921
      });
    }

    res.status(201).json({
      message: 'Form 3921 generated successfully',
      form3921
    });
  } catch (error) {
    console.error('Error generating Form 3921:', error);
    res.status(500).json({ error: 'Error generating Form 3921' });
  }
};
