/**
 * Issues #1289 and #1334 — the same lost-update race as #1261, on two more
 * cumulative share ledgers.
 *
 *   #1289  terminationService.recordExercise  (LIVE — POST /api/v1/terminations/:id/exercise)
 *          Termination.recordExercise         (a second copy of the same shape)
 *   #1334  Warrant.exerciseShares             (dead code today)
 *
 * Each was read-validate-write with the write filtered only by the row's id:
 * read the row, compute an ABSOLUTE new total from that snapshot, check it
 * against a ceiling, rebuild the whole history array from the same snapshot,
 * and `$set` both back. Two concurrent calls both pass the ceiling check and
 * the second write erases the first's event from the permanent ledger — not a
 * drifted counter, a deleted record, with its caller told it succeeded.
 *
 * These tests drive ACTUAL concurrent writes against a store that models
 * ZeroDB's real semantics (whole-row PUT, no compare-and-swap, reads and writes
 * yielding to the microtask queue so callers genuinely interleave), mirroring
 * the harness used for #1261 and #1264. They are RED on pre-fix code.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const zerodbService = require('../../../services/zerodbService');
const { appendToLedger, LedgerConflictError } = require('../../../models/base/appendToLedger');

const settle = (results) => ({
  fulfilled: results.filter((r) => r.status === 'fulfilled').length,
  rejected: results.filter((r) => r.status === 'rejected')
});

/**
 * A minimal row store with ZeroDB's write semantics: a whole-row replace with
 * no CAS, and a yield on every read and write so two in-flight callers
 * interleave rather than running to completion one after the other.
 */
function makeStore(initial) {
  let row = { ...initial };
  return {
    read: async () => {
      await Promise.resolve();
      return { ...row, [Symbol.for('snapshot')]: true };
    },
    write: async (payload) => {
      await Promise.resolve();
      // Whole-row merge-and-replace: last write wins, exactly like the PUT.
      row = { ...row, ...payload };
      return { acknowledged: true, modifiedCount: 1 };
    },
    current: () => ({ ...row })
  };
}

describe('appendToLedger — the shared fix for #1261/#1289/#1334', () => {
  beforeEach(() => jest.clearAllMocks());

  const append = (store, { shares, ceiling = 10000, extra } = {}) => appendToLedger({
    read: store.read,
    write: store.write,
    historyField: 'exerciseHistory',
    totalField: 'sharesExercised',
    amountField: 'shares',
    amount: shares,
    entry: { shares, date: '2026-11-26' },
    precondition: (row, newTotal) => (newTotal > ceiling
      ? `Cannot exercise ${shares} shares. Only ${ceiling - (row.sharesExercised || 0)} remaining.`
      : null),
    extraFields: extra
  });

  it('keeps BOTH events when two appends land concurrently', async () => {
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    const results = await Promise.allSettled([
      append(store, { shares: 1000 }),
      append(store, { shares: 2500 })
    ]);

    const { rejected } = settle(results);
    const row = store.current();

    // The #1261 failure, restated: pre-fix both reported success and the
    // ledger held only 2500 — 1000 shares vanished from the permanent record.
    const accepted = results
      .map((r, i) => (r.status === 'fulfilled' ? [1000, 2500][i] : 0))
      .reduce((a, b) => a + b, 0);

    const ledgerSum = row.exerciseHistory.reduce((s, e) => s + e.shares, 0);

    expect(ledgerSum).toBe(accepted);
    expect(row.sharesExercised).toBe(accepted);
    expect(row.exerciseHistory).toHaveLength(results.length - rejected.length);
  });

  it('never drops an event that was reported as recorded', async () => {
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    const results = await Promise.allSettled([
      appendToLedger({ ...baseArgs(store), amount: 300, entry: { shares: 300, tag: 'first' } }),
      appendToLedger({ ...baseArgs(store), amount: 700, entry: { shares: 700, tag: 'second' } }),
      appendToLedger({ ...baseArgs(store), amount: 1100, entry: { shares: 1100, tag: 'third' } })
    ]);

    const tags = ['first', 'second', 'third'].filter((_, i) => results[i].status === 'fulfilled');
    const stored = store.current().exerciseHistory.map((e) => e.tag);

    tags.forEach((tag) => expect(stored).toContain(tag));
  });

  function baseArgs(store) {
    return {
      read: store.read,
      write: store.write,
      historyField: 'exerciseHistory',
      totalField: 'sharesExercised',
      amountField: 'shares'
    };
  }

  it('keeps the total consistent with the sum of its own history', async () => {
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    await Promise.allSettled([
      append(store, { shares: 400 }),
      append(store, { shares: 600 })
    ]);

    const row = store.current();
    const sum = row.exerciseHistory.reduce((s, e) => s + e.shares, 0);
    expect(row.sharesExercised).toBe(sum);
  });

  it('does not let two individually-legal appends exceed the ceiling together', async () => {
    // Each is under the limit; together they are over. Pre-fix both passed
    // their check against the same stale read and both wrote.
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    await Promise.allSettled([
      append(store, { shares: 800, ceiling: 1000 }),
      append(store, { shares: 800, ceiling: 1000 })
    ]);

    const row = store.current();
    expect(row.sharesExercised).toBeLessThanOrEqual(1000);
    expect(row.exerciseHistory.reduce((s, e) => s + e.shares, 0)).toBeLessThanOrEqual(1000);
  });

  it('self-heals a counter already drifted by the old bug', async () => {
    // A row whose stored total is LOWER than its own history sum, which is what
    // the pre-fix clobber produced. The ledger is authoritative.
    const store = makeStore({
      sharesExercised: 500,
      exerciseHistory: [{ shares: 500 }, { shares: 1000 }]
    });

    await append(store, { shares: 100 });

    const row = store.current();
    // 500 + 1000 + 100, derived from the array rather than the stale 500.
    expect(row.sharesExercised).toBe(1600);
  });

  it('derives the total from history, not from an inflated counter', async () => {
    // The other direction: counter higher than the history sum. The larger of
    // the two is used as the base so the ceiling can never be under-counted.
    const store = makeStore({ sharesExercised: 900, exerciseHistory: [{ shares: 400 }] });

    await append(store, { shares: 100 });

    expect(store.current().sharesExercised).toBe(1000);
  });

  it('writes extraFields in the SAME write, computed from the fresh row', async () => {
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [], status: 'active' });

    await append(store, {
      shares: 1000,
      ceiling: 1000,
      extra: (row, newTotal) => ({
        status: newTotal >= 1000 ? 'exercised' : row.status,
        remainingShares: 1000 - newTotal
      })
    });

    const row = store.current();
    // One write, so there is no window in which the ledger and the status
    // disagree about whether the instrument is fully exercised.
    expect(row.status).toBe('exercised');
    expect(row.remainingShares).toBe(0);
    expect(row.sharesExercised).toBe(1000);
  });

  it('refuses a single append that exceeds the ceiling, writing nothing', async () => {
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    await expect(append(store, { shares: 1001, ceiling: 1000 })).rejects.toThrow(/remaining/);

    const row = store.current();
    expect(row.sharesExercised).toBe(0);
    expect(row.exerciseHistory).toHaveLength(0);
  });

  it('surfaces the domain refusal message unchanged', async () => {
    // Callers and existing tests match on these strings; a refusal must not be
    // rewrapped into a generic conflict.
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    await expect(appendToLedger({
      ...baseArgs(store),
      amount: 10,
      entry: { shares: 10 },
      precondition: () => 'Exercise window has expired'
    })).rejects.toThrow('Exercise window has expired');
  });

  it('reports not-found rather than writing', async () => {
    await expect(appendToLedger({
      read: async () => null,
      write: async () => { throw new Error('must not be called'); },
      historyField: 'exerciseHistory',
      totalField: 'sharesExercised',
      amount: 1,
      entry: { shares: 1 },
      notFoundMessage: 'Termination not found'
    })).rejects.toThrow('Termination not found');
  });

  it('accumulates correctly across sequential appends', async () => {
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    await append(store, { shares: 1000 });
    await append(store, { shares: 2000 });

    const row = store.current();
    expect(row.sharesExercised).toBe(3000);
    expect(row.exerciseHistory).toHaveLength(2);
  });

  it('tags every entry with a stable id so a retry cannot double-count', async () => {
    const store = makeStore({ sharesExercised: 0, exerciseHistory: [] });

    await append(store, { shares: 500 });

    const [entry] = store.current().exerciseHistory;
    expect(typeof entry.ledgerEventId).toBe('string');
    expect(entry.ledgerEventId).toHaveLength(36);
  });

  it('does not escalate a failing verification read into a conflict', async () => {
    // ZeroDB gives no read-after-write guarantee. A write that reported success
    // must not be turned into a VERSION/LEDGER conflict just because the
    // read-back failed — that would invite the caller to exercise twice, which
    // on a share ledger is worse than the bug being fixed.
    let reads = 0;
    const row = { sharesExercised: 0, exerciseHistory: [] };

    const result = await appendToLedger({
      read: async () => {
        reads += 1;
        if (reads > 1) throw new Error('transient read failure');
        return { ...row };
      },
      write: async (payload) => { Object.assign(row, payload); return { acknowledged: true }; },
      historyField: 'exerciseHistory',
      totalField: 'sharesExercised',
      amount: 100,
      entry: { shares: 100 }
    });

    expect(result.acknowledged).toBe(true);
    expect(row.sharesExercised).toBe(100);
  });

  it('raises LEDGER_CONFLICT when its entry is repeatedly displaced', async () => {
    // A pathological store that always reports a different event in place of
    // ours. The caller must be told plainly rather than handed a false success.
    const result = appendToLedger({
      read: async () => ({
        sharesExercised: 0,
        exerciseHistory: [{ shares: 1, ledgerEventId: `stranger-${Math.random()}` }]
      }),
      write: async () => ({ acknowledged: true, modifiedCount: 1 }),
      historyField: 'exerciseHistory',
      totalField: 'sharesExercised',
      amount: 50,
      entry: { shares: 50 }
    });

    await expect(result).rejects.toThrow(/modified concurrently/);
    await expect(result).rejects.toMatchObject({ code: 'LEDGER_CONFLICT' });
  });

  it('exports a LedgerConflictError carrying a 409-mappable code', () => {
    const err = new LedgerConflictError('x');
    expect(err.code).toBe('LEDGER_CONFLICT');
    expect(err.name).toBe('LedgerConflictError');
  });
});

/**
 * Call-site proof for #1334 — Warrant.exerciseShares driven through the REAL
 * model against a store with ZeroDB's whole-row-PUT, no-CAS semantics, with
 * reads and writes yielding so two callers genuinely interleave.
 *
 * These are the non-vacuous half: they fail on pre-fix code.
 */
describe('Issue #1334 — Warrant.exerciseShares concurrency', () => {
  const Warrant = require('../../../models/Warrant');

  function installWarrantStore(initial) {
    const rows = [{ row_id: 'row-w1', row_data: { ...initial } }];

    zerodbService.queryTable.mockImplementation(async (t, { filter = {} } = {}) => {
      await Promise.resolve();
      const matched = rows.filter((r) =>
        Object.entries(filter).every(([k, v]) => r.row_data[k] === v));
      return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
    });

    // Whole-row PUT. Last write wins. No compare-and-swap.
    zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
      await Promise.resolve();
      const id = url.split('/rows/')[1];
      const entry = rows.find((r) => r.row_id === id);
      if (entry) entry.row_data = { ...row_data };
      return { data: { row_data } };
    });

    zerodbService.updateRows.mockImplementation(async (t, { filter = {}, update = {} }) => {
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

    return { current: () => ({ ...rows[0].row_data }) };
  }

  const baseWarrant = (overrides = {}) => ({
    warrantId: 'WAR-1334',
    companyId: 'COMP-1334',
    numberOfShares: 10000,
    exercisedShares: 0,
    remainingShares: 10000,
    exerciseHistory: [],
    exercisePrice: 2.5,
    partialExercise: true,
    // 'outstanding' is the schema's default and a real WARRANT_STATUS value;
    // 'active' is not in the enum.
    status: 'outstanding',
    expirationDate: '2030-01-01',
    __v: 0,
    ...overrides
  });

  beforeEach(() => jest.clearAllMocks());

  it('keeps both events when two exercises land concurrently', async () => {
    const store = installWarrantStore(baseWarrant());

    const results = await Promise.allSettled([
      Warrant.exerciseShares('WAR-1334', 1000, { method: 'cash' }),
      Warrant.exerciseShares('WAR-1334', 2500, { method: 'cash' })
    ]);

    const row = store.current();
    const rejected = results.filter((r) => r.status === 'rejected').length;
    const accepted = results
      .map((r, i) => (r.status === 'fulfilled' ? [1000, 2500][i] : 0))
      .reduce((a, b) => a + b, 0);

    const ledgerSum = row.exerciseHistory.reduce((s, e) => s + e.shares, 0);

    expect(ledgerSum).toBe(accepted);
    expect(row.exercisedShares).toBe(accepted);
    expect(row.exerciseHistory).toHaveLength(results.length - rejected);
    // remainingShares is written in the same write, so it cannot disagree.
    expect(row.remainingShares).toBe(10000 - accepted);
  });

  it('does not let concurrent exercises exceed the warrant together', async () => {
    const store = installWarrantStore(baseWarrant({ numberOfShares: 1000, remainingShares: 1000 }));

    await Promise.allSettled([
      Warrant.exerciseShares('WAR-1334', 800),
      Warrant.exerciseShares('WAR-1334', 800)
    ]);

    const row = store.current();
    expect(row.exercisedShares).toBeLessThanOrEqual(1000);
    expect(row.remainingShares).toBeGreaterThanOrEqual(0);
  });

  it('records the warrant\'s own exercisePrice, never the caller\'s (#1234/#1291)', async () => {
    const store = installWarrantStore(baseWarrant({ exercisePrice: 10.0 }));

    await Warrant.exerciseShares('WAR-1334', 100, { pricePerShare: 0.01, method: 'cash' });

    const [entry] = store.current().exerciseHistory;
    expect(entry.pricePerShare).toBe(10.0);
  });

  it('honours a zero exercisePrice on the warrant rather than falling through', async () => {
    const store = installWarrantStore(baseWarrant({ exercisePrice: 0 }));

    await Warrant.exerciseShares('WAR-1334', 100, { pricePerShare: 99 });

    expect(store.current().exerciseHistory[0].pricePerShare).toBe(0);
  });

  it('flips to exercised only when fully consumed', async () => {
    const store = installWarrantStore(baseWarrant({ numberOfShares: 1000, remainingShares: 1000 }));

    await Warrant.exerciseShares('WAR-1334', 400);
    expect(store.current().status).toBe('partially_exercised');

    await Warrant.exerciseShares('WAR-1334', 600);
    expect(store.current().status).toBe('exercised');
    expect(store.current().remainingShares).toBe(0);
  });

  it('still refuses a single over-exercise, writing nothing', async () => {
    const store = installWarrantStore(baseWarrant({ numberOfShares: 1000, remainingShares: 1000 }));

    await expect(Warrant.exerciseShares('WAR-1334', 1001)).rejects.toThrow(/remaining/);
    expect(store.current().exerciseHistory).toHaveLength(0);
    expect(store.current().exercisedShares).toBe(0);
  });

  it('still refuses an expired warrant', async () => {
    const store = installWarrantStore(baseWarrant({ expirationDate: '2020-01-01' }));

    await expect(Warrant.exerciseShares('WAR-1334', 100)).rejects.toThrow(/expired/);
    expect(store.current().exerciseHistory).toHaveLength(0);
  });

  it('still refuses a terminal status', async () => {
    for (const status of ['exercised', 'expired', 'cancelled']) {
      const store = installWarrantStore(baseWarrant({ status }));
      // eslint-disable-next-line no-await-in-loop
      await expect(Warrant.exerciseShares('WAR-1334', 100)).rejects.toThrow(new RegExp(status));
      expect(store.current().exerciseHistory).toHaveLength(0);
    }
  });

  it('still refuses a partial exercise when the warrant forbids it', async () => {
    const store = installWarrantStore(baseWarrant({ partialExercise: false }));

    await expect(Warrant.exerciseShares('WAR-1334', 100))
      .rejects.toThrow(/Partial exercise not allowed/);
    expect(store.current().exerciseHistory).toHaveLength(0);
  });

  it('still reports a missing warrant', async () => {
    installWarrantStore(baseWarrant({ warrantId: 'OTHER' }));

    await expect(Warrant.exerciseShares('WAR-1334', 100)).rejects.toThrow(/not found/i);
  });
});

/**
 * Call-site proof for #1289 — terminationService.recordExercise, the LIVE path
 * behind POST /api/v1/terminations/:id/exercise, driven through the real
 * service against a store with ZeroDB's read-then-PUT semantics.
 *
 * Kept in its own module registry so the service's `databaseAdapter` can be
 * backed by the same interleaving store rather than a static mock.
 */
describe('Issue #1289 — terminationService.recordExercise concurrency', () => {
  let TerminationService;
  let store;

  function makeTerminationStore(initial) {
    let row = { ...initial };
    return {
      findById: async () => {
        await Promise.resolve();
        return { ...row };
      },
      findByIdAndUpdate: async (_model, _id, payload) => {
        await Promise.resolve();
        // Whole-row merge-and-replace. No CAS.
        row = { ...row, ...payload };
        return { modified_count: 1, matched_count: 1 };
      },
      current: () => ({ ...row })
    };
  }

  const baseTermination = (overrides = {}) => ({
    _id: 'term-1289',
    terminationId: 'TERM-1289',
    companyId: 'COMP-1289',
    vestedSharesAtTermination: 10000,
    sharesExercised: 0,
    exerciseHistory: [],
    exerciseWindowEndDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    status: 'exercise_window_open',
    ...overrides
  });

  beforeEach(() => {
    jest.resetModules();
    store = makeTerminationStore(baseTermination());
    jest.doMock('../../../services/databaseAdapter', () => ({
      findById: (...a) => store.findById(...a),
      findByIdAndUpdate: (...a) => store.findByIdAndUpdate(...a),
      create: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn()
    }));
    // eslint-disable-next-line global-require
    TerminationService = require('../../../services/terminationService');
  });

  afterEach(() => {
    jest.dontMock('../../../services/databaseAdapter');
    jest.resetModules();
  });

  it('keeps both exercise events when two land concurrently', async () => {
    const results = await Promise.allSettled([
      TerminationService.recordExercise('term-1289', { shares: 1000, exercisePrice: 1 }),
      TerminationService.recordExercise('term-1289', { shares: 2500, exercisePrice: 1 })
    ]);

    const row = store.current();
    const rejected = results.filter((r) => r.status === 'rejected').length;
    const accepted = results
      .map((r, i) => (r.status === 'fulfilled' ? [1000, 2500][i] : 0))
      .reduce((a, b) => a + b, 0);

    const ledgerSum = row.exerciseHistory.reduce((s, e) => s + e.shares, 0);

    // Pre-fix: both reported success and the ledger held only one event.
    expect(ledgerSum).toBe(accepted);
    expect(row.sharesExercised).toBe(accepted);
    expect(row.exerciseHistory).toHaveLength(results.length - rejected);
  });

  it('does not let concurrent exercises exceed the vested balance together', async () => {
    store = makeTerminationStore(baseTermination({ vestedSharesAtTermination: 1000 }));

    await Promise.allSettled([
      TerminationService.recordExercise('term-1289', { shares: 800, exercisePrice: 1 }),
      TerminationService.recordExercise('term-1289', { shares: 800, exercisePrice: 1 })
    ]);

    expect(store.current().sharesExercised).toBeLessThanOrEqual(1000);
  });

  it('still refuses an expired exercise window with the controller-matched message', async () => {
    // terminationController maps this exact string to 400, so it must not change.
    store = makeTerminationStore(baseTermination({
      exerciseWindowEndDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    }));

    await expect(TerminationService.recordExercise('term-1289', { shares: 10, exercisePrice: 1 }))
      .rejects.toThrow('Exercise window has expired');

    expect(store.current().exerciseHistory).toHaveLength(0);
  });

  it('still refuses an over-exercise with the controller-matched message', async () => {
    store = makeTerminationStore(baseTermination({ vestedSharesAtTermination: 100 }));

    await expect(TerminationService.recordExercise('term-1289', { shares: 101, exercisePrice: 1 }))
      .rejects.toThrow('Insufficient shares available');

    expect(store.current().sharesExercised).toBe(0);
  });

  it('marks the termination completed once the vested balance is consumed', async () => {
    store = makeTerminationStore(baseTermination({ vestedSharesAtTermination: 1000 }));

    await TerminationService.recordExercise('term-1289', { shares: 400, exercisePrice: 1 });
    expect(store.current().status).toBe('exercise_window_open');

    await TerminationService.recordExercise('term-1289', { shares: 600, exercisePrice: 1 });
    expect(store.current().status).toBe('completed');
  });

  it('returns the record rather than a modified-count object', async () => {
    const result = await TerminationService.recordExercise('term-1289', {
      shares: 500, exercisePrice: 1
    });

    // The controller sends this straight to the client, so it must be the row.
    expect(result.terminationId).toBe('TERM-1289');
    expect(result.sharesExercised).toBe(500);
    expect(result).not.toHaveProperty('modified_count');
  });
});
