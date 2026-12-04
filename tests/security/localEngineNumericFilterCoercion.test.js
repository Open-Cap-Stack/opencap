/**
 * Issue #2127 — settled empirically, and the answer is not the one the issue
 * guessed.
 *
 * ## What #2127 asked
 *
 * `_normalizeFilterForZeroDB` (`zerodbService.js:1677`) stringifies BOOLEANS
 * only:
 *
 *     if (typeof value === 'boolean') {
 *       normalized[key] = value.toString();   // for JSON text comparison
 *     }
 *
 * and nothing in it addresses NUMBERS. Since ZeroDB stores `row_data` as JSON
 * TEXT and returns a declared numeric column as a STRING (#1220, measured
 * live), the issue asked whether `{ versionNumber: 3 }` can match a stored
 * `'3'` — and whether `GET /documents/:documentId/versions/number/:n`
 * therefore 404s for every existing version.
 *
 * It filed itself as a KNOWN UNKNOWN because the answer appeared to depend on
 * ZeroDB's remote text-comparison semantics, which cannot be determined from
 * this repo without a credential.
 *
 * ## What the measurement actually found
 *
 * The remote half IS benign, and for a reason that is in this repo rather than
 * in ZeroDB: the read post-filter `_rowMatchesFilterExactly` (`:1389`) compares
 * `String(rowVal) === String(val)`, so a numeric filter against a string-stored
 * value matches. Measured, all three combinations true. The remote's own
 * matching only ever broadens the candidate set (it substring-matches, which is
 * the whole reason #979 added that post-filter), so a numeric filter cannot
 * cause a 404 on the remote path.
 *
 * But the LOCAL engine's matcher `_localMatchesFilter` (`:2578`) ends in
 *
 *     return actual === value;
 *
 * — STRICT, with no coercion on either side. The two matchers therefore
 * DISAGREE about the same filter and the same row, which is the real defect:
 *
 *     filter { versionNumber: 3 }  row_data { versionNumber: '3' }
 *       _rowMatchesFilterExactly  -> true    (remote post-filter, tolerant)
 *       _localMatchesFilter       -> false   (local engine, strict)
 *
 * This is the same divergence shape as #1624 and #1260: a predicate fixed in
 * one matcher and not revisited in the other. #1624's own comment says the
 * local matcher was "mirrored so the two matchers agree"; on type coercion they
 * still do not.
 *
 * ## Three distinct failures, one of them on a WRITE
 *
 * 1. EQUALITY — `{ v: 3 }` misses a stored `'3'`. A read returns nothing; an
 *    update/delete is a silent no-op REPORTING SUCCESS
 *    (`{ modified_count: 0 }` / `{ deleted_count: 0 }`), which is the
 *    success-shaped failure `_localUpdate`'s #972 comment and #1624 both argue
 *    against.
 *
 * 2. `$in` — `{ v: { $in: [3] } }` misses a stored `'3'`, because
 *    `Array.prototype.includes` is also strict.
 *
 * 3. `$ne` — THE DANGEROUS ONE, and the reason this is not merely a fidelity
 *    bug. `{ v: { $ne: 3 } }` returns TRUE for the row whose `v` is `'3'`, so
 *    the row the caller asked to EXCLUDE is included. Measured against
 *    `_localUpdate` over a two-row store: `modified_count: 2`, both rows
 *    touched, including the one the filter excluded.
 *
 *    That is "the exclusion filter degrades to match everything" on a write
 *    path — #818's shape (a filter that stopped constraining deleted an entire
 *    ShareClass table) and exactly what #1823 added `verifyRangeOperators` to
 *    prevent for the range operators. `$ne` was left with the strict compare.
 *
 * 4. BOOLEANS are affected on this path too, despite the normaliser. The
 *    normaliser runs only AFTER `queryTable`'s local branch has already
 *    returned (`:710` returns at the top; the normaliser is at `:755`), so the
 *    local engine never sees the stringified form. A filter `{ isActive: true }`
 *    therefore misses a row storing `'true'` — which is precisely the value the
 *    normaliser itself puts on the wire, so a row written through the remote and
 *    read back through the fallback cannot be matched.
 *
 * ## Why this matters even though the fallback is not production
 *
 * `initialize()` gates it on `NODE_ENV !== 'production'` (`:534-537`), so
 * production serves reads through the tolerant remote path. The cost is the one
 * #1624 and #972 already named: the local store backs dev mode and a large part
 * of the test suite, so a numeric-filter handler can pass its tests while being
 * a no-op, or can be exercised against semantics production does not have.
 * `{ documentId, versionNumber }` is not an exotic shape — it is what
 * `documentVersionService.getVersionByNumber` (`:324`) sends, with the
 * controller deliberately coercing the path param to a number first
 * (`documentVersionController.js:217-220`, `parseInt(versionNumber, 10)`).
 *
 * ## The fix, and its one deliberate narrowing
 *
 * `_localMatchesFilter`'s equality, `$in` and `$ne` branches compare with the
 * same `String(a) === String(b)` the remote post-filter has always used, via
 * one shared helper so the two cannot drift again.
 *
 * Deliberately NOT widened to the RANGE operators. Those already route through
 * `compareRange`/`asComparableDates` (#1823), which normalises a string/Date
 * pair and returns no-match rather than a coerced guess; feeding them a
 * stringified operand would defeat that normalisation. #2109 made the same call
 * for the sort comparator — coerce only where both operands justify it — and
 * that separation is worth keeping.
 *
 * One honest limit of `String(a) === String(b)`, measured against UNMODIFIED
 * main and therefore pre-existing rather than introduced here: a stored `null`
 * matches the literal string `'null'`, and an ABSENT field matches the literal
 * string `'undefined'`. The remote post-filter has done this since #979, so it
 * is already the behaviour production serves; the local matcher now agrees with
 * it. Narrowing that is a separate fix on the remote path affecting every read
 * in the application, out of scope for a numeric-coercion issue. Both
 * directions are pinned below in BOTH matchers so the divergence fix is not
 * misread as having caused it, and so a future narrowing has to do both.
 *
 * Deliberately NOT changing `_normalizeFilterForZeroDB` to stringify numbers
 * either. The remote path is measured benign, the boolean branch's comment
 * claims a need this measurement cannot confirm, and stringifying numbers would
 * change what every remote query sends on the strength of a guess about
 * ZeroDB's semantics — the thing #2127 filed itself as unable to determine. The
 * asymmetry is left in place with a comment recording the measurement, so the
 * next reader does not re-derive it.
 */

process.env.SKIP_DB_SETUP = 'true';

// REQUIRED. tests/setup.js mocks services/zerodbService for EVERY suite in the
// repo, and its factory does not implement the local-fallback internals at all.
// Without this opt-out the suite asserts against a reimplementation rather than
// the engine it exists to pin — vacuous in exactly the way tests/setup.js's own
// comment warns about, and the way #1355 documents. Relative path deliberately:
// #1512 records that the unmock guard has a blind spot for absolute paths.
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

/** Force the in-memory engine and start from an empty store. */
const useLocalEngine = () => {
  zerodbService.useLocalFallback = true;
  zerodbService._localStore = {};
};

/**
 * A row as ZeroDB really hands one back: a column declared `type: 'number'`
 * arrives as a STRING (#1220, measured live; the base model enforces neither
 * declared types nor `required`, #1189).
 *
 * Seeded directly into the store rather than via `insertRow`, and that is
 * load-bearing: `insertRow` preserves whatever JS type it is given, so a row
 * inserted locally as `3` stays a real `3` and the strict compare passes. The
 * bug only appears on a row carrying the STRING form — which is every row that
 * came from the real remote. A fixture built through `insertRow` would make
 * this whole suite pass against the unfixed matcher.
 */
const seed = (table, rows) => {
  zerodbService._localStore[table] = rows.map((row_data, i) => ({
    row_id: `seed-${i}`,
    row_data,
  }));
};

const storeRows = (table) => (zerodbService._localStore[table] || []).map((e) => e.row_data);

describe('#2127 the premise: the two matchers disagree on the same row', () => {
  beforeEach(useLocalEngine);

  const row = { row_id: 'r1', row_data: { documentId: 'd1', versionNumber: '3' } };

  it('the REMOTE post-filter matches a numeric filter against a string-stored value', () => {
    // Measured, and the half of #2127 that turns out to be benign: this is why
    // a numeric filter cannot 404 `getVersionByNumber` on the remote path.
    expect(
      zerodbService._rowMatchesFilterExactly(row, { documentId: 'd1', versionNumber: 3 })
    ).toBe(true);
  });

  it('the LOCAL matcher must agree with it, not compare strictly', () => {
    // The defect. Before the fix this returned false.
    expect(
      zerodbService._localMatchesFilter(row, { documentId: 'd1', versionNumber: 3 })
    ).toBe(true);
  });

  it('a genuinely different number still does NOT match', () => {
    // The coercion must not become "any number matches any number-ish value".
    expect(
      zerodbService._localMatchesFilter(row, { documentId: 'd1', versionNumber: 4 })
    ).toBe(false);
  });

  it('a string filter against a string-stored value keeps working', () => {
    expect(zerodbService._localMatchesFilter(row, { versionNumber: '3' })).toBe(true);
  });

  it('a numeric filter against a number-stored value keeps working', () => {
    // The shape `insertRow` produces locally, which was never broken.
    expect(
      zerodbService._localMatchesFilter(
        { row_id: 'r2', row_data: { versionNumber: 3 } },
        { versionNumber: 3 }
      )
    ).toBe(true);
  });
});

describe('#2127 reads: getVersionByNumber\'s filter shape must find the row', () => {
  beforeEach(useLocalEngine);

  it('queryTable finds a string-stored version by a NUMERIC versionNumber', async () => {
    // Exactly what documentVersionService.getVersionByNumber sends, with the
    // controller's parseInt already applied.
    seed('document_versions', [
      { documentId: 'd1', versionNumber: '1' },
      { documentId: 'd1', versionNumber: '3' },
      { documentId: 'd2', versionNumber: '3' },
    ]);

    const result = await zerodbService.queryTable('document_versions', {
      filter: { documentId: 'd1', versionNumber: 3 },
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].row_data.documentId).toBe('d1');
    expect(result.data[0].row_data.versionNumber).toBe('3');
  });

  it('a version that does not exist still returns nothing', async () => {
    // The coercion must not manufacture a match — otherwise a real 404 becomes
    // a wrong-record read, which is strictly worse than the bug.
    seed('document_versions', [{ documentId: 'd1', versionNumber: '3' }]);

    const result = await zerodbService.queryTable('document_versions', {
      filter: { documentId: 'd1', versionNumber: 9 },
    });

    expect(result.data || result).toHaveLength(0);
  });

  it('does not match across documents', async () => {
    // Guards the tenancy-adjacent direction: coercing the numeric key must not
    // loosen the sibling string key.
    seed('document_versions', [{ documentId: 'd2', versionNumber: '3' }]);

    const result = await zerodbService.queryTable('document_versions', {
      filter: { documentId: 'd1', versionNumber: 3 },
    });

    expect(result.data || result).toHaveLength(0);
  });
});

describe('#2127 $in must coerce too (Array.includes is strict)', () => {
  beforeEach(useLocalEngine);

  const row = { row_id: 'r1', row_data: { versionNumber: '3' } };

  it('matches a string-stored value against a NUMERIC $in member', () => {
    expect(zerodbService._localMatchesFilter(row, { versionNumber: { $in: [3] } })).toBe(true);
  });

  it('matches when only one of several members is the right number', () => {
    expect(
      zerodbService._localMatchesFilter(row, { versionNumber: { $in: [1, 2, 3] } })
    ).toBe(true);
  });

  it('still rejects a value genuinely absent from the list', () => {
    expect(
      zerodbService._localMatchesFilter(row, { versionNumber: { $in: [1, 2] } })
    ).toBe(false);
  });

  it('an empty $in still matches nothing', () => {
    expect(zerodbService._localMatchesFilter(row, { versionNumber: { $in: [] } })).toBe(false);
  });
});

describe('#2127 $ne: the exclusion must actually exclude', () => {
  beforeEach(useLocalEngine);

  // This is the dangerous half. A strict `!==` makes `{ v: { $ne: 3 } }` TRUE
  // for the row whose v is '3', so the row the caller asked to exclude is
  // included — "the filter degrades to match everything" (#818) on a write.

  it('excludes a string-stored value named by a NUMERIC $ne', () => {
    expect(
      zerodbService._localMatchesFilter(
        { row_id: 'r1', row_data: { versionNumber: '3' } },
        { versionNumber: { $ne: 3 } }
      )
    ).toBe(false);
  });

  it('still admits a row whose value genuinely differs', () => {
    expect(
      zerodbService._localMatchesFilter(
        { row_id: 'r2', row_data: { versionNumber: '4' } },
        { versionNumber: { $ne: 3 } }
      )
    ).toBe(true);
  });

  it('_localUpdate does NOT touch the row a numeric $ne excluded', () => {
    // Asserts the EFFECT on the store, never the return value: the failure is
    // success-shaped, so a test reading only `modified_count` passes against
    // the broken code. Measured before the fix: modified_count 2, BOTH rows
    // touched.
    seed('t', [{ v: '3' }, { v: '4' }]);

    const result = zerodbService._localUpdate('t', {
      filter: { v: { $ne: 3 } },
      update: { $set: { touched: 1 } },
    });

    const rows = storeRows('t');
    const excluded = rows.find((r) => r.v === '3');
    const included = rows.find((r) => r.v === '4');

    expect(excluded.touched).toBeUndefined();
    expect(included.touched).toBe(1);
    expect(result.modified_count).toBe(1);
  });

  it('_localDelete does NOT delete the row a numeric $ne excluded', () => {
    seed('t', [{ v: '3' }, { v: '4' }]);

    zerodbService._localDelete('t', { filter: { v: { $ne: 3 } } });

    expect(storeRows('t')).toEqual([{ v: '3' }]);
  });
});

describe('#2127 writes: a numeric equality filter must not be a silent no-op', () => {
  beforeEach(useLocalEngine);

  it('_localUpdate modifies the string-stored row named by a numeric filter', () => {
    seed('t', [{ v: '3', name: 'target' }, { v: '4', name: 'other' }]);

    zerodbService._localUpdate('t', {
      filter: { v: 3 },
      update: { $set: { touched: 1 } },
    });

    const rows = storeRows('t');
    expect(rows.find((r) => r.name === 'target').touched).toBe(1);
    expect(rows.find((r) => r.name === 'other').touched).toBeUndefined();
  });

  it('_localDelete deletes the string-stored row named by a numeric filter', () => {
    seed('t', [{ v: '3' }, { v: '4' }]);

    const result = zerodbService._localDelete('t', { filter: { v: 3 } });

    expect(result.deleted_count).toBe(1);
    expect(storeRows('t')).toEqual([{ v: '4' }]);
  });
});

describe('#2127 booleans are affected on the local path too', () => {
  beforeEach(useLocalEngine);

  // `_normalizeFilterForZeroDB` stringifies booleans, but queryTable's local
  // branch returns at :710 and the normaliser is at :755 — so the local engine
  // never sees the stringified form. A row WRITTEN through the remote stores
  // 'true'; reading it back through the fallback with `{ isActive: true }`
  // matched nothing.

  it('a true filter matches a row storing the string "true"', () => {
    expect(
      zerodbService._localMatchesFilter(
        { row_id: 'r1', row_data: { isActive: 'true' } },
        { isActive: true }
      )
    ).toBe(true);
  });

  it('a false filter matches a row storing the string "false"', () => {
    expect(
      zerodbService._localMatchesFilter(
        { row_id: 'r1', row_data: { isActive: 'false' } },
        { isActive: false }
      )
    ).toBe(true);
  });

  it('a true filter does NOT match a row storing "false"', () => {
    // The direction that would be a real security problem if coercion were
    // sloppy: an inactive row answering an active-only query.
    expect(
      zerodbService._localMatchesFilter(
        { row_id: 'r1', row_data: { isActive: 'false' } },
        { isActive: true }
      )
    ).toBe(false);
  });
});

describe('#2127 the coercion must not over-reach', () => {
  beforeEach(useLocalEngine);

  // `String(a) === String(b)` is the remote post-filter's long-standing
  // semantics, so these cases are not new behaviour — they are pinned because
  // a sloppier coercion (`==`, or `Number()` on both sides) would get them
  // wrong, and because the local engine serves the test suite.

  it('both matchers agree that a stored null matches the string "null"', () => {
    // NOT an endorsement, and NOT introduced by this change. `String(null)` is
    // 'null', so the remote post-filter has matched this pair since #979 — I
    // measured it against unmodified main before touching anything:
    //
    //   _rowMatchesFilterExactly({row_data:{v:null}}, {v:'null'})  -> true
    //   _rowMatchesFilterExactly({row_data:{}},       {v:'undefined'}) -> true
    //
    // So it is pre-existing behaviour on the path that serves production, and
    // bringing the local matcher into agreement with it is the whole point of
    // this change. Narrowing it would be a DIFFERENT fix, on the remote path,
    // affecting every read in the application — out of scope for #2127, which
    // is about numeric coercion.
    //
    // Pinned in both matchers rather than left unstated so that (a) nobody
    // reads the divergence fix as having introduced this, and (b) if someone
    // does decide to narrow it, they narrow BOTH and this suite tells them so.
    const row = { row_id: 'r1', row_data: { v: null } };
    expect(zerodbService._localMatchesFilter(row, { v: 'null' })).toBe(true);
    expect(zerodbService._rowMatchesFilterExactly(row, { v: 'null' })).toBe(true);
  });

  it('both matchers agree that an absent field matches the string "undefined"', () => {
    // Same pre-existing stringification artefact, same reasoning as above.
    const row = { row_id: 'r1', row_data: {} };
    expect(zerodbService._localMatchesFilter(row, { v: 'undefined' })).toBe(true);
    expect(zerodbService._rowMatchesFilterExactly(row, { v: 'undefined' })).toBe(true);
  });

  it('an absent field still does NOT match a real value', () => {
    // The direction that actually matters, and the one both matchers' comments
    // already committed to: "a field ABSENT from the row fails the check".
    expect(
      zerodbService._localMatchesFilter({ row_id: 'r1', row_data: {} }, { v: 3 })
    ).toBe(false);
  });

  it('does not coerce 0 and the empty string together', () => {
    // `'' == 0` is true in JS. String() keeps them distinct.
    expect(
      zerodbService._localMatchesFilter({ row_id: 'r1', row_data: { v: '' } }, { v: 0 })
    ).toBe(false);
  });

  it('does not coerce false and 0 together', () => {
    expect(
      zerodbService._localMatchesFilter({ row_id: 'r1', row_data: { v: 0 } }, { v: false })
    ).toBe(false);
  });

  it('keeps a row_id filter working (#1624 must not regress)', async () => {
    const inserted = await zerodbService.insertRow('t', { name: 'target' });
    const rowId = inserted.data[0].row_id;

    const result = await zerodbService.queryTable('t', { filter: { row_id: rowId } });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].row_data.name).toBe('target');
  });

  it('keeps a dotted filter key working (#1260 must not regress)', () => {
    expect(
      zerodbService._localMatchesFilter(
        { row_id: 'r1', row_data: { metadata: { companyId: 'c1', count: '7' } } },
        { 'metadata.companyId': 'c1', 'metadata.count': 7 }
      )
    ).toBe(true);
  });
});

describe('#2127 the normaliser asymmetry is left in place deliberately', () => {
  it('still stringifies booleans', () => {
    expect(zerodbService._normalizeFilterForZeroDB({ isActive: true }))
      .toEqual({ isActive: 'true' });
  });

  it('still does NOT stringify numbers', () => {
    // Pinned so that "fix the asymmetry" is a deliberate decision with a
    // measurement behind it rather than a passing tidy-up. The remote path is
    // measured benign (the post-filter coerces), so stringifying numbers would
    // change what every remote query sends on the strength of a guess about
    // ZeroDB's comparison semantics — which is the thing #2127 filed itself as
    // unable to determine.
    expect(zerodbService._normalizeFilterForZeroDB({ versionNumber: 3 }))
      .toEqual({ versionNumber: 3 });
  });

  it('recurses into nested operator objects', () => {
    expect(zerodbService._normalizeFilterForZeroDB({ v: { $ne: true } }))
      .toEqual({ v: { $ne: 'true' } });
  });
});
