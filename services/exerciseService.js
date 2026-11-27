/**
 * Exercise Service
 * Feature: Issue #79 - Build Exercise Management System
 *
 * Business logic for managing stock option exercise requests
 * including workflow transitions, tax calculations, and certificate generation.
 */
const ExerciseRequest = require('../models/ExerciseRequest');
const TaxWithholdingService = require('./taxWithholdingService');
const Form3921 = require('../models/Form3921');
const EquityGrant = require('../models/EquityGrant');
const VestingCalculatorService = require('./vestingCalculatorService');
const { numericField } = require('../utils/numericField');

/**
 * Issue #1700: reach an exercise request the way its rows are actually stored.
 *
 * THE BUG. Every single-record operation in this file addressed the request as
 * `{ _id: requestId }` — six reads via `ExerciseRequest.findById` and six
 * writes via `findOneAndUpdate`. **ZeroDB rows carry `row_id` and never `_id`**
 * (CLAUDE.md lesson 1), and `ZeroDBModel.findById` compares against `_id` in
 * BOTH of its halves: the server-side `findOne({ _id: id })` and the
 * client-side `_scanPagesFor((item) => item._id === id)` fallback
 * (`models/base/ZeroDBModel.js:659-670`). `ExerciseRequest` does not override
 * it — it re-exports the base binding (`models/ExerciseRequest.js:459`) — so
 * neither the business id nor the row_id could ever match.
 *
 * Reproduced against the real model and base with only the transport stubbed:
 *
 *     findById(exerciseRequestId)  -> null
 *     findById(row_id)             -> null
 *     findByExerciseRequestId(...) -> exr_1111-2222-3333   (the row IS there)
 *
 * All seven mounted routes in `routes/v1/exerciseRoutes.js` funnel through
 * `getExerciseRequestById` (the controller's `resolveOwnedRequest` runs the
 * #909 ownership check first), so approve/reject/process/complete/cancel and
 * both GET-by-id answered `404 Exercise request not found` for every caller
 * regardless of role or company. Functional break, not an access gap — the
 * whole option-exercise lifecycle was unreachable through the API.
 *
 * Same family as #1560 (six SAFE handlers keyed the write on the raw URL id)
 * and #1581 (avatar write keyed on the raw JWT userId), and the fix takes the
 * shape #1560 established: a resolver saying how a record is REACHED, and a
 * separate write key derived from the record that was actually FOUND rather
 * than from the URL. Keeping those two concerns apart is what stops the read
 * and the write disagreeing about what identifies the row — precisely the
 * defect that made #1560 unreproducible for three agents.
 *
 * ORDERING, and why business-id-first is correct HERE. `ExerciseRequest` mints
 * a unique `exerciseRequestId` (`exr_${uuid}`, `models/ExerciseRequest.js:34`
 * and `:172`), and that is the id the API returns and receives. #1650's
 * warning is that business-id-first is WRONG for a model absent from
 * `databaseAdapter._businessIdField`, because the adapter's `_resolveById`
 * would then try the prefixed id as an `_id`, miss, and return null — a silent
 * no-op in place of a loud throw (#1007). I checked: `ExerciseRequest` is
 * indeed absent from that map. The warning still does not apply, and the
 * reason is the part worth recording — `ExerciseRequest` is a `ZeroDBModel`,
 * not a `databaseAdapter` model, so `_resolveById` and its fixed list are
 * never consulted on this path at all. The ordering is decided by this
 * resolver alone, and both branches below are real lookups against real
 * columns, so neither can degrade into a no-op.
 *
 * Resolution is about reach, not permission: `exerciseController`'s
 * `resolveOwnedRequest` still runs `assertCompanyOwnership` on whatever this
 * returns, so widening the lookup does not widen access (the way #1142 did).
 *
 * @param {string} requestId - `exerciseRequestId` or ZeroDB `row_id`
 * @returns {Promise<Object|null>} The request row, or null
 */
async function resolveExerciseRequest(requestId) {
  if (!requestId) return null;

  if (typeof ExerciseRequest.findByExerciseRequestId === 'function') {
    const byBusinessId = await Promise.resolve(
      ExerciseRequest.findByExerciseRequestId(requestId)
    ).catch(() => null);
    if (byBusinessId) return byBusinessId;
  }

  // Throw-safe and tolerant of a model double that does not expose `findOne`,
  // for the reason `safeController.resolveSafe` documents: a boundary that
  // answers 500 where it should answer 404 is a boundary whose tests have
  // stopped checking it.
  if (typeof ExerciseRequest.findOne !== 'function') return null;
  const byRowId = await Promise.resolve(
    ExerciseRequest.findOne({ row_id: requestId })
  ).catch(() => null);
  return byRowId || null;
}

/**
 * Issue #1700: the filter a WRITE must be keyed on, taken from the record
 * `resolveExerciseRequest` actually found rather than from the URL.
 *
 * The six writes in this file were keyed on an `_id` filter built from the raw
 * caller id, which resolves through `ZeroDBModel.findOneAndUpdate` -> `this.findOne(query)`
 * (`models/base/ZeroDBModel.js:1028`) — the same `_id`-only path as the reads.
 * Fixing only the reads would have moved the failure one line down rather than
 * closing it, which is why both halves land in one change.
 *
 * Prefers `exerciseRequestId`: it is the model's declared unique key
 * (`models/ExerciseRequest.js:34`) and what every other finder on the model
 * filters by. Falls back to `row_id` for a row that somehow lacks one.
 *
 * The last resort deliberately re-keys the caller's id as `exerciseRequestId`
 * rather than emitting `{ row_id: undefined }`: #1033 records that an
 * undefined value in a filter object serialises away, leaving an EMPTY filter
 * that matches every row in the table — on a write, across every tenant. A
 * filter that cannot match is the correct failure here; one that matches
 * everything is not.
 *
 * Lookup-key change only, never an access change: every caller is already past
 * `assertCompanyOwnership` on the resolved record before this is used.
 *
 * @param {Object} request - The resolved exercise request row
 * @param {string} fallbackId - The caller-supplied id
 * @returns {Object} A filter addressing exactly that row
 */
function writeFilterFor(request, fallbackId) {
  if (request?.exerciseRequestId) {
    return { exerciseRequestId: request.exerciseRequestId };
  }
  if (request?.row_id) {
    return { row_id: request.row_id };
  }
  return { exerciseRequestId: fallbackId };
}

class ExerciseService {
  /**
   * Resolve the authoritative exercisable-share count for a grant (issue #936).
   *
   * The previous validation was self-referential: `grantTotalShares` and
   * `vestedShares` both arrived from req.body and were compared against each
   * other, and the whole check sat behind `if (grantTotalShares !== undefined)`
   * so a caller could skip it entirely by omitting the field. Nothing in this
   * file ever loaded the EquityGrant, so a request claiming
   * `vestedShares: 999999` — or claiming nothing at all — could be approved and
   * completed, issuing real shares beyond what the stakeholder had vested.
   *
   * This reads the grant, computes vested shares from the grant's OWN vesting
   * schedule via the existing VestingCalculatorService, and subtracts what the
   * grant itself records as already exercised. Every number comes from the
   * database, none from the request body.
   *
   * @param {string} equityGrantId - The grant's business id (grantId)
   * @returns {Promise<Object>} { grant, totalShares, vestedShares,
   *   previouslyExercised, availableShares }
   * @throws {Error} 'Equity grant not found' when the grant does not exist
   */
  static async resolveGrantExercisableShares(equityGrantId) {
    const grant = await EquityGrant.findByGrantId(equityGrantId);
    if (!grant) {
      throw new Error('Equity grant not found');
    }

    const totalShares = grant.numberOfShares || 0;
    const schedule = grant.vestingSchedule || {};

    // A grant with no vesting start date is treated as fully vested, which is
    // how single-tranche and founder grants are recorded here.
    let vestedShares = totalShares;
    if (schedule.vestingStartDate) {
      const vesting = VestingCalculatorService.calculateVestedShares({
        totalShares,
        vestingStartDate: schedule.vestingStartDate,
        cliffPeriodMonths: schedule.cliffMonths ?? schedule.cliffPeriodMonths ?? 12,
        vestingPeriodMonths: schedule.vestingPeriodMonths ?? 48,
        vestingFrequency: schedule.vestingFrequency || 'monthly'
      });
      vestedShares = vesting.vestedShares;
    }

    // Prefer the grant's own exercisedShares counter, which
    // EquityGrant.recordExercise() maintains, and fall back to summing this
    // service's request history when that counter is absent on older rows.
    let previouslyExercised = grant.exercisedShares;
    if (previouslyExercised === undefined || previouslyExercised === null) {
      const summary = await this.getExerciseSummaryByGrant(equityGrantId);
      previouslyExercised = summary.totalExercisedShares || 0;
    }

    const availableShares = Math.max(0, vestedShares - previouslyExercised);

    return { grant, totalShares, vestedShares, previouslyExercised, availableShares };
  }
  /**
   * Create a new exercise request
   * @param {Object} requestData - Exercise request data
   * @returns {Promise<Object>} Created exercise request
   */
  static async createExerciseRequest(requestData) {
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
      requestedBy,
      exerciseWindow,
      notes
      // Issue #936: grantTotalShares and vestedShares used to be read from
      // here and compared against each other. They are no longer destructured
      // at all, so a client cannot influence the available-shares figure even
      // by sending them.
    } = requestData;

    // Validation
    if (!sharesRequested || sharesRequested <= 0) {
      throw new Error('Shares requested must be greater than zero');
    }

    if (exercisePrice < 0) {
      throw new Error('Exercise price cannot be negative');
    }

    // Issue #936: validate against the REAL grant, always — not against
    // client-supplied numbers, and not only when the client opted in by
    // sending grantTotalShares. The grant is loaded and its vested count
    // computed from its own schedule, so sharesRequested is checked against
    // the authoritative figure. Any client-supplied grantTotalShares /
    // vestedShares in the request body are deliberately ignored.
    const authoritative = await this.resolveGrantExercisableShares(equityGrantId);

    if (sharesRequested > authoritative.availableShares) {
      throw new Error(
        `Cannot exercise ${sharesRequested} shares. Only ${authoritative.availableShares} shares available.`
      );
    }

    // Issue #1234: the same lesson as #936, applied to PRICE rather than
    // quantity. #936 stopped the caller setting its own share ceiling but left
    // `exercisePrice` entirely unchecked — the only guard was "not negative",
    // so 0.01 against a $10.00 strike was accepted and
    // `totalExerciseCost = exercisePrice * sharesRequested` recorded a cost
    // 1000x too low. That figure lands in the grant's permanent
    // exerciseHistory, which is what Form 3921 and the cap table's cost basis
    // are built from, so it is a durable tax-reporting defect rather than a
    // one-off mischarge.
    //
    // The grant was already loaded above; `strikePrice` simply was never read.
    const rawAuthoritativePrice = authoritative.grant?.strikePrice;

    // A grant with no strike price is refused rather than priced from the
    // request body. Per #1189 the ZeroDB base model never enforces schema
    // `required`, so such a row CAN reach here despite the schema declaring it
    // — and falling back to the caller's number would reinstate this exact bug
    // for precisely the rows where the authoritative value is missing.
    //
    // Issue #1952: this gate used to read
    //   `typeof authoritativePrice !== 'number' || !Number.isFinite(...)`
    // which is #1809 verbatim, in a file that fix did not reach. Neither
    // `typeof === 'number'` nor `Number.isFinite` COERCES, so a stored
    // `'0.50'` — the NORMAL shape for a real grant, per #1220 — was refused,
    // and a fully vested, fully owned, valid exercise returned a 500 claiming
    // the grant had no usable strike price when it plainly had one. No
    // workaround existed for the caller.
    //
    // The shape below is the one proven in models/EquityGrant.js:432-440: a
    // presence/TYPE gate SEPARATE from the coercion. Do not "simplify" it to a
    // bare `numericField(raw, null)` — that returns a finite 0 for `null`,
    // `''`, `'   '`, `false` and `[]`, so a grant with a MISSING strike price
    // would silently price the exercise at $0 and write a wrong cost basis into
    // the permanent exerciseHistory that Form 3921 and the cap table's cost
    // basis are built from. Invisible rather than loud, on filed tax data. A
    // test asserts this gate is still here.
    const priceIsUsableShape = typeof rawAuthoritativePrice === 'number'
      || (typeof rawAuthoritativePrice === 'string' && rawAuthoritativePrice.trim() !== '');
    const authoritativePrice = priceIsUsableShape
      ? numericField(rawAuthoritativePrice, null)
      : null;

    if (authoritativePrice === null) {
      throw new Error(
        `Grant ${equityGrantId} has no usable strike price; cannot price an exercise against it`
      );
    }

    // Omitting exercisePrice is the preferred shape for callers: the server
    // already knows the price, so restating it is pure risk. When it IS sent,
    // it must match — compared by numeric VALUE, since clients legitimately
    // submit form fields as strings ('10' must pass, '0.01' must not).
    if (exercisePrice !== undefined && exercisePrice !== null) {
      const supplied = typeof exercisePrice === 'number' ? exercisePrice : Number(exercisePrice);

      if (!Number.isFinite(supplied)) {
        throw new Error('Exercise price must be a number');
      }

      // Tolerance rather than ===, because a price that round-trips through
      // JSON/decimal arithmetic can differ in the last bit while being the
      // same money. A half-cent window is far tighter than any real pricing
      // error and nowhere near the 1000x discrepancy this closes.
      if (Math.abs(supplied - authoritativePrice) > 0.005) {
        throw new Error(
          `Exercise price ${supplied} does not match the grant's strike price ${authoritativePrice}`
        );
      }
    }

    const partialExerciseData = {
      grantTotalShares: authoritative.totalShares,
      previouslyExercised: authoritative.previouslyExercised,
      vestedShares: authoritative.vestedShares,
      remainingExercisable: authoritative.availableShares - sharesRequested,
      isPartialExercise: sharesRequested < authoritative.availableShares
    };

    // Calculate exercise details
    // Issue #1234: pass the GRANT's price, not the caller's. Even though the
    // two are now verified equal, deriving the recorded figures from the
    // authoritative value means a future loosening of the comparison above
    // cannot silently put a client number back into the cap table.
    const exerciseDetails = this.calculateExerciseDetails({
      sharesRequested,
      exercisePrice: authoritativePrice,
      currentFMV
    });

    // Create the exercise request via model's create method
    return await ExerciseRequest.create({
      companyId,
      stakeholderId,
      equityGrantId,
      optionType,
      exerciseDetails: {
        sharesRequested,
        // Issue #1234: was the caller's raw `exercisePrice`. This is the field
        // completeExerciseRequest later hands to EquityGrant.recordExercise,
        // so persisting the client value here was how an unchecked number
        // reached the permanent cap-table record in the first place.
        exercisePrice: authoritativePrice,
        currentFMV,
        ...exerciseDetails,
        ...partialExerciseData
      },
      exerciseWindow,
      paymentMethod,
      employeeProfile,
      status: 'pending',
      requestedBy,
      requestedAt: new Date(),
      notes
    });
  }

  /**
   * Get exercise summary by grant
   * @param {string} equityGrantId - Equity grant ID
   * @returns {Promise<Object>} Exercise summary
   */
  static async getExerciseSummaryByGrant(equityGrantId) {
    return await ExerciseRequest.getExerciseSummaryByGrant(equityGrantId);
  }

  /**
   * Validate partial exercise
   * @param {string} equityGrantId - Equity grant ID
   * @param {number} sharesRequested - Shares to exercise
   * @param {number} vestedShares - Total vested shares
   * @returns {Promise<Object>} Validation result
   */
  static async validatePartialExercise(equityGrantId, sharesRequested, vestedShares) {
    // Issue #936: vestedShares arrived from the caller and set the ceiling it
    // was then validated against, so this endpoint would confirm any exercise
    // size the caller cared to claim. The real grant decides now; the
    // vestedShares argument is accepted for signature compatibility and
    // deliberately unused.
    const authoritative = await this.resolveGrantExercisableShares(equityGrantId);
    const previouslyExercised = authoritative.previouslyExercised;
    const availableShares = authoritative.availableShares;

    return {
      isValid: sharesRequested <= availableShares,
      availableShares,
      previouslyExercised,
      sharesRequested,
      remaining: availableShares - sharesRequested,
      message: sharesRequested > availableShares
        ? `Cannot exercise ${sharesRequested} shares. Only ${availableShares} shares available.`
        : null
    };
  }

  /**
   * Approve an exercise request
   * @param {string} requestId - Exercise request ID
   * @param {string} approvedBy - User ID of approver
   * @param {string} notes - Approval notes
   * @returns {Promise<Object>} Updated exercise request
   */
  static async approveExerciseRequest(requestId, approvedBy, notes = '') {
    const exerciseRequest = await resolveExerciseRequest(requestId);

    if (!exerciseRequest) {
      throw new Error('Exercise request not found');
    }

    if (exerciseRequest.status !== 'pending') {
      throw new Error('Can only approve pending requests');
    }

    return await ExerciseRequest.findOneAndUpdate(
      writeFilterFor(exerciseRequest, requestId),
      {
        status: 'approved',
        approvedBy,
        approvedAt: new Date().toISOString(),
        approvalNotes: notes
      }
    );
  }

  /**
   * Reject an exercise request
   * @param {string} requestId - Exercise request ID
   * @param {string} rejectedBy - User ID of rejector
   * @param {string} reason - Rejection reason (required)
   * @returns {Promise<Object>} Updated exercise request
   */
  static async rejectExerciseRequest(requestId, rejectedBy, reason) {
    if (!reason || reason.trim() === '') {
      throw new Error('Rejection reason is required');
    }

    const exerciseRequest = await resolveExerciseRequest(requestId);

    if (!exerciseRequest) {
      throw new Error('Exercise request not found');
    }

    if (exerciseRequest.status !== 'pending') {
      throw new Error('Can only reject pending requests');
    }

    return await ExerciseRequest.findOneAndUpdate(
      writeFilterFor(exerciseRequest, requestId),
      {
        status: 'rejected',
        rejectedBy,
        rejectedAt: new Date().toISOString(),
        rejectionReason: reason
      }
    );
  }

  /**
   * Process an approved exercise request (calculate taxes, prepare for settlement)
   * @param {string} requestId - Exercise request ID
   * @param {string} processedBy - User ID of processor
   * @returns {Promise<Object>} Updated exercise request with tax calculations
   */
  static async processExerciseRequest(requestId, processedBy) {
    const exerciseRequest = await resolveExerciseRequest(requestId);

    if (!exerciseRequest) {
      throw new Error('Exercise request not found');
    }

    if (exerciseRequest.status !== 'approved') {
      throw new Error('Can only process approved requests');
    }

    // Calculate tax withholding based on option type
    let taxResult;
    const { exerciseDetails, employeeProfile, optionType } = exerciseRequest;

    const taxParams = {
      exercisePrice: exerciseDetails.exercisePrice,
      fmvAtExercise: exerciseDetails.currentFMV,
      sharesExercised: exerciseDetails.sharesRequested,
      employeeProfile: employeeProfile || {
        filingStatus: 'single',
        stateCode: 'CA',
        additionalWithholding: 0,
        isSubjectToAMT: false
      },
      ytdWages: employeeProfile?.ytdWages || 0,
      ytdSocialSecurity: employeeProfile?.ytdSocialSecurity || 0
    };

    if (optionType === 'ISO') {
      taxResult = TaxWithholdingService.calculateISOExerciseWithholding(taxParams);
    } else if (optionType === 'NSO') {
      taxResult = TaxWithholdingService.calculateNSOExerciseWithholding(taxParams);
    } else {
      // Default calculation for other types
      taxResult = TaxWithholdingService.getWithholdingEstimate({
        eventType: 'nso_exercise',
        ...taxParams
      });
    }

    // Calculate shares to withhold for sell-to-cover if applicable
    const sharesToWithhold = exerciseRequest.paymentMethod === 'cashless'
      ? TaxWithholdingService.calculateSharesToWithhold(
          taxResult.summary.totalWithholding,
          exerciseDetails.currentFMV
        )
      : 0;

    // Build tax withholding data
    const taxWithholding = {
      calculated: true,
      totalWithholding: taxResult.summary.totalWithholding,
      federalWithholding: taxResult.summary.federalWithholding,
      stateWithholding: taxResult.summary.stateWithholding,
      socialSecurityWithholding: taxResult.summary.socialSecurityWithholding,
      medicareWithholding: taxResult.summary.medicareWithholding,
      additionalMedicare: taxResult.summary.additionalMedicare || 0,
      amtWithholding: optionType === 'ISO' ? taxResult.summary.totalWithholding : 0,
      sharesToWithhold,
      withholdingMethod: exerciseRequest.paymentMethod === 'cashless' ? 'sell_to_cover' : 'cash'
    };

    return await ExerciseRequest.findOneAndUpdate(
      writeFilterFor(exerciseRequest, requestId),
      {
        taxWithholding,
        status: 'processed',
        processedBy,
        processedAt: new Date().toISOString()
      }
    );
  }

  /**
   * Complete an exercise request (issue shares, generate certificate)
   * @param {string} requestId - Exercise request ID
   * @param {string} completedBy - User ID
   * @param {Object} certificateInfo - Certificate information
   * @returns {Promise<Object>} Completed exercise request
   */
  static async completeExerciseRequest(requestId, completedBy, certificateInfo) {
    const exerciseRequest = await resolveExerciseRequest(requestId);

    if (!exerciseRequest) {
      throw new Error('Exercise request not found');
    }

    if (exerciseRequest.status !== 'processed') {
      throw new Error('Can only complete processed requests');
    }

    // Issue #936: re-validate against the real grant at completion time, not
    // only at creation. Approval, processing and completion were pure
    // state-machine transitions with no re-check, so a request created when
    // shares were available could still be completed after another exercise
    // had consumed them. This is the point at which real shares are issued, so
    // it is the point that must be right.
    const sharesToIssue = exerciseRequest.exerciseDetails?.sharesRequested || 0;
    const atCompletion = await this.resolveGrantExercisableShares(
      exerciseRequest.equityGrantId
    );
    if (sharesToIssue > atCompletion.availableShares) {
      throw new Error(
        `Cannot exercise ${sharesToIssue} shares. Only ${atCompletion.availableShares} shares available.`
      );
    }

    // Generate certificate data
    const certificateData = this.generateCertificateData(
      exerciseRequest,
      certificateInfo.certificateNumber
    );

    const updateData = {
      certificateData,
      status: 'completed',
      completedBy,
      completedAt: new Date().toISOString()
    };

    // Mark payment as received if applicable
    if (certificateInfo.paymentReceived !== false) {
      updateData.payment = {
        paymentReceived: true,
        paymentAmount: exerciseRequest.exerciseDetails.totalExerciseCost,
        paymentDate: new Date().toISOString(),
        paymentMethod: exerciseRequest.paymentMethod
      };
    }

    // Generate Form 3921 for ISO exercises (required by IRS)
    if (exerciseRequest.optionType === 'ISO' && certificateInfo.generateForm3921 !== false) {
      try {
        // Use the merged data for form generation (since we have completedAt now)
        const mergedRequest = { ...exerciseRequest, ...updateData };
        const form3921 = await this.generateForm3921(mergedRequest, completedBy, certificateInfo);
        if (form3921) {
          // #1700: was `form3921._id`. `Form3921` is a ZeroDB model
          // (`models/Form3921.js:104`) whose rows carry `row_id` and a unique
          // business id `formId` (`:17`, auto-generated `f3921_${uuid}` at
          // `:120`) — never `_id`. So this stored `undefined`, and because
          // `undefined` merges silently rather than throwing, an ISO exercise
          // and the Form 3921 that reports it to the IRS ended up with no link
          // in either direction (the reverse link is fixed in
          // `generateForm3921` below). `form3921Generated: true` was still set,
          // so the record asserted a filing exists while holding no way to
          // reach it. Form 3921 is an IRS requirement for every ISO exercise;
          // this is the audit trail tying a filing to the exercise it reports.
          updateData.form3921Id = form3921.formId || form3921.row_id || null;
          updateData.form3921Generated = true;
          updateData.form3921GeneratedAt = new Date().toISOString();
        }
      } catch (error) {
        // Log error but don't fail the completion
        console.error('Error generating Form 3921:', error);
      }
    }

    const completed = await ExerciseRequest.findOneAndUpdate(
      writeFilterFor(exerciseRequest, requestId),
      updateData
    );

    // Issue #936: record the exercise against the grant itself. Nothing in
    // this codebase called EquityGrant.recordExercise(), so exercisedShares
    // stayed 0 forever and the grant's own counter never reflected reality —
    // meaning a fully-exercised grant could be exercised again. recordExercise
    // also flips the grant to 'exercised' once it is used up, and independently
    // refuses to exceed numberOfShares.
    // Issue #1234: exercisePrice and totalCost are deliberately NOT passed any
    // more. They used to be forwarded from exerciseDetails — which is where the
    // client-supplied, unvalidated price arrived — and recordExercise PREFERRED
    // them over the grant's own strikePrice. recordExercise now reads the price
    // from the grant and derives the cost itself, so forwarding them would be
    // dead weight that still reads as though it sets the recorded amounts.
    try {
      await EquityGrant.recordExercise(exerciseRequest.equityGrantId, {
        sharesExercised: sharesToIssue,
        paymentMethod: exerciseRequest.paymentMethod,
        notes: `Exercise request ${requestId}`
      });
    } catch (error) {
      // The request is already marked completed at this point. Surface this
      // loudly rather than silently leaving the grant's counter behind — a
      // divergence here is a cap-table integrity problem.
      console.error(
        `CRITICAL: exercise request ${requestId} completed but EquityGrant.recordExercise failed for grant ${exerciseRequest.equityGrantId}:`,
        error.message
      );
    }

    return completed;
  }

  /**
   * Generate Form 3921 for ISO exercise
   * @param {Object} exerciseRequest - Completed exercise request
   * @param {string} userId - User ID
   * @param {Object} formData - Additional form data (company/employee info)
   * @returns {Promise<Object|null>} Created Form 3921 or null
   */
  static async generateForm3921(exerciseRequest, userId, formData = {}) {
    if (exerciseRequest.optionType !== 'ISO') {
      return null;
    }

    // Issue #1700: this was `exerciseRequest.completedAt.getFullYear()`, and
    // `completedAt` is ALWAYS an ISO string — `completeExerciseRequest` writes
    // it as `new Date().toISOString()` (see `updateData` above), and a ZeroDB
    // row round-trips through JSON, so it can never arrive as a `Date`.
    // Strings have no `getFullYear`, so this threw `TypeError` on **every ISO
    // exercise**, the only kind of exercise that reaches this function at all
    // (the `optionType !== 'ISO'` guard three lines up returns early otherwise).
    //
    // The throw was invisible because `completeExerciseRequest`'s call site
    // wraps it in `try { … } catch { console.error(…) }` with the deliberate
    // comment "Log error but don't fail the completion" — a reasonable choice
    // for a genuinely optional artefact, which turned a 100% failure into a
    // log line. So the exercise completed, the API answered 200, and the IRS
    // Form 3921 that every ISO exercise is legally required to have was never
    // created. Not a missing link this time: a missing filing.
    //
    // Parsed defensively rather than assuming the string form, because the
    // caller passes a MERGED object (`{ ...exerciseRequest, ...updateData }`)
    // and a future caller could legitimately hand over a real `Date`.
    const completedAt = exerciseRequest.completedAt
      ? new Date(exerciseRequest.completedAt)
      : null;
    const taxYear = completedAt && !Number.isNaN(completedAt.getTime())
      ? completedAt.getFullYear()
      : new Date().getFullYear();

    const form3921Data = {
      taxYear,
      companyId: exerciseRequest.companyId,
      employeeId: exerciseRequest.stakeholderId,
      transferor: formData.transferor || {
        name: formData.companyName || 'Company Name Required',
        ein: formData.companyEIN || '00-0000000',
        address: formData.companyAddress || {
          street: 'Address Required',
          city: 'City',
          state: 'CA',
          zipCode: '00000'
        }
      },
      transferee: formData.transferee || {
        name: formData.employeeName || 'Employee Name Required',
        ssn: formData.employeeSSN || '000-00-0000',
        address: formData.employeeAddress || {
          street: 'Address Required',
          city: 'City',
          state: 'CA',
          zipCode: '00000'
        }
      },
      exerciseDetails: {
        grantDate: formData.grantDate || exerciseRequest.createdAt,
        exerciseDate: exerciseRequest.completedAt || new Date(),
        exercisePrice: exerciseRequest.exerciseDetails.exercisePrice,
        fmvOnExercise: exerciseRequest.exerciseDetails.currentFMV,
        sharesTransferred: exerciseRequest.exerciseDetails.sharesRequested
      },
      optionGrantId: exerciseRequest.equityGrantId,
      // #1700: was `exerciseRequest._id`, which is `undefined` on a ZeroDB row
      // — the reverse half of the broken Form 3921 link. `exerciseRequestId`
      // is the model's declared unique key (`models/ExerciseRequest.js:34`)
      // and the id the API speaks, so it is what a filing should name.
      optionExerciseId: exerciseRequest.exerciseRequestId
        || exerciseRequest.row_id
        || null,
      status: 'draft',
      createdBy: userId
    };

    /**
     * Issue #1763: a formId DERIVED from the exercise, not a fresh uuid.
     *
     * Form 3921 is a federal tax information return and there must be at most
     * one per ISO exercise. That invariant was protected by check-then-act —
     * read `form3921Generated`, create, then set the flag — with nothing held
     * between the read and the write. `formId` was `f3921_${uuidv4()}` on every
     * call, so two concurrent completions had nothing to collide on, and
     * ZeroDB offers no unique constraint (#1736).
     *
     * A duplicate here is not a cosmetic row: the employee receives two
     * statements reporting the same AMT-triggering spread, and the company's
     * Copy A transmittal double-reports taxable income. Correcting a filed
     * information return requires an amended filing, so it does not self-heal.
     *
     * This takes #1736's DETERMINISTIC ID branch rather than its
     * write/verify/both-withdraw dance, because it is available here and is
     * strictly better: two concurrent writes resolve to ONE row id, so the
     * second is an overwrite rather than a duplicate. No verify round-trip, no
     * withdrawal, and — unlike a guard — correctness does not depend on
     * winning a race. Measured in
     * tests/security/form3921DuplicateFiling.test.js: a guard that reads the
     * ROWS still duplicates, while this converges with no guard at all.
     *
     * Falls back to a uuid only when the exercise carries neither id, which
     * would mean an unidentifiable exercise. A uuid is the safer failure mode
     * there: a FIXED fallback string would make two different exercises
     * overwrite each other's filing, which is worse than a duplicate.
     */
    const exerciseKey = exerciseRequest.exerciseRequestId || exerciseRequest.row_id;
    if (exerciseKey) {
      form3921Data.formId = `f3921_${exerciseKey}`;
    }

    try {
      return await Form3921.create(form3921Data);
    } catch (error) {
      console.error('Error creating Form 3921:', error);
      throw error;
    }
  }

  /**
   * Get ISO exercises requiring Form 3921 for a tax year
   * @param {string} companyId - Company ID
   * @param {number} taxYear - Tax year
   * @returns {Promise<Array>} ISO exercises
   */
  static async getISOExercisesForTaxYear(companyId, taxYear) {
    return await ExerciseRequest.getISOExercisesForTaxYear(companyId, taxYear);
  }

  /**
   * Get exercises by equity grant
   * @param {string} equityGrantId - Equity grant ID
   * @param {string} status - Optional status filter
   * @returns {Promise<Array>} Exercise requests
   */
  static async getExercisesByGrant(equityGrantId, status = null) {
    return await ExerciseRequest.findByEquityGrant(equityGrantId, status);
  }

  /**
   * Cancel an exercise request
   * @param {string} requestId - Exercise request ID
   * @param {string} cancelledBy - User ID
   * @param {string} reason - Cancellation reason
   * @returns {Promise<Object>} Cancelled exercise request
   */
  static async cancelExerciseRequest(requestId, cancelledBy, reason) {
    const exerciseRequest = await resolveExerciseRequest(requestId);

    if (!exerciseRequest) {
      throw new Error('Exercise request not found');
    }

    if (['processed', 'completed'].includes(exerciseRequest.status)) {
      throw new Error('Cannot cancel processed or completed requests');
    }

    return await ExerciseRequest.findOneAndUpdate(
      writeFilterFor(exerciseRequest, requestId),
      {
        status: 'cancelled',
        cancelledBy,
        cancelledAt: new Date().toISOString(),
        cancellationReason: reason
      }
    );
  }

  /**
   * Get exercise request by ID
   * @param {string} requestId - Exercise request ID
   * @returns {Promise<Object|null>} Exercise request or null
   */
  static async getExerciseRequestById(requestId) {
    // #1700: this is the read the controller's `resolveOwnedRequest` calls
    // first on all seven routes, so it is the single point at which the whole
    // lifecycle was 404-ing.
    return await resolveExerciseRequest(requestId);
  }

  /**
   * Get exercise requests by stakeholder
   * @param {string} stakeholderId - Stakeholder ID
   * @returns {Promise<Array>} Exercise requests
   */
  static async getExerciseRequestsByStakeholder(stakeholderId) {
    return await ExerciseRequest.find(
      { stakeholderId },
      { sort: { requestedAt: -1 } }
    );
  }

  /**
   * Get exercise requests by company
   * @param {string} companyId - Company ID
   * @param {string} status - Optional status filter
   * @returns {Promise<Array>} Exercise requests
   */
  static async getExerciseRequestsByCompany(companyId, status = null) {
    const query = { companyId };
    if (status) {
      query.status = status;
    }
    return await ExerciseRequest.find(query, { sort: { requestedAt: -1 } });
  }

  /**
   * Update an exercise request by ID
   * @param {string} requestId - Exercise request ID
   * @param {Object} updateData - Fields to update
   * @returns {Promise<Object>} Updated exercise request
   */
  static async updateExerciseRequest(requestId, updateData) {
    // #1700: the only write in this file with no prior read of its own, so it
    // resolves the record before deriving the key rather than filtering on the
    // caller's id directly. Returning null on a miss (instead of letting an
    // unmatched filter report a phantom success) is the #1560 lesson from
    // `updateSAFE`, which answered 200 with a re-read, unchanged record and
    // showed the user a save that had silently not happened.
    const exerciseRequest = await resolveExerciseRequest(requestId);
    if (!exerciseRequest) {
      return null;
    }

    return await ExerciseRequest.findOneAndUpdate(
      writeFilterFor(exerciseRequest, requestId),
      updateData
    );
  }

  /**
   * Check if exercise is within valid window
   * @param {Object} exerciseWindow - Exercise window configuration
   * @returns {Object} Validation result with isValid and reason
   */
  static checkExerciseWindow(exerciseWindow) {
    const now = new Date();

    if (!exerciseWindow) {
      return { isValid: true, reason: null };
    }

    // Check if in blackout period
    if (exerciseWindow.windowType === 'blackout') {
      return {
        isValid: false,
        reason: 'Exercise is currently in a blackout period'
      };
    }

    // Check if window has started
    if (exerciseWindow.windowStart && new Date(exerciseWindow.windowStart) > now) {
      return {
        isValid: false,
        reason: 'Exercise window is not yet open'
      };
    }

    // Check if window has closed
    if (exerciseWindow.windowEnd && new Date(exerciseWindow.windowEnd) < now) {
      return {
        isValid: false,
        reason: 'Exercise window has closed'
      };
    }

    // Check grant expiration
    if (exerciseWindow.grantExpirationDate && new Date(exerciseWindow.grantExpirationDate) < now) {
      return {
        isValid: false,
        reason: 'Grant has expired'
      };
    }

    return { isValid: true, reason: null };
  }

  /**
   * Calculate exercise details (spread, costs, etc.)
   * @param {Object} params - Calculation parameters
   * @returns {Object} Calculated exercise details
   */
  static calculateExerciseDetails(params) {
    const { sharesRequested, exercisePrice, currentFMV } = params;

    const spread = currentFMV - exercisePrice;
    const totalSpread = spread * sharesRequested;
    const totalExerciseCost = exercisePrice * sharesRequested;
    const totalValue = currentFMV * sharesRequested;
    const isUnderwater = spread < 0;

    return {
      spread,
      totalSpread,
      totalExerciseCost,
      totalValue,
      isUnderwater
    };
  }

  /**
   * Generate certificate data for completed exercise
   * @param {Object} exerciseRequest - Exercise request document
   * @param {string} certificateNumber - Certificate number
   * @returns {Object} Certificate data
   */
  static generateCertificateData(exerciseRequest, certificateNumber) {
    const sharesRequested = exerciseRequest.exerciseDetails.sharesRequested;
    const sharesToWithhold = exerciseRequest.taxWithholding?.sharesToWithhold || 0;
    const sharesIssued = sharesRequested - sharesToWithhold;

    // Issue #1961: the last gate before a share count becomes a printed
    // certificate. A corrupted withholding figure upstream (#1952) produced
    // sharesToWithhold of 413,052,021 against a 100,000-share exercise, and
    // this function returned sharesIssued of -412,952,021 without complaint.
    //
    // Asserted on the INVARIANT, not on the cause: a certificate can never
    // issue a negative number of shares, whatever arithmetic produced it. That
    // is why this is worth having even though #1952 fixes the known cause —
    // the postcondition still holds for a cause nobody has predicted, and this
    // call chain terminates at a printed certificate, so there is no later
    // moment at which somebody notices. Mutation-tested independently of
    // #1952's coercion (#1898: a producer fix masks a consumer gap).
    //
    // `< 0` and not `<= 0`: a full sell-to-cover issuing exactly zero shares is
    // unusual but legitimate, and refusing it would be a new bug.
    //
    // DELIBERATELY NOT COERCING the two operands here. `-` already coerces a
    // numeric string, so coercion would change behaviour only for genuinely
    // corrupt input ('abc', or an absent sharesRequested) — where it converts a
    // loud NaN into a silent, plausible-looking share count. That is the wrong
    // direction on a share count of record, and the same hazard the strike-price
    // gate above exists to avoid. A NaN here fails the `< 0` test and surfaces
    // as an obviously-broken certificate rather than a quietly wrong one.
    if (sharesIssued < 0) {
      throw new Error(
        `Cannot issue a certificate for ${sharesIssued} shares: ` +
        `${sharesToWithhold} shares withheld exceeds the ${sharesRequested} ` +
        'shares exercised'
      );
    }

    return {
      certificateNumber,
      sharesIssued,
      issueDate: new Date(),
      companyId: exerciseRequest.companyId,
      holderId: exerciseRequest.stakeholderId,
      restrictionPeriod: exerciseRequest.optionType === 'ISO' ? 365 : 0, // 1 year for ISO
      restrictionEndDate: exerciseRequest.optionType === 'ISO'
        ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
        : null
    };
  }
}

module.exports = ExerciseService;
