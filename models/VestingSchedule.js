/**
 * VestingSchedule Model
 * Issue #78: Implement Automated Vesting Schedules
 *
 * Data model for tracking equity vesting schedules with support for:
 * - Cliff periods and vesting frequencies
 * - Single and double trigger acceleration
 * - Status tracking and notifications
 *
 * Migrated to ZeroDB
 */

const { createModel } = require('./base/ZeroDBModel');
const { guardedTransition, guardedMerge } = require('./base/guardedTransition');
const { v4: uuidv4 } = require('uuid');

// Valid grant types
const GRANT_TYPES = ['ISO', 'NSO', 'RSA', 'RSU', 'SAR', 'phantom'];

// Valid vesting frequencies
const VESTING_FREQUENCIES = ['daily', 'monthly', 'quarterly', 'annually'];

// Valid statuses
const VALID_STATUSES = ['active', 'paused', 'completed', 'terminated', 'accelerated'];

// Valid termination types
const TERMINATION_TYPES = [
  'voluntary',
  'involuntary_without_cause',
  'involuntary_with_cause',
  'constructive_termination',
  'good_reason',
  'death',
  'disability'
];

// Valid acceleration types
const ACCELERATION_TYPES = ['single_trigger', 'double_trigger', 'board_discretion'];

// Valid trigger events
const TRIGGER_EVENTS = ['change_of_control', 'ipo', 'merger', 'acquisition'];

// Valid vesting event types
const VESTING_EVENT_TYPES = ['cliff', 'periodic', 'acceleration', 'manual'];

// Schema definition for documentation and validation
const vestingScheduleSchema = {
  scheduleId: { type: 'string', required: true, unique: true },
  equityPlanId: { type: 'string', required: true },
  stakeholderId: { type: 'string', required: true },
  companyId: { type: 'string', default: null },
  totalShares: { type: 'number', required: true },
  grantDate: { type: 'date', required: true },
  grantType: { type: 'string', enum: GRANT_TYPES, default: 'ISO' },
  exercisePrice: { type: 'number', default: 0 },
  vestingStartDate: { type: 'date', required: true },
  cliffPeriodMonths: { type: 'number', default: 12 },
  vestingPeriodMonths: { type: 'number', default: 48 },
  vestingFrequency: { type: 'string', enum: VESTING_FREQUENCIES, default: 'monthly' },
  accelerationTerms: {
    type: 'object',
    default: {
      singleTrigger: {
        enabled: false,
        accelerationPercentage: 0,
        events: []
      },
      doubleTrigger: {
        enabled: false,
        accelerationPercentage: 100,
        terminationTypes: [],
        windowPeriodMonths: 12
      }
    }
  },
  vestedShares: { type: 'number', default: 0 },
  unvestedShares: { type: 'number', default: 0 },
  lastVestingDate: { type: 'date', default: null },
  nextVestingDate: { type: 'date', default: null },
  cliffDate: { type: 'date', default: null },
  vestingEndDate: { type: 'date', default: null },
  status: { type: 'string', enum: VALID_STATUSES, default: 'active' },
  vestingHistory: { type: 'array', default: [] },
  pausedAt: { type: 'date', default: null },
  pausedDays: { type: 'number', default: 0 },
  terminationDate: { type: 'date', default: null },
  terminationType: { type: 'string', enum: TERMINATION_TYPES, default: null },
  accelerationDate: { type: 'date', default: null },
  accelerationType: { type: 'string', enum: ACCELERATION_TYPES, default: null },
  acceleratedShares: { type: 'number', default: 0 },
  notes: { type: 'string', default: '' },
  metadata: { type: 'object', default: {} },
  createdBy: { type: 'string', default: null },
  updatedBy: { type: 'string', default: null },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('vesting_schedules', vestingScheduleSchema);

// Extended VestingSchedule model with business logic
const VestingSchedule = {
  ...baseModel,
  tableName: 'vesting_schedules',
  schema: vestingScheduleSchema,

  // Export constants
  GRANT_TYPES,
  VESTING_FREQUENCIES,
  VALID_STATUSES,
  TERMINATION_TYPES,
  ACCELERATION_TYPES,
  TRIGGER_EVENTS,
  VESTING_EVENT_TYPES,

  /**
   * Create a new vesting schedule with defaults
   * @param {Object} data - Schedule data
   * @returns {Object} Created schedule
   */
  async create(data) {
    if (!data.scheduleId) {
      data.scheduleId = `vs_${uuidv4()}`;
    }

    // Validate total shares
    if (data.totalShares < 1) {
      throw new Error('totalShares must be at least 1');
    }

    // Calculate cliff date
    if (data.vestingStartDate) {
      const vestingStart = new Date(data.vestingStartDate);

      /**
       * Issue #2128: do the month arithmetic on NUMBERS. These dates are
       * PERSISTED, so a string operand corrupts stored state rather than one
       * response.
       *
       * This read `setMonth(getMonth() + (data.cliffPeriodMonths || 12))`.
       * `:57-58` declare both periods `{ type: 'number' }` with non-zero
       * defaults, but `|| N` guards ABSENCE, not type, and the ZeroDB base
       * model enforces neither declared types nor defaults (#1189).
       * `createVestingSchedule` spreads `...req.body` raw
       * (controllers/vestingScheduleController.js:136-143), so a JSON client
       * sending `"cliffPeriodMonths": "12"` arrived here verbatim — and
       * `setMonth` ACCEPTS the concatenated numeric string as a month offset.
       *
       * MEASURED, standard 1-year cliff / 4-year vest:
       *
       *   start       getMonth  cliffDate stored  correct     endDate stored
       *   2026-01-15  0         2027-01-15        2027-01-15  2030-01-15   OK
       *   2026-03-15  2         2043-09-15        2027-03-15  2046-09-15   WRONG
       *   2026-06-15  5         2068-09-15        2027-06-15  2071-09-15   WRONG
       *   2026-11-15  10        2110-05-14        2027-11-15  2113-05-14   WRONG
       *
       * JANUARY STARTS WERE ACCIDENTALLY CORRECT — `getMonth()` is 0 and
       * `0 + '12'` is `'012'`, which parses back to 12. That is almost
       * certainly why this survived: anyone testing with a Jan 1 start saw the
       * right answer, and the error is a function of the start MONTH rather
       * than a constant offset (the same camouflage as #2113).
       *
       * CONSEQUENCE: no employee on an affected schedule ever reaches cliff,
       * and the corrupt `vestingEndDate` feeds the vesting forecast and report
       * event generation. Because the values are written, fixing this stops new
       * corruption and does NOT repair existing rows — #2128 records that as a
       * separate measurement rather than guessing a migration (#1365/#1409).
       *
       * THE DEFAULTS, and why they differ between the two fields — the #2117
       * asymmetry, which applies identically on this write side:
       *
       *   cliffPeriodMonths    0 is LEGITIMATE and means "no cliff", handled by
       *                        the `> 0` branch below. So the floor is `|| 12`
       *                        ONLY inside the branch where it is already
       *                        known positive, which makes it a no-op kept for
       *                        symmetry with the declared default rather than a
       *                        behaviour change.
       *   vestingPeriodMonths  a DIVISOR downstream, so 0 is an arithmetic
       *                        impossibility rather than a configuration. It
       *                        takes a real `|| 48` floor, because
       *                        `numericField(null, 48)` is 0 — Number(null) is
       *                        finite, the #1973 trap. Without the floor an
       *                        absent period would set vestingEndDate equal to
       *                        the start and mark every grant instantly fully
       *                        vested.
       *
       * The `> 0` guard is coerced too. It was a string comparison: `'0' > 0`
       * is false, so a string zero took the no-cliff branch BY ACCIDENT. Now it
       * is correct by construction.
       *
       * `Number(x)` + an explicit finite check rather than `numericField`,
       * following this file's own stated convention (see the comment at the
       * `isFullyVested` guard below, and #1428's hardened siblings at :351,
       * :408, :473, :544, :579). That choice matters here for the same reason
       * it does there: `numericField(null, 48)` returns 0 because
       * `Number(null)` is finite, so the helper's fallback argument cannot
       * express "absent means 48" on its own. Doing the presence test
       * explicitly says what is meant, and avoids introducing a second idiom
       * into a file that deliberately uses one.
       *
       * MEASURED semantics of the two expressions, stated because the
       * asymmetry is deliberate and would otherwise read as an oversight:
       *
       *   value       cliffMonths   vestingMonths
       *   undefined   12            48            both take the declared default
       *   null        0             48
       *   ''          0             48
       *   []          0             48
       *   '0' / 0     0             48
       *   '12' / 12   12            12
       *
       * So for the CLIFF, every form of absence except `undefined` reads as
       * "no cliff" — which is the SAFE reading of an ambiguous value, because
       * it vests on the normal schedule from month one rather than withholding
       * shares behind a cliff the holder may never have agreed to. That is the
       * same call #2117 made for this field on the read side, and the two sides
       * now agree.
       *
       * For the VESTING PERIOD there is no safe zero, so `> 0` is part of the
       * presence test rather than a separate guard.
       */
      const rawCliff = Number(data.cliffPeriodMonths);
      const cliffMonths = Number.isFinite(rawCliff) ? rawCliff : 12;
      const rawVesting = Number(data.vestingPeriodMonths);
      const vestingMonths = Number.isFinite(rawVesting) && rawVesting > 0 ? rawVesting : 48;

      if (cliffMonths > 0) {
        const cliffDate = new Date(vestingStart);
        cliffDate.setMonth(cliffDate.getMonth() + cliffMonths);
        data.cliffDate = cliffDate.toISOString();
      } else {
        data.cliffDate = vestingStart.toISOString();
      }

      // Calculate vesting end date
      const endDate = new Date(vestingStart);
      endDate.setMonth(endDate.getMonth() + vestingMonths);
      data.vestingEndDate = endDate.toISOString();
    }

    // Initialize unvested shares
    if (data.unvestedShares === undefined) {
      data.unvestedShares = data.totalShares - (data.vestedShares || 0);
    }

    if (!data.status) {
      data.status = 'active';
    }

    return baseModel.create.call(baseModel, data);
  },

  /**
   * Find schedule by scheduleId
   * @param {string} scheduleId - Schedule ID
   * @returns {Object|null} Schedule or null
   */
  async findByScheduleId(scheduleId) {
    return baseModel.findOne.call(baseModel, { scheduleId });
  },

  /**
   * Find schedules by stakeholder
   * @param {string} stakeholderId - Stakeholder ID
   * @param {Object} options - Query options
   * @returns {Array} Schedules for stakeholder
   */
  async findByStakeholder(stakeholderId, options = {}) {
    const query = { stakeholderId };
    if (options.status) {
      query.status = options.status;
    }
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Find schedules by equity plan
   * @param {string} equityPlanId - Equity plan ID
   * @param {Object} options - Query options
   * @returns {Array} Schedules for plan
   */
  async findByEquityPlan(equityPlanId, options = {}) {
    const query = { equityPlanId };
    if (options.status) {
      query.status = options.status;
    }
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Find schedules by company
   * @param {string} companyId - Company ID
   * @param {Object} options - Query options
   * @returns {Array} Schedules for company
   */
  async findByCompany(companyId, options = {}) {
    const query = { companyId };
    if (options.status) {
      query.status = options.status;
    }
    return baseModel.find.call(baseModel, query);
  },

  /**
   * Get vesting percentage
   * @param {Object} schedule - Schedule object
   * @returns {number} Vesting percentage
   */
  getVestingPercentage(schedule) {
    if (schedule.totalShares === 0) return 0;
    return (schedule.vestedShares / schedule.totalShares) * 100;
  },

  /**
   * Check if cliff has passed
   * @param {Object} schedule - Schedule object
   * @returns {boolean} True if cliff passed
   */
  cliffPassed(schedule) {
    if (!schedule.cliffDate) return true;
    return new Date() >= new Date(schedule.cliffDate);
  },

  /**
   * Check if fully vested
   * @param {Object} schedule - Schedule object
   * @returns {boolean} True if fully vested
   */
  isFullyVested(schedule) {
    // Issue #2054: `>=` on two ZeroDB string fields compares LEXICOGRAPHICALLY,
    // not numerically. ZeroDB returns declared-numeric fields as strings for
    // real rows — measured live in #1220 — and `'250000' >= '1000000'` is TRUE
    // because '2' sorts after '1'. So a schedule a quarter vested reported
    // itself FULLY vested, and the bias is systematic rather than random:
    // a shorter numeric string with a higher leading digit always wins.
    //
    // THE COERCION IS NOT ENOUGH ON ITS OWN, and the naive version of this fix
    // is fail-OPEN. Writing it as
    //
    //   (Number(vestedShares) || 0) >= (Number(totalShares) || 0)
    //
    // collapses an UNREADABLE `totalShares` to 0, and every share count is
    // `>= 0` — so a schedule with a corrupt or absent total reports itself
    // FULLY VESTED. Measured against the original on the same inputs, that
    // flips two cases from false to true:
    //
    //   (undefined, undefined)   old false -> naive true
    //   (250000, 'garbage')      old false -> naive true
    //
    // "Fully vested" is a release decision: it is the direction that hands
    // over shares. So a fix that only coerced would have introduced a worse
    // bug than the one being fixed — the #1973 shape, where a coercion sweep
    // makes an unreadable field into a confident zero. `totalShares` is
    // therefore required to be a POSITIVE, readable number before any
    // comparison happens; anything else reports not-fully-vested, withholding
    // shares pending a human look.
    //
    // `Number(x)` + an explicit finite check rather than `numericField`,
    // matching #1428's hardened siblings in this same file (:351, :408, :473,
    // :544, :579) — and #1973 records that `numericField`'s own fallback
    // argument is the trap, since `Number(null)` is finite.
    const total = Number(schedule?.totalShares);
    if (!Number.isFinite(total) || total <= 0) return false;
    const vested = Number(schedule?.vestedShares);
    if (!Number.isFinite(vested)) return false;
    return vested >= total;
  },

  /**
   * Add vesting event
   * @param {string} scheduleId - Schedule ID
   * @param {Object} event - Vesting event
   * @returns {Object} Updated schedule
   */
  async addVestingEvent(scheduleId, event) {
    const schedule = await this.findByScheduleId(scheduleId);
    if (!schedule) {
      throw new Error('Schedule not found');
    }

    const vestingHistory = schedule.vestingHistory || [];

    // Issue #2054: `+` on two ZeroDB string fields CONCATENATES. ZeroDB
    // returns declared-numeric fields as strings for real rows (#1220,
    // measured live), so with `vestedShares: '250000'` and
    // `sharesVested: '50000'` this produced the string "25000050000" — and
    // the `-` on the next line then coerced that monster, writing
    // `unvestedShares: -24999050000`. Both went straight to the row via
    // `$set`, so a single vesting event could corrupt a schedule's share
    // counts beyond any arithmetic recovery.
    //
    // Same two failure modes as #1772/#1779/#1811, in a file whose NEWER
    // methods (#1428's four guarded lifecycle writes below) already coerce
    // correctly at :351/:408/:473/:544/:579. These three older methods predate
    // that hardening and its sweep did not reach them.
    //
    // REFUSE rather than coerce-to-zero on an unreadable input, which is the
    // part a `Number(x) || 0` fix would have got wrong. This is a WRITE to a
    // share ledger: silently treating a corrupt `vestedShares` as 0 would
    // persist a schedule claiming the employee has vested nothing, and
    // `unvestedShares` would be recomputed to match — a confident wrong
    // ledger, which is strictly worse than the concatenation it replaces
    // because it looks arithmetically consistent. #1973 is the standing record
    // of a coercion sweep turning an unreadable field into a confident zero
    // and introducing #1962 that way.
    //
    // Throwing is the right failure here specifically because this method has
    // NO CALLERS (verified: zero references across controllers/ and services/
    // outside tests). There is no live traffic to break, and a future caller
    // wiring it up gets told its data is bad rather than inheriting a silent
    // corruption. A live path would warrant a 4xx at the boundary instead.
    const currentVested = Number(schedule.vestedShares);
    const eventShares = Number(event.sharesVested);
    const totalShares = Number(schedule.totalShares);
    if (!Number.isFinite(currentVested) || !Number.isFinite(eventShares) || !Number.isFinite(totalShares)) {
      throw new Error(
        `Cannot add vesting event to ${scheduleId}: non-numeric share counts ` +
        `(vestedShares=${JSON.stringify(schedule.vestedShares)}, ` +
        `sharesVested=${JSON.stringify(event.sharesVested)}, ` +
        `totalShares=${JSON.stringify(schedule.totalShares)})`
      );
    }

    const newVestedShares = currentVested + eventShares;
    const newUnvestedShares = totalShares - newVestedShares;

    // The history entry is built AFTER validation, and from the coerced
    // numbers. Previously it was pushed first and recorded
    // `sharesVested: event.sharesVested` and
    // `cumulativeVested: event.cumulativeVested || schedule.vestedShares`
    // verbatim — so the audit trail preserved the same raw strings, and
    // `|| schedule.vestedShares` meant a legitimate `cumulativeVested: 0` fell
    // through to the stale pre-event figure (the truthiness-vs-presence
    // distinction #1565 records on this codebase's other derived fields).
    //
    // `cumulativeVested` now defaults to the POST-event total, which is what
    // "cumulative" means at the point an event is recorded; the pre-event
    // figure it used to store was off by exactly this event. A caller-supplied
    // value is still honoured, but only when it is a readable number.
    const suppliedCumulative = Number(event.cumulativeVested);
    vestingHistory.push({
      eventDate: event.eventDate || new Date().toISOString(),
      eventType: event.eventType,
      sharesVested: eventShares,
      cumulativeVested: Number.isFinite(suppliedCumulative) ? suppliedCumulative : newVestedShares,
      notes: event.notes
    });

    return baseModel.updateOne.call(baseModel,
      { scheduleId },
      {
        $set: {
          vestingHistory,
          vestedShares: newVestedShares,
          unvestedShares: newUnvestedShares,
          lastVestingDate: new Date().toISOString()
        }
      }
    );
  },

  /**
   * Issue #1428: the four vesting lifecycle writes, version-asserted.
   *
   * `controllers/vestingScheduleController.js` performed each of these inline:
   * read the schedule, compute new share counts from that snapshot, then write
   * unconditionally through `databaseAdapter.findByIdAndUpdate` filtered only
   * by the row id. Two concurrent calls both read the same base and the second
   * clobbered the first — on the permanent count of how many shares a
   * stakeholder has actually vested.
   *
   * `applyAcceleration` was the worst of the four: `newVestedShares` is
   * computed by `VestingCalculatorService` FROM the stale read, so an ordinary
   * vesting tick that landed in between was not merely raced, it was
   * recalculated away.
   *
   * The pre-existing `pause`/`resume`/`terminate`/`accelerate` methods below
   * had the same race AND no status preconditions at all — `pause` would
   * happily pause a terminated schedule. They are kept as thin delegations to
   * these guarded versions rather than left as a second, racy path, since a
   * duplicate unguarded entry point is how #1234's model-only fix got bypassed
   * by its own controller (#1291).
   *
   * Which primitive, chosen by shape rather than uniformly — the distinction
   * this bug family keeps turning on:
   *
   *   accelerate / terminate / pause   one-shot transitions; of N concurrent
   *                                   callers exactly one SHOULD win and the
   *                                   rest genuinely lost -> guardedTransition
   *
   *   resume                          banks a CUMULATIVE pausedDays counter;
   *                                   refusing the loser would discard real
   *                                   elapsed pause time -> guardedMerge, which
   *                                   re-reads and re-derives instead
   *
   * @param {string} scheduleId
   * @param {Object} acceleration - { vestedShares, accelerationType, acceleratedShares }
   * @returns {Object} the schedule after the write
   */
  async accelerateGuarded(scheduleId, acceleration = {}) {
    const newVested = Number(acceleration.vestedShares);
    if (!Number.isFinite(newVested) || newVested < 0) {
      throw new Error('Acceleration requires a non-negative vestedShares figure');
    }

    // `guardedMerge` rather than `guardedTransition` here even though this IS a
    // one-shot transition, for a mechanical reason worth stating: the resulting
    // status ('accelerated' when fully vested, otherwise 'active') depends on
    // the FRESH row's totalShares, and guardedTransition takes `nextStatus` as
    // a fixed value applied after `buildFields` — so a status computed from the
    // re-read row cannot be expressed through it. Single-winner semantics are
    // preserved because this merge is not cumulative: the precondition below
    // refuses a schedule already accelerated, so of two concurrent callers only
    // one finds an acceleratable row.
    return guardedMerge({
      model: baseModel,
      filter: { scheduleId },
      notFoundMessage: 'Schedule not found',
      // Re-evaluated on every attempt, so a schedule terminated or accelerated
      // by a concurrent call mid-retry is refused rather than overwritten.
      precondition: (s) => {
        if (s.status === 'terminated' || s.status === 'completed') {
          return `Cannot accelerate a ${s.status} schedule`;
        }
        if (s.status === 'accelerated') {
          return 'Schedule has already been accelerated';
        }
        return null;
      },
      // Derived from the FRESH row, never the caller's snapshot — so the
      // unvested complement and the status decision are computed against
      // totalShares as stored at write time.
      merge: (s) => {
        const total = Number(s.totalShares) || 0;
        const vested = Math.min(newVested, total);
        const accelerated = Number(acceleration.acceleratedShares) || 0;

        const fields = {
          vestedShares: vested,
          // Written in the SAME row write as vestedShares. Splitting them would
          // let a torn write leave the schedule claiming a share total it does
          // not have.
          unvestedShares: total - vested,
          status: vested >= total ? 'accelerated' : 'active',
          accelerationDate: new Date().toISOString(),
          accelerationType: acceleration.accelerationType || null,
          acceleratedShares: accelerated
        };

        // Optional history entry, APPEND-MERGED onto the freshly re-read array
        // rather than onto a snapshot — otherwise a concurrent vesting event
        // that landed in between would be erased by the `$set` of the whole
        // array, which is the half of this bug class that destroys records
        // rather than merely drifting a number.
        if (acceleration.historyEntry) {
          fields.vestingHistory = [
            ...(Array.isArray(s.vestingHistory) ? s.vestingHistory : []),
            { ...acceleration.historyEntry, cumulativeVested: vested }
          ];
        }

        return fields;
      }
    });
  },

  /**
   * Issue #1428: terminate, version-asserted. Freezes the vested count as of
   * the termination date, which is the figure the cap table and any severance
   * calculation read afterwards.
   *
   * @param {string} scheduleId
   * @param {Object} termination - { vestedShares, terminationType, terminationDate }
   */
  async terminateGuarded(scheduleId, termination = {}) {
    const finalVested = Number(termination.vestedShares);
    if (!Number.isFinite(finalVested) || finalVested < 0) {
      throw new Error('Termination requires a non-negative vestedShares figure');
    }

    return guardedMerge({
      model: baseModel,
      filter: { scheduleId },
      notFoundMessage: 'Schedule not found',
      precondition: (s) => (
        s.status === 'terminated' || s.status === 'completed'
          ? 'Schedule is already terminated or completed'
          : null
      ),
      merge: (s) => {
        const total = Number(s.totalShares) || 0;
        const vested = Math.min(finalVested, total);
        return {
          status: 'terminated',
          terminationDate: termination.terminationDate || new Date().toISOString(),
          terminationType: termination.terminationType || 'voluntary',
          vestedShares: vested,
          unvestedShares: total - vested,
          nextVestingDate: null
        };
      }
    });
  },

  /**
   * Issue #1428: pause, version-asserted.
   *
   * A plain status transition — of two concurrent pauses exactly one should
   * establish the pause, and the loser must be told rather than silently
   * overwriting the winner's `pausedAt` (which is what the resume path later
   * measures elapsed time from).
   */
  async pauseGuarded(scheduleId) {
    return guardedTransition({
      model: baseModel,
      filter: { scheduleId },
      notFoundMessage: 'Schedule not found',
      precondition: (s) => (
        s.status === 'active' ? null : 'Cannot pause a non-active schedule'
      ),
      nextStatus: 'paused',
      fields: { pausedAt: new Date().toISOString() }
    });
  },

  /**
   * Issue #1428: resume, with the cumulative counter re-derived on retry.
   *
   * This is the one of the four that could NOT be a plain status transition.
   * The controller had:
   *
   *     pausedDays: (schedule.pausedDays || 0) + pausedDays
   *
   * an increment computed from a stale read — the textbook shape of this bug
   * family. But refusing the loser is not right either: the elapsed pause time
   * is a real fact that has to be banked, not discarded.
   *
   * `guardedMerge` re-reads and re-derives, so the already-banked total comes
   * from the fresh row each attempt. Resuming twice concurrently banks the
   * cycle exactly once, because the `status === 'paused'` precondition is
   * re-checked against that same fresh row: the second caller finds the
   * schedule already active and is refused rather than adding its own elapsed
   * time a second time.
   */
  async resumeGuarded(scheduleId) {
    return guardedMerge({
      model: baseModel,
      filter: { scheduleId },
      notFoundMessage: 'Schedule not found',
      precondition: (s) => (
        s.status === 'paused' ? null : 'Cannot resume a non-paused schedule'
      ),
      merge: (s) => {
        // Both the banked total and this cycle's elapsed time come from the
        // freshly-read row.
        const banked = Number(s.pausedDays) || 0;
        let elapsed = 0;
        if (s.pausedAt) {
          const ms = Date.now() - new Date(s.pausedAt).getTime();
          // Guarded against a bad/future pausedAt: NaN or a negative would
          // poison this cumulative counter permanently, and it is never
          // recomputed from anything else.
          elapsed = Number.isFinite(ms) && ms > 0
            ? Math.floor(ms / (1000 * 60 * 60 * 24))
            : 0;
        }
        return {
          status: 'active',
          pausedAt: null,
          pausedDays: banked + elapsed
        };
      }
    });
  },

  /**
   * Pause vesting
   *
   * Issue #1428: delegates to `pauseGuarded` rather than keeping its own
   * unguarded write. This method had the same race AND no status precondition
   * at all — it would happily pause a terminated schedule. Leaving a second
   * unguarded entry point beside a guarded one is how #1234's model-only fix
   * got bypassed by its own controller (#1291), so the racy body is removed
   * rather than merely supplemented.
   *
   * @param {string} scheduleId - Schedule ID
   * @returns {Object} Updated schedule
   */
  async pause(scheduleId) {
    return this.pauseGuarded(scheduleId);
  },

  /**
   * Resume vesting
   * @param {string} scheduleId - Schedule ID
   * @returns {Object} Updated schedule
   */
  /**
   * Issue #1428: delegates to `resumeGuarded`. The body here was the textbook
   * increment-from-a-stale-read — `pausedDays += elapsed` computed from a
   * snapshot — and is replaced rather than kept alongside the guarded version.
   */
  async resume(scheduleId) {
    return this.resumeGuarded(scheduleId);
  },

  /**
   * Terminate vesting
   *
   * Issue #1428: delegates to `terminateGuarded`. Note this signature takes
   * only a termination TYPE and never froze the vested count, so a schedule
   * terminated through here kept accruing on paper. `terminateGuarded` requires
   * the final vested figure, which is what the cap table reads afterwards; the
   * current count is passed through so this entry point stays behaviour-
   * compatible while becoming race-safe.
   *
   * @param {string} scheduleId - Schedule ID
   * @param {string} terminationType - Termination type
   * @returns {Object} Updated schedule
   */
  async terminate(scheduleId, terminationType) {
    const schedule = await this.findByScheduleId(scheduleId);
    if (!schedule) {
      throw new Error('Schedule not found');
    }
    return this.terminateGuarded(scheduleId, {
      vestedShares: Number(schedule.vestedShares) || 0,
      terminationType,
      terminationDate: new Date().toISOString()
    });
  },

  /**
   * Accelerate vesting
   * @param {string} scheduleId - Schedule ID
   * @param {string} accelerationType - Acceleration type
   * @param {number} sharesToAccelerate - Number of shares to accelerate
   * @returns {Object} Updated schedule
   */
  /**
   * Issue #1428: delegates to `accelerateGuarded`.
   *
   * The body here was the fullest instance of the bug in this file: it computed
   * `newVestedShares` from a snapshot AND rebuilt `vestingHistory` from that
   * same snapshot with `push` + `$set` of the whole array — so a concurrent
   * vesting event landing in between was not merely raced, its history entry
   * was deleted while its caller was told the write succeeded.
   *
   * The share arithmetic stays here because it is this entry point's contract
   * (accelerate N of the remaining unvested shares); only the write moves. The
   * re-read inside `accelerateGuarded` means the figures are re-validated
   * against the current row before they land, and the history entry is
   * append-merged onto the freshly-read array rather than a stale copy.
   */
  async accelerate(scheduleId, accelerationType, sharesToAccelerate) {
    const schedule = await this.findByScheduleId(scheduleId);
    if (!schedule) {
      throw new Error('Schedule not found');
    }

    const acceleratedShares = Math.min(sharesToAccelerate, schedule.unvestedShares);
    const newVestedShares = (Number(schedule.vestedShares) || 0) + acceleratedShares;

    return this.accelerateGuarded(scheduleId, {
      vestedShares: newVestedShares,
      accelerationType,
      acceleratedShares,
      historyEntry: {
        eventDate: new Date().toISOString(),
        eventType: 'acceleration',
        sharesVested: acceleratedShares,
        notes: `Accelerated via ${accelerationType}`
      }
    });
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

module.exports = VestingSchedule;
