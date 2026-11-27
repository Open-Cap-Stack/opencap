'use strict';

/**
 * Issue #1973 — the `numericField(x, nonZeroFallback)` trap, 6th instance,
 * and the first one found UNGUARDED in live code.
 *
 * ================================================================
 * THE TRAP
 * ================================================================
 *
 * `numericField(value, fallback)` returns its fallback only when
 * `Number(value)` is NON-finite. `Number(null)`, `Number('')` and `Number([])`
 * are all `0` — which is finite — so the fallback never fires for them:
 *
 *     numericField(null, 1)  ->  0    (not 1)
 *     numericField('',   1)  ->  0    (not 1)
 *     numericField([],   1)  ->  0    (not 1)
 *     numericField(undefined, 1) -> 1 (fires)
 *
 * So it is NOT a drop-in for `(value || fallback)`, which is exactly how
 * callers reach for it. #1973 catalogues five instances and four different
 * workarounds; this is a sixth, and unlike the five it was never fixed.
 *
 * ================================================================
 * WHAT MAKES THIS INSTANCE DIFFERENT, AND WORTH ITS OWN SUITE
 * ================================================================
 *
 * `services/documentVersionService.js` already KNOWS about this trap. Line 97
 * carries a comment calling the `|| 1` "load-bearing", explaining the exact
 * mechanism, and noting it was caught by mutation testing on #1889 rather
 * than by review:
 *
 *     majorVersion = (numericField(latestVersion.majorVersion, 1) || 1) + 1;
 *
 * Thirteen lines ABOVE that comment, in the same function, the same shape is
 * written WITHOUT the guard:
 *
 *     const newVersionNumber = latestVersion
 *       ? numericField(latestVersion.versionNumber, 1) + 1
 *       : 1;
 *
 * The author of the guard documented the trap, applied it to `majorVersion`,
 * and missed `versionNumber` in the same block. That is #1973's thesis
 * demonstrated at its sharpest: the warning does not land even on the
 * developer actively writing it down.
 *
 * The same pairing recurs on the restore path (`:356` unguarded,
 * `:381` guarded), so it is two sites, not a typo.
 *
 * ================================================================
 * WHY IT MATTERS MORE HERE THAN FOR majorVersion
 * ================================================================
 *
 * `versionNumber` is not a display field. Two things read it:
 *
 *   1. `databaseAdapter.find('DocumentVersion', { documentId },
 *        { sort: { versionNumber: -1 }, limit: 1 })` — the query that decides
 *      which version is CURRENT. A new version numbered 1 instead of 2 does
 *      not sort to the top, so the newly uploaded version is not current.
 *
 *   2. The storage key: `opencap/documents/${documentId}/v${newVersionNumber}/...`
 *      A second version numbered 1 writes to v1's path.
 *
 * So a nullish stored `versionNumber` does not merely mislabel the new
 * version — it collides with the existing one in both the ordering and the
 * object store. `majorVersion` has no such consumer.
 *
 * ================================================================
 * HOW nullish GETS INTO THE FIELD
 * ================================================================
 *
 * Not hypothetically. `DocumentVersion` rows come back from ZeroDB, which
 * does not enforce the model's declared `type: 'number'` — the whole premise
 * of the #1811/#1892/#1932 coercion family. A row written before the field
 * existed, or by a path that omitted it, reads back `null`. #1892's own
 * comment on this file records v3 becoming `'31'` then `'311'` in real rows,
 * so this table demonstrably carries values the model does not declare.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const { numericField } = require('../../utils/numericField');

describe('#1973 the premise: numericField does not fall back on nullish', () => {
  // Pinned first, so this suite documents WHY rather than only that. If a
  // future change to numericField makes the fallback fire on nullish (option B
  // in #1973), these flip and the guard below becomes redundant rather than
  // wrong — which is the signal to revisit, not a failure.
  test.each([
    [null, 0],
    ['', 0],
    [[], 0],
  ])('numericField(%p, 1) is %p — finite, so the fallback does NOT fire', (input, expected) => {
    expect(numericField(input, 1)).toBe(expected);
  });

  test.each([
    [undefined],
    ['abc'],
  ])('numericField(%p, 1) IS 1 — non-finite, so the fallback fires', (input) => {
    expect(numericField(input, 1)).toBe(1);
  });
});

describe('#1973 versionNumber must not collapse to 1 for a nullish stored value', () => {
  /**
   * The computation under test, extracted verbatim in both forms so the
   * divergence is the subject rather than a side effect. The service is not
   * imported here because `createVersion` performs file hashing and an upload;
   * those are exercised by documentVersionService.test.js. What this suite
   * pins is the arithmetic, which is where the defect lives.
   */
  const unguarded = (latest) => (latest ? numericField(latest.versionNumber, 1) + 1 : 1);
  const guarded = (latest) => (latest ? (numericField(latest.versionNumber, 1) || 1) + 1 : 1);

  // DB-shaped: a DocumentVersion row as ZeroDB returns it, with the string
  // versionNumber #1892 measured in real rows alongside the nullish cases.
  const row = (versionNumber) => ({
    versionId: 'DV-7F3A91C2',
    documentId: 'DOC-1',
    versionNumber,
    majorVersion: 1,
    minorVersion: 0,
    storageReference: { provider: 'zerodb', fileKey: 'opencap/documents/DOC-1/v1/spa.pdf' },
  });

  test.each([
    ['null', null],
    ["'' (empty string)", ''],
    ['[] (empty array)', []],
  ])('a stored versionNumber of %s must advance to 2, not collapse to 1', (_label, stored) => {
    const latest = row(stored);

    // The defect, stated as the contrast that makes it unambiguous.
    expect(unguarded(latest)).toBe(1);
    expect(guarded(latest)).toBe(2);
  });

  test('colliding on 1 breaks the "which version is current" sort, not just the label', () => {
    // `sort: { versionNumber: -1 }, limit: 1` picks the current version. Two
    // rows both numbered 1 make that query's answer arbitrary — the NEW
    // version is not guaranteed to be returned as current.
    const existing = row(1);
    const next = unguarded(row(null));

    expect(next).toBe(existing.versionNumber);
  });

  test('and it collides in the object store, because the number is in the file key', () => {
    const key = (n) => `opencap/documents/DOC-1/v${n}/spa.pdf`;

    // The new version would be written to the existing version's path.
    expect(key(unguarded(row(null)))).toBe(key(1));
    expect(key(guarded(row(null)))).toBe(key(2));
  });

  test.each([
    ['a genuine number', 5, 6],
    ['the string #1892 measured in real rows', '5', 6],
    ['a missing field (fallback legitimately fires)', undefined, 2],
  ])('%s is unaffected by the guard', (_label, stored, expected) => {
    // The guard must be a no-op on every value that already worked. A fix that
    // changed these would be trading one wrong number for another.
    expect(guarded(row(stored))).toBe(expected);
    expect(unguarded(row(stored))).toBe(expected);
  });

  test('no latest version still starts at 1', () => {
    // The `: 1` branch is correct and must stay: a first version IS 1.
    expect(guarded(null)).toBe(1);
  });
});

describe('#1973 both sites in documentVersionService carry the guard', () => {
  const fs = require('fs');
  const path = require('path');

  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', 'services', 'documentVersionService.js'),
    'utf8'
  );

  /**
   * A source-level assertion, not a behavioural one, and deliberately so: the
   * two call sites sit inside `createVersion` and `restoreVersion`, both of
   * which hash a buffer and upload to storage. Reaching the arithmetic
   * behaviourally would mean standing up the whole upload path to assert on
   * one addition, and a future refactor of the upload would then look like a
   * regression in this guard.
   *
   * The risk of a source check is that it ages out when syntax shifts, so it
   * is written to fail CLOSED: it first asserts the unguarded shape is absent,
   * then asserts the guarded shape is present the expected number of times. If
   * someone rewrites the expression in a form neither regex matches, the second
   * assertion fails rather than passing vacuously.
   */
  test('the bare, unguarded versionNumber shape appears nowhere', () => {
    // `numericField(<anything>.versionNumber, 1) + 1` with no `|| 1` between.
    const bare = /numericField\(\s*[^,)]*\.versionNumber\s*,\s*1\s*\)\s*\+/g;

    expect(src.match(bare)).toBeNull();
  });

  test('both versionNumber sites use the guarded form', () => {
    const guardedShape = /\(\s*numericField\(\s*[^,)]*\.versionNumber\s*,\s*1\s*\)\s*\|\|\s*1\s*\)\s*\+\s*1/g;
    const hits = src.match(guardedShape) || [];

    // createVersion and restoreVersion. Pinned as an exact count so that
    // removing one — the actual bug this fixes — fails here even if the other
    // survives, which is how the original defect hid.
    expect(hits).toHaveLength(2);
  });

  test('the sibling majorVersion guard that documented the trap is still there', () => {
    // #1889's guard, whose own comment explains the mechanism. Pinned because
    // a "consistency cleanup" that strips `|| 1` as redundant noise is exactly
    // the regression, and it would otherwise go green.
    expect(src).toMatch(
      /\(\s*numericField\(\s*[^,)]*\.majorVersion\s*,\s*1\s*\)\s*\|\|\s*1\s*\)/
    );
  });
});
