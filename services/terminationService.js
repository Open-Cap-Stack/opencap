/**
 * Termination Service
 * Issue #81: Implement Termination Equity Workflow
 *
 * Business logic for processing employee terminations,
 * calculating vested shares, managing exercise windows,
 * and handling forfeitures.
 */

const databaseAdapter = require('./databaseAdapter');
// Issue #1289: the shared re-read-and-append ledger write, so this service and
// models/Termination.js stop carrying separate copies of the same racy rule.
const { appendToLedger } = require('../models/base/appendToLedger');
// Issue #1437: the exercise-window writes go through the model, which
// version-asserts them. databaseAdapter has no version support at all.
const Termination = require('../models/Termination');
// Issue #1879: the shared coercion (#1784). Needed at the PRODUCER — see the
// note on calculateVestedShares for why the consumer's existing `Number()`
// cannot save it.
const { numericField } = require('../utils/numericField');

const VALID_TERMINATION_TYPES = [
  'voluntary',
  'involuntary',
  'for_cause',
  'layoff',
  'retirement',
  'death',
  'disability'
];

const DEFAULT_EXERCISE_WINDOW_DAYS = {
  voluntary: 90,
  involuntary: 90,
  for_cause: 0,
  layoff: 90,
  retirement: 90,
  death: 365,
  disability: 365
};

const WARNING_THRESHOLD_DAYS = 7;

class TerminationService {
  /**
   * Calculate vested shares based on vesting schedule and termination date
   * @param {Object} params - Vesting calculation parameters
   * @returns {Object} Vesting calculation result
   */
  calculateVestedShares(params) {
    const {
      grantDate,
      terminationDate,
      vestingSchedule
    } = params;

    /**
     * Issue #1879: coerced ONCE, at the top, so every return path below is a
     * number — the same remedy #1800 applied to equityGrantService, whose
     * comment predicted this exact recurrence ("the next caller that writes
     * `+` reintroduces #1772 a fifth time"). This is that caller.
     *
     * Previously `totalGrantedShares` was destructured raw and returned
     * verbatim on two of the four paths, so this function's RETURN TYPE
     * depended on where in the vesting timeline the grant was:
     *
     *   immediate vesting  -> vestedShares   = "100000"  string
     *   before cliff       -> unvestedShares = "100000"  string
     *   partially vested   -> both numbers   (`Math.floor(... * n)` coerces)
     *   fully vested       -> both numbers
     *
     * ZeroDB returns schema-declared numeric fields as strings for real rows
     * (#1220) and the base model enforces neither type nor `required`
     * (#1189), so the string case is the normal case, not an edge one.
     *
     * WHY HERE AND NOT AT THE CONSUMER. The exercise precondition already
     * coerces — `newTotal > Number(row.vestedSharesAtTermination)` — and it is
     * correct code. It cannot help, because by then the PRODUCER has
     * concatenated: `Number("040000100000")` is 40,000,100,000, so a
     * 140,000-share employee got a forty-billion-share exercise cap. Coercing
     * at the consumer of a value that was already corrupted is #1772's lesson
     * one layer out, and "fixing" that line instead of this one would hide the
     * bug rather than remove it.
     *
     * Fallback 0 rather than `undefined`: this function has no channel for
     * reporting a bad row, and `undefined` would propagate NaN through every
     * percentage, date and share figure below it. Same reasoning #1800
     * recorded for the equivalent decision.
     */
    const totalGrantedShares = numericField(params.totalGrantedShares, 0);

    const grantDateObj = new Date(grantDate);
    const terminationDateObj = new Date(terminationDate);

    // Handle immediate vesting
    if (vestingSchedule.type === 'immediate') {
      return {
        vestedShares: totalGrantedShares,
        unvestedShares: 0,
        vestingPercentage: 100,
        cliffNotMet: false,
        monthsElapsed: 0
      };
    }

    // Calculate months elapsed since grant
    const monthsElapsed = this._calculateMonthsElapsed(grantDateObj, terminationDateObj);

    // Check cliff
    const cliffMonths = vestingSchedule.cliffMonths || 0;
    if (monthsElapsed < cliffMonths) {
      return {
        vestedShares: 0,
        unvestedShares: totalGrantedShares,
        vestingPercentage: 0,
        cliffNotMet: true,
        monthsElapsed
      };
    }

    const totalMonths = vestingSchedule.totalMonths || 48;

    // Calculate vested shares based on vesting type
    let vestedMonths;
    if (vestingSchedule.type === 'quarterly') {
      // Round down to nearest quarter
      vestedMonths = Math.floor(monthsElapsed / 3) * 3;
    } else if (vestingSchedule.type === 'annual') {
      // Round down to nearest year
      vestedMonths = Math.floor(monthsElapsed / 12) * 12;
    } else {
      // Monthly vesting (default)
      vestedMonths = monthsElapsed;
    }

    // Cap at total vesting period
    vestedMonths = Math.min(vestedMonths, totalMonths);

    const vestingPercentage = (vestedMonths / totalMonths) * 100;
    const vestedShares = Math.floor((vestedMonths / totalMonths) * totalGrantedShares);
    const unvestedShares = totalGrantedShares - vestedShares;

    return {
      vestedShares,
      unvestedShares,
      vestingPercentage: Math.round(vestingPercentage * 100) / 100,
      cliffNotMet: false,
      monthsElapsed,
      vestedMonths
    };
  }

  /**
   * Calculate exercise window based on termination type and plan rules
   * @param {Object} params - Exercise window parameters
   * @returns {Object} Exercise window details
   */
  calculateExerciseWindow(params) {
    const {
      terminationDate,
      terminationType,
      equityPlanRules
    } = params;

    const terminationDateObj = new Date(terminationDate);

    // Get exercise window days from plan rules or use defaults
    let exerciseWindowDays;
    if (equityPlanRules && equityPlanRules.exerciseWindowDays) {
      exerciseWindowDays = equityPlanRules.exerciseWindowDays[terminationType] ??
        DEFAULT_EXERCISE_WINDOW_DAYS[terminationType] ??
        90;
    } else {
      exerciseWindowDays = DEFAULT_EXERCISE_WINDOW_DAYS[terminationType] ?? 90;
    }

    // Calculate end date
    const exerciseWindowEndDate = new Date(terminationDateObj);
    exerciseWindowEndDate.setDate(exerciseWindowEndDate.getDate() + exerciseWindowDays);

    const immediateForfeiture = exerciseWindowDays === 0;

    return {
      exerciseWindowDays,
      exerciseWindowEndDate,
      immediateForfeiture
    };
  }

  /**
   * Process a termination and create the termination record
   * @param {Object} terminationData - Termination data
   * @returns {Object} Created termination record
   */
  async processTermination(terminationData) {
    const {
      employeeId,
      companyId,
      terminationDate,
      terminationType,
      terminationReason,
      grants,
      equityPlanRules
    } = terminationData;

    // Validate termination type
    if (!VALID_TERMINATION_TYPES.includes(terminationType)) {
      throw new Error('Invalid termination type');
    }

    // Calculate vesting for each grant
    let totalGrantedShares = 0;
    let totalVestedShares = 0;
    let totalUnvestedShares = 0;
    const processedGrants = [];
    let anyCliffNotMet = false;

    for (const grant of grants || []) {
      const vestingResult = this.calculateVestedShares({
        grantDate: grant.grantDate,
        terminationDate,
        totalGrantedShares: grant.totalShares,
        vestingSchedule: grant.vestingSchedule
      });

      /**
       * Issue #1879: all three were uncoerced `+=` on stored share counts —
       * the three sites #1811's ledger already listed for this file. Fixing
       * calculateVestedShares above makes two of them safe by construction,
       * but `grant.totalShares` on the first line reads a stored field
       * DIRECTLY, so it still needs coercing here. Both halves are required:
       * fixing only the producer leaves this line, and fixing only these lines
       * leaves a function whose return type depends on the vesting timeline.
       *
       * Measured pre-fix, two grants of 100,000 and 50,000 terminated
       * pre-cliff: both totals were the string "010000050000" — ten billion
       * shares instead of a hundred and fifty thousand.
       */
      const grantShares = numericField(grant.totalShares, 0);
      totalGrantedShares += grantShares;
      totalVestedShares += numericField(vestingResult.vestedShares, 0);
      totalUnvestedShares += numericField(vestingResult.unvestedShares, 0);

      if (vestingResult.cliffNotMet) {
        anyCliffNotMet = true;
      }

      processedGrants.push({
        grantId: grant.grantId,
        grantDate: grant.grantDate,
        // Numeric here too: this breakdown is returned to the client and
        // re-read by the exercise flow, so a string is not merely cosmetic.
        totalShares: grantShares,
        vestedShares: vestingResult.vestedShares,
        unvestedShares: vestingResult.unvestedShares,
        exercisePrice: grant.exercisePrice,
        vestingSchedule: grant.vestingSchedule
      });
    }

    // Calculate exercise window
    const exerciseWindowResult = this.calculateExerciseWindow({
      terminationDate,
      terminationType,
      equityPlanRules
    });

    // Determine initial status
    let status = 'processing';
    if (exerciseWindowResult.immediateForfeiture) {
      status = 'exercise_window_expired';
    } else if (totalVestedShares > 0) {
      status = 'exercise_window_open';
    } else {
      status = 'completed'; // No vested shares to exercise
    }

    const vestingPercentage = totalGrantedShares > 0
      ? Math.round((totalVestedShares / totalGrantedShares) * 10000) / 100
      : 0;

    // Create termination record
    const terminationRecord = {
      employeeId,
      companyId,
      terminationDate: new Date(terminationDate),
      terminationType,
      terminationReason,
      totalGrantedShares,
      vestedSharesAtTermination: totalVestedShares,
      unvestedSharesForfeited: totalUnvestedShares,
      vestingPercentage,
      grants: processedGrants,
      exerciseWindowDays: exerciseWindowResult.exerciseWindowDays,
      exerciseWindowEndDate: exerciseWindowResult.exerciseWindowEndDate,
      immediateForfeiture: exerciseWindowResult.immediateForfeiture,
      cliffNotMet: anyCliffNotMet,
      status,
      sharesExercised: 0,
      sharesForfeited: exerciseWindowResult.immediateForfeiture ? totalVestedShares : 0,
      processedAt: new Date()
    };

    const createdTermination = await databaseAdapter.create('Termination', terminationRecord);
    return createdTermination;
  }

  /**
   * Calculate repurchase rights for unvested/exercisable shares
   * @param {Object} params - Repurchase calculation parameters
   * @returns {Object} Repurchase rights details
   */
  calculateRepurchaseRights(params) {
    const {
      unvestedShares,
      originalExercisePrice,
      currentFMV,
      terminationType,
      companyPlanRules
    } = params;

    // For cause terminations typically forfeit all equity
    if (terminationType === 'for_cause') {
      return {
        repurchaseRightEnabled: false,
        immediateForfeiture: true,
        repurchasePrice: 0,
        totalRepurchaseValue: 0
      };
    }

    // Check if company has repurchase rights enabled
    if (!companyPlanRules || !companyPlanRules.repurchaseEnabled) {
      return {
        repurchaseRightEnabled: false,
        repurchasePrice: 0,
        totalRepurchaseValue: 0
      };
    }

    // Calculate repurchase price based on method
    let repurchasePrice;
    const method = companyPlanRules.repurchasePriceMethod || 'lower_of_exercise_or_fmv';

    switch (method) {
      case 'lower_of_exercise_or_fmv':
        repurchasePrice = Math.min(originalExercisePrice, currentFMV);
        break;
      case 'fmv_only':
        repurchasePrice = currentFMV;
        break;
      case 'exercise_price_only':
        repurchasePrice = originalExercisePrice;
        break;
      default:
        repurchasePrice = Math.min(originalExercisePrice, currentFMV);
    }

    return {
      repurchaseRightEnabled: true,
      repurchasePrice,
      totalRepurchaseValue: repurchasePrice * unvestedShares,
      repurchasePriceMethod: method
    };
  }

  /**
   * Get exercise window status for a termination
   * @param {string} terminationId - Termination ID
   * @returns {Object} Exercise window status
   */
  async getExerciseWindowStatus(terminationId) {
    const termination = await databaseAdapter.findById('Termination', terminationId);

    if (!termination) {
      throw new Error('Termination not found');
    }

    const now = new Date();
    const endDate = new Date(termination.exerciseWindowEndDate);
    const isExpired = endDate < now;

    let daysRemaining = 0;
    if (!isExpired) {
      daysRemaining = Math.ceil((endDate - now) / (1000 * 60 * 60 * 24));
    }

    const sharesAvailableToExercise = termination.vestedSharesAtTermination - termination.sharesExercised;

    let status;
    if (isExpired) {
      status = 'expired';
    } else if (daysRemaining <= WARNING_THRESHOLD_DAYS) {
      status = 'warning';
    } else {
      status = 'open';
    }

    const result = {
      status,
      daysRemaining,
      exerciseWindowEndDate: termination.exerciseWindowEndDate,
      vestedSharesAtTermination: termination.vestedSharesAtTermination,
      sharesExercised: termination.sharesExercised,
      sharesAvailableToExercise
    };

    if (isExpired) {
      result.sharesForfeited = sharesAvailableToExercise;
    }

    return result;
  }

  /**
   * Extend exercise window for a termination
   * @param {string} terminationId - Termination ID
   * @param {Object} extensionData - Extension parameters
   * @returns {Object} Updated termination record
   */
  async extendExerciseWindow(terminationId, extensionData) {
    const { additionalDays, reason, approvedBy } = extensionData;

    const termination = await databaseAdapter.findById('Termination', terminationId);

    if (!termination) {
      throw new Error('Termination not found');
    }

    // Issue #1437: the write goes through the model, which re-reads the record
    // and version-asserts, instead of being composed here from the stale read
    // above and written unconditionally by id.
    //
    // This was the familiar shape — `newEndDate` and
    // `termination.exerciseWindowDays + additionalDays` both derived from a
    // snapshot — but on a field that matters more than most: the exercise
    // window is how long a terminated employee legally has to exercise their
    // vested options. Two concurrent extensions both read the same base and the
    // second overwrote the first, so 30 + 30 produced a 30-day extension while
    // BOTH approvers were told theirs was recorded.
    //
    // The expired-window check moves into the model too, where it is
    // re-evaluated against the row as re-read at write time. Checked here it
    // was against a snapshot, so a window that lapsed — or was expired by a
    // concurrent `updateTerminationStatus` — between the check and the write
    // could still be extended.
    return Termination.extendWindowGuarded(
      termination.terminationId || terminationId,
      { additionalDays, reason, approvedBy }
    );
  }

  /**
   * Record share exercise for a terminated employee
   * @param {string} terminationId - Termination ID
   * @param {Object} exerciseData - Exercise details
   * @returns {Object} Updated termination record
   */
  /**
   * Issue #1289: was read-validate-write with the write filtered only by the
   * termination's id. `sharesExercised` was an absolute total computed from a
   * snapshot read at the top, and `exerciseHistory` was rebuilt from that same
   * snapshot and `$set` wholesale. Two concurrent exercises on one termination
   * both passed the available-shares check against the same stale read, and the
   * second write ERASED the first's event from the permanent ledger while its
   * caller was told the exercise succeeded.
   *
   * Reachable live: POST /api/v1/terminations/:id/exercise.
   *
   * Now goes through the shared `appendToLedger` (same fix as #1261, and the
   * same one applied to the duplicate copy in models/Termination.js): re-reads
   * immediately before writing, append-merges onto the fresh array, persists
   * the total it actually validated, and retries a lost race rather than
   * reporting a success that is not in the ledger. See
   * models/base/appendToLedger.js for why an optimistic lock, `$inc` or a CAS
   * is not available at this storage layer.
   *
   * The window and available-shares checks move into the precondition, so they
   * are evaluated against the re-read row rather than the stale snapshot —
   * which is what stops two individually-legal exercises combining to exceed
   * the vested balance. Their messages are unchanged, because the controller
   * maps both to 400 by exact string.
   */
  async recordExercise(terminationId, exerciseData) {
    const { shares, exercisePrice, fmvAtExercise } = exerciseData;

    await appendToLedger({
      read: () => databaseAdapter.findById('Termination', terminationId),
      write: (payload) => databaseAdapter.findByIdAndUpdate(
        'Termination',
        terminationId,
        payload,
        { new: true }
      ),
      historyField: 'exerciseHistory',
      totalField: 'sharesExercised',
      amountField: 'shares',
      amount: shares,
      entry: {
        date: new Date(),
        shares,
        exercisePrice,
        fmvAtExercise,
        totalCost: shares * exercisePrice
      },
      precondition: (row, newTotal) => {
        if (new Date(row.exerciseWindowEndDate) < new Date()) {
          return 'Exercise window has expired';
        }
        if (newTotal > Number(row.vestedSharesAtTermination)) {
          return 'Insufficient shares available';
        }
        return null;
      },
      // Written in the SAME row write as the ledger, so there is no window in
      // which the shares say fully-exercised and the status still says open.
      extraFields: (row, newTotal) => (
        newTotal >= Number(row.vestedSharesAtTermination)
          ? { status: 'completed' }
          : {}
      ),
      notFoundMessage: 'Termination not found'
    });

    // `findByIdAndUpdate` returns ZeroDB's modified-count object rather than the
    // row (the #961/#969 shape), so re-read to answer with the record itself —
    // the controller sends this straight back to the client.
    return databaseAdapter.findById('Termination', terminationId);
  }

  /**
   * Generate termination-related documents
   * @param {string} terminationId - Termination ID
   * @returns {Object} Generated documents
   */
  async generateTerminationDocuments(terminationId) {
    const termination = await databaseAdapter.findById('Termination', terminationId);

    if (!termination) {
      throw new Error('Termination not found');
    }

    const documents = [];
    const now = new Date();

    // Termination notice
    documents.push({
      type: 'termination_notice',
      generatedAt: now,
      url: `/docs/${terminationId}/termination-notice.pdf`,
      content: {
        employeeId: termination.employeeId,
        terminationDate: termination.terminationDate,
        terminationType: termination.terminationType
      }
    });

    // Exercise window notification
    if (termination.exerciseWindowDays > 0) {
      documents.push({
        type: 'exercise_window_notification',
        generatedAt: now,
        url: `/docs/${terminationId}/exercise-window.pdf`,
        content: {
          exerciseWindowDays: termination.exerciseWindowDays,
          exerciseWindowEndDate: termination.exerciseWindowEndDate,
          vestedShares: termination.vestedSharesAtTermination
        }
      });
    }

    // Equity summary
    documents.push({
      type: 'equity_summary',
      generatedAt: now,
      url: `/docs/${terminationId}/equity-summary.pdf`,
      content: {
        totalGrantedShares: termination.totalGrantedShares,
        vestedSharesAtTermination: termination.vestedSharesAtTermination,
        unvestedSharesForfeited: termination.unvestedSharesForfeited,
        vestingPercentage: termination.vestingPercentage
      }
    });

    // Forfeiture notice (if there are unvested shares)
    if (termination.unvestedSharesForfeited > 0) {
      documents.push({
        type: 'forfeiture_notice',
        generatedAt: now,
        url: `/docs/${terminationId}/forfeiture-notice.pdf`,
        content: {
          unvestedSharesForfeited: termination.unvestedSharesForfeited,
          forfeitureDate: termination.terminationDate
        }
      });
    }

    // Update termination with generated documents
    await databaseAdapter.findByIdAndUpdate(
      'Termination',
      terminationId,
      { documentsGenerated: documents },
      { new: true }
    );

    return { documents };
  }

  /**
   * Get terminations for a company with optional filters
   * @param {string} companyId - Company ID
   * @param {Object} filters - Optional filters
   * @returns {Array} Termination records
   */
  async getTerminationsByCompany(companyId, filters = {}) {
    const query = { companyId };

    if (filters.status) {
      query.status = filters.status;
    }

    if (filters.terminationType) {
      query.terminationType = filters.terminationType;
    }

    if (filters.startDate || filters.endDate) {
      query.terminationDate = {};
      if (filters.startDate) {
        query.terminationDate.$gte = new Date(filters.startDate);
      }
      if (filters.endDate) {
        query.terminationDate.$lte = new Date(filters.endDate);
      }
    }

    const options = {
      sort: { terminationDate: -1 }
    };

    if (filters.limit) {
      options.limit = parseInt(filters.limit, 10);
    }

    return await databaseAdapter.find('Termination', query, options);
  }

  /**
   * Update termination status based on current state
   * @param {string} terminationId - Termination ID
   * @returns {Object} Updated termination record
   */
  async updateTerminationStatus(terminationId) {
    const termination = await databaseAdapter.findById('Termination', terminationId);

    if (!termination) {
      throw new Error('Termination not found');
    }

    // Issue #1437: THE CROSS-FUNCTION HALF OF THE RACE, and the reason that
    // issue is not a sixth copy of the familiar shape.
    //
    // This function READ `exerciseWindowEndDate` to decide `isExpired`, then
    // wrote `status` and `sharesForfeited`. So "extend the window" and "mark
    // the window expired" were two different handlers racing on the same
    // underlying field — and the damage is not two writes to one field, it is a
    // stale DECISION: this read the pre-extension deadline, concluded the
    // window had lapsed, and forfeited every remaining share AFTER the deadline
    // had legitimately moved forward. An employee whose window was properly
    // extended loses their options against a date that no longer exists, and
    // neither write looks wrong in isolation.
    //
    // Guarding `extendExerciseWindow` against itself does not close this; both
    // functions have to assert against the same row version. Routing both
    // through the model achieves that — the loser re-reads, sees the new
    // deadline, and reaches a different (correct) conclusion.
    //
    // `recalculateStatusGuarded` recomputes the whole decision from the row as
    // re-read at write time, and is a deliberate no-op when nothing changes
    // (this runs on a schedule; burning a version per poll would make every
    // concurrent extension lose to a recalculation with nothing to say).
    return Termination.recalculateStatusGuarded(
      termination.terminationId || terminationId
    );
  }

  /**
   * Calculate months elapsed between two dates
   * @private
   */
  _calculateMonthsElapsed(startDate, endDate) {
    const start = new Date(startDate);
    const end = new Date(endDate);

    let months = (end.getFullYear() - start.getFullYear()) * 12;
    months += end.getMonth() - start.getMonth();

    // Adjust for partial months
    if (end.getDate() < start.getDate()) {
      months--;
    }

    return Math.max(0, months);
  }
}

module.exports = new TerminationService();
