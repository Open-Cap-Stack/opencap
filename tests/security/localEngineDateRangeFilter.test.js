'use strict';

/**
 * Issue #1823 — a range comparison between an ISO-string date and a `Date`
 * object matched NOTHING, in either direction.
 *
 * Relational operators coerce with hint Number: a `Date` becomes epoch ms, an
 * ISO *string* becomes `NaN`, and every NaN comparison is false. So the pair
 * was not mis-ordered, it was INCOMPARABLE — `<`, `<=`, `>` and `>=` were all
 * false simultaneously. `===` does not coerce this way, so equality filters
 * were unaffected, which is why nothing surfaced it.
 *
 * #1676's OWN LESSON, ONE LEVEL UP. #1676 found `undefined < date` false in
 * both directions and fixed it by seeding `createdAt` as an ISO string. But
 * `string < date` is false too, for the same reason — the row went from
 * invisible-because-absent to invisible-because-mistyped, with a byte-identical
 * symptom (`deleted_count: 0`, forever).
 *
 * THE PRIMARY CONSTRAINT, not a caveat. These filters feed `delete` — the
 * email-tracking retention sweep is the reported victim. Turning "matches
 * nothing" into "matches everything" would be strictly worse than the bug, and
 * is how #818 destroyed a ShareClass table. So the incomparable cases are
 * asserted FIRST below, before any of the fixed ones.
 */

process.env.SKIP_DB_SETUP = 'true';

/**
 * The REAL zerodbService, not tests/setup.js's global mock — which has no
 * `_localMatchesFilter`, so every case here would die on
 * "not a function" rather than testing the comparator.
 *
 * A RELATIVE specifier deliberately: #1512 records that the
 * globalMockUnmockGuard cannot match an absolute path, and four test files
 * have already produced false failures that way.
 */
jest.unmock('../../services/zerodbService');

const CUTOFF_ISO = '2026-08-29T02:47:12.114Z';
const CUTOFF_DATE = new Date(CUTOFF_ISO);

const BEFORE_ISO = '2025-10-23T03:47:12.112Z';
const AFTER_ISO = '2026-11-27T03:47:12.113Z';

let svc;

const rows = () => ([
  { row_id: 'OLD', row_data: { id: 'OLD', createdAt: BEFORE_ISO } },
  { row_id: 'NEW', row_data: { id: 'NEW', createdAt: AFTER_ISO } },
  { row_id: 'EPOCH_OLD', row_data: { id: 'EPOCH_OLD', createdAt: Date.parse(BEFORE_ISO) } },
  { row_id: 'DATEOBJ_OLD', row_data: { id: 'DATEOBJ_OLD', createdAt: new Date(BEFORE_ISO) } },
  { row_id: 'ABSENT', row_data: { id: 'ABSENT' } },
  { row_id: 'NULL', row_data: { id: 'NULL', createdAt: null } },
  { row_id: 'JUNK', row_data: { id: 'JUNK', createdAt: 'not-a-date' } },
  { row_id: 'INVALID_DATE', row_data: { id: 'INVALID_DATE', createdAt: new Date('nope') } },
]);

const match = (filter) => rows()
  .filter((r) => svc._localMatchesFilter(r, filter))
  .map((r) => r.row_id);

beforeEach(() => {
  jest.resetModules();
  svc = require('../../services/zerodbService');
});

// ---------------------------------------------------------------------------
// FIRST: the cases that must stay false. Widening a delete filter is the
// catastrophic direction.
// ---------------------------------------------------------------------------

describe('#1823 an incomparable operand still matches NOTHING', () => {
  it('an ABSENT field matches no range bound (either direction)', () => {
    // #1676 part (4)'s totality, preserved. If this ever starts matching, a
    // retention sweep deletes every row that lacks the field.
    expect(match({ createdAt: { $lt: CUTOFF_DATE } })).not.toContain('ABSENT');
    expect(match({ createdAt: { $gte: CUTOFF_DATE } })).not.toContain('ABSENT');
    expect(match({ createdAt: { $gt: CUTOFF_DATE } })).not.toContain('ABSENT');
    expect(match({ createdAt: { $lte: CUTOFF_DATE } })).not.toContain('ABSENT');
  });

  it('a NULL field matches no range bound — the latent hazard #1833 closed', () => {
    /**
     * Worth recording precisely, because the answer changed under me.
     *
     * On clean main before #1833, `null` WAS comparable: `Number(null)` is 0,
     * so a null date read as 1970-01-01 and `null < aFutureDate` was TRUE.
     * That is real latent data loss in the catastrophic direction — a
     * retention sweep's `$lt` would match and delete a row whose date field
     * is explicitly null, as if it were 54 years old.
     *
     * I measured that, decided it was out of scope for a comparability fix,
     * and pinned it as pre-existing. #1833 fixed it instead, with
     *
     *     if (!pair && (actual instanceof Date || bound instanceof Date))
     *       return false;
     *
     * which fails CLOSED whenever one side is a Date and normalisation did not
     * produce a comparable pair. That is the better call and it is now
     * asserted as the expected behaviour rather than as a known hazard.
     */
    expect(match({ createdAt: { $lt: CUTOFF_DATE } })).not.toContain('NULL');
    expect(match({ createdAt: { $gte: CUTOFF_DATE } })).not.toContain('NULL');
  });

  it('a non-date STRING is not reinterpreted as a date', () => {
    // `Date.parse('not-a-date')` is NaN; normalising it would be inventing a
    // value. It keeps its existing (string) comparison semantics instead.
    expect(match({ createdAt: { $lt: CUTOFF_DATE } })).not.toContain('JUNK');
    expect(match({ createdAt: { $gte: CUTOFF_DATE } })).not.toContain('JUNK');
  });

  it('an Invalid Date matches no range bound', () => {
    // `new Date('nope').getTime()` is NaN. Must yield undefined, not NaN.
    expect(match({ createdAt: { $lt: CUTOFF_DATE } })).not.toContain('INVALID_DATE');
    expect(match({ createdAt: { $gte: CUTOFF_DATE } })).not.toContain('INVALID_DATE');
  });

  it('a $lt filter does not match EVERYTHING — the catastrophic direction', () => {
    // The single most important assertion in this file. A retention sweep runs
    // `delete` with this filter.
    const matched = match({ createdAt: { $lt: CUTOFF_DATE } });
    expect(matched).not.toContain('NEW');
    expect(matched).not.toContain('ABSENT');
    expect(matched).not.toContain('JUNK');
    expect(matched).not.toContain('INVALID_DATE');
    expect(matched.length).toBeLessThan(rows().length);
  });
});

// ---------------------------------------------------------------------------
// The bug itself
// ---------------------------------------------------------------------------

describe('#1823 an ISO-string field is comparable to a Date bound', () => {
  it('$lt with a Date bound matches an older ISO-string row', () => {
    // THE bug. Pre-fix this returned no ISO-string rows at all.
    expect(match({ createdAt: { $lt: CUTOFF_DATE } })).toContain('OLD');
  });

  it('$gte with a Date bound matches a newer ISO-string row', () => {
    // The other direction, false for the same NaN reason — which is how the
    // date-ranged analytics returned empty rather than wrong.
    expect(match({ createdAt: { $gte: CUTOFF_DATE } })).toContain('NEW');
  });

  it('$gt and $lte are fixed too, not just the two reported operators', () => {
    expect(match({ createdAt: { $gt: CUTOFF_DATE } })).toContain('NEW');
    expect(match({ createdAt: { $lte: CUTOFF_DATE } })).toContain('OLD');
  });

  it('the bound is respected, not merely non-empty', () => {
    // A fix that matched every row would also pass the two tests above. The
    // older row must match $lt and NOT $gte, and vice versa.
    expect(match({ createdAt: { $lt: CUTOFF_DATE } })).not.toContain('NEW');
    expect(match({ createdAt: { $gte: CUTOFF_DATE } })).not.toContain('OLD');
  });

  it('a Date-object FIELD against an ISO-string bound also works', () => {
    // The mirror case: digitalSignatureService stores `new Date()`, and a
    // caller may pass an ISO string. Same NaN failure, opposite operands.
    expect(match({ createdAt: { $lt: CUTOFF_ISO } })).toContain('DATEOBJ_OLD');
  });
});

// ---------------------------------------------------------------------------
// Nothing that worked before changes
// ---------------------------------------------------------------------------

describe('#1823 every type pair that already worked is unchanged', () => {
  it('ISO string vs ISO string still works (the control #1823 measured)', () => {
    // #1823's load-bearing control: the SAME instant as a string already
    // matched correctly, proving the data and intent were fine.
    expect(match({ createdAt: { $lt: CUTOFF_ISO } })).toContain('OLD');
    expect(match({ createdAt: { $gte: CUTOFF_ISO } })).toContain('NEW');
  });

  it('an EPOCH NUMBER field vs a Date bound still works', () => {
    // apiMetricsService/errorTrackingService store `Date.now()`. This pair
    // coerced correctly before the fix and must still.
    expect(match({ createdAt: { $lt: CUTOFF_DATE } })).toContain('EPOCH_OLD');
    expect(match({ createdAt: { $gte: CUTOFF_DATE } })).not.toContain('EPOCH_OLD');
  });

  it('a numeric-string field is NOT treated as a date', () => {
    // '500' must keep numeric-string semantics, not be parsed as a year.
    const store = [{ row_id: 'N', row_data: { v: '500' } }];
    const hit = store.filter((r) => svc._localMatchesFilter(r, { v: { $lt: 1000 } }));
    expect(hit).toHaveLength(1);
  });

  it('a bare YYYY-MM-DD field still compares as a string', () => {
    // Asserted through the comparator rather than on the private normaliser.
    const bare = { row_id: 'B', row_data: { createdAt: '2026-01-01' } };
    expect(svc._localMatchesFilter(bare, { createdAt: { $lt: CUTOFF_ISO } })).toBe(true);
  });

  it('normalisation requires BOTH sides to be dates, never one', () => {
    /**
     * Added after mutation testing: changing the comparator to normalise
     * whenever EITHER side resolves to a date passed every other test in this
     * file. It is a real widening, and it widens in the catastrophic
     * direction on a code path that feeds `delete`:
     *
     *   field          bound        both-sides   one-side
     *   null           ISO string   false        TRUE     <- new match
     *   '500'          ISO string   false        TRUE     <- new match
     *   ISO string     'not-a-date' true         false    <- lost match
     *   '2026-01-01'   ISO string   true         false    <- lost match
     *
     * The two new matches are rows a retention sweep would start deleting.
     * The two lost ones are string-vs-string comparisons that work today.
     * Either alone disqualifies it, which is why the both-sides condition is
     * the design and not an implementation detail.
     */
    const ISO_BOUND = CUTOFF_ISO;

    // A null field must NOT acquire a match against a STRING bound.
    const nullRow = { row_id: 'N', row_data: { createdAt: null } };
    expect(svc._localMatchesFilter(nullRow, { createdAt: { $lt: ISO_BOUND } })).toBe(false);

    // A numeric string must NOT acquire one either.
    const numStrRow = { row_id: 'S', row_data: { createdAt: '500' } };
    expect(svc._localMatchesFilter(numStrRow, { createdAt: { $lt: ISO_BOUND } })).toBe(false);

    // And the string-vs-string comparisons that work today must be preserved.
    const isoRow = { row_id: 'I', row_data: { createdAt: BEFORE_ISO } };
    expect(svc._localMatchesFilter(isoRow, { createdAt: { $lt: 'not-a-date' } })).toBe(true);
    const bareRow = { row_id: 'B', row_data: { createdAt: '2026-01-01' } };
    expect(svc._localMatchesFilter(bareRow, { createdAt: { $lt: ISO_BOUND } })).toBe(true);
  });

  it('equality filters are untouched', () => {
    // `===` never had this problem, and must not acquire one.
    expect(match({ createdAt: BEFORE_ISO })).toEqual(['OLD']);
    expect(match({ id: 'NEW' })).toEqual(['NEW']);
  });
});

// ---------------------------------------------------------------------------
// The normaliser's own contract
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The reported victim, at its real filter shape
// ---------------------------------------------------------------------------

describe('#1823 the email-tracking retention sweep can now match', () => {
  it('matches a row written the way emailTrackingService writes it', () => {
    /**
     * The two ends, as they actually are in the code:
     *   writer: `createdAt: emailData.createdAt || new Date().toISOString()`
     *           (emailTrackingService.js:115 — an ISO STRING)
     *   sweep:  `createdAt: { $lt: cutoffDate }`  where cutoffDate is a DATE
     *           (cleanupOldRecords)
     *
     * #1676 made both ends name the same FIELD. They still could not be
     * compared, which is why `deleted_count` stayed 0.
     */
    const written = { row_id: 'E-OLD', row_data: { createdAt: BEFORE_ISO } };
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);

    expect(svc._localMatchesFilter(written, { createdAt: { $lt: cutoff } })).toBe(true);
  });

  it('does NOT match a recent row, so the sweep stays a retention policy', () => {
    const recent = { row_id: 'E-NEW', row_data: { createdAt: new Date().toISOString() } };
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);

    expect(svc._localMatchesFilter(recent, { createdAt: { $lt: cutoff } })).toBe(false);
  });
});
