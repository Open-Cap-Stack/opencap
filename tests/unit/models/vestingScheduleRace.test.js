/**
 * Issue #1428 — the #1333-family lost-update race in
 * `controllers/vestingScheduleController.js`, in four handlers, on a controller
 * that is actually mounted and reachable.
 *
 * Each handler read the schedule, computed new share counts from that snapshot,
 * and wrote unconditionally filtered only by the row id:
 *
 *     const schedule = await resolveOwnedSchedule(req, res);    // READ (snapshot)
 *     const result = VestingCalculatorService.calculate...(schedule, ...);
 *     await databaseAdapter.findByIdAndUpdate('VestingSchedule', req.params.id, {
 *       vestedShares: result.newVestedShares,                   // from the snapshot
 *       unvestedShares: schedule.totalShares - result.newVestedShares,
 *     }, { new: true });                                        // id only
 *
 * These are writes to the permanent count of how many shares a stakeholder has
 * vested. Two concurrent calls both read the same base and the second clobbers
 * the first.
 *
 * ## Which primitive, and why it differs per handler
 *
 * The issue proposes choosing per shape, and that is right — the four are not
 * all the same shape:
 *
 *   applyAcceleration     one-shot transition, share count derived -> guardedTransition
 *   terminateVestingSchedule   same                                -> guardedTransition
 *   pauseVestingSchedule       one-shot transition                 -> guardedTransition
 *   resumeVestingSchedule      CUMULATIVE pausedDays counter       -> needs re-derive
 *
 * `resumeVestingSchedule` is the one that cannot use a plain status transition:
 * `pausedDays: (schedule.pausedDays || 0) + pausedDays` is an increment from a
 * stale read, the textbook shape of this family. A refusal is not the right
 * answer for a counter either — the elapsed pause time is a real fact that must
 * be recorded, not discarded — so it re-reads and re-derives on retry.
 *
 * These tests drive genuinely concurrent calls through Promise.all against a
 * store reproducing ZeroDB's real write semantics (whole-row PUT,
 * last-write-wins, no compare-and-swap). RED on pre-fix code.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const VestingSchedule = require('../../../models/VestingSchedule');
const zerodbService = require('../../../services/zerodbService');

function installStore() {
  const rows = [];
  let nextRowId = 0;

  zerodbService.insertRow.mockImplementation(async (table, doc) => {
    const row_id = `row_${++nextRowId}`;
    rows.push({ row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });

  zerodbService.queryTable.mockImplementation(async (table, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => r.row_data[k] === v)
    );
    return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

  // ZeroDB: whole-row PUT, last write wins, no CAS.
  zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
    await Promise.resolve();
    const rowId = url.split('/rows/')[1];
    const entry = rows.find((r) => r.row_id === rowId);
    if (entry) entry.row_data = { ...row_data };
    return { data: { row_data } };
  });

  zerodbService.updateRows.mockImplementation(async (table, { filter = {}, update = {} } = {}) => {
    await Promise.resolve();
    const set = update.$set || update;
    let modified = 0;
    for (const r of rows) {
      if (Object.entries(filter).every(([k, v]) => r.row_data[k] === v)) {
        r.row_data = { ...r.row_data, ...set };
        modified += 1;
      }
    }
    return { modified_count: modified, matched_count: modified };
  });

  return { raw: (scheduleId) => rows.find((r) => r.row_data.scheduleId === scheduleId)?.row_data };
}

const makeSchedule = (overrides = {}) => VestingSchedule.create({
  companyId: 'COMP-1428',
  stakeholderId: 'stake_1428',
  equityGrantId: 'grant_1428',
  totalShares: 48000,
  vestedShares: 0,
  unvestedShares: 48000,
  vestingStartDate: '2024-01-01',
  cliffMonths: 12,
  vestingPeriodMonths: 48,
  vestingFrequency: 'monthly',
  status: 'active',
  ...overrides
});

const settle = (results) => ({
  ok: results.filter((r) => r.status === 'fulfilled').length,
  rejected: results.filter((r) => r.status === 'rejected')
});

describe('Issue #1428 — vesting status transitions are single-winner', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('lets exactly one of two concurrent accelerations win', async () => {
    const schedule = await makeSchedule();

    const results = await Promise.allSettled([
      VestingSchedule.accelerateGuarded(schedule.scheduleId, {
        vestedShares: 24000, accelerationType: 'single_trigger', acceleratedShares: 24000
      }),
      VestingSchedule.accelerateGuarded(schedule.scheduleId, {
        vestedShares: 48000, accelerationType: 'double_trigger', acceleratedShares: 48000
      })
    ]);

    const row = store.raw(schedule.scheduleId);
    const { ok, rejected } = settle(results);

    // Pre-fix both resolved and the row silently recorded whichever landed
    // last. The vested count must be one caller's figure, never a blend, and
    // the loser must be told.
    expect(ok).toBe(1);
    expect(rejected).toHaveLength(1);
    expect([24000, 48000]).toContain(row.vestedShares);
    // The derived complement must always agree with the stored total.
    expect(row.unvestedShares).toBe(row.totalShares - row.vestedShares);
  });

  it('keeps vestedShares and unvestedShares consistent after a contended write', async () => {
    const schedule = await makeSchedule();

    await Promise.allSettled([
      VestingSchedule.accelerateGuarded(schedule.scheduleId, {
        vestedShares: 12000, accelerationType: 'single_trigger', acceleratedShares: 12000
      }),
      VestingSchedule.terminateGuarded(schedule.scheduleId, {
        vestedShares: 6000, terminationType: 'voluntary', terminationDate: new Date().toISOString()
      })
    ]);

    const row = store.raw(schedule.scheduleId);
    // The two fields are written together or not at all: a torn write leaving
    // vestedShares from one caller and unvestedShares from the other would
    // make the schedule claim a share total it does not have.
    expect(row.vestedShares + row.unvestedShares).toBe(row.totalShares);
  });

  it('lets exactly one of two concurrent terminations win', async () => {
    const schedule = await makeSchedule();

    const results = await Promise.allSettled([
      VestingSchedule.terminateGuarded(schedule.scheduleId, {
        vestedShares: 1000, terminationType: 'voluntary', terminationDate: new Date().toISOString()
      }),
      VestingSchedule.terminateGuarded(schedule.scheduleId, {
        vestedShares: 2000, terminationType: 'for_cause', terminationDate: new Date().toISOString()
      })
    ]);

    expect(settle(results).ok).toBe(1);
    const row = store.raw(schedule.scheduleId);
    expect(row.status).toBe('terminated');
    expect([1000, 2000]).toContain(row.vestedShares);
    expect(['voluntary', 'for_cause']).toContain(row.terminationType);
  });

  it('does not let a termination and an acceleration both stand', async () => {
    // Both are terminal-ish writes to the same vested count. Exactly one may
    // establish the final figure, or the cap table records a schedule that was
    // simultaneously accelerated and terminated at different share counts.
    const schedule = await makeSchedule();

    const results = await Promise.allSettled([
      VestingSchedule.accelerateGuarded(schedule.scheduleId, {
        vestedShares: 48000, accelerationType: 'double_trigger', acceleratedShares: 48000
      }),
      VestingSchedule.terminateGuarded(schedule.scheduleId, {
        vestedShares: 4000, terminationType: 'involuntary', terminationDate: new Date().toISOString()
      })
    ]);

    expect(settle(results).ok).toBe(1);
    const row = store.raw(schedule.scheduleId);
    expect(row.unvestedShares).toBe(row.totalShares - row.vestedShares);
  });

  it('lets exactly one of two concurrent pauses win', async () => {
    const schedule = await makeSchedule();

    const results = await Promise.allSettled([
      VestingSchedule.pauseGuarded(schedule.scheduleId),
      VestingSchedule.pauseGuarded(schedule.scheduleId)
    ]);

    expect(settle(results).ok).toBe(1);
    const row = store.raw(schedule.scheduleId);
    expect(row.status).toBe('paused');
    expect(row.pausedAt).toBeDefined();
  });

  it('still refuses to pause a non-active schedule', async () => {
    const schedule = await makeSchedule({ status: 'paused' });

    await expect(
      VestingSchedule.pauseGuarded(schedule.scheduleId)
    ).rejects.toThrow(/non-active|not active/i);
  });

  it('still refuses to terminate an already terminated schedule', async () => {
    const schedule = await makeSchedule({ status: 'terminated' });

    await expect(
      VestingSchedule.terminateGuarded(schedule.scheduleId, {
        vestedShares: 10, terminationType: 'voluntary', terminationDate: new Date().toISOString()
      })
    ).rejects.toThrow(/already terminated|completed/i);
  });

  it('still applies a lone acceleration correctly', async () => {
    const schedule = await makeSchedule();

    await VestingSchedule.accelerateGuarded(schedule.scheduleId, {
      vestedShares: 48000, accelerationType: 'double_trigger', acceleratedShares: 48000
    });

    const row = store.raw(schedule.scheduleId);
    expect(row.vestedShares).toBe(48000);
    expect(row.unvestedShares).toBe(0);
    expect(row.status).toBe('accelerated');
    expect(row.accelerationType).toBe('double_trigger');
  });

  it('marks a partial acceleration active rather than accelerated', async () => {
    const schedule = await makeSchedule();

    await VestingSchedule.accelerateGuarded(schedule.scheduleId, {
      vestedShares: 12000, accelerationType: 'single_trigger', acceleratedShares: 12000
    });

    const row = store.raw(schedule.scheduleId);
    expect(row.status).toBe('active');
    expect(row.vestedShares).toBe(12000);
    expect(row.unvestedShares).toBe(36000);
  });
});

describe('Issue #1428 — pausedDays is cumulative and must not lose a cycle', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

  it('accumulates pausedDays across sequential pause/resume cycles', async () => {
    const schedule = await makeSchedule({
      status: 'paused', pausedAt: daysAgo(10), pausedDays: 5
    });

    await VestingSchedule.resumeGuarded(schedule.scheduleId);

    const row = store.raw(schedule.scheduleId);
    // 5 already banked + 10 from this cycle.
    expect(row.pausedDays).toBe(15);
    expect(row.status).toBe('active');
    expect(row.pausedAt).toBeNull();
  });

  it('does not double-count pausedDays when two resumes race', async () => {
    // `pausedDays: (schedule.pausedDays || 0) + pausedDays` from a stale read
    // is the textbook shape. Two concurrent resumes both read pausedDays: 5,
    // both compute 15, and one is lost — or worse, a retry that re-adds its own
    // elapsed time banks 25.
    const schedule = await makeSchedule({
      status: 'paused', pausedAt: daysAgo(10), pausedDays: 5
    });

    const results = await Promise.allSettled([
      VestingSchedule.resumeGuarded(schedule.scheduleId),
      VestingSchedule.resumeGuarded(schedule.scheduleId)
    ]);

    const row = store.raw(schedule.scheduleId);
    // Resuming twice is one logical resume: the cycle's elapsed time is banked
    // exactly once, never twice.
    expect(row.pausedDays).toBe(15);
    expect(row.status).toBe('active');
    // The second caller must learn it did not perform a second resume.
    expect(settle(results).ok).toBe(1);
  });

  it('still refuses to resume a non-paused schedule', async () => {
    const schedule = await makeSchedule({ status: 'active' });

    await expect(
      VestingSchedule.resumeGuarded(schedule.scheduleId)
    ).rejects.toThrow(/non-paused|not paused/i);
  });

  it('banks zero days when pausedAt is missing rather than NaN', async () => {
    // `schedule.pausedAt ? ... : 0` guarded this; the guard must survive the
    // rewrite, because NaN would poison the cumulative counter permanently.
    const schedule = await makeSchedule({ status: 'paused', pausedDays: 3 });

    await VestingSchedule.resumeGuarded(schedule.scheduleId);

    const row = store.raw(schedule.scheduleId);
    expect(row.pausedDays).toBe(3);
    expect(Number.isNaN(row.pausedDays)).toBe(false);
  });

  it('survives a pause racing a resume without corrupting pausedDays', async () => {
    const schedule = await makeSchedule({
      status: 'paused', pausedAt: daysAgo(4), pausedDays: 1
    });

    await Promise.allSettled([
      VestingSchedule.resumeGuarded(schedule.scheduleId),
      VestingSchedule.pauseGuarded(schedule.scheduleId)
    ]);

    const row = store.raw(schedule.scheduleId);
    // Whichever won, the counter must be a whole number of banked days and
    // never negative.
    expect(Number.isFinite(row.pausedDays)).toBe(true);
    expect(row.pausedDays).toBeGreaterThanOrEqual(1);
    expect(['active', 'paused']).toContain(row.status);
  });
});
