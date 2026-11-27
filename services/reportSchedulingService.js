/**
 * Report Scheduling Service
 * Issue #112: Create Report Scheduling System
 *
 * Service for managing automated report scheduling including:
 * - CRUD operations for schedules
 * - Report execution
 * - Cron-based scheduling
 * - Delivery tracking
 */

const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');
const { isValidEmailFormat } = require('../utils/emailFormat');
// Issue #1892: ZeroDB returns numeric fields as STRINGS (#1220) and `+`
// concatenates; `|| 0`/`|| 1` guard absence, not type. #1784 made
// utils/numericField the one definition of the rule.
const { numericField } = require('../utils/numericField');
// Issue #1944: an adapter-created row carries `row_id` and NOT `_id` in
// production (#1661), so the execution row must be addressed by `rowKey` with
// `executionId` as the business-id fallback. `ReportExecution` IS mapped to
// `executionId` in `_businessIdField` (#1748), so either resolves — but
// preferring the row key avoids a second resolution round-trip.
const { rowKey } = require('../utils/rowKey');

class ReportSchedulingService {
  /**
   * Validate a cron expression
   * @param {string} expression - Cron expression to validate
   * @returns {boolean} Whether the expression is valid
   */
  static validateCronExpression(expression) {
    if (!expression || typeof expression !== 'string') {
      return false;
    }

    const parts = expression.trim().split(/\s+/);
    if (parts.length !== 5) {
      return false;
    }

    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;

    // Validate minute (0-59)
    if (!this._validateCronField(minute, 0, 59)) {
      return false;
    }

    // Validate hour (0-23)
    if (!this._validateCronField(hour, 0, 23)) {
      return false;
    }

    // Validate day of month (1-31)
    if (!this._validateCronField(dayOfMonth, 1, 31)) {
      return false;
    }

    // Validate month (1-12)
    if (!this._validateCronField(month, 1, 12)) {
      return false;
    }

    // Validate day of week (0-6)
    if (!this._validateCronField(dayOfWeek, 0, 6)) {
      return false;
    }

    return true;
  }

  /**
   * Validate a single cron field
   * @private
   */
  static _validateCronField(field, min, max) {
    // Handle wildcard
    if (field === '*') {
      return true;
    }

    // Handle step values (*/n)
    if (field.startsWith('*/')) {
      const step = parseInt(field.substring(2), 10);
      return !isNaN(step) && step > 0 && step <= max;
    }

    // Handle ranges (n-m)
    if (field.includes('-')) {
      const [start, end] = field.split('-').map(n => parseInt(n, 10));
      return !isNaN(start) && !isNaN(end) && start >= min && end <= max && start <= end;
    }

    // Handle lists (n,m,...)
    if (field.includes(',')) {
      const values = field.split(',').map(n => parseInt(n, 10));
      return values.every(v => !isNaN(v) && v >= min && v <= max);
    }

    // Handle single value
    const value = parseInt(field, 10);
    return !isNaN(value) && value >= min && value <= max;
  }

  /**
   * Calculate the next run time from a cron expression
   * @param {string} cronExpression - Cron expression
   * @param {string} timezone - Timezone string (default: 'UTC')
   * @param {Date} fromDate - Date to calculate from (default: now)
   * @returns {Date} Next run date
   */
  static calculateNextRunTime(cronExpression, timezone = 'UTC', fromDate = new Date()) {
    const parts = cronExpression.trim().split(/\s+/);
    const [minuteExpr, hourExpr, dayOfMonthExpr, monthExpr, dayOfWeekExpr] = parts;

    // Start from the next minute
    const next = new Date(fromDate);
    next.setSeconds(0);
    next.setMilliseconds(0);
    next.setMinutes(next.getMinutes() + 1);

    // Simple implementation: iterate until we find a matching time
    const maxIterations = 366 * 24 * 60; // Max 1 year of minutes

    for (let i = 0; i < maxIterations; i++) {
      const minute = next.getMinutes();
      const hour = next.getHours();
      const dayOfMonth = next.getDate();
      const month = next.getMonth() + 1; // JS months are 0-indexed
      const dayOfWeek = next.getDay();

      if (
        this._matchesCronField(minute, minuteExpr) &&
        this._matchesCronField(hour, hourExpr) &&
        this._matchesCronField(dayOfMonth, dayOfMonthExpr) &&
        this._matchesCronField(month, monthExpr) &&
        this._matchesCronField(dayOfWeek, dayOfWeekExpr)
      ) {
        // Apply timezone offset if not UTC
        if (timezone !== 'UTC') {
          // Simple timezone handling - in production, use a library like moment-timezone
          const tzOffsets = {
            'America/New_York': -5,
            'America/Los_Angeles': -8,
            'Europe/London': 0,
            'Europe/Paris': 1,
            'Asia/Tokyo': 9
          };
          const offset = tzOffsets[timezone] || 0;
          next.setHours(next.getHours() - offset);
        }
        return next;
      }

      // Move to next minute
      next.setMinutes(next.getMinutes() + 1);
    }

    // Fallback: return 1 day from now if no match found
    const fallback = new Date(fromDate);
    fallback.setDate(fallback.getDate() + 1);
    return fallback;
  }

  /**
   * Check if a value matches a cron field expression
   * @private
   */
  static _matchesCronField(value, expression) {
    if (expression === '*') {
      return true;
    }

    if (expression.startsWith('*/')) {
      const step = parseInt(expression.substring(2), 10);
      return value % step === 0;
    }

    if (expression.includes('-')) {
      const [start, end] = expression.split('-').map(n => parseInt(n, 10));
      return value >= start && value <= end;
    }

    if (expression.includes(',')) {
      const values = expression.split(',').map(n => parseInt(n, 10));
      return values.includes(value);
    }

    return parseInt(expression, 10) === value;
  }

  /**
   * Validate email format
   * @private
   */
  static _validateEmail(email) {
    // Issue #1440: delegates to the one shared validator. The copy that used
    // to live here accepted `user..name@example.com` and a 1-character TLD.
    return isValidEmailFormat(email);
  }

  /**
   * Create a new scheduled report
   * @param {Object} data - Schedule data
   * @returns {Object} Created schedule
   */
  static async createSchedule(data) {
    // Validate required fields
    if (!data.companyId || !data.reportType || !data.name || !data.schedule) {
      throw new Error('Missing required fields: companyId, reportType, name, and schedule are required');
    }

    // Validate cron expression
    if (!this.validateCronExpression(data.schedule)) {
      throw new Error('Invalid cron expression');
    }

    // Validate email recipients if provided
    if (data.recipients && data.recipients.length > 0) {
      for (const email of data.recipients) {
        if (!this._validateEmail(email)) {
          throw new Error(`Invalid email format: ${email}`);
        }
      }
    }

    const scheduleData = {
      ...data,
      scheduleId: `RS-${uuidv4().slice(0, 8).toUpperCase()}`,
      status: 'active',
      nextRunAt: this.calculateNextRunTime(data.schedule, data.timezone || 'UTC')
    };

    return await databaseAdapter.create('ScheduledReport', scheduleData);
  }

  /**
   * Update an existing schedule
   * @param {string} scheduleId - Schedule ID
   * @param {Object} updateData - Data to update
   * @returns {Object} Updated schedule
   */
  static async updateSchedule(scheduleId, updateData, callerCompanyId = null) {
    const existing = await databaseAdapter.findOne('ScheduledReport', { scheduleId });
    if (!existing) {
      throw new Error('Schedule not found');
    }

    // Issue #1137: the enforcement belongs HERE, not only in the controller.
    // All three by-ID functions looked up by scheduleId alone, so any other
    // caller — a job, a script, a future route — would walk straight past a
    // controller-only guard. That is #973's lesson, where I closed an issue
    // having guarded the controller and it was correctly reopened.
    //
    // `callerCompanyId` of null means a platform caller, who may act across
    // companies. Callers must pass null deliberately; the controller refuses a
    // non-platform caller with no company rather than passing undefined, which
    // would be read here as "platform" and silently skip the check (#1030).
    //
    // Reports as 'Schedule not found' for a foreign schedule — identical to the
    // genuinely-missing case — so scheduleIds cannot be enumerated.
    if (!ReportSchedulingService.isVisibleTo(existing, callerCompanyId)) {
      throw new Error('Schedule not found');
    }

    // Issue #1137: `updateData` reached the write with companyId intact, so an
    // owned schedule could be reassigned to another company — the writable-
    // companyId shape found four other times today (#1021, #1102, #894, #1145),
    // always sitting beside a correct ownership check.
    delete updateData.companyId;

    // Don't allow updating scheduleId
    delete updateData.scheduleId;

    // Validate cron expression if being updated
    if (updateData.schedule) {
      if (!this.validateCronExpression(updateData.schedule)) {
        throw new Error('Invalid cron expression');
      }
      // Recalculate next run time
      updateData.nextRunAt = this.calculateNextRunTime(
        updateData.schedule,
        updateData.timezone || existing.timezone || 'UTC'
      );
    }

    // Validate email recipients if being updated
    if (updateData.recipients && updateData.recipients.length > 0) {
      for (const email of updateData.recipients) {
        if (!this._validateEmail(email)) {
          throw new Error(`Invalid email format: ${email}`);
        }
      }
    }

    return await databaseAdapter.findByIdAndUpdate(
      'ScheduledReport',
      scheduleId,
      updateData,
      { new: true }
    );
  }

  /**
   * Pause an active schedule
   * @param {string} scheduleId - Schedule ID
   * @returns {Object} Paused schedule
   */
  static async pauseSchedule(scheduleId, callerCompanyId = null) {
    const existing = await databaseAdapter.findOne('ScheduledReport', { scheduleId });
    if (!existing) {
      throw new Error('Schedule not found');
    }

    // Issue #1183: same guard as #1137 added to getScheduleById/updateSchedule/
    // deleteSchedule — these four were missed by that fix. Enforced in the
    // SERVICE because any other caller (a cron job, a script, a future route)
    // would walk past a controller-only check (#973), and reusing the one
    // isVisibleTo comparison rather than copying it (#984).
    if (!ReportSchedulingService.isVisibleTo(existing, callerCompanyId)) {
      throw new Error('Schedule not found');
    }

    if (existing.status !== 'active') {
      throw new Error('Cannot pause a non-active schedule');
    }

    return await databaseAdapter.findByIdAndUpdate(
      'ScheduledReport',
      scheduleId,
      {
        status: 'paused',
        pausedAt: new Date()
      },
      { new: true }
    );
  }

  /**
   * Resume a paused schedule
   * @param {string} scheduleId - Schedule ID
   * @returns {Object} Resumed schedule
   */
  static async resumeSchedule(scheduleId, callerCompanyId = null) {
    const existing = await databaseAdapter.findOne('ScheduledReport', { scheduleId });
    if (!existing) {
      throw new Error('Schedule not found');
    }

    // Issue #1183: same guard as #1137 added to getScheduleById/updateSchedule/
    // deleteSchedule — these four were missed by that fix. Enforced in the
    // SERVICE because any other caller (a cron job, a script, a future route)
    // would walk past a controller-only check (#973), and reusing the one
    // isVisibleTo comparison rather than copying it (#984).
    if (!ReportSchedulingService.isVisibleTo(existing, callerCompanyId)) {
      throw new Error('Schedule not found');
    }

    if (existing.status !== 'paused') {
      throw new Error('Cannot resume a non-paused schedule');
    }

    // Recalculate next run time
    const nextRunAt = this.calculateNextRunTime(
      existing.schedule,
      existing.timezone || 'UTC'
    );

    return await databaseAdapter.findByIdAndUpdate(
      'ScheduledReport',
      scheduleId,
      {
        status: 'active',
        pausedAt: null,
        nextRunAt
      },
      { new: true }
    );
  }

  /**
   * Delete a schedule
   * @param {string} scheduleId - Schedule ID
   * @returns {Object} Deleted schedule
   */
  static async deleteSchedule(scheduleId, callerCompanyId = null) {
    const existing = await databaseAdapter.findOne('ScheduledReport', { scheduleId });
    if (!existing) {
      throw new Error('Schedule not found');
    }

    if (!ReportSchedulingService.isVisibleTo(existing, callerCompanyId)) {
      throw new Error('Schedule not found');
    }

    return await databaseAdapter.findByIdAndDelete('ScheduledReport', scheduleId);
  }

  /**
   * Issue #1137: single company comparison for the three by-ID functions, so
   * there is one rule rather than three copies (#984's drift).
   *
   * Equality is asserted rather than trusted from a filter, because ZeroDB
   * substring-matches string fields (#875), and tenancy that cannot be
   * established is denied rather than assumed (#970).
   *
   * @param {Object} schedule
   * @param {string|null} callerCompanyId - null means a platform caller
   * @returns {boolean}
   */
  static isVisibleTo(schedule, callerCompanyId) {
    if (callerCompanyId === null || callerCompanyId === undefined) return true;
    if (!schedule || !schedule.companyId) return false;
    return String(schedule.companyId) === String(callerCompanyId);
  }

  /**
   * Get schedule by ID
   * @param {string} scheduleId - Schedule ID
   * @returns {Object|null} Schedule or null
   */
  static async getScheduleById(scheduleId, callerCompanyId = null) {
    const schedule = await databaseAdapter.findOne('ScheduledReport', { scheduleId });
    if (!schedule) return null;

    // Returns null rather than throwing, matching this function's existing
    // contract — the controller already turns null into a 404.
    if (!ReportSchedulingService.isVisibleTo(schedule, callerCompanyId)) return null;

    return schedule;
  }

  /**
   * Get schedules by company
   * @param {string} companyId - Company ID
   * @param {Object} filters - Optional filters (status, etc.)
   * @returns {Array} Schedules
   */
  static async getSchedulesByCompany(companyId, filters = {}) {
    const query = { companyId };
    if (filters.status) {
      query.status = filters.status;
    }
    return await databaseAdapter.find('ScheduledReport', query);
  }

  /**
   * Run a scheduled report manually or from cron
   * @param {string} scheduleId - Schedule ID
   * @returns {Object} Execution record
   */
  static async runScheduledReport(scheduleId, callerCompanyId = null) {
    const schedule = await databaseAdapter.findOne('ScheduledReport', { scheduleId });
    if (!schedule) {
      throw new Error('Schedule not found');
    }

    // Issue #1183: same guard as #1137 added to getScheduleById/updateSchedule/
    // deleteSchedule — these four were missed by that fix. Enforced in the
    // SERVICE because any other caller (a cron job, a script, a future route)
    // would walk past a controller-only check (#973), and reusing the one
    // isVisibleTo comparison rather than copying it (#984).
    if (!ReportSchedulingService.isVisibleTo(schedule, callerCompanyId)) {
      throw new Error('Schedule not found');
    }

    if (schedule.status !== 'active') {
      throw new Error('Cannot run a non-active schedule');
    }

    // Create execution record
    const execution = await databaseAdapter.create('ReportExecution', {
      executionId: `RE-${uuidv4().slice(0, 8).toUpperCase()}`,
      scheduleId,
      startedAt: new Date(),
      status: 'running',
      reportParameters: schedule.parameters,
      deliveryStatus: (schedule.recipients || []).map(recipient => ({
        recipient,
        status: 'pending'
      }))
    });

    // Update schedule with last run time and calculate next run
    const nextRunAt = this.calculateNextRunTime(
      schedule.schedule,
      schedule.timezone || 'UTC'
    );

    await databaseAdapter.findByIdAndUpdate(
      'ScheduledReport',
      scheduleId,
      {
        lastRunAt: new Date(),
        nextRunAt
      },
      { new: true }
    );

    // Issue #1944: drive the execution to a TERMINAL status, always.
    //
    // This used to be a comment ("In a real implementation, we would… 4. Update
    // execution status") and nothing else, while `updateExecutionStatus` and
    // `updateDeliveryStatus` sat twenty lines below with ZERO call sites
    // repo-wide. So every execution ever triggered stayed at `running` forever:
    // no timeout, no failure path, nothing that could ever flip it, and
    // `getExecutionHistory` could not distinguish it from a run in progress.
    //
    // The schedule advance ABOVE is what made that consequential rather than
    // untidy — `nextRunAt` has already moved, so the due run is CONSUMED. The
    // caller got 200, `processSchedules` counted `processed++`, and the run was
    // never retried. A customer's monthly report silently never arrived while
    // every surface reported success.
    //
    // WHY THIS FAILS INSTEAD OF GENERATING
    //
    // #1944 suggested delegating to `bulkReportsService`'s `reportMethodMap`.
    // Measured before implementing: the vocabularies are DISJOINT.
    //
    //   ScheduledReport.REPORT_TYPES  cap_table, financial_summary,
    //                                 investor_report, vesting_summary,
    //                                 equity_plan, transaction_history,
    //                                 compliance, custom
    //   reportMethodMap               holdings, transactions, valuations, tax
    //
    // Zero overlap, so that delegation would send every scheduled report down
    // the `Unsupported report type` branch. And all four
    // `stakeholderReportService` generators are `(stakeholderId, companyId,
    // options)` — PER STAKEHOLDER, where a scheduled report is per COMPANY, so
    // there is no stakeholderId to pass. No generator exists for any of the
    // eight scheduled types (each grepped).
    //
    // Writing one is a feature, not this bug fix. So the gap is made HONEST:
    // the run fails with a reason that names the type and says generation is
    // unimplemented. Marking it `completed` would be strictly WORSE than the
    // bug being fixed — `completed` with no artifact is #1900's
    // `verificationEmailSent: true`, and `completed` is believed in a way
    // `running` is not. #1488's remediation shape: a loud attributable failure
    // beats a silent success.
    //
    // When a generator does exist, the `try` below is where it goes, and the
    // terminal-status plumbing around it already works.
    const executionKey = rowKey(execution, ['executionId']);

    try {
      const artifact = await ReportSchedulingService.generateReportArtifact(schedule);

      await ReportSchedulingService.updateExecutionStatus(executionKey, {
        status: 'completed',
        fileUrl: artifact.fileUrl,
        fileSize: artifact.fileSize,
      });
      await ReportSchedulingService.markRecipients(execution, executionKey, 'sent');

      // Issue #1964 item 2: reset the failure counter on success.
      //
      // `failureCount` only ever INCREASED. The catch below writes
      // `numericField(schedule.failureCount) + 1`, and nothing anywhere wrote
      // it back down on a successful run — so "consecutive failures" was a
      // misnomer and the counter was cumulative-forever.
      //
      // `models/ScheduledReport.updateLastRun` (`:161`) does reset it, but it
      // has ZERO callers: the schedule advance above is this service's own
      // inline `findByIdAndUpdate`, and that inline write omits the reset. So
      // the model has the correct behaviour in a method nobody calls, and the
      // service reimplements the half of it that does not reset.
      //
      // WHY THIS IS SEPARATE FROM WIRING THE BREAKER, and must land first.
      //
      // `ScheduledReport.recordFailure` is the only code that checks
      // MAX_CONSECUTIVE_FAILURES and takes a schedule out of rotation, and it
      // also has zero callers — so no schedule is disabled on failure however
      // many times it fails. That is #1964's headline, and it is deliberately
      // NOT fixed here, because wiring it today would be a guaranteed outage
      // rather than a safety valve:
      //
      //   `generateReportArtifact` is a named-throw seam (#1944) — no generator
      //   exists for ANY of the eight ScheduledReport.REPORT_TYPES. So every
      //   active schedule fails on every tick, and a live breaker would
      //   deactivate EVERY scheduled report in the system on its third tick.
      //   Not an unknown number of unhealthy ones — all of them.
      //
      // And a reset cannot rescue that, because there are no successes to reset
      // on. The ordering is therefore: reset (here) -> a real generator ->
      // the breaker, with MAX_CONSECUTIVE_FAILURES re-validated at that point
      // rather than inherited, since 3 was chosen for a breaker that never ran.
      //
      // So this write is unreachable TODAY. It is worth landing anyway: at the
      // moment the breaker is wired, the absence of a reset stops being
      // harmless and becomes the outage, and the precondition is then already
      // in place and tested rather than remembered.
      //
      // Placed AFTER the artifact, not alongside the schedule advance above.
      // Resetting before generation would clear the counter for a run that
      // then fails, making the breaker permanently unreachable rather than
      // merely cumulative — worse than not resetting at all.
      //
      // `lastError` is cleared with it: a row reading
      // `failureCount: 0, lastError: 'not implemented'` invites exactly the
      // wrong conclusion in an incident, that the latest run failed.
      await databaseAdapter.findByIdAndUpdate(
        'ScheduledReport',
        scheduleId,
        { failureCount: 0, lastError: null },
        { new: true }
      );
    } catch (error) {
      await ReportSchedulingService.updateExecutionStatus(executionKey, {
        status: 'failed',
        error: error.message,
      });
      // The recipients were never written to, so leaving them `pending` would
      // read as "about to be sent" indefinitely — the same lie at row level.
      await ReportSchedulingService.markRecipients(execution, executionKey, 'failed', error.message);

      // Rethrown so `processSchedules` counts this as `failed` rather than
      // `processed`, and so `POST /:id/run` does not answer 200 for a report it
      // did not produce. That counter is the metric an operator would use to
      // conclude the feature works.
      throw error;
    }

    return await databaseAdapter.findById('ReportExecution', executionKey);
  }

  /**
   * Produce the report artifact for a schedule.
   *
   * Issue #1944: deliberately unimplemented, and deliberately a NAMED throw
   * rather than a silent no-op or a fabricated success.
   *
   * No generator exists for any of `ScheduledReport.REPORT_TYPES` — see the
   * reasoning in `runScheduledReport`. This exists as the single seam where one
   * goes, so that adding `cap_table` generation later is a change to this
   * method only, with the execution-status plumbing already correct around it.
   *
   * The message names the report type and says generation is unimplemented, so
   * an operator reading `getExecutionHistory` can tell "we never built this"
   * from "this company's data is bad" — two situations with completely
   * different responses.
   */
  static async generateReportArtifact(schedule) {
    const error = new Error(
      `Report generation is not implemented for reportType '${schedule.reportType}' `
      + '(issue #1944): no generator exists for any ScheduledReport type, so this run '
      + 'produced no file and delivered nothing.'
    );
    error.code = 'REPORT_GENERATION_NOT_IMPLEMENTED';
    error.reportType = schedule.reportType;
    throw error;
  }

  /**
   * Issue #1944: move every recipient's delivery row off `pending`.
   *
   * `updateDeliveryStatus` writes one recipient at a time via an arrayFilters
   * `$set`, which ZeroDB does not support — so it is called per recipient here
   * AND the whole array is written as a fallback, because a positional update
   * that silently matches nothing is the #1452 shape (a no-op that looks like a
   * success). The array write is authoritative; the per-recipient calls keep
   * the existing helper on a live code path so it cannot rot back into dead
   * code.
   */
  static async markRecipients(execution, executionKey, status, error = null) {
    const recipients = (execution.deliveryStatus || []).map((entry) => entry.recipient);
    if (recipients.length === 0) return;

    for (const recipient of recipients) {
      try {
        await ReportSchedulingService.updateDeliveryStatus(executionKey, recipient, {
          status,
          ...(error ? { error } : {}),
          attemptedAt: new Date(),
        });
      } catch (deliveryError) {
        // A delivery-bookkeeping failure must never mask the execution's own
        // terminal status, which is the thing this issue is about.
        console.warn(
          `#1944 markRecipients: could not update delivery row for ${recipient}: `
          + deliveryError.message
        );
      }
    }

    await databaseAdapter.findByIdAndUpdate(
      'ReportExecution',
      executionKey,
      {
        deliveryStatus: recipients.map((recipient) => ({
          recipient,
          status,
          ...(error ? { error } : {}),
          attemptedAt: new Date(),
        })),
      },
      { new: true }
    );
  }

  /**
   * Get reports due to run within a time window
   * @param {number} minutes - Time window in minutes (default: 60)
   * @param {string} companyId - Optional company filter
   * @returns {Array} Due schedules
   */
  static async getUpcomingReports(minutes = 60, companyId = null) {
    const now = new Date();
    const futureTime = new Date(now.getTime() + minutes * 60 * 1000);

    const query = {
      status: 'active',
      nextRunAt: { $gte: now, $lte: futureTime }
    };

    if (companyId) {
      query.companyId = companyId;
    }

    return await databaseAdapter.find('ScheduledReport', query);
  }

  /**
   * Get execution history for a schedule
   * @param {string} scheduleId - Schedule ID
   * @param {Object} options - Query options (limit, status)
   * @returns {Array} Execution history
   */
  static async getExecutionHistory(scheduleId, options = {}, callerCompanyId = null) {
    // Issue #1183: execution history is PARENT-SCOPED — the rows carry a
    // scheduleId, not a companyId, so tenancy has to come from the schedule
    // they belong to. That is the #1188 "parent-scoped" category: adding a
    // company column here would be the wrong fix, and filtering on a column
    // that does not exist would be vacuous.
    //
    // Resolving the parent and checking IT is the only correct shape, and it
    // reuses the same isVisibleTo comparison as every other by-ID function in
    // this service.
    if (callerCompanyId !== null && callerCompanyId !== undefined) {
      const parent = await databaseAdapter.findOne('ScheduledReport', { scheduleId });
      if (!ReportSchedulingService.isVisibleTo(parent, callerCompanyId)) {
        throw new Error('Schedule not found');
      }
    }

    const query = { scheduleId };
    if (options.status) {
      query.status = options.status;
    }

    return await databaseAdapter.find('ReportExecution', query, {
      sort: { startedAt: -1 },
      limit: options.limit || 50
    });
  }

  /**
   * Process all due schedules (called by cron job)
   * @returns {Object} Processing results
   */
  static async processSchedules() {
    const now = new Date();
    const dueSchedules = await databaseAdapter.find('ScheduledReport', {
      status: 'active',
      nextRunAt: { $lte: now }
    });

    const results = {
      processed: 0,
      failed: 0,
      errors: []
    };

    for (const schedule of dueSchedules) {
      try {
        await this.runScheduledReport(schedule.scheduleId);
        results.processed++;
      } catch (error) {
        results.failed++;
        results.errors.push({
          scheduleId: schedule.scheduleId,
          error: error.message
        });

        // Update schedule failure count
        await databaseAdapter.findByIdAndUpdate(
          'ScheduledReport',
          schedule.scheduleId,
          {
// Issue #1892: a read-modify-write counter over a ZeroDB row, so this
            // concatenated and compounded: 1 -> '11' -> '111'. The already-fixed
            // sibling is models/ScheduledReport.js:204.
            //
            // This does NOT restore a threshold, and must not be described as
            // doing so: the MAX_CONSECUTIVE_FAILURES check and the
            // isActive:false write live in ScheduledReport.recordFailure, which
            // has ZERO callers (grep across services/ controllers/ models/
            // jobs/ routes/ finds only its own definition). So no schedule is
            // disabled on failure at all — the #1284/#1316 unwired-module shape,
            // filed separately rather than drive-by wired.
            failureCount: numericField(schedule.failureCount) + 1,
            lastError: error.message
          },
          { new: true }
        );
      }
    }

    return results;
  }

  /**
   * Update execution status
   * @param {string} executionId - Execution ID
   * @param {Object} statusData - Status update data
   * @returns {Object} Updated execution
   */
  static async updateExecutionStatus(executionId, statusData) {
    const updateData = { ...statusData };

    if (statusData.status === 'completed' || statusData.status === 'failed') {
      updateData.completedAt = new Date();
    }

    return await databaseAdapter.findByIdAndUpdate(
      'ReportExecution',
      executionId,
      updateData,
      { new: true }
    );
  }

  /**
   * Update delivery status for a recipient
   * @param {string} executionId - Execution ID
   * @param {string} recipient - Recipient email
   * @param {Object} deliveryData - Delivery status data
   * @returns {Object} Updated execution
   */
  static async updateDeliveryStatus(executionId, recipient, deliveryData) {
    // In a real implementation, we would use $set with array filters
    // For now, we'll fetch, modify, and save
    return await databaseAdapter.findByIdAndUpdate(
      'ReportExecution',
      executionId,
      {
        $set: {
          'deliveryStatus.$[elem]': {
            recipient,
            ...deliveryData
          }
        }
      },
      {
        new: true,
        arrayFilters: [{ 'elem.recipient': recipient }]
      }
    );
  }
}

module.exports = ReportSchedulingService;
