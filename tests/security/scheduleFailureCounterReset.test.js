'use strict';

/**
 * Issue #1964 item 2 — `failureCount` is never reset on success, so
 * "consecutive failures" is a misnomer: the counter is cumulative-forever.
 *
 * WHAT THIS FIXES, AND WHAT IT DELIBERATELY DOES NOT
 *
 * #1964 is three things, and the issue plus urbantech's comment establish a
 * hard ordering between them:
 *
 *   1. reset-on-success        <- THIS CHANGE. Pure correctness, no product
 *                                 decision, and currently unreachable (see
 *                                 below), so zero behaviour change on the
 *                                 live scheduler.
 *   2. a generator for at least one report type   <- a feature, not a fix
 *   3. wire the breaker (`recordFailure`)         <- needs 1 AND 2 first,
 *                                 plus a notification decision
 *
 * Step 3 before step 2 is a guaranteed full outage, which is the whole point
 * of the ordering: `runScheduledReport` ALWAYS throws today
 * (`generateReportArtifact` is a named-throw seam, #1944), so every active
 * schedule fails on every tick. Wiring the breaker now would deactivate every
 * scheduled report in the system on its third tick — not an unknown number of
 * unhealthy ones, ALL of them — and reset-on-success could not save it,
 * because there would be no successes to reset on.
 *
 * So this change is the one piece that is safe to land alone, and it is a
 * PRECONDITION for the breaker rather than a step toward it.
 *
 * WHY IT IS UNREACHABLE TODAY AND STILL WORTH LANDING
 *
 * Because the ordering above means the breaker will be wired eventually, and
 * at that moment the absence of a reset stops being harmless and becomes the
 * outage. Landing the reset first means the breaker's precondition is already
 * satisfied and tested by the time anyone reaches for it. That is also why
 * these tests drive the success path through a STUBBED `generateReportArtifact`
 * rather than waiting for a real generator: the reset must be proven to fire
 * on the success path before a success path exists, or it cannot be proven at
 * all.
 *
 * THE MEASUREMENT (verified against main, not inferred)
 *
 *   $ grep -rn "recordFailure" services/ controllers/ models/ jobs/ routes/
 *   models/ScheduledReport.js:181   <- its own definition, and a comment
 *
 * Zero real callers. `models/ScheduledReport.updateLastRun` (`:161`) is the
 * one place that writes `failureCount: 0`, and it is ALSO uncalled — the
 * service advances `lastRunAt`/`nextRunAt` with its own inline
 * `findByIdAndUpdate` (`runScheduledReport`) instead, and that inline write
 * omits the counter reset. So the model has two dead methods and the service
 * reimplements the half of one of them that does not reset.
 *
 * A CORRECTION TO #1964's BODY, on the record: the issue says `recordFailure`
 * writes `isActive: false`. It writes `status: 'failed'` (`:213`).
 * `ScheduledReport` has no `isActive` field at all — `isActive` belongs to
 * `triggerEngineService`'s rows. The breaker is therefore a `status`
 * transition, which matters for step 3 because `processSchedules` selects on
 * `status: 'active'` and `runScheduledReport` refuses a non-active schedule,
 * so `status: 'failed'` does take a schedule out of the rotation. The issue's
 * conclusion holds; only the field name was wrong.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const ReportSchedulingService = require('../../services/reportSchedulingService');

const COMPANY = 'COMP-001';
const SCHEDULE_ID = 'RS-ABC123';

/**
 * A schedule row shaped as the STORE returns it, not as a caller passes it.
 *
 * `failureCount` is a STRING here on purpose. It is declared `type: 'number'`
 * in `models/ScheduledReport.js:58`, but ZeroDB returns declared numerics as
 * strings for real rows (#1220) and the base model enforces no types (#1189) —
 * which is the entire root cause of #1892. A fixture that hands back a real
 * `2` would let a reset written as `failureCount: schedule.failureCount - 1`
 * or similar pass while being wrong on production rows.
 */
const storedSchedule = (overrides = {}) => ({
  scheduleId: SCHEDULE_ID,
  companyId: COMPANY,
  reportType: 'cap_table',
  name: 'Monthly Cap Table',
  schedule: '0 9 1 * *',
  recipients: ['cfo@company.com'],
  format: 'pdf',
  timezone: 'UTC',
  status: 'active',
  failureCount: '2',
  lastError: 'Report generation is not implemented for type: cap_table',
  nextRunAt: new Date('2026-11-01T09:00:00.000Z'),
  ...overrides,
});

const storedExecution = () => ({
  executionId: 'RE-DEADBEEF',
  scheduleId: SCHEDULE_ID,
  status: 'running',
  deliveryStatus: [{ recipient: 'cfo@company.com', status: 'pending' }],
});

/** Every `findByIdAndUpdate` call made against the ScheduledReport table. */
const scheduleWrites = () => databaseAdapter.findByIdAndUpdate.mock.calls
  .filter((call) => call[0] === 'ScheduledReport')
  .map((call) => call[2]);

/** The merged effect of those writes, which is what the row ends up as. */
const mergedScheduleWrite = () => Object.assign({}, ...scheduleWrites());

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.findOne.mockResolvedValue(storedSchedule());
  databaseAdapter.create.mockResolvedValue(storedExecution());
  databaseAdapter.findById.mockResolvedValue({ ...storedExecution(), status: 'completed' });
  databaseAdapter.findByIdAndUpdate.mockImplementation(async (_t, _id, data) => data);
});

describe('#1964 the premise — nothing resets the counter today', () => {
  it('ScheduledReport.recordFailure has no caller, so the breaker never runs', () => {
    // Asserted rather than left in a commit message: if someone wires it, this
    // test fails and forces them to read the ordering above BEFORE shipping
    // the outage. That is the only reason this assertion exists.
    const ScheduledReport = require('../../models/ScheduledReport');
    expect(typeof ScheduledReport.recordFailure).toBe('function');

    const serviceSource = require('fs')
      .readFileSync(require.resolve('../../services/reportSchedulingService'), 'utf8')
      // Strip comments: the service discusses `recordFailure` at length in the
      // #1892/#1964 comment block, and a naive grep matches that prose.
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');

    expect(serviceSource).not.toMatch(/recordFailure/);
  });

  it('ScheduledReport has no isActive field — the breaker is a status transition', () => {
    // #1964's body says `isActive: false`; the code writes `status: 'failed'`.
    // Pinned so step 3 is designed against the real field.
    const source = require('fs')
      .readFileSync(require.resolve('../../models/ScheduledReport'), 'utf8');
    expect(source).not.toMatch(/isActive/);
    // `updateData.status = 'failed'`, an assignment rather than an object
    // literal — my first version of this asserted the literal form and failed,
    // which is the right outcome for a guess about someone else's code.
    expect(source).toMatch(/updateData\.status\s*=\s*'failed'/);
  });
});

describe('#1964 a successful run clears the failure counter', () => {
  beforeEach(() => {
    // The success path does not exist yet — `generateReportArtifact` is a
    // deliberate named throw (#1944), because no generator exists for any of
    // the eight ScheduledReport.REPORT_TYPES. Stubbed so the reset can be
    // proven on the success path BEFORE a generator exists; see the header.
    jest.spyOn(ReportSchedulingService, 'generateReportArtifact')
      .mockResolvedValue({ fileUrl: 'https://files/x.pdf', fileSize: 1024 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resets failureCount to 0', async () => {
    await ReportSchedulingService.runScheduledReport(SCHEDULE_ID, COMPANY);

    // Zero as a NUMBER. A string '0' would be truthy-adjacent nonsense that
    // `numericField` tolerates but comparisons do not, and it is the shape
    // #1892 was about.
    expect(mergedScheduleWrite().failureCount).toBe(0);
  });

  it('clears lastError, so a stale message does not outlive the failure', async () => {
    // A row reading `failureCount: 0, lastError: 'not implemented'` invites
    // exactly the wrong conclusion in an incident — that the last run failed.
    expect(mergedScheduleWrite()).toBeDefined();
    await ReportSchedulingService.runScheduledReport(SCHEDULE_ID, COMPANY);

    expect(mergedScheduleWrite().lastError).toBeNull();
  });

  it('still advances lastRunAt and nextRunAt, as it already did', async () => {
    // Anti-regression: the reset must not disturb the schedule advance, which
    // is the half of this write that already worked.
    await ReportSchedulingService.runScheduledReport(SCHEDULE_ID, COMPANY);

    const merged = mergedScheduleWrite();
    expect(merged.lastRunAt).toBeInstanceOf(Date);
    expect(merged.nextRunAt).toBeInstanceOf(Date);
  });

  it('resets only after the artifact is produced, not before', async () => {
    // Ordering matters: a reset written alongside the pre-run schedule advance
    // would clear the counter for a run that then FAILS, which is worse than
    // never resetting — it makes the breaker permanently unreachable rather
    // than merely cumulative. So the reset must follow the generator.
    const order = [];
    databaseAdapter.findByIdAndUpdate.mockImplementation(async (table, _id, data) => {
      if (table === 'ScheduledReport' && 'failureCount' in data) {
        order.push('reset');
      }
      return data;
    });
    ReportSchedulingService.generateReportArtifact.mockImplementation(async () => {
      order.push('generate');
      return { fileUrl: 'https://files/x.pdf', fileSize: 1024 };
    });

    await ReportSchedulingService.runScheduledReport(SCHEDULE_ID, COMPANY);

    expect(order).toEqual(['generate', 'reset']);
  });
});

describe('#1964 a failed run does NOT clear the counter', () => {
  it('leaves failureCount alone when generation throws', async () => {
    // The real path today: `generateReportArtifact` throws by design. The
    // counter must survive, or the breaker can never trip once wired.
    await expect(
      ReportSchedulingService.runScheduledReport(SCHEDULE_ID, COMPANY)
    ).rejects.toThrow(/not implemented/i);

    for (const write of scheduleWrites()) {
      expect(write).not.toHaveProperty('failureCount');
      expect(write).not.toHaveProperty('lastError');
    }
  });

  it('still rethrows, so processSchedules counts it failed', async () => {
    // #1944's guarantee, which this change must not weaken.
    await expect(
      ReportSchedulingService.runScheduledReport(SCHEDULE_ID, COMPANY)
    ).rejects.toThrow();
  });
});

describe('#1964 processSchedules still records failures and does not disable', () => {
  it('increments the counter from a STRING without concatenating', async () => {
    // #1892's fix, re-pinned here because this change touches the same
    // counter: '2' + 1 must be 3, not '21'.
    databaseAdapter.find.mockResolvedValue([storedSchedule({ failureCount: '2' })]);

    const results = await ReportSchedulingService.processSchedules();

    expect(results.failed).toBe(1);
    const write = mergedScheduleWrite();
    expect(write.failureCount).toBe(3);
  });

  it('does not write a status change — the breaker is still unwired, by design', async () => {
    // Deliberate. Wiring it here is step 3 and is the outage described in the
    // header. If someone adds it, this test fails and points them at the
    // ordering.
    databaseAdapter.find.mockResolvedValue([storedSchedule({ failureCount: '9' })]);

    await ReportSchedulingService.processSchedules();

    for (const write of scheduleWrites()) {
      expect(write).not.toHaveProperty('status');
      expect(write).not.toHaveProperty('isActive');
    }
  });
});
