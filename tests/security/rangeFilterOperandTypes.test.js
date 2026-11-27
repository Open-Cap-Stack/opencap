'use strict';

/**
 * Issue #1823 — two defects in how range filters (`$lt`/`$lte`/`$gt`/`$gte`)
 * are handled, found while deploy-verifying #1676.
 *
 * ## (A) the local comparator is NaN-false on a string/Date pair
 *
 * `adapter.create` seeds `createdAt` as an ISO STRING (#1676, deliberately).
 * Every date-range call site passes a DATE object. `zerodbService`'s local
 * comparator (`_localMatchesFilter`) compares them with bare relational
 * operators, which coerce with hint Number: a `Date` becomes epoch ms, an ISO
 * string becomes `NaN`, and every NaN comparison is false — IN BOTH
 * DIRECTIONS. So a row is unmatchable either way round, which is why nothing
 * surfaced it: equality filters are unaffected.
 *
 * SEVERITY, STATED HONESTLY: this is dev/test-only. `JSON.stringify` turns a
 * `Date` into the same ISO string, so on the REMOTE path (the only path
 * production takes — `useLocalFallback` is set only under
 * `NODE_ENV !== 'production'`, zerodbService.js:421-424) the two operand types
 * are byte-identical on the wire. The cost is false test confidence, not a
 * production outage. My own filing of #1823 claimed otherwise and is corrected
 * on the issue.
 *
 * The concrete cost already paid: #1676's whole date-filter suite passes
 * `cutoff.toISOString()` where `emailTrackingService.js:770-776` passes a
 * `Date`, so it proves the string path works and never exercises the shape the
 * real service uses.
 *
 * ## (B) deleteRows' #818 post-filter does not cover range filters AT ALL
 *
 * This is the serious half and it is independent of (A).
 *
 * `deleteRows` fetches candidate rows, then post-filters them with
 * `_rowMatchesFilterExactly`, described in its own comment as "ALWAYS
 * post-filter for exact match to prevent deleting unrelated rows". But that
 * predicate returns `true` for ANY object-valued filter (:1253-1255,
 * deliberately, because `{ $gte: ... }` cannot be decided by string equality
 * and rejecting such rows would make every range READ return nothing).
 *
 * Sound for a read. For a DELETE it means the safety of every range-filtered
 * delete rests entirely on the remote honouring the operator — and if the
 * operator is ignored or mis-parsed, `deleteRows` deletes every row it fetched
 * and reports success. That is #818's exact failure mode (a filter degrading
 * to "match everything" on a delete) in a branch #818's fix does not reach,
 * and `emailTrackingService.cleanupOldRecords` is a real caller of that shape.
 *
 * Whether the remote honours `$lt` is NOT measurable here — it needs the
 * credential #1409 is blocked on. So these tests do not assert anything about
 * the remote; they assert that `deleteRows` no longer DELETES ON A FILTER IT
 * CANNOT VERIFY. The failure direction must always be "deleted nothing and
 * said so", never "deleted more".
 */

const path = require('path');

// tests/setup.js mocks zerodbService repo-wide; this suite drives the REAL
// one. #1512 records four suites that produced false failures by getting this
// relative path wrong.
jest.unmock('../../services/zerodbService');

const REPO = path.join(__dirname, '../..');

const ISO_OLD = '2025-10-23T03:47:12.112Z';
const ISO_NEW = '2026-11-27T03:47:12.113Z';
const CUTOFF = new Date('2026-08-29T02:47:12.114Z');

const freshLocal = () => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  zerodb.useLocalFallback = true;
  zerodb.projectId = 'local-dev';
  zerodb._localStore = {};
  zerodb._ensureInitialized = async () => {};
  zerodb.initialize = async () => {};
  return zerodb;
};

describe('#1823 (A) a string/Date range filter must not be silently NaN-false', () => {
  it('the premise: relational operators coerce a Date to a NUMBER, so an ISO string is NaN', () => {
    // Not a test of our code — a test of the assumption the fix rests on, so
    // that if it is ever wrong the suite says so instead of the fix looking
    // unmotivated. This is why BOTH directions were false.
    expect(Number(CUTOFF)).toBe(CUTOFF.getTime());
    expect(Number(ISO_OLD)).toBeNaN();
    expect(ISO_OLD < CUTOFF).toBe(false);
    expect(ISO_OLD >= CUTOFF).toBe(false);
  });

  it('and the remote path is NOT affected, because JSON erases the difference', () => {
    // Pins the scope correction. If this ever stops holding, #1823 becomes a
    // production issue and this test is where that is noticed.
    expect(JSON.stringify({ $lt: CUTOFF })).toBe(JSON.stringify({ $lt: CUTOFF.toISOString() }));
  });

  it('$lt matches an older ISO-string row against a Date bound', async () => {
    const zerodb = freshLocal();
    await zerodb.insertRow('t', { k: 'old', createdAt: ISO_OLD });
    await zerodb.insertRow('t', { k: 'new', createdAt: ISO_NEW });

    // Pre-fix: 0 rows, because 'ISO' < Date is NaN-false.
    const res = await zerodb.queryTable('t', { filter: { createdAt: { $lt: CUTOFF } } });
    expect(res.data.map((r) => r.row_data.k)).toEqual(['old']);
  });

  it('$gte matches a newer ISO-string row against a Date bound', async () => {
    const zerodb = freshLocal();
    await zerodb.insertRow('t', { k: 'old', createdAt: ISO_OLD });
    await zerodb.insertRow('t', { k: 'new', createdAt: ISO_NEW });

    const res = await zerodb.queryTable('t', { filter: { createdAt: { $gte: CUTOFF } } });
    expect(res.data.map((r) => r.row_data.k)).toEqual(['new']);
  });

  it('the symmetric case too: a Date stored in a row against a string bound', async () => {
    // Either side may be the Date — a row written by `ZeroDBModel.create`
    // (which stores a Date) read by a caller passing a string. Both
    // directions, or the fix is half of one.
    const zerodb = freshLocal();
    await zerodb.insertRow('t', { k: 'old', createdAt: new Date(ISO_OLD) });

    const res = await zerodb.queryTable('t', {
      filter: { createdAt: { $lt: CUTOFF.toISOString() } }
    });
    expect(res.data).toHaveLength(1);
  });

  it('a bound that excludes everything still excludes everything', async () => {
    // The anti-vacuity pair: normalising operands must not widen the match.
    const zerodb = freshLocal();
    await zerodb.insertRow('t', { k: 'new', createdAt: ISO_NEW });

    const res = await zerodb.queryTable('t', {
      filter: { createdAt: { $lt: new Date('2000-01-01T00:00:00.000Z') } }
    });
    expect(res.data).toHaveLength(0);
  });

  it('a row MISSING the field is still excluded from a range bound', async () => {
    // #1676's own anti-vacuity case, kept: "no timestamp" must never satisfy a
    // bound. If normalisation turned undefined into 0 or '', an undated row
    // would start matching `$lt` — and on a delete that is data loss.
    const zerodb = freshLocal();
    await zerodb.insertRow('t', { k: 'undated' });

    const lt = await zerodb.queryTable('t', { filter: { createdAt: { $lt: CUTOFF } } });
    const gte = await zerodb.queryTable('t', { filter: { createdAt: { $gte: CUTOFF } } });
    expect(lt.data).toHaveLength(0);
    expect(gte.data).toHaveLength(0);
  });

  it('a genuinely incomparable pair stays a NO-MATCH, not a match', async () => {
    // The direction that matters: an unparseable value must not become 0 and
    // start satisfying `$lt`. Failing closed on a delete filter is the whole
    // #818 lesson.
    const zerodb = freshLocal();
    await zerodb.insertRow('t', { k: 'junk', createdAt: 'not-a-date' });

    const lt = await zerodb.queryTable('t', { filter: { createdAt: { $lt: CUTOFF } } });
    expect(lt.data).toHaveLength(0);
  });

  it('non-date ranges are untouched — numbers still compare as numbers', async () => {
    // Normalisation must be date-specific. Coercing everything to strings would
    // break numeric ranges ('100' < '20' lexically), which is a different live
    // bug family in this repo (string-concatenated numeric fields).
    const zerodb = freshLocal();
    await zerodb.insertRow('t', { k: 'small', n: 20 });
    await zerodb.insertRow('t', { k: 'big', n: 100 });

    const res = await zerodb.queryTable('t', { filter: { n: { $gte: 50 } } });
    expect(res.data.map((r) => r.row_data.k)).toEqual(['big']);
  });
});

describe('#1823 (B) deleteRows must not delete on a range filter it cannot verify', () => {
  /**
   * A transport that answers a query with EVERY row regardless of filter —
   * modelling a remote that ignores or mis-parses the operator. That is the
   * unmeasurable case (#1409), so the test fixes the remote's behaviour at the
   * worst plausible value and asserts WE do not amplify it into a mass delete.
   */
  const ignoringRemote = () => {
    jest.resetModules();
    // eslint-disable-next-line global-require
    const zerodb = require(path.join(REPO, 'services/zerodbService'));
    zerodb.useLocalFallback = false;
    zerodb.projectId = 'p';
    zerodb._ensureInitialized = async () => {};
    zerodb.initialize = async () => {};

    const rows = [
      { row_id: 'r-old', row_data: { k: 'old', createdAt: ISO_OLD } },
      { row_id: 'r-new', row_data: { k: 'new', createdAt: ISO_NEW } }
    ];
    const deleted = [];
    zerodb.client = {
      async post(url) {
        if (url.endsWith('/query')) {
          // The operator is IGNORED: every row comes back.
          return { data: { data: rows.map((r) => ({ ...r })), total: rows.length } };
        }
        return { data: {} };
      },
      async delete(url) {
        deleted.push(url.split('/rows/')[1]);
        return { data: {} };
      }
    };
    return { zerodb, deleted, rows };
  };

  it('THE SYMPTOM: a remote that ignores $lt must not cause a mass delete', async () => {
    const { zerodb, deleted } = ignoringRemote();

    // Pre-fix: the post-filter returns true for every object-valued filter, so
    // BOTH rows are deleted and `{ deleted_count: 2 }` is reported as success.
    // `emailTrackingService.cleanupOldRecords` is a real caller of this shape.
    let result;
    let threw = null;
    try {
      result = await zerodb.deleteRows('t', { filter: { createdAt: { $lt: CUTOFF } } });
    } catch (e) {
      threw = e;
    }

    // Either outcome is acceptable — refuse loudly, or verify locally and
    // delete only the genuinely-old row. What is NOT acceptable is deleting the
    // row that is inside the retention window.
    expect(deleted).not.toContain('r-new');
    if (threw) {
      expect(String(threw.message)).toMatch(/\$lt|range|verif/i);
    } else {
      expect(deleted).toEqual(['r-old']);
      expect(result.deleted_count).toBe(1);
    }
  });

  it('an equality-filtered delete is unchanged — the #818 guard still works', async () => {
    // The regression that would matter most: this must not become a blanket
    // refusal of every delete. Equality filters are exactly what
    // `_rowMatchesFilterExactly` was built to verify and must keep working.
    const { zerodb, deleted } = ignoringRemote();

    const result = await zerodb.deleteRows('t', { filter: { k: 'old' } });

    expect(deleted).toEqual(['r-old']);
    expect(result.deleted_count).toBe(1);
  });

  it('an unconstrained delete is still refused outright (#818)', async () => {
    const { zerodb, deleted } = ignoringRemote();

    await expect(zerodb.deleteRows('t', { filter: { k: undefined } }))
      .rejects.toThrow(/no non-null|every row/i);
    expect(deleted).toEqual([]);
  });

  it('a range-filtered READ is NOT narrowed — availability must not regress', async () => {
    // The pair to the delete fix. `_rowMatchesFilterExactly` skips object
    // filters precisely so range READS keep working against a remote that did
    // honour the operator; narrowing reads to protect deletes would be the
    // #1007 availability regression. Reads stay permissive, deletes do not.
    const { zerodb } = ignoringRemote();

    const res = await zerodb.queryTable('t', { filter: { createdAt: { $lt: CUTOFF } } });
    expect(res.data.length).toBe(2);
  });
});

describe('#1823 the EmailTracking retention sweep, driven as the service drives it', () => {
  it('cleanupOldRecords sweeps only the row outside the retention window', async () => {
    // #1676's equivalent test passes `cutoff.toISOString()`; the service passes
    // a `Date`. Driving the real service method is the only way to exercise the
    // shape production uses — and the reason #1676 shipped green.
    jest.resetModules();
    const zerodb = freshLocal();

    // eslint-disable-next-line global-require
    const adapter = require(path.join(REPO, 'services/databaseAdapter'));
    adapter.initialized = true;

    const table = adapter._modelToTableName('EmailTracking');
    await adapter.create('EmailTracking', {
      trackingId: 'T-OLD',
      createdAt: new Date(Date.now() - 400 * 86400000).toISOString()
    });
    await adapter.create('EmailTracking', { trackingId: 'T-NEW' });

    // eslint-disable-next-line global-require
    const svc = require(path.join(REPO, 'services/emailTrackingService'));
    await svc.cleanupOldRecords(90);

    const left = (zerodb._localStore[table] || []).map((r) => (r.row_data || r).trackingId);
    // Pre-fix: ['T-OLD','T-NEW'] — deleted_count 0, the sweep a permanent no-op.
    expect(left).toEqual(['T-NEW']);
  });
});
