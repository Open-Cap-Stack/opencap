'use strict';

/**
 * Issue #1573 — `$inc` through zerodbService is a read-modify-write, so it
 * loses increments under concurrency.
 *
 * SCOPE, because three closed issues are adjacent
 *
 *   #972        the operator used to be DROPPED entirely (`update.$set || update`).
 *               Fixed: it is now recognised and applied.
 *   #1333/#1550 `baseModel.updateOne`/`findByIdAndUpdate` called with a computed
 *               ABSOLUTE value. Fixed via guardedMerge/requireVersionGuard.
 *   THIS        `zerodbService.updateRows` with a literal `$inc`. The operator
 *               is interpreted correctly — and then applied by GET the row,
 *               compute, PUT the whole row back, with no version check and no
 *               compare-and-swap.
 *
 * So `$inc: { failureCount: 1 }` is exactly as racy as a hand-rolled
 * `read -> +1 -> write`. It just now LOOKS atomic, because it uses the operator
 * syntax that implies atomicity. That is worse than the #972 state it replaced
 * in one specific way: a dropped operator was a visible no-op, whereas this
 * reads as correct in review.
 *
 * WHY THE AFFECTED COUNTERS MATTER
 *
 * The nine live call sites are all operational counters, and two drive circuit
 * breakers:
 *
 *   webhookService.failureCount          disable-after-N-failures
 *   zerodbSyncService.consecutiveFailures  the sync circuit breaker
 *   triggerEngineService.fireCount, messageTriggerController.fireCount
 *   emailTrackingService.openCount/clickCount
 *   integrationMarketplaceService.installCount  (incremented AND decremented)
 *
 * A lost increment on a circuit-breaker counter means the breaker trips later
 * than configured, or never — and a lost DECREMENT on `installCount` leaks a
 * phantom install that no uninstall can clear.
 *
 * WHAT THESE TESTS DO
 *
 * They drive the REAL `updateRows` against a fake transport that interleaves
 * two concurrent increments the way a real race does: both GET before either
 * PUTs. The lost update is then observable as a measured number, not an
 * argument.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

const TABLE = 'webhooks';
const ROW = 'row-1';

/**
 * A fake ZeroDB transport holding one row, with controllable interleaving.
 *
 * `gate` lets a test hold every GET open until both callers have read, which is
 * precisely the interleaving that loses an update. Without it the two awaits
 * happen to serialise and the race does not reproduce — so the gate is what
 * makes this a test rather than a coin flip.
 */
function makeTransport(initialRowData, { gate = false } = {}) {
  const state = { row_data: { ...initialRowData } };
  const reads = [];
  let release;
  const opened = new Promise((r) => { release = r; });

  return {
    state,
    reads,
    releaseReads: () => release(),
    client: {
      get: jest.fn(async () => {
        const snapshot = { data: { row_id: ROW, row_data: { ...state.row_data } } };
        reads.push(snapshot.data.row_data);
        if (gate) await opened;
        return snapshot;
      }),
      put: jest.fn(async (_url, body) => {
        state.row_data = { ...body.row_data };
        return { data: { row_id: ROW, row_data: state.row_data } };
      }),
      post: jest.fn(async () => ({ data: { data: [] } })),
    },
  };
}

function installTransport(transport) {
  zerodbService.useLocalFallback = false;
  zerodbService.projectId = 'test-project';
  zerodbService.client = transport.client;
}

let savedClient;
let savedFallback;
let savedProject;

beforeEach(() => {
  savedClient = zerodbService.client;
  savedFallback = zerodbService.useLocalFallback;
  savedProject = zerodbService.projectId;
});

afterEach(() => {
  zerodbService.client = savedClient;
  zerodbService.useLocalFallback = savedFallback;
  zerodbService.projectId = savedProject;
});

describe('#1573: a single $inc still works', () => {
  it('increments a counter by the requested delta', async () => {
    const t = makeTransport({ failureCount: 4, name: 'hook' });
    installTransport(t);

    await zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { failureCount: 1 } },
    });

    expect(t.state.row_data.failureCount).toBe(5);
    // Unrelated fields must survive the whole-row PUT.
    expect(t.state.row_data.name).toBe('hook');
  });

  it('treats a missing counter as 0 rather than producing NaN', async () => {
    const t = makeTransport({ name: 'hook' });
    installTransport(t);

    await zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { failureCount: 1 } },
    });

    expect(t.state.row_data.failureCount).toBe(1);
  });

  it('decrements on a negative delta, which installCount relies on', async () => {
    const t = makeTransport({ installCount: 3 });
    installTransport(t);

    await zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { installCount: -1 } },
    });

    expect(t.state.row_data.installCount).toBe(2);
  });
});

describe('#1573: THE RACE — two concurrent $inc calls now both land', () => {
  it('does NOT lose an increment when both read before either writes', async () => {
    // The measurement #1573 asks for. Both callers GET at failureCount: 0,
    // both compute 1, both PUT 1 — so two +1 operations leave the counter at 1.
    const t = makeTransport({ failureCount: 0 }, { gate: true });
    installTransport(t);

    const a = zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { failureCount: 1 } },
    });
    const b = zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { failureCount: 1 } },
    });

    // Let both reads complete before either write lands.
    await new Promise((r) => setImmediate(r));
    t.releaseReads();
    await Promise.all([a, b]);

    // Both callers' FIRST reads saw the same pre-state: that is the race,
    // stated as data. There are more reads than two because each relative
    // update re-reads to verify its own write landed, and a detected conflict
    // costs another read-compute-write cycle.
    expect(t.reads.length).toBeGreaterThanOrEqual(2);
    expect(t.reads[0].failureCount).toBe(0);
    expect(t.reads[1].failureCount).toBe(0);

    // eslint-disable-next-line no-console
    console.log(
      `[#1573] two concurrent $inc(+1) from 0 -> final ${t.state.row_data.failureCount} `
      + '(2 is correct)'
    );

    // THE FIX. Before it, both callers read 0, both wrote 1, and the counter
    // ended at 1 — one increment silently lost. The retry detects that its own
    // write was overwritten and recomputes against fresh state, so BOTH
    // increments land.
    expect(t.state.row_data.failureCount).toBe(2);
  });

  it('does not lose a decrement either, so installCount stays truthful', async () => {
    const t = makeTransport({ installCount: 10 }, { gate: true });
    installTransport(t);

    const a = zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { installCount: -1 } },
    });
    const b = zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { installCount: -1 } },
    });

    await new Promise((r) => setImmediate(r));
    t.releaseReads();
    await Promise.all([a, b]);

    // Before the fix this was 9: two uninstalls, one recorded, leaving a
    // phantom install that no further uninstall could clear because the
    // counter is the only record.
    expect(t.state.row_data.installCount).toBe(8);
  });

  it('no longer loses a CONCURRENT FIELD written by another caller', async () => {
    // Worse than an off-by-one: the whole-row PUT means a concurrent write to a
    // DIFFERENT field is also lost, because each caller rebuilds the entire row
    // from the snapshot it read.
    const t = makeTransport({ failureCount: 0, lastError: null }, { gate: true });
    installTransport(t);

    const a = zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { failureCount: 1 } },
    });
    const b = zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $set: { lastError: 'timeout' } },
    });

    await new Promise((r) => setImmediate(r));
    t.releaseReads();
    await Promise.all([a, b]);

    const { failureCount, lastError } = t.state.row_data;
    // eslint-disable-next-line no-console
    console.log(
      `[#1573] concurrent $inc + $set -> failureCount=${failureCount}, lastError=${lastError}`
    );

    // Before the fix one of the two was always lost, because each caller
    // rebuilt the whole row from its own snapshot. The relative $inc now
    // retries against fresh state, so it picks up the concurrent $set and both
    // survive.
    expect(failureCount).toBe(1);
    expect(lastError).toBe('timeout');
  });
});

describe('#1573: the mechanics that make it racy are present and visible', () => {
  it('performs a GET before the PUT, i.e. read-modify-write', async () => {
    const t = makeTransport({ failureCount: 1 });
    installTransport(t);

    await zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { failureCount: 1 } },
    });

    // A relative update now reads, writes, then RE-READS to verify its own
    // write landed — that third call is the detection the fix rests on.
    expect(t.client.get).toHaveBeenCalledTimes(2);
    expect(t.client.put).toHaveBeenCalledTimes(1);
  });

  it('sends no server-side precondition, and compensates with a write token', async () => {
    // ZeroDB has no compare-and-swap and no conditional PUT, so there is still
    // nothing a SERVER could reject a stale write on — that limit is real and
    // unavoidable. The fix detects the loss after the fact instead, via a
    // per-attempt token it re-reads, which is the best available here.
    const t = makeTransport({ failureCount: 1, __v: 7 });
    installTransport(t);

    await zerodbService.updateRows(TABLE, {
      filter: { row_id: ROW },
      update: { $inc: { failureCount: 1 } },
    });

    const [url, body, config] = t.client.put.mock.calls[0];
    expect(url).toContain(ROW);
    // No If-Match / If-Unmodified-Since / expectedVersion anywhere.
    const headers = (config && config.headers) || {};
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain('if-match');
    expect(body).not.toHaveProperty('expectedVersion');
    expect(body).not.toHaveProperty('ifVersion');

    // It DOES bump __v (7 -> 8) and stamp a per-attempt write token, which is
    // what the verifying re-read compares against. Before #1573's fix this
    // path left __v untouched, so a model-layer guard downstream had nothing to
    // detect a concurrent modification with.
    expect(body.row_data.__v).toBe(8);
    expect(typeof body.row_data.__rmw).toBe('string');
  });
});

describe('#1573: the live call sites exist as reported', () => {
  const fs = require('fs');
  const path = require('path');
  const REPO_ROOT = path.resolve(__dirname, '..', '..');

  // Pinned so the issue's inventory cannot silently go stale, and so a NEW
  // $inc site is noticed rather than inheriting the race unremarked.
  const EXPECTED = [
    'services/webhookService.js',
    'services/triggerEngineService.js',
    'controllers/messageTriggerController.js',
    'services/zerodbSyncService.js',
    'services/emailTrackingService.js',
    'services/integrationMarketplaceService.js',
  ];

  it('still finds $inc in every file the issue named', () => {
    const missing = EXPECTED.filter((rel) => {
      const full = path.join(REPO_ROOT, rel);
      return !fs.existsSync(full) || !fs.readFileSync(full, 'utf8').includes('$inc:');
    });
    expect(missing).toEqual([]);
  });

  it('reports the full current inventory, so a new site is visible', () => {
    const dirs = ['services', 'controllers', 'models'];
    const found = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js') && fs.readFileSync(p, 'utf8').includes('$inc:')) {
          found.push(path.relative(REPO_ROOT, p).split(path.sep).join('/'));
        }
      }
    };
    for (const d of dirs) walk(path.join(REPO_ROOT, d));

    // eslint-disable-next-line no-console
    console.log(`[#1573] ${found.length} file(s) use $inc:\n  ${found.sort().join('\n  ')}`);
    expect(found.length).toBeGreaterThanOrEqual(EXPECTED.length);
  });
});
