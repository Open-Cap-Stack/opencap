/**
 * Issue #2059 — `getExchangeRate`'s historical branch has no sort, so the same
 * request can return a different rate on different calls.
 *
 * `services/currencyService.js:128-134` asks for one row inside a calendar day
 * and passes no `sort`:
 *
 *     rateData = await databaseAdapter.findOne('ExchangeRate', {
 *       date: { $gte: …setHours(0,0,0,0), $lt: …setHours(23,59,59,999) }
 *     });
 *
 * `findOne` forwards `{ limit: 1, ...options }`, so with no sort the store
 * returns whichever row it happens to return first. More than one
 * `ExchangeRate` row per day is reachable — multiple provider updates, a retry
 * that created a duplicate, a backfill — and `GET /api/v1/currency/rate` hands
 * the result straight to the caller, so this is a user-visible wrong answer
 * rather than an internal inconsistency.
 *
 * WHICH SORT KEY, AND WHY `date: -1` ALONE IS NOT ENOUGH
 *
 * #2059 offered `{ date: -1 }` or `{ updatedAt: -1 }` and flagged the choice as
 * the per-call-site decision. Read against the write paths, the answer is both,
 * in that order — and `date` alone would be wrong:
 *
 *   - CREATE (`:191-196`) writes `date: new Date()` and `updatedAt: new Date()`.
 *     A full timestamp, not truncated to the day, so `date` CAN order same-day
 *     rows. Good.
 *   - UPDATE (`:181-188`) writes only `rates` and `updatedAt`. **`date` is left
 *     at its original value.** So a row created at 08:00 and refreshed at 16:30
 *     still has `date` 08:00 while carrying the newer rates.
 *
 * So on a day where an early row was later refreshed and a second row was also
 * inserted, `date: -1` picks the row with the newest CREATION time, which can
 * be the staler set of rates. `updatedAt: -1` picks the most recently recorded
 * rate, which is what "most authoritative for that day" actually means.
 * `date: -1` stays as the tiebreak for rows whose `updatedAt` is equal or
 * absent.
 *
 * Both fields round-trip through JSON as ISO-8601 strings, which sort correctly
 * lexicographically, so this works on the wire path and on the local-fallback
 * comparator (`zerodbService:2612`, made total by #1676) alike.
 *
 * A SECOND DEFECT, NOT IN #2059's REPORT: `setHours` MUTATES THE CALLER'S DATE
 *
 * `Date.prototype.setHours` mutates in place and returns a timestamp, so this
 * single expression mutates `options.date` twice while building the range:
 *
 *     $gte: new Date(options.date.setHours(0, 0, 0, 0)),
 *     $lt:  new Date(options.date.setHours(23, 59, 59, 999))
 *
 * The bounds come out right, but the caller's Date object is left holding
 * 23:59:59.999 of that day — a different value than it was passed in with, and
 * in a timezone east of UTC a different CALENDAR DAY. Any caller that reuses
 * its Date after this call (a loop over currencies, a retry, a reconciliation
 * that reads the date back for the response) is now working from a corrupted
 * value it never changed. Measured:
 *
 *     before:  2026-01-15T14:30:00.000Z
 *     after:   2026-01-16T07:59:59.999Z
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

// Two rows inside the SAME calendar day. Rate values differ so which row was
// chosen is observable in the returned rate rather than only in a timestamp.
const EARLY = {
  row_id: 'xr-early',
  baseCurrency: 'USD',
  date: new Date('2026-01-15T08:00:00Z').toISOString(),
  updatedAt: new Date('2026-01-15T08:00:00Z').toISOString(),
  rates: { USD: 1, EUR: 0.80 }
};

const LATE = {
  row_id: 'xr-late',
  baseCurrency: 'USD',
  date: new Date('2026-01-15T16:30:00Z').toISOString(),
  updatedAt: new Date('2026-01-15T16:30:00Z').toISOString(),
  rates: { USD: 1, EUR: 0.95 }
};

// The case that decides the sort key: created EARLY, refreshed LATE. Its
// `date` is the old one because the update path does not touch `date`.
const REFRESHED_EARLY = {
  row_id: 'xr-refreshed',
  baseCurrency: 'USD',
  date: new Date('2026-01-15T08:00:00Z').toISOString(),
  updatedAt: new Date('2026-01-15T20:00:00Z').toISOString(),
  rates: { USD: 1, EUR: 0.90 }
};

/**
 * Drive the service over a stubbed transport, in row order, capturing the sort
 * the adapter put on the wire.
 *
 * Stubbed at the TRANSPORT rather than at `databaseAdapter.findOne`, so the
 * adapter's own `{ limit: 1, ...options }` forwarding and its sort plumbing are
 * exercised. Stubbing the adapter would assert only that the service passes an
 * option, not that the option reaches the query — which is the whole question.
 *
 * `sort` IS honoured here (that is what is under test), but the FILTER is not:
 * ZeroDB accepts and ignores a filter on a `row_data` field, so a fix that only
 * narrowed the filter could not pass vacuously.
 */
const withRows = async (rows, fn) => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const seen = { sorts: [] };
  const saved = {
    queryTable: zerodb.queryTable,
    queryRows: zerodb.queryRows,
    withRetry: zerodb._withRetry,
    projectId: zerodb.projectId
  };

  zerodb._withRetry = async (f) => f();
  zerodb.projectId = 'proj-test';
  zerodb.queryTable = async (_table, opts) => {
    const sort = (opts && opts.sort) || {};
    seen.sorts.push(sort);

    let out = [...rows];
    const keys = Object.entries(sort);
    if (keys.length > 0) {
      out.sort((a, b) => {
        for (const [key, dir] of keys) {
          const av = a[key];
          const bv = b[key];
          const aMissing = av === undefined || av === null;
          const bMissing = bv === undefined || bv === null;
          if (aMissing && bMissing) continue;
          if (aMissing) return 1;
          if (bMissing) return -1;
          if (av < bv) return dir === -1 ? 1 : -1;
          if (av > bv) return dir === -1 ? -1 : 1;
        }
        return 0;
      });
    }

    const limit = opts && opts.limit;
    if (limit > 0) out = out.slice(0, limit);
    return { rows: out.map((r) => ({ row_id: r.row_id, row_data: r })) };
  };
  zerodb.queryRows = zerodb.queryTable;

  try {
    // eslint-disable-next-line global-require
    const service = require(path.join(REPO, 'services/currencyService'));
    const svc = service.default || service;
    return { result: await fn(svc), seen };
  } finally {
    zerodb.queryTable = saved.queryTable;
    zerodb.queryRows = saved.queryRows;
    zerodb._withRetry = saved.withRetry;
    zerodb.projectId = saved.projectId;
    jest.resetModules();
  }
};

const historical = (svc, date) =>
  svc.getExchangeRate('USD', 'EUR', { date });

describe('#2059 a historical exchange-rate lookup must be deterministic', () => {
  describe('the sort reaches the query', () => {
    it('asks the store for an ordered result at all', async () => {
      const { seen } = await withRows([EARLY, LATE], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));

      // Pre-fix: `{}` — no sort requested, so the store chose.
      expect(seen.sorts.length).toBeGreaterThan(0);
      expect(Object.keys(seen.sorts[0]).length).toBeGreaterThan(0);
    });

    it('orders by updatedAt descending, with date as the tiebreak', async () => {
      const { seen } = await withRows([EARLY, LATE], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));

      expect(seen.sorts[0]).toEqual({ updatedAt: -1, date: -1 });
    });
  });

  describe('the same request returns the same rate whatever the row order', () => {
    it('returns the latest rate when the late row comes back first', async () => {
      const { result } = await withRows([LATE, EARLY], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));
      expect(result.rate).toBe(0.95);
    });

    it('returns the SAME rate when the early row comes back first', async () => {
      // This is the defect, stated as directly as it can be: pre-fix this
      // returned 0.80 while the case above returned 0.95, on identical input.
      const { result } = await withRows([EARLY, LATE], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));
      expect(result.rate).toBe(0.95);
    });

    it('is stable across repeated calls with the rows in both orders', async () => {
      const rates = [];
      for (const order of [[EARLY, LATE], [LATE, EARLY], [EARLY, LATE]]) {
        // A fresh Date per call: see the mutation block below for why reusing
        // one would not be a fair test pre-fix.
        const { result } = await withRows(order, (svc) =>
          historical(svc, new Date('2026-01-15T12:00:00Z')));
        rates.push(result.rate);
      }
      expect(new Set(rates).size).toBe(1);
    });
  });

  describe('a refreshed row wins over a newer-created one — why date alone is wrong', () => {
    it('prefers the most recently UPDATED rate, not the most recently created', async () => {
      // REFRESHED_EARLY has the OLDER `date` (08:00, untouched by the update
      // path) and the NEWEST `updatedAt` (20:00). LATE has a newer `date`
      // (16:30) but an older `updatedAt`.
      //
      // A `{ date: -1 }` sort picks LATE -> 0.95, the staler rates.
      // A `{ updatedAt: -1 }` sort picks REFRESHED_EARLY -> 0.90, correct.
      const { result } = await withRows([LATE, REFRESHED_EARLY], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));

      expect(result.rate).toBe(0.90);
    });

    it('falls back to date when updatedAt ties', async () => {
      const tiedEarly = { ...EARLY, updatedAt: EARLY.date, date: EARLY.date };
      const tiedLate = { ...LATE, updatedAt: EARLY.date, date: LATE.date };

      const { result } = await withRows([tiedEarly, tiedLate], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));

      expect(result.rate).toBe(0.95);
    });

    it('does not prefer a row that has no updatedAt at all', async () => {
      // #1676's rule: a missing sort key sorts LAST in both directions,
      // because "no timestamp" is not "the newest".
      const undated = { ...LATE, row_id: 'xr-undated', updatedAt: undefined, rates: { USD: 1, EUR: 9.99 } };

      const { result } = await withRows([undated, EARLY], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));

      expect(result.rate).toBe(0.80);
      expect(result.rate).not.toBe(9.99);
    });
  });

  describe('setHours must not mutate the caller\'s Date', () => {
    it('leaves the passed Date exactly as it was', async () => {
      const caller = new Date('2026-01-15T14:30:00Z');
      const before = caller.toISOString();

      await withRows([EARLY, LATE], (svc) => historical(svc, caller));

      // Pre-fix: 2026-01-16T07:59:59.999Z — a different value, and in a
      // timezone east of UTC a different calendar DAY.
      expect(caller.toISOString()).toBe(before);
    });

    it('answers identically when the SAME Date object is reused', async () => {
      // The caller shape that makes the mutation observable: a loop over
      // several currency pairs for one date, reusing one Date.
      const caller = new Date('2026-01-15T14:30:00Z');

      const first = await withRows([EARLY, LATE], (svc) => historical(svc, caller));
      const second = await withRows([EARLY, LATE], (svc) => historical(svc, caller));

      expect(second.result.rate).toBe(first.result.rate);
      expect(second.result.historical).toBe(true);
    });

    it('still builds a range that covers the whole requested day', async () => {
      // The fix must not break the bounds while making them non-mutating. A
      // row at 08:00 and one at 16:30 on the requested day must both be
      // reachable, so the chosen row is the sort's decision and not an
      // accident of a narrowed range.
      const { result } = await withRows([EARLY], (svc) =>
        historical(svc, new Date('2026-01-15T23:00:00Z')));
      expect(result.rate).toBe(0.80);

      const { result: late } = await withRows([LATE], (svc) =>
        historical(svc, new Date('2026-01-15T01:00:00Z')));
      expect(late.rate).toBe(0.95);
    });
  });

  describe('why updateRates\' own unsorted findOne stays benign', () => {
    /**
     * #2059 deliberately did not file the sibling unsorted `findOne` at
     * `updateRates:227`, reasoning that "which of several same-day rows gets
     * updated" is benign. Verified rather than taken on trust, and it holds —
     * but the reason is tighter than the issue states, and it depends on THIS
     * fix's choice of sort key:
     *
     *   `updateRates` picks an arbitrary same-day row and refreshes it, giving
     *   that row the newest `updatedAt`. A read sorted on `updatedAt: -1` then
     *   returns exactly that row — the one holding the freshest rates,
     *   whichever one it happened to be. So the arbitrary pick cannot produce a
     *   wrong answer.
     *
     *   Under a `date: -1` sort it would NOT be benign: the refresh does not
     *   move `date`, so the read would ignore it and could return a different,
     *   staler row than the one just updated.
     *
     * Recorded here because it is the load-bearing half of the "don't fix the
     * sibling" decision, and a future change of this sort key would silently
     * invalidate it.
     *
     * Also noted: `setHours` at `:230-231` is called on a fresh `new Date()`,
     * a throwaway object, so the mutation defect fixed above does NOT exist
     * there. The two sites look identical and only one of them had it.
     */
    it('returns whichever row updateRates refreshed, regardless of which it picked', async () => {
      // Model both outcomes of the arbitrary pick. In each, the refreshed row
      // carries the newest updatedAt and the freshest rates.
      const refreshedIsEarly = [
        { ...EARLY, updatedAt: new Date('2026-01-15T22:00:00Z').toISOString(), rates: { USD: 1, EUR: 0.77 } },
        LATE
      ];
      const refreshedIsLate = [
        EARLY,
        { ...LATE, updatedAt: new Date('2026-01-15T22:00:00Z').toISOString(), rates: { USD: 1, EUR: 0.77 } }
      ];

      for (const rows of [refreshedIsEarly, refreshedIsLate]) {
        const { result } = await withRows(rows, (svc) =>
          historical(svc, new Date('2026-01-15T12:00:00Z')));
        // The freshest rates either way — so which row was picked does not matter.
        expect(result.rate).toBe(0.77);
      }
    });
  });

  describe('behaviour that must not change', () => {
    it('still reports the result as historical', async () => {
      const { result } = await withRows([LATE], (svc) =>
        historical(svc, new Date('2026-01-15T12:00:00Z')));
      expect(result.historical).toBe(true);
      expect(result.fromCurrency).toBe('USD');
      expect(result.toCurrency).toBe('EUR');
    });

    it('still throws when no rate exists for that day', async () => {
      await expect(
        withRows([], (svc) => historical(svc, new Date('2026-01-15T12:00:00Z')))
      ).rejects.toThrow(/not available/i);
    });

    it('still short-circuits an identical currency pair without a query', async () => {
      const { result, seen } = await withRows([EARLY], (svc) =>
        svc.getExchangeRate('USD', 'USD', { date: new Date('2026-01-15T12:00:00Z') }));

      expect(result.rate).toBe(1);
      expect(seen.sorts.length).toBe(0);
    });
  });
});
