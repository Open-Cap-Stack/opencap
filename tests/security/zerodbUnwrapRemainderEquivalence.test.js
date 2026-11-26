'use strict';

/**
 * The last 3 hand-rolled unwraps, converted without changing their output (#1451)
 *
 * WHY THIS EXISTS
 *
 * #1451 is the remainder of #1326's sweep. Each hand-rolled copy builds a NEW
 * array with `.map(...)`, and #1082's `queryFailed` marker is NON-ENUMERABLE,
 * so it does not survive that — a missing table reads as "no rows" instead of
 * as a failed query. Six of nine were converted; these are the last three:
 *
 *   controllers/clerkIntegrationController.js
 *   controllers/clerkyIntegrationController.js
 *   controllers/integrationConnectController.js
 *
 * WHY THIS IS A TEST AND NOT JUST A PATCH
 *
 * The issue is explicit that this work "looks mechanical. It is not," and gives
 * the evidence: three of the six already-converted copies had subtly different
 * id-fallback chains, and a first attempt silently changed an API response
 * shape. It was caught only "by diffing the two implementations on that exact
 * input rather than by reading them."
 *
 * So this file does precisely that. For each site it keeps a verbatim copy of
 * the ORIGINAL implementation and asserts the converted one produces a
 * deep-equal result across the inputs where these implementations differ:
 *
 *   - a row with row_id and row_data          (the normal case)
 *   - a row with NO row_id                    (where the fallback chain shows)
 *   - a row with row_data.id but no _id       (#1326's actual regression)
 *   - an already-flat row with no row_data    (the passthrough branch)
 *   - a null/undefined entry                  (the guard branch)
 *   - the three result envelopes: {data}, {rows}, bare array
 *   - null/undefined/non-array result         (the early-return branches)
 *
 * THE SPECIFIC TRAP IN THESE THREE
 *
 * The two Clerk files do NOT use `_id`. They write
 *
 *     { ...item.row_data, _rowId: item.row_id }
 *
 * while the shared helper unconditionally writes `row_id`. So a naive
 * conversion would hand consumers `row_id` where they read `_rowId`, or drop
 * `_rowId` entirely. `idFields: ['_rowId']` is NOT the right fix either: that
 * would apply the helper's id-FALLBACK chain (`row_id || row_data._rowId ||
 * row_data.id`), so a row with no row_id would get `_rowId` set from
 * `row_data.id` — inventing a row id the original left undefined.
 *
 * integrationConnectController differs again: `(result.data || result || [])
 * .map(r => r.row_data || r)` adds NO id field at all and does not guard
 * `result` being null.
 *
 * Hence the conversions keep an explicit post-step rather than pretending one
 * options object covers all three. The equivalence assertions below are what
 * make that claim checkable instead of asserted.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * The marker cases assert the marker IS present after conversion and ABSENT
 * before it — so the test fails if the conversion is skipped, and also fails if
 * someone "simplifies" the originals-under-test into the new behaviour, which
 * would make the comparison tautological.
 *
 * HONEST LIMIT OF THE BEHAVIOURAL HALF, FOUND BY MUTATION TESTING
 *
 * The behavioural cases exercise COPIES of the two implementations, not the
 * controllers' own private `unwrap` functions, which are not exported. I
 * verified the cost of that rather than assuming it away: deleting the
 * marker re-attach from clerkIntegrationController's real `unwrap` leaves this
 * suite fully green. So the behavioural half proves the CONVERSION RECIPE is
 * output-equivalent and marker-preserving; the static half below is what ties
 * the controllers to that recipe.
 *
 * Why the recipe is not asserted end-to-end instead: no consumer in these three
 * files currently reads the marker. Every call site takes `rows[0]`
 * (getIntegration), checks `.length` (the clerkId/email upsert), or iterates
 * (integrationConnect's oauthRows loop) — and `rows[0]`, `.length` and
 * iteration all behave identically marked or not, which is exactly why #1082
 * made the marker non-enumerable. There is therefore no reachable handler whose
 * RESPONSE differs, so an end-to-end assertion would have nothing to observe.
 *
 * That makes this conversion correct future-proofing rather than a live bug
 * fix for these three files, and it is worth saying plainly: the moment any of
 * them grows a `queryDidFail(rows)` check or an `assertRealRows` call — which
 * is the whole point of the marker existing — it will get a true answer instead
 * of silently treating a missing table as "not connected".
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const { unwrapRows, markRowsFailed, queryDidFail } = require('../../services/zerodbRowUnwrap');

const TABLE = 'integrations';

/** Mark an array the way #1082/queryTable does: non-enumerable. */
function markFailed(rows) {
  for (const [key, value] of [
    ['queryFailed', true],
    ['error', 'TABLE_NOT_FOUND'],
    ['tableName', TABLE],
  ]) {
    Object.defineProperty(rows, key, {
      value, enumerable: false, writable: true, configurable: true,
    });
  }
  return rows;
}

// ─────────────────────────────────────────────────────────────────────────────
// VERBATIM copies of the three originals, as they stood before #1451's
// conversion. These are the reference implementations the conversions must
// match. Do NOT "tidy" them — their exact fallback behaviour IS the spec.
// ─────────────────────────────────────────────────────────────────────────────

/** controllers/clerkIntegrationController.js (and clerkyIntegrationController) */
function originalClerkUnwrap(result) {
  if (!result) return [];
  const raw = result.data || result.rows || result || [];
  if (!Array.isArray(raw)) return [];
  return raw.map((item) =>
    item.row_data ? { ...item.row_data, _rowId: item.row_id } : item
  );
}

/** controllers/integrationConnectController.js */
function originalConnectUnwrap(result) {
  return (result.data || result || []).map((r) => r.row_data || r);
}

// ─────────────────────────────────────────────────────────────────────────────
// The CONVERTED implementations, matching what the controllers now do.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The Clerk shape: the helper carries the marker and flattens, then `_rowId` is
 * restored and the helper's own `row_id` removed, so the output shape is byte
 * -for-byte what consumers already read. Deliberately NOT `idFields:
 * ['_rowId']` — that would apply the id-fallback chain and invent a `_rowId`
 * from `row_data.id` on a row that has no `row_id`.
 */
function convertedClerkUnwrap(result) {
  const rows = unwrapRows(result, TABLE);
  const renamed = rows.map((row) => {
    if (!row || typeof row !== 'object' || !('row_id' in row)) return row;
    const { row_id: rowId, ...rest } = row;
    return { ...rest, _rowId: rowId };
  });
  // The post-map builds a NEW array, so it drops the non-enumerable marker —
  // the exact #1082 trap this issue is about, and my first version of this
  // conversion had it. Caught by the marker test below, not by reading the
  // code. Re-attach, the same way #979's _applyReadExactMatch must.
  return rows.queryFailed
    ? markRowsFailed(renamed, rows.error, rows.tableName)
    : renamed;
}

/** The connect shape: no id field synthesised at all. */
function convertedConnectUnwrap(result) {
  const rows = unwrapRows(result, TABLE);
  const stripped = rows.map((row) => {
    if (!row || typeof row !== 'object' || !('row_id' in row)) return row;
    const { row_id: _ignored, ...rest } = row;
    return rest;
  });
  return rows.queryFailed
    ? markRowsFailed(stripped, rows.error, rows.tableName)
    : stripped;
}

/**
 * Inputs chosen to hit every branch where the two implementations could
 * diverge — not a happy path plus a null.
 */
const CASES = [
  ['wrapped row with row_id', { data: [{ row_id: 'r1', row_data: { provider: 'clerk', id: 'app-1' } }] }],
  ['wrapped row with NO row_id', { data: [{ row_data: { provider: 'clerk', id: 'app-2' } }] }],
  ['wrapped row with row_data.id but no _id', { data: [{ row_id: 'r3', row_data: { id: 'app-3' } }] }],
  ['wrapped row whose row_data is empty', { data: [{ row_id: 'r4', row_data: {} }] }],
  ['already-flat row (no row_data)', { data: [{ provider: 'clerky', id: 'flat-1' }] }],
  ['mixed wrapped and flat', { data: [{ row_id: 'r5', row_data: { a: 1 } }, { b: 2 }] }],
  ['empty data array', { data: [] }],
  ['rows envelope instead of data', { rows: [{ row_id: 'r6', row_data: { c: 3 } }] }],
  ['bare array result', [{ row_id: 'r7', row_data: { d: 4 } }]],
  ['bare array of flat rows', [{ e: 5 }]],
];

describe('#1451 clerk/clerky unwrap — converted output equals the original', () => {
  it.each(CASES)('%s', (_label, input) => {
    expect(convertedClerkUnwrap(input)).toEqual(originalClerkUnwrap(input));
  });

  it('matches on the early-return branches the original guards', () => {
    for (const input of [null, undefined]) {
      expect(convertedClerkUnwrap(input)).toEqual(originalClerkUnwrap(input));
    }
    // Non-array `data` — the original's `if (!Array.isArray(raw)) return []`.
    expect(convertedClerkUnwrap({ data: 'not-an-array' }))
      .toEqual(originalClerkUnwrap({ data: 'not-an-array' }));
  });

  it('keeps _rowId and does NOT leak the helper\'s row_id', () => {
    // The specific shape risk: consumers read `_rowId`.
    const out = convertedClerkUnwrap({ data: [{ row_id: 'r1', row_data: { provider: 'clerk' } }] });
    expect(out[0]._rowId).toBe('r1');
    expect(out[0]).not.toHaveProperty('row_id');
  });

  it('leaves _rowId undefined when the row has no row_id, rather than inventing one', () => {
    // This is why `idFields: ['_rowId']` would have been wrong: it would fill
    // _rowId from row_data.id and silently invent a row id.
    const input = { data: [{ row_data: { id: 'app-2' } }] };
    const out = convertedClerkUnwrap(input);
    expect(out[0]._rowId).toBeUndefined();
    expect(out[0]._rowId).toEqual(originalClerkUnwrap(input)[0]._rowId);
    // And the application id is untouched.
    expect(out[0].id).toBe('app-2');
  });
});

describe('#1451 integrationConnect unwrap — converted output equals the original', () => {
  // The original handles only `{data}` and a bare array: on a `{rows}`
  // envelope `(result.data || result || []).map` is called on the object and
  // THROWS, and on null it throws reading `.data`. Those two inputs therefore
  // have no comparable original, and are asserted as strict improvements in
  // their own tests below rather than being quietly excluded.
  const SAFE = CASES.filter(([label, input]) =>
    input !== null && input !== undefined && !label.includes('rows envelope'));

  it.each(SAFE)('%s', (_label, input) => {
    expect(convertedConnectUnwrap(input)).toEqual(originalConnectUnwrap(input));
  });

  it('synthesises no id field at all, matching the original', () => {
    const out = convertedConnectUnwrap({ data: [{ row_id: 'r1', row_data: { provider: 'google' } }] });
    expect(out[0]).toEqual({ provider: 'google' });
    expect(out[0]).not.toHaveProperty('row_id');
    expect(out[0]).not.toHaveProperty('_rowId');
  });

  it('handles a {rows} envelope, which the original threw on', () => {
    // Strict improvement, stated explicitly: queryTable can return either
    // envelope, so the original was latently broken for one of them.
    expect(() => originalConnectUnwrap({ rows: [{ row_id: 'r6', row_data: { c: 3 } }] })).toThrow();
    expect(convertedConnectUnwrap({ rows: [{ row_id: 'r6', row_data: { c: 3 } }] }))
      .toEqual([{ c: 3 }]);
  });

  it('is now null-safe, which the original was not', () => {
    // A strict improvement, stated rather than smuggled: the original would
    // throw on `result.data` of a null result.
    expect(() => originalConnectUnwrap(null)).toThrow();
    expect(convertedConnectUnwrap(null)).toEqual([]);
  });
});

describe('#1451 the whole point: the queryFailed marker now survives', () => {
  it('the ORIGINALS discard it — so this test is not tautological', () => {
    const failed = { data: markFailed([]) };

    // Proof the originals have the bug. If someone "tidies" the reference
    // implementations above into the new behaviour, this fails and the
    // equivalence suite stops being a real comparison.
    expect(originalClerkUnwrap(failed).queryFailed).toBeUndefined();
    expect(originalConnectUnwrap(failed).queryFailed).toBeUndefined();
  });

  it('the CONVERSIONS carry it, so a missing table no longer reads as no rows', () => {
    const failed = { data: markFailed([]) };

    expect(convertedClerkUnwrap(failed).queryFailed).toBe(true);
    expect(convertedClerkUnwrap(failed).error).toBe('TABLE_NOT_FOUND');
    expect(convertedConnectUnwrap(failed).queryFailed).toBe(true);
  });

  it('carries it on a marked BARE array too, not just the {data} wrapper', () => {
    // queryTable resolves a marked bare array for a missing table, while
    // #979's _applyReadExactMatch can mark the wrapper. Checking only one
    // silently misses the other — the helper's own docstring warns of this.
    const failedBare = markFailed([]);

    expect(convertedClerkUnwrap(failedBare).queryFailed).toBe(true);
    expect(convertedConnectUnwrap(failedBare).queryFailed).toBe(true);
  });

  it('does NOT mark a genuinely empty result', () => {
    // The other half of the property: an empty table must stay unmarked, or
    // every empty read would look like a failure.
    expect(convertedClerkUnwrap({ data: [] }).queryFailed).toBeUndefined();
    expect(convertedConnectUnwrap({ data: [] }).queryFailed).toBeUndefined();
  });

  it('keeps the marker non-enumerable, so spread and JSON are unaffected', () => {
    const marked = convertedClerkUnwrap({ data: markFailed([]) });

    expect(Object.keys(marked)).toEqual([]);
    expect(JSON.stringify(marked)).toBe('[]');
    expect(Array.isArray(marked)).toBe(true);
  });
});

describe('#1451 the three controllers actually use the shared helper now', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..', '..');

  const FILES = [
    'controllers/clerkIntegrationController.js',
    'controllers/clerkyIntegrationController.js',
    'controllers/integrationConnectController.js',
  ];

  it.each(FILES)('%s requires zerodbRowUnwrap', (file) => {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    expect(src).toMatch(/require\(.*zerodbRowUnwrap.*\)/);
    expect(src).toMatch(/unwrapRows\(/);
  });

  it.each(FILES)('%s no longer hand-rolls a row_data map', (file) => {
    const src = fs.readFileSync(path.join(root, file), 'utf8')
      // Comments quote the old expression to explain themselves; counting
      // those would make a fix read as a no-op (#1081's rule).
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

    // The discarding shape: mapping straight off `row_data` with no helper.
    expect(src).not.toMatch(/\.map\(\s*\(?\s*\w+\s*\)?\s*=>\s*\w+\.row_data\s*\|\|/);
    expect(src).not.toMatch(/item\.row_data\s*\?\s*\{\s*\.\.\.item\.row_data/);
  });
});
