/**
 * EquityGrant Model
 * Issue #77: Create Equity Grant Model and Workflow
 * Issue #266: Link equity grants to 409A valuations for ASC 718 compliance
 *
 * Represents equity grants (stock options, RSUs, etc.) given to employees.
 * Tracks grant details, vesting schedules, exercise history, and 409A valuation linkage.
 *
 * Migrated to ZeroDB
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');
// Issue #1816: the shared numeric coercion (#1779/#1784).
const { numericField } = require('../utils/numericField');

// Valid enums
const GRANT_TYPES = ['ISO', 'NSO', 'RSU', 'RSA', 'SAR', 'phantom'];
const GRANT_STATUSES = ['pending', 'approved', 'active', 'exercised', 'cancelled', 'expired'];
const VESTING_FREQUENCIES = ['monthly', 'quarterly', 'annually'];
const PAYMENT_METHODS = ['cash', 'cashless', 'stock_swap'];

// Issue #266: FMV source tracking for 409A compliance
const FMV_SOURCES = ['409A_VALUATION', 'BOARD_RESOLUTION', 'EXTERNAL_APPRAISAL', 'SAFE_HARBOR', 'OTHER'];

// Issue #266: Grant vs FMV status for cheap stock analysis
const GRANT_FMV_STATUS = ['AT_FMV', 'ABOVE_FMV', 'BELOW_FMV', 'PENDING_VALUATION'];

/**
 * Issue #1261: how many attempts a contended exercise gets before giving up.
 *
 * The commit-and-verify loop below re-reads the grant, append-merges this
 * exercise onto whatever it finds, writes, then reads back to confirm its own
 * event survived. A loser retries against the now-newer state rather than
 * silently overwriting the winner. Three attempts is ample for the realistic
 * contention here (a double-submitted form, a retried request, two partial
 * exercises approved at once) and bounds the work so a pathological case fails
 * loudly instead of spinning.
 */
const EXERCISE_COMMIT_ATTEMPTS = 3;

/**
 * Stable identity for one exercise event, used to detect whether this call's
 * own entry survived a concurrent write and to make a retry idempotent.
 *
 * exerciseHistory entries have no id of their own (they are plain objects in an
 * array on the grant row), so a retry that re-appended blindly would double-count
 * its own shares. Tagging each entry lets the loop recognise its own work.
 */
const exerciseEntryKey = (entry) => entry && entry.exerciseEventId;

// Schema definition for documentation and validation
const equityGrantSchema = {
  grantId: { type: 'string', required: true, unique: true },
  employeeId: { type: 'string', required: true },
  companyId: { type: 'string', required: true },
  equityPlanId: { type: 'string', default: null },
  grantType: { type: 'string', required: true, enum: GRANT_TYPES },
  numberOfShares: { type: 'number', required: true },
  strikePrice: { type: 'number', required: true },
  grantDate: { type: 'date', required: true },
  expirationDate: { type: 'date', default: null },
  vestingSchedule: {
    type: 'object',
    default: {
      vestingStartDate: null,
      vestingPeriodMonths: 48,
      cliffMonths: 12,
      vestingFrequency: 'monthly'
    }
  },
  status: { type: 'string', enum: GRANT_STATUSES, default: 'pending' },
  exercisedShares: { type: 'number', default: 0 },
  exerciseHistory: { type: 'array', default: [] },
  approvedDate: { type: 'date', default: null },
  approvedBy: { type: 'string', default: null },
  cancellationDate: { type: 'date', default: null },
  cancellationReason: { type: 'string', default: null },
  terminationDate: { type: 'date', default: null },
  postTerminationExercisePeriodDays: { type: 'number', default: 90 },
  fairMarketValueAtGrant: { type: 'number', default: null },
  notes: { type: 'string', default: '' },
  metadata: { type: 'object', default: {} },

  // Issue #266: 409A Valuation Linkage Fields
  valuation409AId: { type: 'string', default: null },
  fmvAtGrant: { type: 'number', default: null },
  fmvSource: { type: 'string', enum: FMV_SOURCES, default: null },
  grantVsFmvStatus: { type: 'string', enum: GRANT_FMV_STATUS, default: 'PENDING_VALUATION' },
  asc718ExpenseTotal: { type: 'number', default: null },
  asc718ExpenseRecognized: { type: 'number', default: 0 },
  asc718ExpensePerShare: { type: 'number', default: null },
  cheapStockRisk: { type: 'boolean', default: false },
  valuation409AExpiredAtGrant: { type: 'boolean', default: false },

  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('equity_grants', equityGrantSchema);

// Extended EquityGrant model with business logic
const EquityGrant = {
  ...baseModel,
  tableName: 'equity_grants',
  schema: equityGrantSchema,

  // Export constants
  GRANT_TYPES,
  GRANT_STATUSES,
  VESTING_FREQUENCIES,
  PAYMENT_METHODS,
  FMV_SOURCES,
  GRANT_FMV_STATUS,

  /**
   * Create a new equity grant with defaults
   * @param {Object} data - Grant data
   * @returns {Object} Created grant
   */
  async create(data) {
    if (!data.grantId) {
      data.grantId = `grant_${uuidv4()}`;
    }

    // Validate grant type
    if (!GRANT_TYPES.includes(data.grantType)) {
      throw new Error(`${data.grantType} is not a valid grant type`);
    }

    // Validate number of shares
    if (data.numberOfShares < 1) {
      throw new Error('Number of shares must be positive');
    }

    // Validate strike price
    if (data.strikePrice < 0) {
      throw new Error('Strike price cannot be negative');
    }

    // Ensure exercised shares don't exceed total shares
    if ((data.exercisedShares || 0) > data.numberOfShares) {
      throw new Error('Exercised shares cannot exceed total number of shares');
    }

    // Set expiration date if not provided (default 10 years for options)
    if (!data.expirationDate && ['ISO', 'NSO'].includes(data.grantType)) {
      const expirationDate = new Date(data.grantDate);
      expirationDate.setFullYear(expirationDate.getFullYear() + 10);
      data.expirationDate = expirationDate.toISOString();
    }

    // Set vesting start date to grant date if not provided
    if (data.vestingSchedule && !data.vestingSchedule.vestingStartDate) {
      data.vestingSchedule.vestingStartDate = data.grantDate;
    }

    if (!data.status) {
      data.status = 'pending';
    }

    // Issue #266: Set default 409A-related fields
    if (!data.grantVsFmvStatus) {
      data.grantVsFmvStatus = 'PENDING_VALUATION';
    }
    if (data.cheapStockRisk === undefined) {
      data.cheapStockRisk = false;
    }
    if (data.valuation409AExpiredAtGrant === undefined) {
      data.valuation409AExpiredAtGrant = false;
    }

    return baseModel.create.call(baseModel, data);
  },

  /**
   * Find grant by grantId
   * @param {string} grantId - Grant ID
   * @returns {Object|null} Grant or null
   */
  async findByGrantId(grantId) {
    return baseModel.findOne.call(baseModel, { grantId });
  },

  /**
   * Find grants by employee
   * @param {string} employeeId - Employee ID
   * @param {Object} options - Query options
   * @returns {Array} Grants for employee
   */
  async findByEmployee(employeeId, options = {}) {
    const query = { employeeId };
    if (options.status) {
      query.status = options.status;
    }
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Find grants by company
   * @param {string} companyId - Company ID
   * @param {Object} options - Query options
   * @returns {Array} Grants for company
   */
  async findByCompany(companyId, options = {}) {
    const query = { companyId };
    if (options.status) {
      query.status = options.status;
    }
    if (options.grantType) {
      query.grantType = options.grantType;
    }
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Get unvested shares
   * @param {Object} grant - Grant object
   * @returns {number} Unvested shares
   */
  getUnvestedShares(grant) {
    return grant.numberOfShares - (grant.exercisedShares || 0);
  },

  /**
   * Check if fully exercised
   * @param {Object} grant - Grant object
   * @returns {boolean} True if fully exercised
   */
  isFullyExercised(grant) {
    return (grant.exercisedShares || 0) >= grant.numberOfShares;
  },

  /**
   * Record exercise
   * @param {string} grantId - Grant ID
   * @param {Object} exerciseData - Exercise data
   * @returns {Object} Updated grant
   */
  async recordExercise(grantId, exerciseData) {
    /**
     * Issue #1816: this guard had the SAME flaw as the service's, and this is
     * the one that matters.
     *
     * `exerciseData.sharesExercised < 1` is `false` for non-numeric text —
     * `'abc' < 1` is false, as is `NaN < 1` and `undefined < 1` — so the guard
     * that exists to require at least one share admitted all three. Per #1261
     * this is the AUTHORITATIVE write path, so fixing only
     * `equityGrantService.validateExercise` would leave every other caller of
     * this model unprotected.
     *
     * WHAT ACTUALLY REACHED THE STORE, settled rather than left open (#1816
     * was careful not to claim ledger corruption as fact):
     *
     *   `baseExercised + 'abc'` yields NaN; `NaN > grant.numberOfShares` is
     *   false, so the overshoot check passes too. The write then carries
     *   `exercisedShares: NaN` — and `JSON.stringify({x: NaN})` is
     *   `{"x":null}`, so the STORED value is **null**, not NaN.
     *
     * That is worse than storing NaN would have been: null reads back as an
     * absent count rather than an obviously-corrupt one, silently wiping how
     * many shares an optionholder has exercised. zerodbService's
     * refuse-rather-than-write-NaN guard (#972) covers `$inc` only, and this
     * is a plain field write, so nothing downstream caught it.
     *
     * The amount is coerced ONCE here, so `'abc'` becomes 0 and is refused by
     * the EXISTING check rather than needing a second, overlapping one.
     *
     * A COPY rather than mutating the caller's object. Every downstream read
     * (`_attemptRecordExercise`'s `baseExercised + sharesExercised`, the
     * ledger entry's `sharesExercised`, and `totalCost`) must see the coerced
     * amount so the stored count and the ledger agree with what was
     * validated — but writing back onto the argument would be an invisible
     * side effect on a caller's object, and this method is retried in a loop.
     */
    const sharesExercised = numericField(exerciseData.sharesExercised);
    if (sharesExercised < 1) {
      throw new Error('Must exercise at least 1 share');
    }
    const validatedExercise = { ...exerciseData, sharesExercised };

    // Issue #1261: one identity for this exercise, generated once and reused
    // across retries, so a retry recognises (and does not duplicate) its own
    // entry if a previous attempt's write partially landed.
    const exerciseEventId = uuidv4();
    let lastConflict = null;

    for (let attempt = 1; attempt <= EXERCISE_COMMIT_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const committed = await this._attemptRecordExercise(grantId, validatedExercise, exerciseEventId);
      if (committed.ok) {
        return committed.result;
      }
      lastConflict = committed;
    }

    // Out of attempts: tell the caller plainly rather than reporting a success
    // whose event is not in the ledger. An optionholder must never be told an
    // exercise was recorded when it was not.
    const error = new Error(
      `Exercise could not be recorded for grant ${grantId}: the grant was modified concurrently ` +
      `by another exercise after ${EXERCISE_COMMIT_ATTEMPTS} attempts. Please retry.`
    );
    error.code = 'VERSION_CONFLICT';
    error.detail = lastConflict?.reason || null;
    throw error;
  },

  /**
   * Issue #1261: one attempt at committing an exercise, re-reading the grant
   * immediately before the write and verifying afterwards that this call's own
   * entry survived.
   *
   * Why this shape rather than the optimistic lock the issue suggested:
   * ZeroDB has no atomic increment and no compare-and-swap. `updateRows` is a
   * GET-then-PUT of the whole row (services/zerodbService.js), so a filter like
   * `{ grantId, exercisedShares: n }` is not a conditional write — it is a
   * query, a post-filter, then an unconditional PUT, i.e. the same
   * read-modify-write with a wider window. The same constraint drove the #974
   * fix to tenderOfferService, which abandoned delta-maintenance entirely.
   *
   * What makes this safe without a CAS:
   *  - The total is never carried over from a stale snapshot. It is DERIVED by
   *    summing the exerciseHistory array as re-read at write time, so the
   *    counter cannot drift from the ledger it is supposed to summarise, and a
   *    row already drifted by the old bug self-heals on its next exercise.
   *  - History is APPEND-MERGED onto the freshly re-read array rather than
   *    written from a snapshot taken before validation, so a concurrent event
   *    that landed in between is preserved instead of clobbered.
   *  - The overshoot check runs against that same re-read state, so two
   *    individually-legal exercises can no longer combine to over-exercise.
   *  - A read-back after the write looks for positive evidence that a
   *    concurrent event displaced this one, and retries if it finds it. It is
   *    deliberately NOT treated as proof of loss when this call's entry is
   *    merely absent: ZeroDB makes no read-after-write guarantee, and reporting
   *    a conflict for a write that actually succeeded would invite a duplicate
   *    exercise — worse on a ledger than the bug being fixed.
   *
   * @param {string} grantId - Business grant id
   * @param {Object} exerciseData - Exercise data from the caller
   * @param {string} exerciseEventId - Stable identity for this exercise event
   * @returns {Object} `{ ok: true, result }` or `{ ok: false, reason }`
   */
  async _attemptRecordExercise(grantId, exerciseData, exerciseEventId) {
    // Re-read inside every attempt: this is the read the write is built on, so
    // it must be as late as possible, not a snapshot from before validation.
    const grant = await this.findByGrantId(grantId);
    if (!grant) {
      throw new Error('Grant not found');
    }

    const priorHistory = Array.isArray(grant.exerciseHistory) ? grant.exerciseHistory : [];

    // Idempotency: if a previous attempt's write did land, do not re-append.
    const alreadyRecorded = priorHistory.some(e => exerciseEntryKey(e) === exerciseEventId);
    if (alreadyRecorded) {
      return { ok: true, result: { acknowledged: true, modifiedCount: 0, matchedCount: 1 } };
    }

    // Issue #1261: derive the running total from the ledger rather than trusting
    // the stored counter. If the two disagree (an older row drifted by the lost
    // update this fixes), the ledger wins — it is the record of what actually
    // happened, and the counter is only its summary.
    const derivedExercised = priorHistory.reduce(
      (sum, e) => sum + (Number(e?.sharesExercised) || 0), 0
    );
    const storedExercised = Number(grant.exercisedShares) || 0;
    const baseExercised = Math.max(derivedExercised, storedExercised);

    const newExercisedTotal = baseExercised + exerciseData.sharesExercised;
    if (newExercisedTotal > grant.numberOfShares) {
      throw new Error('Cannot exercise more shares than available');
    }

    // Issue #1234: the precedence here was inverted — `exerciseData.exercisePrice
    // || grant.strikePrice` PREFERRED the caller's price and fell back to the
    // grant's only when the caller omitted one. Since the caller always sent
    // one, the grant's own authoritative price was never used, and a
    // client-chosen figure was written into the permanent exerciseHistory that
    // Form 3921 and the cap table's cost basis are built from.
    //
    // The grant is the authority on what a share costs to exercise; nothing a
    // caller passes may override it. `exerciseData.exercisePrice` is now
    // ignored entirely rather than merely deprioritised, so this holds for
    // every caller of recordExercise, not just the exercise service.
    //
    // An explicit finite check rather than `||`: a 0 strike price is legitimate
    // (RSAs, founder stock) and `||` would skip it and fall through — the
    // falsy-zero trap that lets this bug class survive its own fix.
    //
    // Issue #1809: that reasoning was right, but `Number.isFinite` was the
    // wrong way to act on it, because it does NOT coerce. On a string it is
    // ALWAYS false, whatever the string holds — `Number.isFinite('0.50')` is
    // false. ZeroDB returns numeric fields as strings for real rows (#1220
    // measured it on live data) and the declared `type: 'number'` above is
    // never enforced (#1189), so a string strike price is the NORMAL case
    // here. Every exercise of such a grant threw, and because
    // `recordExercise` is the single write path (#1261) behind
    // POST /api/v1/equity-grants/:id/exercise — and the controller's catch
    // special-cases only the overshoot and VERSION_CONFLICT shapes — the
    // optionholder got a 500 whose log line claimed their grant had no strike
    // price when it plainly had one. No workaround existed.
    //
    // `numericField` (#1779/#1784) does the coercion, with an explicit `null`
    // fallback because the DEFAULT fallback is 0 and 0 must stay a legitimate
    // price rather than meaning "absent".
    //
    // BUT `numericField` ALONE IS NOT SUFFICIENT HERE, and the gap is subtle.
    // It is `Number(x)` plus a finite check, and `Number()` maps several
    // absent-ish values to a FINITE 0:
    //
    //   numericField(null,  null) -> 0      numericField(false, null) -> 0
    //   numericField('',    null) -> 0      numericField([],    null) -> 0
    //   numericField('   ', null) -> 0
    //
    // Its finite check catches `undefined`/`NaN`/`Infinity` — its header says
    // exactly that — and `null`/`''` are not in that set. So the bare call
    // would have traded #1809's loud 500 for a grant with a MISSING strike
    // price silently recording an exercise at $0, writing a wrong cost basis
    // into the permanent `exerciseHistory` that IRS Form 3921 and the cap
    // table's cost basis are built from. Invisible rather than loud, on filed
    // tax data, and strictly worse than the bug being fixed — the #1779 shape
    // `numericField`'s own header warns about ("a worse bug than the one being
    // fixed, introduced by the fix"), and the outcome #1809 itself names as
    // unacceptable.
    //
    // Hence a presence/TYPE gate SEPARATE from the coercion. Do not
    // "simplify" this to a bare `numericField` call: a test asserts the gate
    // is still here, because that simplification reads as a tidy-up in a diff
    // and silently reintroduces the $0 cost basis.
    const rawStrikePrice = grant.strikePrice;
    const strikePriceIsUsableShape = typeof rawStrikePrice === 'number'
      || (typeof rawStrikePrice === 'string' && rawStrikePrice.trim() !== '');
    const grantStrikePrice = strikePriceIsUsableShape
      ? numericField(rawStrikePrice, null)
      : null;
    if (grantStrikePrice === null) {
      throw new Error(`Grant ${grantId} has no usable strike price; cannot record an exercise`);
    }

    const entry = {
      // Issue #1261: a stable identity so this call can confirm its own entry
      // survived the write, and so a retry does not double-count itself.
      exerciseEventId,
      exerciseDate: exerciseData.exerciseDate || new Date().toISOString(),
      sharesExercised: exerciseData.sharesExercised,
      exercisePrice: grantStrikePrice,
      paymentMethod: exerciseData.paymentMethod || 'cash',
      // Derived, never taken from the caller: a supplied totalCost that
      // disagreed with price x shares was the other half of the same hole.
      totalCost: exerciseData.sharesExercised * grantStrikePrice,
      notes: exerciseData.notes || '',
      timestamp: new Date().toISOString()
    };

    // Issue #1261: append onto a COPY of the array as freshly re-read, never
    // mutate the snapshot in place and never rebuild it from an earlier read.
    // The old code pushed onto `grant.exerciseHistory` and `$set` the whole
    // array, so a concurrent event that landed between the two reads was
    // erased along with its shares.
    const exerciseHistory = [...priorHistory, entry];

    const updateData = {
      // `newExercisedTotal` — the SAME figure the overshoot check above was
      // evaluated against — rather than a fresh sum of `exerciseHistory`.
      //
      // For an undrifted grant the two are identical. They differ only when the
      // stored counter sat ABOVE its own history sum (a ledger entry lost or
      // never written while the counter advanced), and there a fresh array sum
      // would silently write the total DOWN — undoing exercised shares the
      // ceiling check had just counted, and re-opening headroom that should not
      // exist. `baseExercised` already takes the larger of the two for exactly
      // that reason; writing the checked figure keeps the validated value and
      // the persisted value the same number, which is what makes the ceiling
      // meaningful. Caught by the shared helper's test suite
      // (tests/unit/models/exerciseLedgerAppendRace.test.js) while factoring
      // this logic out for #1289/#1334.
      exercisedShares: newExercisedTotal,
      exerciseHistory
    };

    // Update status if fully exercised
    if (updateData.exercisedShares >= grant.numberOfShares) {
      updateData.status = 'exercised';
    }

    const result = await baseModel.updateOne.call(baseModel,
      { grantId },
      { $set: updateData }
    );

    if (!result || result.matchedCount === 0) {
      return { ok: false, reason: 'grant row did not match at write time' };
    }

    // Issue #1261: read back and check whether a concurrent write displaced
    // this call's event. Without some check the loser of a race returns a
    // success object while its entry has been overwritten — a caller told the
    // exercise was recorded when it was not.
    //
    // The check is deliberately conservative about what counts as a loss.
    // ZeroDB does not promise read-after-write consistency, so "my entry is not
    // in the read-back" is NOT by itself proof the write lost — it is equally
    // consistent with a stale read of a write that landed fine. Treating that
    // as a conflict would make a successful exercise report VERSION_CONFLICT
    // and invite the caller to exercise a second time, which on a ledger is a
    // worse failure than the one being fixed.
    //
    // So a retry is triggered only on POSITIVE evidence of displacement: the
    // read-back is legible AND some other exercise event is present where this
    // one should be. An inconclusive or stale-looking read-back is accepted —
    // the append-merge and derived total above are what actually protect the
    // data, and they hold regardless of what this read returns.
    let displaced = false;
    try {
      const afterWrite = await this.findByGrantId(grantId);
      const persisted = Array.isArray(afterWrite?.exerciseHistory) ? afterWrite.exerciseHistory : null;

      if (persisted) {
        const mine = persisted.some(e => exerciseEntryKey(e) === exerciseEventId);
        // Another exercise event that was not in our pre-write snapshot means a
        // concurrent writer got between our read and our write.
        const priorKeys = new Set(priorHistory.map(exerciseEntryKey).filter(Boolean));
        const strangerArrived = persisted.some((e) => {
          const key = exerciseEntryKey(e);
          return key && key !== exerciseEventId && !priorKeys.has(key);
        });
        displaced = !mine && strangerArrived;
      }
    } catch (readBackError) {
      // A failed verification read says nothing about whether the write landed.
      // Do not turn it into a conflict; the write already reported success.
      console.warn(
        `[EquityGrant.recordExercise] post-write verification read failed for grant ${grantId}: ${readBackError.message}`
      );
    }

    if (displaced) {
      return { ok: false, reason: 'entry was overwritten by a concurrent exercise' };
    }

    return { ok: true, result };
  },

  /**
   * Approve grant
   * @param {string} grantId - Grant ID
   * @param {string} approvedBy - User ID who approved
   * @returns {Object} Updated grant
   */
  async approve(grantId, approvedBy) {
    return baseModel.updateOne.call(baseModel,
      { grantId },
      {
        $set: {
          status: 'approved',
          approvedDate: new Date().toISOString(),
          approvedBy
        }
      }
    );
  },

  /**
   * Cancel grant
   * @param {string} grantId - Grant ID
   * @param {string} reason - Cancellation reason
   * @returns {Object} Updated grant
   */
  async cancel(grantId, reason) {
    return baseModel.updateOne.call(baseModel,
      { grantId },
      {
        $set: {
          status: 'cancelled',
          cancellationDate: new Date().toISOString(),
          cancellationReason: reason
        }
      }
    );
  },

  // ============================================================
  // Issue #266: 409A Valuation Linkage Methods
  // ============================================================

  /**
   * Link a grant to a 409A valuation
   * @param {string} grantId - Grant ID
   * @param {Object} valuation - Valuation object with valuationId, fairMarketValue, effectiveDate, expirationDate
   * @param {Object} options - Options (fmvSource, recalculateExpense)
   * @returns {Object} Updated grant
   */
  async linkValuation(grantId, valuation, options = {}) {
    const grant = await this.findByGrantId(grantId);
    if (!grant) {
      throw new Error('Grant not found');
    }

    if (!valuation || !valuation.valuationId) {
      throw new Error('Valid valuation with valuationId required');
    }

    const grantDate = new Date(grant.grantDate);
    const valuationEffective = valuation.effectiveDate ? new Date(valuation.effectiveDate) : null;
    const valuationExpiration = valuation.expirationDate ? new Date(valuation.expirationDate) : null;

    // Check if valuation was expired at grant date
    const expiredAtGrant = valuationExpiration && grantDate > valuationExpiration;

    // Determine grant vs FMV status
    let grantVsFmvStatus = 'PENDING_VALUATION';
    let cheapStockRisk = false;

    if (valuation.fairMarketValue !== undefined && valuation.fairMarketValue !== null) {
      const fmv = valuation.fairMarketValue;
      const strikePrice = grant.strikePrice;

      if (strikePrice === fmv) {
        grantVsFmvStatus = 'AT_FMV';
      } else if (strikePrice > fmv) {
        grantVsFmvStatus = 'ABOVE_FMV';
      } else {
        grantVsFmvStatus = 'BELOW_FMV';
        cheapStockRisk = true;
      }
    }

    const updateData = {
      valuation409AId: valuation.valuationId,
      fmvAtGrant: valuation.fairMarketValue || null,
      fmvSource: options.fmvSource || '409A_VALUATION',
      grantVsFmvStatus,
      cheapStockRisk,
      valuation409AExpiredAtGrant: expiredAtGrant
    };

    // Calculate ASC 718 expense if requested
    if (options.recalculateExpense !== false && valuation.fairMarketValue) {
      const expenseData = this.calculateASC718Expense(grant, valuation.fairMarketValue);
      updateData.asc718ExpenseTotal = expenseData.totalExpense;
      updateData.asc718ExpensePerShare = expenseData.expensePerShare;
    }

    await baseModel.updateOne.call(baseModel, { grantId }, { $set: updateData });
    return this.findByGrantId(grantId);
  },

  /**
   * Validate a grant against a 409A valuation
   * @param {Object} grant - Grant object
   * @param {Object} valuation - Valuation object
   * @returns {Object} Validation result with isValid, warnings, errors
   */
  validateGrant(grant, valuation) {
    const result = {
      isValid: true,
      warnings: [],
      errors: [],
      grantVsFmvStatus: 'PENDING_VALUATION',
      cheapStockRisk: false,
      valuation409AExpiredAtGrant: false
    };

    if (!grant) {
      result.isValid = false;
      result.errors.push('Grant is required');
      return result;
    }

    if (!valuation) {
      result.warnings.push('No valuation provided - cannot validate FMV compliance');
      return result;
    }

    const grantDate = new Date(grant.grantDate);
    const valuationEffective = valuation.effectiveDate ? new Date(valuation.effectiveDate) : null;
    const valuationExpiration = valuation.expirationDate ? new Date(valuation.expirationDate) : null;

    // Check if valuation status is approved
    if (valuation.status && valuation.status !== 'approved') {
      result.warnings.push(`Valuation status is '${valuation.status}' - should be 'approved' for compliance`);
    }

    // Check if valuation was expired at grant date
    if (valuationExpiration && grantDate > valuationExpiration) {
      result.valuation409AExpiredAtGrant = true;
      result.errors.push('409A valuation was expired at grant date - potential IRC 409A violation');
      result.isValid = false;
    }

    // Check if grant date is before valuation effective date
    if (valuationEffective && grantDate < valuationEffective) {
      result.warnings.push('Grant date is before valuation effective date');
    }

    // Check strike price vs FMV
    if (valuation.fairMarketValue !== undefined && valuation.fairMarketValue !== null) {
      const fmv = valuation.fairMarketValue;
      const strikePrice = grant.strikePrice;

      if (strikePrice === fmv) {
        result.grantVsFmvStatus = 'AT_FMV';
      } else if (strikePrice > fmv) {
        result.grantVsFmvStatus = 'ABOVE_FMV';
        result.warnings.push('Strike price is above FMV - may not be tax optimal for employee');
      } else {
        result.grantVsFmvStatus = 'BELOW_FMV';
        result.cheapStockRisk = true;
        const discount = ((fmv - strikePrice) / fmv * 100).toFixed(2);
        result.errors.push(`Strike price is ${discount}% below FMV - cheap stock risk (IRC 409A violation)`);
        result.isValid = false;
      }
    }

    return result;
  },

  /**
   * Calculate ASC 718 stock compensation expense
   * @param {Object} grant - Grant object
   * @param {number} fmv - Fair market value at grant
   * @param {Object} options - Options (volatility, riskFreeRate, expectedTerm)
   * @returns {Object} Expense calculation with totalExpense, expensePerShare, intrinsicValue, timeValue
   */
  calculateASC718Expense(grant, fmv, options = {}) {
    if (!grant || !fmv) {
      return {
        totalExpense: 0,
        expensePerShare: 0,
        intrinsicValue: 0,
        timeValue: 0
      };
    }

    const strikePrice = grant.strikePrice || 0;
    const numberOfShares = grant.numberOfShares || 0;

    // Intrinsic value component
    const intrinsicValuePerShare = Math.max(0, fmv - strikePrice);
    const intrinsicValue = intrinsicValuePerShare * numberOfShares;

    // Time value component (simplified calculation)
    // In production, this would use Black-Scholes or binomial model
    const volatility = options.volatility || 0.5; // 50% default volatility
    const expectedTermYears = options.expectedTerm || 6; // 6 years default
    const timeValueMultiplier = volatility * Math.sqrt(expectedTermYears) * 0.4; // Simplified
    const timeValuePerShare = fmv * timeValueMultiplier;
    const timeValue = timeValuePerShare * numberOfShares;

    // Total expense
    const expensePerShare = intrinsicValuePerShare + timeValuePerShare;
    const totalExpense = intrinsicValue + timeValue;

    return {
      totalExpense: Math.round(totalExpense * 100) / 100,
      expensePerShare: Math.round(expensePerShare * 100) / 100,
      intrinsicValue: Math.round(intrinsicValue * 100) / 100,
      timeValue: Math.round(timeValue * 100) / 100,
      intrinsicValuePerShare: Math.round(intrinsicValuePerShare * 100) / 100,
      timeValuePerShare: Math.round(timeValuePerShare * 100) / 100
    };
  },

  /**
   * Update ASC 718 expense recognition
   * @param {string} grantId - Grant ID
   * @param {number} amountRecognized - Amount of expense recognized
   * @returns {Object} Updated grant
   */
  async updateASC718Expense(grantId, amountRecognized) {
    const grant = await this.findByGrantId(grantId);
    if (!grant) {
      throw new Error('Grant not found');
    }

    const currentRecognized = grant.asc718ExpenseRecognized || 0;
    const totalExpense = grant.asc718ExpenseTotal || 0;
    const newRecognized = currentRecognized + amountRecognized;

    if (newRecognized > totalExpense && totalExpense > 0) {
      throw new Error('Cannot recognize more expense than total ASC 718 expense');
    }

    await baseModel.updateOne.call(baseModel,
      { grantId },
      { $set: { asc718ExpenseRecognized: newRecognized } }
    );

    return this.findByGrantId(grantId);
  },

  /**
   * Find grants pending valuation linkage
   * @param {string} companyId - Company ID
   * @returns {Array} Grants without 409A valuation linkage
   */
  async findPendingValuation(companyId) {
    const query = { companyId };
    const grants = await baseModel.find.call(baseModel, query);
    return grants.filter(g =>
      !g.valuation409AId &&
      g.grantVsFmvStatus === 'PENDING_VALUATION'
    );
  },

  /**
   * Find grants with cheap stock risk
   * @param {string} companyId - Company ID
   * @returns {Array} Grants with cheap stock risk flag
   */
  async findCheapStockRisk(companyId) {
    const query = { companyId, cheapStockRisk: true };
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Get ASC 718 expense summary for a company
   * @param {string} companyId - Company ID
   * @returns {Object} Summary with totalExpense, recognizedExpense, unrecognizedExpense
   */
  async getASC718ExpenseSummary(companyId) {
    const grants = await baseModel.find.call(baseModel, { companyId });

    let totalExpense = 0;
    let recognizedExpense = 0;
    let grantCount = 0;
    let linkedCount = 0;

    for (const grant of grants) {
      if (grant.asc718ExpenseTotal) {
        totalExpense += grant.asc718ExpenseTotal;
        grantCount++;
      }
      if (grant.asc718ExpenseRecognized) {
        recognizedExpense += grant.asc718ExpenseRecognized;
      }
      if (grant.valuation409AId) {
        linkedCount++;
      }
    }

    return {
      totalExpense: Math.round(totalExpense * 100) / 100,
      recognizedExpense: Math.round(recognizedExpense * 100) / 100,
      unrecognizedExpense: Math.round((totalExpense - recognizedExpense) * 100) / 100,
      grantCount,
      linkedCount,
      pendingLinkageCount: grantCount - linkedCount
    };
  },

  // Expose base model methods
  find: baseModel.find.bind(baseModel),
  findOne: baseModel.findOne.bind(baseModel),
  findById: baseModel.findById.bind(baseModel),
  updateOne: baseModel.updateOne.bind(baseModel),
  updateMany: baseModel.updateMany.bind(baseModel),
  findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
  findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
  deleteOne: baseModel.deleteOne.bind(baseModel),
  deleteMany: baseModel.deleteMany.bind(baseModel),
  findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel),
  findByIdAndDelete: baseModel.findByIdAndDelete.bind(baseModel),
  countDocuments: baseModel.countDocuments.bind(baseModel),
  exists: baseModel.exists.bind(baseModel),
  distinct: baseModel.distinct.bind(baseModel),
  aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = EquityGrant;
