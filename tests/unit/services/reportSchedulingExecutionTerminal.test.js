/**
 * Issue #1944 — a scheduled report run must reach a TERMINAL status.
 *
 * WHAT WAS WRONG
 *
 * `runScheduledReport` created a `ReportExecution` row with `status:
 * 'running'`, advanced the schedule's `lastRunAt`/`nextRunAt`, and returned.
 * Where the work belonged there was a comment:
 *
 *     // In a real implementation, we would:
 *     // 1. Generate the report based on reportType
 *     // ...
 *     // 4. Update execution status
 *
 * `updateExecutionStatus` and `updateDeliveryStatus` existed immediately below
 * it and were called from nowhere in the repo. So every execution ever
 * triggered sat at `running` forever, indistinguishable to `getExecutionHistory`
 * from a run still in progress — with no timeout and no failure path that could
 * ever flip it, so nothing would alert an operator.
 *
 * The schedule advance is what makes the silence consequential rather than
 * merely untidy: `nextRunAt` moves on, so the due run is CONSUMED. A caller
 * gets 200, `processSchedules` increments `results.processed++`, and the run is
 * never retried.
 *
 * WHY THE FILED FIX DIRECTION IS NOT THE FIX
 *
 * #1944 suggests delegating to `bulkReportsService`'s `reportMethodMap`. I
 * measured that before implementing it (the #1767 lesson — a proposal has to be
 * measured, because a wrong implementation gets TRUSTED where a missing one
 * gets reported), and the two vocabularies are disjoint:
 *
 *   ScheduledReport.REPORT_TYPES   cap_table, financial_summary,
 *                                  investor_report, vesting_summary,
 *                                  equity_plan, transaction_history,
 *                                  compliance, custom
 *   bulkReportsService map         holdings, transactions, valuations, tax
 *
 * Zero overlap — so that delegation would send EVERY scheduled report down the
 * `Unsupported report type` branch. Worse, all four `stakeholderReportService`
 * generators take `(stakeholderId, companyId, options)`: they are PER
 * STAKEHOLDER, while a scheduled report is per COMPANY. And no generator exists
 * for any of the eight scheduled types (verified by grepping each).
 *
 * So the generator genuinely does not exist, and writing one is a feature, not
 * a bug fix. What this change does instead is make the gap HONEST:
 *
 *   - the execution reaches a terminal status every time, via the two helpers
 *     already written for it, and
 *   - an unimplemented report type ends as `failed` with a named reason rather
 *     than a permanent `running`, so `getExecutionHistory` and
 *     `processSchedules` both tell the truth.
 *
 * That is #1488's remediation shape: a loud, attributable failure beats a
 * silent success. A run reporting `completed` with no artifact would be the
 * WORSE outcome — it is #1900's `verificationEmailSent: true` with no email,
 * and `completed` is believed in a way `running` is not.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../../services/databaseAdapter');

const databaseAdapter = require('../../../services/databaseAdapter');
const ReportSchedulingService = require('../../../services/reportSchedulingService');
const ScheduledReport = require('../../../models/ScheduledReport');

const SCHEDULE_ID = 'RS-DEADBEEF';
const COMPANY = 'COMP-001';

/**
 * A store faithful to the ZeroDB properties that matter here: rows carry
 * `row_id` and not `_id` (#1661), and `findByIdAndUpdate` resolves the keys the
 * real adapter would — `ReportExecution` IS mapped to `executionId` and
 * `ScheduledReport` to `scheduleId` in `_businessIdField`, so both business ids
 * are legitimate keys.
 */
function makeStore() {
  const tables = { ScheduledReport: [], ReportExecution: [] };
  let seq = 0;

  const matches = (row, filter) =>
    Object.entries(filter).every(([k, v]) => {
      if (k.startsWith('$')) return true;
      // Range operators ({$lte: date}) are treated as satisfied: the due-window
      // filtering is not what these tests are about, and a seeded schedule is
      // always seeded as due.
      if (v && typeof v === 'object' && !(v instanceof Date)) return true;
      return String(row[k]) === String(v);
    });

  databaseAdapter.findOne.mockImplementation(
    async (model, filter) => (tables[model] || []).find((r) => matches(r, filter)) || null
  );
  databaseAdapter.find.mockImplementation(async (model, filter) =>
    (tables[model] || []).filter((r) => matches(r, filter))
  );
  databaseAdapter.create.mockImplementation(async (model, data) => {
    const row = { row_id: `row-${++seq}`, ...data };
    tables[model].push(row);
    return row;
  });
  databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id, update) => {
    const rows = tables[model] || [];
    const row =
      rows.find((r) => String(r.row_id) === String(id)) ||
      rows.find((r) => String(r.scheduleId) === String(id)) ||
      rows.find((r) => String(r.executionId) === String(id));
    if (!row) return null;
    const { $set, $inc, ...direct } = update || {};
    Object.assign(row, direct);
    for (const [k, v] of Object.entries($set || {})) {
      if (!k.includes('.')) row[k] = v;
    }
    for (const [k, d] of Object.entries($inc || {})) row[k] = (Number(row[k]) || 0) + Number(d);
    return row;
  });

  const seedSchedule = (overrides = {}) => {
    const row = {
      row_id: `row-${++seq}`,
      scheduleId: SCHEDULE_ID,
      companyId: COMPANY,
      reportType: 'cap_table',
      name: 'Monthly cap table',
      schedule: '0 9 1 * *',
      status: 'active',
      format: 'pdf',
      recipients: ['ops@company.com'],
      parameters: {},
      timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 60_000),
      ...overrides,
    };
    tables.ScheduledReport.push(row);
    return row;
  };

  return { tables, seedSchedule };
}

describe('#1944 — a scheduled run reaches a terminal status', () => {
  let store;

  beforeEach(() => {
    jest.resetAllMocks();
    store = makeStore();
  });

  const executions = () => store.tables.ReportExecution;

  /**
   * `runScheduledReport` now REJECTS when generation is unimplemented, rather
   * than resolving with a stuck row. `run()` wraps it so each case can assert
   * the stored state regardless of which way the call ended — the row's final
   * status is the property under test, not the call's resolution.
   *
   * The rejection itself is deliberate and is asserted on its own below. It is
   * what makes `processSchedules` count `failed` instead of `processed`, and
   * what makes `POST /:id/run` answer 400 with a reason
   * (reportSchedulingController.js:315) instead of 200 with an execution that
   * will never finish.
   */
  const run = async (callerCompanyId = null) => {
    try {
      return { resolved: await ReportSchedulingService.runScheduledReport(SCHEDULE_ID, callerCompanyId) };
    } catch (error) {
      return { error };
    }
  };

  /** THE HEADLINE. Whatever the outcome, the row must not be left at `running`. */
  it('does not leave the execution at running', async () => {
    store.seedSchedule();

    await run();

    expect(executions()).toHaveLength(1);
    expect(executions()[0].status).not.toBe('running');
    expect(['completed', 'failed']).toContain(executions()[0].status);
  });

  it('stamps completedAt so the row has a measurable duration', async () => {
    store.seedSchedule();

    await run();

    expect(executions()[0].completedAt).toBeInstanceOf(Date);
    expect(executions()[0].startedAt).toBeInstanceOf(Date);
  });

  /**
   * The rejection is part of the fix, not a side effect. A resolved call is
   * what let the controller answer 200 and the cron count `processed` for a
   * report that was never produced.
   */
  it('rejects rather than resolving with an execution it could not complete', async () => {
    store.seedSchedule();

    const { resolved, error } = await run();

    expect(resolved).toBeUndefined();
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('REPORT_GENERATION_NOT_IMPLEMENTED');
    // Not 'Schedule not found' — the controller maps that to 404, and this must
    // not be mistaken for a missing or unauthorised schedule.
    expect(error.message).not.toMatch(/Schedule not found/);
  });

  /**
   * An unimplemented report type must end `failed` with a NAMED reason. A
   * `completed` here would be the #1900 shape — success reported, no artifact
   * produced — which is strictly worse than the stuck `running` it replaces.
   */
  it('fails with a named reason rather than claiming success it cannot deliver', async () => {
    store.seedSchedule({ reportType: 'cap_table' });

    await run();

    const execution = executions()[0];
    expect(execution.status).toBe('failed');
    expect(typeof execution.error).toBe('string');
    expect(execution.error).toMatch(/cap_table/);
    // The reason must say generation is unimplemented, not imply a data
    // problem — an operator has to be able to tell "we never built this" from
    // "this company's data is bad".
    expect(execution.error).toMatch(/not implemented|unsupported|no generator/i);
  });

  /**
   * Every declared report type must behave the same way. Derived from the
   * model's own enum, so adding a type cannot quietly skip this (#1673's
   * local-copy hazard).
   */
  it('reaches a terminal status for every declared report type', async () => {
    expect(ScheduledReport.REPORT_TYPES.length).toBeGreaterThanOrEqual(8);

    for (const reportType of ScheduledReport.REPORT_TYPES) {
      jest.resetAllMocks();
      store = makeStore();
      store.seedSchedule({ reportType });

      await run();

      const execution = executions()[0];
      expect(execution.status).not.toBe('running');
      expect(execution.completedAt).toBeInstanceOf(Date);
    }
  });

  /**
   * The per-recipient delivery rows must not be left at `pending` either —
   * that is `updateDeliveryStatus`, the second dead helper. A recipient row
   * stuck at `pending` reads as "about to be sent".
   */
  it('does not leave recipient delivery rows at pending', async () => {
    store.seedSchedule({ recipients: ['a@co.com', 'b@co.com'] });

    await run();

    const delivery = executions()[0].deliveryStatus;
    expect(delivery).toHaveLength(2);
    for (const entry of delivery) {
      expect(entry.status).not.toBe('pending');
    }
  });

  /**
   * processSchedules must not count an unproduced report as processed — that
   * counter is the metric an operator would use to conclude the feature works.
   */
  it('does not count a failed generation as processed', async () => {
    store.seedSchedule();

    const results = await ReportSchedulingService.processSchedules();

    expect(results.processed).toBe(0);
    expect(results.failed).toBe(1);
    expect(results.errors).toHaveLength(1);
    expect(results.errors[0].scheduleId).toBe(SCHEDULE_ID);
  });

  /**
   * GUARDS — intended to pass before and after, pinning the authorisation and
   * state checks #1183/#1137 added, which run BEFORE any execution row exists.
   */
  it('still refuses a schedule belonging to another company', async () => {
    store.seedSchedule();

    await expect(
      ReportSchedulingService.runScheduledReport(SCHEDULE_ID, 'COMP-OTHER')
    ).rejects.toThrow('Schedule not found');
    expect(executions()).toHaveLength(0);
  });

  it('still refuses a non-active schedule', async () => {
    store.seedSchedule({ status: 'paused' });

    await expect(ReportSchedulingService.runScheduledReport(SCHEDULE_ID)).rejects.toThrow(
      'Cannot run a non-active schedule'
    );
    expect(executions()).toHaveLength(0);
  });

  it('still refuses an unknown schedule', async () => {
    await expect(ReportSchedulingService.runScheduledReport('RS-NOPE')).rejects.toThrow(
      'Schedule not found'
    );
    expect(executions()).toHaveLength(0);
  });

  /**
   * GUARD: the schedule must still advance, so a due run is not re-run in a
   * tight cron loop. This behaviour is what makes the stuck-running bug
   * consequential, and it must be PRESERVED, not removed.
   */
  it('still advances lastRunAt and nextRunAt', async () => {
    const schedule = store.seedSchedule();
    const before = schedule.nextRunAt;

    await run();

    expect(schedule.lastRunAt).toBeInstanceOf(Date);
    expect(schedule.nextRunAt).toBeInstanceOf(Date);
    expect(schedule.nextRunAt.getTime()).toBeGreaterThan(before.getTime());
  });

  /**
   * The two helpers that were dead code must now be reachable. This pins the
   * wiring independently of the status values above: if a future refactor
   * inlines the transition and deletes the helpers that is fine, but if it
   * leaves them dead again, this fails.
   */
  it('reaches a terminal status through updateExecutionStatus', async () => {
    const spy = jest.spyOn(ReportSchedulingService, 'updateExecutionStatus');
    store.seedSchedule();

    await run();

    expect(spy).toHaveBeenCalled();
    const [, statusData] = spy.mock.calls[spy.mock.calls.length - 1];
    expect(['completed', 'failed']).toContain(statusData.status);
    spy.mockRestore();
  });
});
