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

/*
 * ================================================================
 * AFTER #1973's DECISION (option B)
 * ================================================================
 *
 * numericField now returns its fallback for null/''/[] itself, so the bare
 * `numericField(x.versionNumber, 1) + 1` is correct and the `|| 1` floors were
 * removed from documentVersionService (a stored 0 is impossible for this
 * field: models/DocumentVersion.js rewrites a falsy versionNumber to 1). This
 * suite was written expecting exactly that flip — "the guard becomes
 * provably redundant rather than quietly wrong" — and now pins the new shape.
 * The decision itself is recorded in numericFieldFallbackLedger.test.js.
 */

describe('#1973 the premise, after option B: numericField falls back on nullish', () => {
  test.each([
    [null],
    [''],
    [[]],
    [undefined],
    ['abc'],
  ])('numericField(%p, 1) is 1', (input) => {
    expect(numericField(input, 1)).toBe(1);
  });

  test('a stored 0 is still a value, not an absence', () => {
    expect(numericField(0, 1)).toBe(0);
  });
});

describe('#1973 versionNumber must not collapse to 1 for a nullish stored value', () => {
  /** The computation as documentVersionService now writes it. */
  const next = (latest) => (latest ? numericField(latest.versionNumber, 1) + 1 : 1);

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
  ])('a stored versionNumber of %s advances to 2, not 1', (_label, stored) => {
    expect(next(row(stored))).toBe(2);
  });

  test('so it no longer collides with v1 in the sort or the object store', () => {
    const key = (n) => `opencap/documents/DOC-1/v${n}/spa.pdf`;
    expect(next(row(null))).not.toBe(row(1).versionNumber);
    expect(key(next(row(null)))).toBe(key(2));
  });

  test.each([
    ['a genuine number', 5, 6],
    ['the string #1892 measured in real rows', '5', 6],
    ['a missing field', undefined, 2],
  ])('%s is unaffected', (_label, stored, expected) => {
    expect(next(row(stored))).toBe(expected);
  });

  test('no latest version still starts at 1', () => {
    expect(next(null)).toBe(1);
  });
});

describe('#1973 both versionNumber sites in documentVersionService use the helper directly', () => {
  const fs = require('fs');
  const path = require('path');

  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', 'services', 'documentVersionService.js'),
    'utf8'
  );

  test('createVersion and restoreVersion both allocate numericField(x.versionNumber, 1) + 1', () => {
    // Exact count, so losing one site to a rewrite fails here rather than
    // hiding behind the other (how the original defect hid).
    const shape = /numericField\(\s*[^,)]*\.versionNumber\s*,\s*1\s*\)\s*\+\s*1/g;
    expect(src.match(shape) || []).toHaveLength(2);
  });

  test('neither site regains a fallback other than 1', () => {
    // A fallback of 0 here would reintroduce the collision for absent values.
    expect(src).not.toMatch(/numericField\(\s*[^,)]*\.versionNumber\s*,\s*0\s*\)\s*\+\s*1/);
    expect(src).not.toMatch(/numericField\(\s*[^,)]*\.versionNumber\s*\)\s*\+\s*1/);
  });
});
