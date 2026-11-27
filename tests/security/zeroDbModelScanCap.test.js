'use strict';

/**
 * Issue #1222 — `findOne`/`findById`'s client-side fallback inspected only an
 * arbitrary first 200 rows.
 *
 *     const allResults = await this.find({}, { ...options, limit: 200 });
 *     return allResults.find(item => ...) || null;
 *
 * The fallback exists for a real reason: ZeroDB cannot filter inside
 * `row_data`, so when the server-side filter returns nothing the model re-reads
 * and matches in JS. But it read ONE page. On any table past ~200 rows, a
 * record that genuinely exists but happens to fall outside that page was
 * reported as `null` — indistinguishable from a real absence, with only a
 * warning log and no signal to the caller that the search was incomplete.
 *
 * WHY A FALSE NEGATIVE ON A LOOKUP IS WORSE THAN IT SOUNDS
 *
 * Upstream code reads `null` as "does not exist", and then acts on it:
 *
 *   - a uniqueness pre-check concludes the row is free and CREATES A DUPLICATE
 *     (this is how the issue was found — via the email-enumeration test);
 *   - an ownership pre-fetch concludes the record is absent and 404s a user out
 *     of their own data;
 *   - a by-ID read 404s a row that is sitting in the table.
 *
 * So this is a correctness bug with security consequences, not a performance
 * nit.
 *
 * WHY PAGINATE RATHER THAN RAISE THE CAP
 *
 * Any fixed cap is the same bug with a larger number — it fails silently the
 * day the table outgrows it, and nothing in the code says which day that was.
 * The scan now pages until it finds a match or the table is exhausted.
 *
 * A bound still exists (50 pages = 10,000 rows) so a pathological table cannot
 * spin forever. But reaching it logs at ERROR and is reported as INCONCLUSIVE,
 * because returning a quiet `null` at the bound would reintroduce exactly the
 * failure this issue describes. The last describe block pins that distinction.
 *
 * SCOPE: this is the BASE MODEL, so the fix covers every model that inherits
 * it. #1419 is the sibling site — `getCompanyByCompanyId` calls
 * `zerodbService.queryTable` directly from a controller and so bypasses this
 * path entirely; it is being fixed separately.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const { ZeroDBModel } = require('../../models/base/ZeroDBModel');

/** A table of `n` rows, served in pages, like the real adapter does. */
const makeModel = (rows) => {
  const model = new ZeroDBModel('test_table', {});
  model._ensureInitialized = jest.fn(async () => {});

  model.find = jest.fn(async (query = {}, options = {}) => {
    const { limit = 100, skip = 0 } = options;

    // A filtered query returns nothing — this is the ZeroDB behaviour the
    // fallback exists to work around (it cannot filter inside row_data).
    if (Object.keys(query).length > 0) return [];

    return rows.slice(skip, skip + limit);
  });

  return model;
};

const row = (i) => ({ _id: `id-${i}`, row_id: `row-${i}`, email: `user${i}@test.example`, n: i });

// ---------------------------------------------------------------------------
// The reported bug
// ---------------------------------------------------------------------------

describe('#1222 findOne finds a row beyond the first page', () => {
  test('a row at index 500 is found, not reported absent', async () => {
    // The exact shape of the bug: row 500 exists, the old code read 0-199.
    const model = makeModel(Array.from({ length: 1000 }, (_, i) => row(i)));

    const found = await model.findOne({ email: 'user500@test.example' });

    expect(found).not.toBeNull();
    expect(found._id).toBe('id-500');
  });

  test('the very last row of a large table is found', async () => {
    const model = makeModel(Array.from({ length: 999 }, (_, i) => row(i)));

    const found = await model.findOne({ email: 'user998@test.example' });

    expect(found._id).toBe('id-998');
  });

  test('a row inside the first page is still found, in ONE page', async () => {
    // The fast path must not regress into scanning the whole table.
    const model = makeModel(Array.from({ length: 1000 }, (_, i) => row(i)));

    const found = await model.findOne({ email: 'user5@test.example' });

    expect(found._id).toBe('id-5');
    // 1 filtered attempt + 1 unfiltered page. Not 5 pages.
    expect(model.find).toHaveBeenCalledTimes(2);
  });

  test('a genuinely absent row still returns null', async () => {
    // The fix must not turn "not found" into something else.
    const model = makeModel(Array.from({ length: 500 }, (_, i) => row(i)));

    expect(await model.findOne({ email: 'nobody@test.example' })).toBeNull();
  });

  test('scanning stops at a short page rather than running to the bound', async () => {
    /**
     * 250 rows = one full page + one short page, so the scan must stop there
     * and must NOT keep requesting toward MAX_SCAN_PAGES.
     *
     * #1752 relaxed this from an exact count of 3 to a bound. The scan now
     * fetches pages in a RAMPED concurrent window (1, then 2, 4, 8, …) because
     * 50 sequential round-trips measured 57 seconds in production. The first
     * page is still fetched alone, so a hit or a short page on page 1 still
     * costs exactly one request — but when page 1 is full, the next round
     * issues two pages together and one of them can land past the end.
     *
     * That speculative page is the irreducible cost of parallelism: deciding
     * whether page 3 is needed requires having already read page 2. The
     * property worth protecting is that the scan TERMINATES at the short page
     * rather than continuing — a bounded constant, not zero overshoot. Pinning
     * the exact count instead would forbid any concurrency at all, which is
     * the bug this issue is about.
     */
    const model = makeModel(Array.from({ length: 250 }, (_, i) => row(i)));

    await model.findOne({ email: 'nobody@test.example' });

    // 1 filtered probe + the pages covering the table + at most one
    // speculative page. Decisively below the 50-page bound either way.
    expect(model.find.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(model.find.mock.calls.length).toBeLessThanOrEqual(4);
  });

  test('an empty table is handled without a second request', async () => {
    const model = makeModel([]);

    expect(await model.findOne({ email: 'nobody@test.example' })).toBeNull();
    expect(model.find).toHaveBeenCalledTimes(2); // filtered + one empty page
  });
});

describe('#1222 findById finds a row beyond the first page', () => {
  test('an id at index 700 is found', async () => {
    const model = makeModel(Array.from({ length: 1000 }, (_, i) => row(i)));

    const found = await model.findById('id-700');

    expect(found).not.toBeNull();
    expect(found._id).toBe('id-700');
  });

  test('an absent id still returns null', async () => {
    const model = makeModel(Array.from({ length: 300 }, (_, i) => row(i)));

    expect(await model.findById('id-99999')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The caller's own limit must not bound the SCAN
// ---------------------------------------------------------------------------

describe('#1222 the caller\'s limit does not truncate the search', () => {
  test('findOne({...}, { limit: 1 }) still scans past row 200', async () => {
    /**
     * Subtle and worth pinning. `findOne` passes the caller's `options`
     * straight into the fallback, and `findById` calls `findOne` with its own.
     * A `limit: 1` in there means "I want one result", NOT "only look at one
     * row" — spreading it into the scan would have capped the search at a
     * single row and made the bug far worse than 200.
     */
    const model = makeModel(Array.from({ length: 1000 }, (_, i) => row(i)));

    const found = await model.findOne({ email: 'user600@test.example' }, { limit: 1 });

    expect(found._id).toBe('id-600');
  });

  test('a caller skip does not shift the scan window', async () => {
    const model = makeModel(Array.from({ length: 1000 }, (_, i) => row(i)));

    const found = await model.findOne({ email: 'user3@test.example' }, { skip: 900 });

    // Without stripping skip, the scan would start at row 900 and miss row 3.
    expect(found._id).toBe('id-3');
  });

  test('other options are still forwarded', async () => {
    const model = makeModel(Array.from({ length: 400 }, (_, i) => row(i)));

    await model.findOne({ email: 'user300@test.example' }, { sort: { n: -1 } });

    const scanCalls = model.find.mock.calls.filter(([q]) => Object.keys(q).length === 0);
    expect(scanCalls[0][1]).toMatchObject({ sort: { n: -1 } });
  });
});

// ---------------------------------------------------------------------------
// The bound is loud, not silent — the whole point of the fix
// ---------------------------------------------------------------------------

describe('#1222 hitting the scan bound is reported, not swallowed', () => {
  const logger = require('../../utils/logger');

  test('a table larger than the bound logs an ERROR naming the issue', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(logger, 'warn').mockImplementation(() => {});

    // 50 pages x 200 = 10,000 is the bound; this table has more, and the
    // wanted row sits past it.
    const rows = Array.from({ length: 10_400 }, (_, i) => row(i));
    const model = makeModel(rows);

    const found = await model.findOne({ email: 'user10300@test.example' });

    // Still null — the scan genuinely could not confirm it...
    expect(found).toBeNull();
    // ...but it said so, loudly, instead of looking like a clean absence.
    expect(errorSpy).toHaveBeenCalled();
    const msg = errorSpy.mock.calls[0][0];
    expect(msg).toContain('#1222');
    expect(msg).toMatch(/INCONCLUSIVE/);
    expect(msg).toContain('test_table');

    jest.restoreAllMocks();
  });

  test('a table just inside the bound does NOT log an error', async () => {
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(logger, 'warn').mockImplementation(() => {});

    // Exactly at the bound, and the row IS found — no error expected.
    const model = makeModel(Array.from({ length: 10_000 }, (_, i) => row(i)));

    const found = await model.findOne({ email: 'user9999@test.example' });

    expect(found._id).toBe('id-9999');
    expect(errorSpy).not.toHaveBeenCalled();

    jest.restoreAllMocks();
  });
});
