/**
 * Termination Model
 * Issue #81: Implement Termination Equity Workflow
 *
 * Handles employee departures, vested share calculations,
 * exercise window tracking, and forfeiture management.
 *
 * Migrated to ZeroDB
 */

const { createModel } = require('./base/ZeroDBModel');
// Issue #1289: the shared re-read-and-append ledger write, so this model and
// terminationService stop carrying separate copies of the same racy rule.
const { appendToLedger } = require('./base/appendToLedger');
const { guardedMerge } = require('./base/guardedTransition');

// Valid termination types
const TERMINATION_TYPES = ['voluntary', 'involuntary', 'for_cause', 'layoff', 'retirement', 'death', 'disability'];

// Valid statuses
const VALID_STATUSES = ['pending', 'processing', 'exercise_window_open', 'exercise_window_expired', 'completed', 'cancelled'];

// Valid vesting schedule types
const VESTING_TYPES = ['monthly', 'quarterly', 'annual', 'immediate', 'custom'];

// Valid repurchase price methods
const REPURCHASE_METHODS = ['lower_of_exercise_or_fmv', 'fmv_only', 'exercise_price_only', 'custom'];

// Valid notification channels
const NOTIFICATION_CHANNELS = ['email', 'sms', 'in_app'];

// Schema definition for documentation and validation
const terminationSchema = {
  terminationId: { type: 'string', required: true, unique: true },
  employeeId: { type: 'string', required: true },
  companyId: { type: 'string', required: true },
  terminationDate: { type: 'date', required: true },
  terminationType: { type: 'string', required: true, enum: TERMINATION_TYPES },
  terminationReason: { type: 'string', default: null },
  totalGrantedShares: { type: 'number', default: 0 },
  vestedSharesAtTermination: { type: 'number', default: 0 },
  unvestedSharesForfeited: { type: 'number', default: 0 },
  vestingPercentage: { type: 'number', default: 0 },
  grants: { type: 'array', default: [] },
  exerciseWindowDays: { type: 'number', default: 90 },
  exerciseWindowEndDate: { type: 'date', default: null },
  exerciseWindowExtended: { type: 'boolean', default: false },
  extensionReason: { type: 'string', default: null },
  extensionApprovedBy: { type: 'string', default: null },
  extensionApprovedDate: { type: 'date', default: null },
  sharesExercised: { type: 'number', default: 0 },
  sharesForfeited: { type: 'number', default: 0 },
  exerciseHistory: { type: 'array', default: [] },
  repurchaseRightEnabled: { type: 'boolean', default: false },
  repurchasePrice: { type: 'number', default: null },
  repurchaseDeadline: { type: 'date', default: null },
  repurchasePriceMethod: { type: 'string', enum: REPURCHASE_METHODS, default: null },
  totalRepurchaseValue: { type: 'number', default: null },
  status: { type: 'string', enum: VALID_STATUSES, required: true, default: 'pending' },
  documentsGenerated: { type: 'array', default: [] },
  immediateForfeiture: { type: 'boolean', default: false },
  cliffNotMet: { type: 'boolean', default: false },
  notificationsSent: { type: 'array', default: [] },
  notes: { type: 'string', default: null },
  processedBy: { type: 'string', default: null },
  processedAt: { type: 'date', default: null },
  approvedBy: { type: 'string', default: null },
  approvedAt: { type: 'date', default: null },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('terminations', terminationSchema);

// Extended Termination model with business logic
const Termination = {
  ...baseModel,
  tableName: 'terminations',
  schema: terminationSchema,

  // Export constants
  TERMINATION_TYPES,
  VALID_STATUSES,
  VESTING_TYPES,
  REPURCHASE_METHODS,
  NOTIFICATION_CHANNELS,

  /**
   * Create a new termination record with defaults
   * @param {Object} data - Termination data
   * @returns {Object} Created termination
   */
  async create(data) {
    // Generate terminationId if not provided
    if (!data.terminationId) {
      const year = new Date().getFullYear();
      const random = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
      data.terminationId = `TERM-${year}-${random}`;
    }

    // Validate termination type
    if (!TERMINATION_TYPES.includes(data.terminationType)) {
      throw new Error(`terminationType must be one of: ${TERMINATION_TYPES.join(', ')}`);
    }

    if (!data.status) {
      data.status = 'pending';
    }

    // Calculate exercise window end date if not provided
    if (data.terminationDate && data.exerciseWindowDays && !data.exerciseWindowEndDate) {
      const endDate = new Date(data.terminationDate);
      endDate.setDate(endDate.getDate() + data.exerciseWindowDays);
      data.exerciseWindowEndDate = endDate.toISOString();
    }

    return baseModel.create.call(baseModel, data);
  },

  /**
   * Find termination by terminationId
   * @param {string} terminationId - Termination ID
   * @returns {Object|null} Termination or null
   */
  async findByTerminationId(terminationId) {
    return baseModel.findOne.call(baseModel, { terminationId });
  },

  /**
   * Find terminations by employee
   * @param {string} employeeId - Employee ID
   * @param {Object} options - Query options
   * @returns {Array} Terminations for employee
   */
  async findByEmployee(employeeId, options = {}) {
    const query = { employeeId };
    if (options.status) {
      query.status = options.status;
    }

    let records = await baseModel.find.call(baseModel, query);

    // Sort by terminationDate descending
    records.sort((a, b) => new Date(b.terminationDate) - new Date(a.terminationDate));

    return records;
  },

  /**
   * Find terminations by company
   * @param {string} companyId - Company ID
   * @param {Object} options - Query options
   * @returns {Array} Terminations for company
   */
  async findByCompany(companyId, options = {}) {
    const query = { companyId };
    if (options.status) {
      query.status = options.status;
    }
    if (options.terminationType) {
      query.terminationType = options.terminationType;
    }

    let records = await baseModel.find.call(baseModel, query);

    // Sort by terminationDate descending
    records.sort((a, b) => new Date(b.terminationDate) - new Date(a.terminationDate));

    return records;
  },

  /**
   * Find terminations with expiring exercise windows
   * @param {string} companyId - Company ID
   * @param {number} daysUntilExpiry - Days until expiry threshold
   * @returns {Array} Terminations with expiring windows
   */
  async findExpiringWindows(companyId, daysUntilExpiry = 7) {
    const now = new Date();
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + daysUntilExpiry);

    const records = await baseModel.find.call(baseModel, {
      companyId,
      status: 'exercise_window_open'
    });

    return records.filter(r => {
      const windowEnd = new Date(r.exerciseWindowEndDate);
      return windowEnd >= now && windowEnd <= expiryDate;
    });
  },

  /**
   * Calculate days until exercise window expires
   * @param {Object} termination - Termination object
   * @returns {number|null} Days until expiry or null
   */
  getDaysUntilExerciseExpiry(termination) {
    if (!termination.exerciseWindowEndDate) return null;
    const now = new Date();
    const windowEnd = new Date(termination.exerciseWindowEndDate);
    if (windowEnd < now) return 0;
    return Math.ceil((windowEnd - now) / (1000 * 60 * 60 * 24));
  },

  /**
   * Check if exercise window is expired
   * @param {Object} termination - Termination object
   * @returns {boolean} True if expired
   */
  isExerciseWindowExpired(termination) {
    if (!termination.exerciseWindowEndDate) return false;
    return new Date(termination.exerciseWindowEndDate) < new Date();
  },

  /**
   * Get shares available to exercise
   * @param {Object} termination - Termination object
   * @returns {number} Shares available
   */
  getSharesAvailableToExercise(termination) {
    return Math.max(0, termination.vestedSharesAtTermination - termination.sharesExercised);
  },

  /**
   * Get total exercise cost from history
   * @param {Object} termination - Termination object
   * @returns {number} Total exercise cost
   */
  getTotalExerciseCost(termination) {
    if (!termination.exerciseHistory || termination.exerciseHistory.length === 0) return 0;
    return termination.exerciseHistory.reduce((sum, exercise) => sum + (exercise.totalCost || 0), 0);
  },

  /**
   * Check if shares can be exercised
   * @param {Object} termination - Termination object
   * @param {number} sharesToExercise - Number of shares
   * @returns {boolean} True if can exercise
   */
  canExercise(termination, sharesToExercise) {
    if (this.isExerciseWindowExpired(termination)) return false;
    if (sharesToExercise > this.getSharesAvailableToExercise(termination)) return false;
    return true;
  },

  /**
   * Record an exercise
   * @param {string} terminationId - Termination ID
   * @param {Object} exerciseData - Exercise details
   * @returns {Object} Updated termination
   */
  /**
   * Issue #1289: this was the SECOND copy of the racy exercise-ledger write in
   * the termination flow (the other being terminationService.recordExercise),
   * and the weaker of the two — it pushed onto `termination.exerciseHistory`
   * IN PLACE, `$set` the whole array built from a stale read, derived
   * `sharesExercised` from that same stale snapshot, and had no share-ceiling
   * check at all. So concurrent calls erased each other's events, and a single
   * call could exercise past the vested balance.
   *
   * Both paths now go through the shared `appendToLedger`, which re-reads
   * immediately before writing, append-merges onto the fresh array, persists
   * the total it actually validated, and retries a lost race rather than
   * reporting a success that is not in the ledger. See
   * models/base/appendToLedger.js for why an optimistic lock or `$inc` is not
   * available at this storage layer.
   */
  async recordExercise(terminationId, exerciseData) {
    return appendToLedger({
      read: () => this.findByTerminationId(terminationId),
      write: (payload) => baseModel.updateOne.call(baseModel,
        { terminationId },
        { $set: payload }
      ),
      historyField: 'exerciseHistory',
      totalField: 'sharesExercised',
      amountField: 'shares',
      amount: exerciseData.shares,
      entry: {
        date: exerciseData.date || new Date().toISOString(),
        shares: exerciseData.shares,
        exercisePrice: exerciseData.exercisePrice,
        fmvAtExercise: exerciseData.fmvAtExercise,
        totalCost: exerciseData.totalCost,
        taxWithholding: exerciseData.taxWithholding
      },
      // Issue #1289: a ceiling this copy never had, evaluated against the
      // re-read row so two individually-legal exercises cannot combine to
      // exceed the vested balance. Skipped when the row carries no vested
      // figure, so this does not start refusing rows it previously accepted
      // for a reason unrelated to the race.
      precondition: (row, newTotal) => {
        const vested = Number(row.vestedSharesAtTermination);
        if (!Number.isFinite(vested)) return null;
        return newTotal > vested ? 'Insufficient shares available' : null;
      },
      notFoundMessage: 'Termination not found'
    });
  },

  /**
   * Extend exercise window
   * @param {string} terminationId - Termination ID
   * @param {number} additionalDays - Days to extend
   * @param {string} approvedBy - Approver ID
   * @param {string} reason - Extension reason
   * @returns {Object} Updated termination
   */
  async extendExerciseWindow(terminationId, additionalDays, approvedBy, reason) {
    // Issue #1437: delegates to `extendWindowGuarded`. The body here had the
    // same lost-update race, NO expired-window guard at all (so it would
    // extend a window that had already lapsed), and never maintained
    // `exerciseWindowDays`. Replaced rather than kept alongside the guarded
    // version — an unguarded entry point beside a guarded one is how #1234's
    // model-only fix got bypassed by its own controller (#1291).
    return this.extendWindowGuarded(terminationId, { additionalDays, approvedBy, reason });
  },

  /**
   * Issue #1437: extend the exercise window, version-asserted and re-derived.
   *
   * `exerciseWindowEndDate`/`exerciseWindowDays` govern how long a terminated
   * employee has to exercise their vested options — a legally meaningful
   * deadline, not a cosmetic counter.
   *
   * Both this model and `terminationService.extendExerciseWindow` read the
   * record, computed the new end date by adding days to the value just read,
   * and wrote unconditionally filtered only by the id. Two concurrent
   * extensions both read the same base, both added their own days to it, and
   * the second overwrote the first — 30 + 30 produced a 30-day extension while
   * BOTH approvers were told theirs was recorded.
   *
   * `guardedMerge` rather than `guardedTransition`: extensions are cumulative
   * and both are legitimate, so the loser must re-read and re-apply onto the
   * winner's new deadline rather than be refused. The retry is sound because
   * "add N days to whatever the deadline now is" stays meaningful against newer
   * data — the same reasoning that makes a keyed vote merge retryable (#1361)
   * and a blind counter increment not (#1261).
   *
   * @param {string} terminationId
   * @param {Object} extension - { additionalDays, approvedBy, reason }
   * @returns {Object} the termination after the write
   */
  async extendWindowGuarded(terminationId, extension = {}) {
    const additionalDays = Number(extension.additionalDays);
    if (!Number.isFinite(additionalDays) || additionalDays <= 0) {
      throw new Error('Extension requires a positive number of additional days');
    }

    return guardedMerge({
      model: baseModel,
      filter: { terminationId },
      notFoundMessage: 'Termination not found',
      // Re-evaluated on every attempt against the FRESH row, which is what
      // makes this safe: an extension cannot be applied to a window that
      // lapsed, or was expired by a concurrent status recalculation, between
      // the caller's request and the write actually landing.
      precondition: (t) => {
        if (!t.exerciseWindowEndDate) {
          return 'Termination has no exercise window to extend';
        }
        if (new Date(t.exerciseWindowEndDate) < new Date()) {
          return 'Cannot extend expired exercise window';
        }
        return null;
      },
      merge: (t) => {
        // Derived from the freshly-read deadline, never a caller snapshot, so
        // two extensions compose instead of clobbering.
        const newEnd = new Date(t.exerciseWindowEndDate);
        newEnd.setDate(newEnd.getDate() + additionalDays);

        return {
          exerciseWindowEndDate: newEnd.toISOString(),
          // Kept in step with the date in the SAME row write. The old model
          // method did not maintain this field at all, so the counter and the
          // deadline it describes could disagree — meaning the window a report
          // showed and the one actually enforced were different numbers.
          exerciseWindowDays: (Number(t.exerciseWindowDays) || 0) + additionalDays,
          exerciseWindowExtended: true,
          extensionReason: extension.reason || null,
          extensionApprovedBy: extension.approvedBy || null,
          extensionApprovedDate: new Date().toISOString()
        };
      }
    });
  },

  /**
   * Issue #1437: recalculate status/forfeiture, version-asserted.
   *
   * This is the CROSS-FUNCTION half of the race, and why this issue is not a
   * sixth copy of the familiar shape. `terminationService
   * .updateTerminationStatus` reads `exerciseWindowEndDate` to decide
   * `isExpired`, then writes `status` and `sharesForfeited`. So "extend the
   * window" and "mark the window expired" are two different handlers racing on
   * the same underlying field.
   *
   * The damage is not a simultaneous write to one field — it is a stale
   * DECISION. The recalculation reads the pre-extension deadline, concludes the
   * window has lapsed, and writes `exercise_window_expired` plus a forfeiture
   * of every remaining share AFTER the deadline has legitimately moved forward.
   * An employee whose window was properly extended has their options forfeited
   * against a date that no longer exists, and neither write looks wrong alone.
   *
   * Guarding `extendExerciseWindow` against itself does not close this. Both
   * functions must assert against the same row version, which is what routing
   * both through these helpers achieves: the loser re-reads, sees the new
   * deadline, and reaches a different — correct — conclusion.
   *
   * No-op when nothing changes, deliberately: this runs on a schedule, and
   * burning a version on every poll would make every concurrent extension lose
   * a race against a recalculation that had nothing to say.
   *
   * @param {string} terminationId
   * @returns {Object} the termination (unchanged when no transition was due)
   */
  async recalculateStatusGuarded(terminationId) {
    // The decision function is applied to the FRESH row inside merge, so a
    // concurrent extension is seen and the expiry simply is not applied.
    const decide = (t) => {
      const vested = Number(t.vestedSharesAtTermination) || 0;
      const exercised = Number(t.sharesExercised) || 0;
      const expired = t.exerciseWindowEndDate
        ? new Date(t.exerciseWindowEndDate) < new Date()
        : false;

      if (exercised >= vested) {
        return { status: 'completed', sharesForfeited: Number(t.sharesForfeited) || 0 };
      }
      if (expired && t.status === 'exercise_window_open') {
        return { status: 'exercise_window_expired', sharesForfeited: vested - exercised };
      }
      return { status: t.status, sharesForfeited: Number(t.sharesForfeited) || 0 };
    };

    const current = await this.findByTerminationId(terminationId);
    if (!current) {
      throw new Error('Termination not found');
    }

    const intended = decide(current);
    if (intended.status === current.status
        && intended.sharesForfeited === (Number(current.sharesForfeited) || 0)) {
      return current;
    }

    return guardedMerge({
      model: baseModel,
      filter: { terminationId },
      notFoundMessage: 'Termination not found',
      merge: decide
    });
  },

  /**
   * Update termination status
   * @param {string} terminationId - Termination ID
   * @param {string} status - New status
   * @param {Object} options - Additional data
   * @returns {Object} Updated termination
   */
  async updateStatus(terminationId, status, options = {}) {
    const updateData = { status };

    if (status === 'processing' && options.processedBy) {
      updateData.processedBy = options.processedBy;
      updateData.processedAt = new Date().toISOString();
    }

    if (options.notes) {
      updateData.notes = options.notes;
    }

    return baseModel.updateOne.call(baseModel,
      { terminationId },
      { $set: updateData }
    );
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

module.exports = Termination;
