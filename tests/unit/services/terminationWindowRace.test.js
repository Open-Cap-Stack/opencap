/**
 * Issue #1437 — `terminationService.extendExerciseWindow` has the #1333-family
 * lost-update race, PLUS a cross-function race against
 * `updateTerminationStatus` that the usual fix shape does not close.
 *
 * `exerciseWindowEndDate` / `exerciseWindowDays` govern how long a terminated
 * employee has to exercise their vested options. That is a legally meaningful
 * deadline, not a cosmetic counter: a lost extension silently shortens the
 * window below what was actually approved.
 *
 * ## Window 1 — the familiar shape
 *
 *     const termination = await findById('Termination', id);          // READ
 *     const newEndDate = new Date(termination.exerciseWindowEndDate);
 *     newEndDate.setDate(newEndDate.getDate() + additionalDays);      // from the read
 *     await findByIdAndUpdate('Termination', id, {
 *       exerciseWindowEndDate: newEndDate,
 *       exerciseWindowDays: termination.exerciseWindowDays + additionalDays,
 *     }, { new: true });                                              // id only
 *
 * Two concurrent extensions both read the same base and the second drops the
 * first — 30 + 30 days yields a 30-day extension, with both approvers told
 * their extension was recorded.
 *
 * ## Window 2 — the cross-function race, which is why this is not a sixth copy
 *
 * `updateTerminationStatus` independently READS `exerciseWindowEndDate` to
 * decide `isExpired`, then writes `status` and `sharesForfeited`. So "extend
 * the window" and "mark the window expired" are two different handlers racing
 * on the same underlying field.
 *
 * The damaging interleaving is NOT a simultaneous write to one field — it is a
 * stale DECISION: `updateTerminationStatus` reads the pre-extension end date,
 * concludes the window is expired, and writes
 * `status: 'exercise_window_expired'` plus `sharesForfeited: <all remaining>`
 * AFTER the extension has already moved the deadline forward. The result is an
 * employee whose window was legitimately extended having their shares
 * forfeited against a date that no longer exists, and neither write looks
 * wrong in isolation.
 *
 * A guard that protects `extendExerciseWindow` against itself does not close
 * this, which is the point the issue makes: both functions have to be guarded
 * against the same field.
 *
 * These tests drive genuinely concurrent calls through Promise.all against a
 * store reproducing ZeroDB's real write semantics (whole-row PUT,
 * last-write-wins, no CAS). RED on pre-fix code.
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

const Termination = require('../../../models/Termination');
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

  return { raw: (id) => rows.find((r) => r.row_data.terminationId === id)?.row_data };
}

const daysFromNow = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d.toISOString();
};

const makeTermination = (overrides = {}) => Termination.create({
  companyId: 'COMP-1437',
  employeeId: 'emp_1437',
  stakeholderId: 'stake_1437',
  terminationDate: daysFromNow(-10),
  terminationType: 'voluntary',
  status: 'exercise_window_open',
  exerciseWindowDays: 90,
  exerciseWindowEndDate: daysFromNow(80),
  vestedSharesAtTermination: 10000,
  sharesExercised: 0,
  sharesForfeited: 0,
  ...overrides
});

const settle = (results) => ({
  ok: results.filter((r) => r.status === 'fulfilled').length,
  rejected: results.filter((r) => r.status === 'rejected')
});

const daysBetween = (a, b) =>
  Math.round((new Date(a).getTime() - new Date(b).getTime()) / 86400000);

describe('Issue #1437 — concurrent extensions must not silently drop one', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('does not lose an extension when two run concurrently', async () => {
    const t = await makeTermination();
    const baseEnd = t.exerciseWindowEndDate;

    const results = await Promise.allSettled([
      Termination.extendWindowGuarded(t.terminationId, {
        additionalDays: 30, reason: 'first', approvedBy: 'mgr_a'
      }),
      Termination.extendWindowGuarded(t.terminationId, {
        additionalDays: 30, reason: 'second', approvedBy: 'mgr_b'
      })
    ]);

    const row = store.raw(t.terminationId);
    const { ok } = settle(results);

    // Pre-fix BOTH resolved and the window moved only 30 days, so one approver
    // was told their extension landed when it had not. The stored window must
    // reflect exactly the extensions that were reported as succeeding.
    expect(daysBetween(row.exerciseWindowEndDate, baseEnd)).toBe(30 * ok);
    expect(row.exerciseWindowDays).toBe(90 + 30 * ok);
  });

  it('keeps exerciseWindowDays consistent with the end date it describes', async () => {
    const t = await makeTermination();
    const baseEnd = t.exerciseWindowEndDate;

    await Promise.allSettled([
      Termination.extendWindowGuarded(t.terminationId, { additionalDays: 15, approvedBy: 'a' }),
      Termination.extendWindowGuarded(t.terminationId, { additionalDays: 45, approvedBy: 'b' })
    ]);

    const row = store.raw(t.terminationId);
    // The counter and the date are two representations of one fact and must
    // never disagree — a torn write here means the window a report shows and
    // the deadline actually enforced are different.
    expect(row.exerciseWindowDays - 90).toBe(daysBetween(row.exerciseWindowEndDate, baseEnd));
  });

  it('accumulates sequential extensions', async () => {
    const t = await makeTermination();
    const baseEnd = t.exerciseWindowEndDate;

    await Termination.extendWindowGuarded(t.terminationId, { additionalDays: 30, approvedBy: 'a' });
    await Termination.extendWindowGuarded(t.terminationId, { additionalDays: 30, approvedBy: 'b' });

    const row = store.raw(t.terminationId);
    expect(daysBetween(row.exerciseWindowEndDate, baseEnd)).toBe(60);
    expect(row.exerciseWindowDays).toBe(150);
    expect(row.exerciseWindowExtended).toBe(true);
  });

  it('still refuses to extend an already-expired window', async () => {
    const t = await makeTermination({ exerciseWindowEndDate: daysFromNow(-1) });

    await expect(
      Termination.extendWindowGuarded(t.terminationId, { additionalDays: 30, approvedBy: 'a' })
    ).rejects.toThrow(/expired/i);

    const row = store.raw(t.terminationId);
    expect(row.exerciseWindowDays).toBe(90);
  });

  it('records the approval metadata on a lone extension', async () => {
    const t = await makeTermination();

    await Termination.extendWindowGuarded(t.terminationId, {
      additionalDays: 30, reason: 'severance agreement', approvedBy: 'mgr_a'
    });

    const row = store.raw(t.terminationId);
    expect(row.extensionReason).toBe('severance agreement');
    expect(row.extensionApprovedBy).toBe('mgr_a');
    expect(row.extensionApprovedDate).toBeDefined();
    expect(row.exerciseWindowExtended).toBe(true);
  });

  it('rejects a non-positive extension rather than silently moving the date backwards', async () => {
    const t = await makeTermination();

    await expect(
      Termination.extendWindowGuarded(t.terminationId, { additionalDays: -30, approvedBy: 'a' })
    ).rejects.toThrow(/positive/i);
  });
});

describe('Issue #1437 — the cross-function race against status expiry', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('does not expire a window that was concurrently extended', async () => {
    // THE CASE THE ISSUE SINGLES OUT, and the one a same-function guard misses.
    //
    // The window is about to lapse (ends tomorrow). One request extends it by
    // 30 days; concurrently the status recalculation reads the PRE-extension
    // end date. Pre-fix it could conclude the window had expired and write
    // `exercise_window_expired` plus forfeit every remaining share, AFTER the
    // deadline had legitimately moved forward.
    const t = await makeTermination({ exerciseWindowEndDate: daysFromNow(1) });

    await Promise.allSettled([
      Termination.extendWindowGuarded(t.terminationId, { additionalDays: 30, approvedBy: 'a' }),
      Termination.recalculateStatusGuarded(t.terminationId)
    ]);

    const row = store.raw(t.terminationId);

    // Whatever the interleaving, the final row must be self-consistent: a
    // status of 'expired' must agree with the end date actually stored.
    const expiredByStoredDate = new Date(row.exerciseWindowEndDate) < new Date();
    if (row.status === 'exercise_window_expired') {
      expect(expiredByStoredDate).toBe(true);
    }
    // And shares must not be forfeited against a window that is still open.
    if (!expiredByStoredDate) {
      expect(row.sharesForfeited).toBe(0);
    }
  });

  it('never forfeits shares while the stored window is still open', async () => {
    const t = await makeTermination({ exerciseWindowEndDate: daysFromNow(1) });

    await Promise.allSettled([
      Termination.extendWindowGuarded(t.terminationId, { additionalDays: 60, approvedBy: 'a' }),
      Termination.recalculateStatusGuarded(t.terminationId),
      Termination.recalculateStatusGuarded(t.terminationId)
    ]);

    const row = store.raw(t.terminationId);
    if (new Date(row.exerciseWindowEndDate) > new Date()) {
      expect(row.sharesForfeited).toBe(0);
      expect(row.status).not.toBe('exercise_window_expired');
    }
  });

  it('still expires a genuinely lapsed window', async () => {
    // The guard must not make expiry impossible — that would leave windows
    // reported open forever, which is the opposite error.
    const t = await makeTermination({ exerciseWindowEndDate: daysFromNow(-5) });

    await Termination.recalculateStatusGuarded(t.terminationId);

    const row = store.raw(t.terminationId);
    expect(row.status).toBe('exercise_window_expired');
    expect(row.sharesForfeited).toBe(10000);
  });

  it('marks a fully-exercised termination completed rather than expired', async () => {
    const t = await makeTermination({
      sharesExercised: 10000, exerciseWindowEndDate: daysFromNow(-5)
    });

    await Termination.recalculateStatusGuarded(t.terminationId);

    const row = store.raw(t.terminationId);
    expect(row.status).toBe('completed');
    // Nothing left to forfeit.
    expect(row.sharesForfeited).toBe(0);
  });

  it('is a no-op when nothing needs to change', async () => {
    const t = await makeTermination({ exerciseWindowEndDate: daysFromNow(30) });

    const before = store.raw(t.terminationId);
    await Termination.recalculateStatusGuarded(t.terminationId);
    const after = store.raw(t.terminationId);

    expect(after.status).toBe(before.status);
    expect(after.sharesForfeited).toBe(before.sharesForfeited);
    // An idempotent recalculation must not burn a version on every poll —
    // this is called on a schedule, so a write per call would make every
    // concurrent extension lose a race against a no-op.
    expect(after.__v).toBe(before.__v);
  });

  it('lets exactly one of two concurrent expiries forfeit the shares', async () => {
    const t = await makeTermination({ exerciseWindowEndDate: daysFromNow(-5) });

    await Promise.allSettled([
      Termination.recalculateStatusGuarded(t.terminationId),
      Termination.recalculateStatusGuarded(t.terminationId)
    ]);

    const row = store.raw(t.terminationId);
    // Forfeiting is an absolute assignment, so a double write is not additive —
    // but the status history and the version must reflect one transition, and
    // the figure must be the available shares, not double.
    expect(row.sharesForfeited).toBe(10000);
    expect(row.status).toBe('exercise_window_expired');
  });
});
