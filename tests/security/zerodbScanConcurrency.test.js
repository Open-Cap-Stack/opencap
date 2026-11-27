'use strict';

/**
 * Issue #1752 part (1) — the fallback scan's latency.
 *
 * ## The cost is round-trips, not rows
 *
 * `_scanPagesFor` awaited each page inside a `for` loop, so a scan that runs
 * to #1222's bound issued **50 strictly sequential HTTP round-trips**. Measured
 * live: one `POST /api/v1/kyc/self-certify` took **56,857 ms** and returned
 * 201. It only returned at all because I did not time out — the original
 * reporter's curl gave up at ~30s, which the edge recorded as a 499 and which
 * was then misread as #1609's "residual 500" for hours.
 *
 * 50 round-trips at roughly a second each IS the 57 seconds. The row count is a
 * red herring: the work per row is a JS predicate on an already-fetched object.
 *
 * And the full cost is paid every time the row is ABSENT, which for a
 * self-registered investor is always — they have no stakeholder row by
 * construction, so the scan can never exit early.
 *
 * ## Why this fix is safe, and why the tempting one is not
 *
 * Fetching the pages concurrently is SEMANTICS-PRESERVING: nothing in the loop
 * body depends on the previous page. The predicate is applied per row, and the
 * early exit is an optimisation, not a correctness condition.
 *
 * What is NOT done here is putting the caller's filter back on the wire, which
 * was my first instinct. The remote substring-matches JSON string fields
 * (#979), `_applyReadExactMatch` drops the extras client-side and THEN
 * truncates to the requested limit — so with `skip`-based pagination the page
 * boundaries stop lining up and a row can be skipped entirely. That is a false
 * negative, which is the exact bug #1222 exists to prevent, reintroduced by an
 * optimisation. `_readOverFetchLimit` widens to compensate but is bounded by
 * `READ_OVER_FETCH_CEILING`, so it cannot be leaned on across 50 pages.
 *
 * Raising `MAX_SCAN_PAGES` is also rejected — the docblock at
 * ZeroDBModel.js:92 already says any fixed cap is the same bug with a larger
 * number, and it would make the latency strictly worse.
 *
 * ## What these tests assert
 *
 * Concurrency is asserted by OBSERVED OVERLAP of in-flight requests, not by
 * wall-clock time. A timing assertion on a loaded CI box is how a test becomes
 * flaky, and a flaky test here is worse than none: a green run would stop
 * meaning anything on exactly the property being protected.
 *
 * Every result-shape case is asserted too, because the risk of this change is
 * not that it fails to speed things up — it is that it returns a DIFFERENT row,
 * or misses one.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  queryTable: jest.fn(),
  isInitialized: true,
}));

const zerodbService = require('../../services/zerodbService');
// Named exports, not the module itself — `createModel` is how all ~122 models
// are built, so it is the shape this scan actually runs under.
const { createModel } = require('../../models/base/ZeroDBModel');

const PAGE = 200;
const MAX_PAGES = 50;

/** A row carrying a business key the remote filter cannot match on. */
const row = (i) => ({ row_id: `r${i}`, investorId: `INV-${i}`, _type: 'investor' });

/**
 * Back the mocked transport with a table of `total` rows, honouring skip/limit.
 * `onCall` observes concurrency.
 */
const backWithTable = (total, { latencyMs = 0, onCall } = {}) => {
  zerodbService.queryTable.mockImplementation(async (table, opts) => {
    const filter = opts?.filter || {};
    const skip = opts?.skip || 0;
    const limit = opts?.limit || 100;

    // THE FIDELITY DETAIL THAT MAKES THIS HARNESS MEAN ANYTHING.
    //
    // `findOne` tries a server-side filter FIRST and only falls back to
    // `_scanPagesFor` when that returns nothing. ZeroDB cannot filter inside
    // `row_data` (ZeroDBModel._scanPagesFor's own docblock), and every key
    // here — investorId, _type — lives there. So production's remote returns
    // NOTHING for these filters, which is precisely why the scan exists.
    //
    // A mock that honours the filter would satisfy `findOne` on the first
    // probe, the fallback would never run, and all of these tests would pass
    // against the bug while measuring nothing. Returning empty for any
    // non-empty filter reproduces the real behaviour.
    if (Object.keys(filter).length > 0) return [];

    if (onCall) onCall('start');
    if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
    if (onCall) onCall('end');
    const slice = [];
    for (let i = skip; i < Math.min(skip + limit, total); i += 1) slice.push(row(i));
    return slice;
  });
};

const makeModel = (name = 'stakeholders') => {
  const m = createModel(name, {});
  // The scan is what is under test; skip the init round-trip.
  m._ensureInitialized = async () => true;
  return m;
};

beforeEach(() => jest.clearAllMocks());

describe('#1752 the fallback scan must not serialise its page fetches', () => {
  it('overlaps page requests instead of awaiting them one at a time', async () => {
    // THE CORE ASSERTION. Pre-fix maxInFlight is 1 for the whole scan, because
    // every page is awaited before the next is issued.
    let inFlight = 0;
    let maxInFlight = 0;
    backWithTable(PAGE * MAX_PAGES, {
      latencyMs: 5,
      onCall: (phase) => {
        if (phase === 'start') {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
        } else {
          inFlight -= 1;
        }
      },
    });

    const model = makeModel();
    // A key no row carries, so the scan cannot exit early and runs the bound.
    await model.findOne({ investorId: 'INV-NOT-PRESENT' });

    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('still issues no more than the bounded number of page requests', async () => {
    // Concurrency must not become unbounded fan-out: #1222's bound on total
    // work is the thing that stops a pathological table spinning forever, and
    // a parallel scan that ignores it would hammer the remote instead.
    backWithTable(PAGE * MAX_PAGES);

    const model = makeModel();
    await model.findOne({ investorId: 'INV-NOT-PRESENT' });

    // MAX_PAGES scan pages, plus `findOne`'s one server-filter probe that
    // precedes them and is what triggers the fallback in the first place.
    const scanCalls = zerodbService.queryTable.mock.calls.filter(
      ([, opts]) => Object.keys(opts?.filter || {}).length === 0
    );
    expect(scanCalls.length).toBeLessThanOrEqual(MAX_PAGES);
    expect(zerodbService.queryTable.mock.calls.length).toBeLessThanOrEqual(MAX_PAGES + 1);
  });

  it('does not fan out beyond a bounded concurrency window', async () => {
    // 50 simultaneous requests to one upstream is its own outage. The fix
    // batches rather than firing everything at once.
    let inFlight = 0;
    let maxInFlight = 0;
    backWithTable(PAGE * MAX_PAGES, {
      latencyMs: 5,
      onCall: (phase) => {
        if (phase === 'start') {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
        } else {
          inFlight -= 1;
        }
      },
    });

    const model = makeModel();
    await model.findOne({ investorId: 'INV-NOT-PRESENT' });

    expect(maxInFlight).toBeLessThanOrEqual(MAX_PAGES / 2);
  });
});

describe('#1752 the scan must return exactly the rows it did before', () => {
  it('finds a row on the FIRST page', async () => {
    backWithTable(PAGE * 3);
    const model = makeModel();

    const found = await model.findOne({ investorId: 'INV-7' });

    expect(found).toMatchObject({ investorId: 'INV-7', row_id: 'r7' });
  });

  it('finds a row deep in the table, past many pages', async () => {
    // The #1222 case: a row that genuinely exists but sits beyond the first
    // page must still be found.
    backWithTable(PAGE * 30);
    const model = makeModel();

    const found = await model.findOne({ investorId: 'INV-5123' });

    expect(found).toMatchObject({ investorId: 'INV-5123', row_id: 'r5123' });
  });

  it('finds a row on the very LAST page within the bound', async () => {
    // The boundary a batched scan is most likely to get wrong.
    const total = PAGE * MAX_PAGES;
    backWithTable(total);
    const model = makeModel();

    const found = await model.findOne({ investorId: `INV-${total - 1}` });

    expect(found).toMatchObject({ investorId: `INV-${total - 1}` });
  });

  it('returns null for a genuinely absent row in a SHORT table', async () => {
    // A short page means the table is exhausted — this must stay conclusive,
    // and must not log an inconclusive result.
    backWithTable(150);
    const model = makeModel();

    const found = await model.findOne({ investorId: 'INV-NOPE' });

    expect(found).toBeNull();
  });

  it('stops early once the table is exhausted, rather than running the bound', async () => {
    // Anti-regression against the obvious parallel implementation: firing all
    // 50 pages unconditionally would issue 49 pointless requests against a
    // 150-row table.
    backWithTable(150);
    const model = makeModel();

    await model.findOne({ investorId: 'INV-NOPE' });

    expect(zerodbService.queryTable.mock.calls.length).toBeLessThan(MAX_PAGES);
  });

  it('returns the FIRST matching row when several would match', async () => {
    // Determinism. A concurrent scan that resolved pages out of order could
    // otherwise return whichever landed first — a silent behaviour change.
    zerodbService.queryTable.mockImplementation(async (table, opts) => {
      // Same fidelity rule as backWithTable: the remote cannot match a
      // row_data key, so a filtered probe comes back empty and the scan runs.
      if (Object.keys(opts?.filter || {}).length > 0) return [];
      const skip = opts?.skip || 0;
      const limit = opts?.limit || 100;
      const out = [];
      for (let i = skip; i < Math.min(skip + limit, PAGE * 10); i += 1) {
        // Every row carries the same business key; only row_id distinguishes.
        out.push({ row_id: `r${i}`, investorId: 'INV-DUP', _type: 'investor' });
      }
      // Later pages resolve FASTER, so an order-insensitive implementation
      // would hand back a late row.
      await new Promise((r) => setTimeout(r, Math.max(0, 20 - (skip / PAGE) * 4)));
      return out;
    });

    const model = makeModel();
    const found = await model.findOne({ investorId: 'INV-DUP' });

    expect(found.row_id).toBe('r0');
  });
});

describe('#1752 the inconclusive signal (part 2) survives', () => {
  it('still reports inconclusive when the bound is reached with rows unread', async () => {
    // Part (2) shipped in #1768 and must not be undone by a performance
    // change: reaching the bound is NOT a confirmed absence.
    backWithTable(PAGE * (MAX_PAGES + 10));
    const model = makeModel();

    const found = await model.findOne({ investorId: 'INV-NOT-PRESENT' });

    expect(found).toBeNull();
    expect(model.lastScanWasInconclusive).toBe(true);
  });

  it('does NOT report inconclusive when the table was fully read', async () => {
    // The other half: a sticky or over-eager flag would mark healthy lookups
    // as untrustworthy, which fails closed on every normal read.
    backWithTable(150);
    const model = makeModel();

    await model.findOne({ investorId: 'INV-NOPE' });

    expect(model.lastScanWasInconclusive).toBe(false);
  });

  it('clears the flag between scans', async () => {
    backWithTable(PAGE * (MAX_PAGES + 10));
    const model = makeModel();
    await model.findOne({ investorId: 'INV-NOT-PRESENT' });
    expect(model.lastScanWasInconclusive).toBe(true);

    backWithTable(150);
    await model.findOne({ investorId: 'INV-NOPE' });

    expect(model.lastScanWasInconclusive).toBe(false);
  });
});
