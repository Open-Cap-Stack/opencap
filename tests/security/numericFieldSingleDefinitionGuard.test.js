'use strict';

/**
 * Issue #1784: one definition of "this stored field is supposed to be a
 * number — make it one", and a ratchet so a fourth copy cannot be written.
 *
 * WHY A RATCHET AT ALL. The drift here is measured, not predicted:
 *
 *   #1220  capTableHealthService     COMPARISON   inline `Number(x) || 0`
 *   #1772  waterfallAnalysisService  ARITHMETIC   private `_shareCount`
 *   #1779  safeDilutionService       BOTH         created utils/numericField
 *
 * #1772 did not reuse #1220's form, because an inline expression is not
 * reusable. #1779 then found both forms in a third service ONE HOUR after
 * #1772 shipped, written by the same author. A private helper per service
 * demonstrably does not generalise — it did not survive one hop.
 *
 * WHAT THIS GUARD DELIBERATELY DOES NOT DO
 *
 * It does not flag `Number(x) || 0` repo-wide. #1784's scope note is explicit
 * that many such expressions are legitimate: they coerce REQUEST-BODY input,
 * where `numericField` is the wrong tool — its own docblock says it is "a
 * read-side adaptation to a store that does not enforce types, not a
 * substitute for rejecting bad input." Conflating the two would make the util
 * mean nothing.
 *
 * More importantly, a noisy ratchet gets EXCUSED rather than obeyed. #1235 is
 * this codebase's own worked example: `companyScopingRouteGuard`'s ratchet is
 * reported but never enforced, with 53 already-fixed routes still on an
 * excuse list, so a revert of any of them passes. A guard that ships with a
 * long allowlist has already lost.
 *
 * So this targets the narrow, decidable thing: a PRIVATE NUMERIC-COERCION
 * HELPER defined inside a service, which is the shape that actually drifted
 * three times. That is greppable without judgement calls, and there is
 * currently exactly zero of them — so the guard starts at zero and any
 * addition is a deliberate decision rather than an inherited debt.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..', '..');

/** Every .js file under a directory, recursively. */
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

const serviceFiles = walk(path.join(repoRoot, 'services'));

/**
 * A helper whose whole job is to return a COERCED NUMBER for a stored field.
 *
 * Deliberately narrow, and tightened after a first attempt flagged seven
 * matches of which six were false positives. The near misses are instructive
 * and are the reason the pattern is shaped this way rather than broadened:
 *
 *   `amountsMatch`  (capitalReconciliationService) returns a BOOLEAN
 *   `formatMoney`   (emailService)                 returns a STRING or null
 *   `fmtMultiple`   (valuation409APdfService)      returns a STRING or '—'
 *
 * All three compute `Number(x)` and check finiteness, so a pattern keyed on
 * that shape matches them — but none is a numeric-coercion helper, and
 * `numericField` is the WRONG tool for each. `formatMoney`'s own comment says
 * why in terms worth preserving: "null, undefined and '' must NOT become 0 …
 * '$0' in an email telling an LP what they committed reads as a definite
 * figure rather than as absent data."
 *
 * So the discriminator is the RETURN TYPE, not the computation: a helper that
 * returns the number (or a numeric fallback) is the drifting shape; one that
 * returns a boolean, a string, or a sentinel is something else entirely.
 *
 * Matching `return <numericExpr>` keeps this decidable by grep without
 * judgement calls, which is what a ratchet needs in order to be obeyed rather
 * than excused (#1235).
 */
const COERCION_HELPER = new RegExp(
  [
    // A named function or method taking a single parameter...
    String.raw`(?:static\s+|function\s+)[A-Za-z_$][\w$]*\s*\(\s*[A-Za-z_$][\w$]*\s*\)\s*\{`,
    // ...that computes Number(...) of it...
    String.raw`\s*(?:const|let|var)\s+[\w$]+\s*=\s*Number\s*\([^)]*\)\s*;`,
    // ...and returns a NUMBER guarded by a finiteness test, with a numeric
    // fallback. `return 0`, `return fallback`, or the `|| 0` spelling.
    String.raw`\s*return\s+(?:Number\.isFinite|isFinite)\s*\([^)]*\)\s*\?[^;]*:\s*[-\w$.]+\s*;`,
    String.raw`\s*\}`,
  ].join(''),
  'g'
);

/**
 * The inline spelling: `Number(x) || 0` applied to a field read off a row.
 *
 * This is #1220's form, and the form that cannot be reused — an inline
 * expression has no name to import, which is precisely why #1772 reinvented
 * the rule rather than sharing it.
 *
 * NOT banned, and that is a deliberate finding rather than an omission. See
 * the `capTableHealthService` case below: `Number(x) || 0` and
 * `numericField(x)` are NOT equivalent, so a blanket ban would be a request to
 * change behaviour disguised as a style rule.
 */
const INLINE_COERCION = /Number\s*\(\s*[A-Za-z_$][\w$]*\.[\w$.]+\s*\)\s*\|\|\s*0/g;

describe('#1784 the numeric-coercion rule has exactly one definition', () => {
  test('utils/numericField exists and is the shared definition', () => {
    const { numericField } = require('../../utils/numericField');
    expect(typeof numericField).toBe('function');
  });

  test('no service defines its own numeric-coercion helper', () => {
    /**
     * The ratchet. Starts at ZERO offenders — no allowlist, deliberately, per
     * the #1235 note above. If this fails for a NEW helper, the fix is to call
     * `numericField` instead; if it fails as a false positive, tighten the
     * pattern rather than adding an exemption, because the first exemption is
     * how a ratchet stops ratcheting.
     */
    const offenders = [];

    for (const file of serviceFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(repoRoot, file);

      // Strip comments first. This file's own docblocks quote the very
      // expressions being banned, and so do the two services that were
      // consolidated — #1590's lesson, where a table-name scanner matched its
      // own explanatory comments and reported work already done as undone.
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');

      for (const match of code.matchAll(COERCION_HELPER)) {
        // A forwarder to the shared util is the correct shape, not an offence.
        if (/numericField\s*\(/.test(match[0])) continue;
        offenders.push(`${rel}: ${match[0].replace(/\s+/g, ' ').slice(0, 90)}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  test('the two consolidated services route through the shared util', () => {
    // Positive assertion, so the consolidation cannot be silently undone by
    // re-inlining the rule in a way the pattern above happens to miss.
    const waterfall = fs.readFileSync(
      path.join(repoRoot, 'services/waterfallAnalysisService.js'), 'utf8'
    );
    expect(waterfall).toMatch(/require\(['"]\.\.\/utils\/numericField['"]\)/);

    const body = waterfall.slice(waterfall.indexOf('static _shareCount'));
    const method = body.slice(0, body.indexOf('\n  }') + 4);
    // The forwarder delegates; it does not re-implement.
    expect(method).toMatch(/numericField\(/);
    expect(method).not.toMatch(/Number\.isFinite/);
  });
});

describe('#1784 the forwarder is equivalent to what it replaced', () => {
  /**
   * #1784 asked for this specifically, and it was the right thing to ask:
   * `numericField` takes an optional `fallback` while `_shareCount` did not,
   * and `numericField(x, undefined)` CAN return `undefined` rather than 0.
   *
   * The two are equivalent only because the forwarder passes no second
   * argument, so `arguments.length < 2` and `numericField` supplies its own 0.
   * That is a property of the call, not of the signature — a future edit adding
   * a second argument would change behaviour at 19 call sites at once, which is
   * exactly the near-miss #1779 recorded for `calculateMFNTerms` (a SAFE with
   * no cap becoming a cap of 0, which wins every `<` comparison).
   */
  const previousImplementation = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };

  const BOUNDARY_VALUES = [
    undefined, null, '', '  ', 'abc', NaN,
    Infinity, -Infinity, 'Infinity', '-Infinity', '1e400', 1e400,
    '1e3', '  5  ', '0x10', '1,000', '00123', ' 12 ',
    0, -0, 0.5, -5, '0', '500000', '2000000',
    [], [7], [1, 2], {}, true, false, 2 ** 53,
  ];

  test('agrees with the removed _shareCount on every boundary value', () => {
    const WaterfallAnalysisService = require('../../services/waterfallAnalysisService');
    const disagreements = [];

    for (const value of BOUNDARY_VALUES) {
      const now = WaterfallAnalysisService._shareCount(value);
      const before = previousImplementation(value);
      // Object.is, not ===, so -0 vs 0 is caught rather than silently equal.
      if (!Object.is(now, before)) {
        disagreements.push(`${JSON.stringify(value)}: ${before} -> ${now}`);
      }
    }

    expect(disagreements).toEqual([]);
  });

  test('ANTI-VACUITY: the boundary list contains values that are NOT numbers', () => {
    // Without this, a list of only well-formed numbers would make the test
    // above pass against any implementation at all.
    const nonNumeric = BOUNDARY_VALUES.filter((v) => !Number.isFinite(Number(v)));
    expect(nonNumeric.length).toBeGreaterThan(5);
  });

  test('the fallback parameter is still opt-in, not a default parameter', () => {
    /**
     * Pins #1779's deliberate `arguments.length` design. Rewritten as
     * `(value, fallback = 0)`, an explicit `numericField(x, undefined)` would
     * silently become 0 — which is what the forwarder's equivalence rests on
     * NOT happening when a caller means "absent stays absent".
     */
    const { numericField } = require('../../utils/numericField');

    expect(numericField('abc')).toBe(0);              // no argument -> 0
    expect(numericField('abc', undefined)).toBeUndefined(); // explicit -> undefined
    expect(numericField('abc', null)).toBeNull();
    expect(numericField('abc', -1)).toBe(-1);
    // And a real number ignores the fallback entirely.
    expect(numericField('42', -1)).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// Item 2 of #1784, which is NOT pure hygiene — measured, then not done
// ---------------------------------------------------------------------------

/**
 * #1784 asked for `capTableHealthService`'s inline `Number(x) || 0` pair to be
 * routed through `numericField` too, as hygiene. It is not hygiene: the two
 * disagree on six inputs, and the disagreement changes what the over-issuance
 * check reports.
 *
 * `Number(x) || 0` passes `Infinity` through (it is truthy), while
 * `numericField` collapses it to 0 by design — its docblock is explicit that
 * the finite check exists so `Infinity` "collapses to the fallback instead of
 * poisoning a sum". Correct for arithmetic; wrong for this comparison.
 *
 * Measured against the real check, `issued > authorized`:
 *
 *   issued            authorized   inline   numericField
 *   'Infinity'        '2000000'    FLAGS    silent        <- alarm lost
 *   '1e400'           '2000000'    FLAGS    silent        <- alarm lost
 *   '3000000'         'Infinity'   silent   FLAGS         <- false alarm
 *   '3000000'         '2000000'    FLAGS    FLAGS
 *   '500000'          '2000000'    silent   silent
 *
 * The first two rows are the ones that matter. A corrupted `issuedShares` of
 * `'Infinity'` currently raises the over-issuance issue — a loud, correct
 * alarm on a corrupt row — and routing it through `numericField` would make it
 * silent. Trading a false alarm for a missed one on a cap-table integrity
 * score is the wrong direction, and doing it inside a PR labelled hygiene is
 * worse.
 *
 * So item 2 is deliberately NOT done, and this test pins both the current
 * behaviour and the reason, so the next person reading #1784 does not
 * "complete" it without seeing the tradeoff.
 */
describe('#1784 item 2: capTableHealth keeps its inline form, deliberately', () => {
  const { numericField } = require('../../utils/numericField');
  const inline = (x) => Number(x) || 0;

  test('the two forms disagree on Infinity-like values', () => {
    // The premise. If they agreed, item 2 would be the pure hygiene it was
    // filed as, and should simply be done.
    const disagreements = [Infinity, -Infinity, 'Infinity', '1e400', 1e400, -0]
      .filter((v) => !Object.is(inline(v), numericField(v)));

    expect(disagreements.length).toBeGreaterThan(0);
  });

  test('switching would SILENCE an over-issuance alarm on a corrupt row', () => {
    // The consequence, asserted rather than described.
    const corrupt = { issuedShares: 'Infinity', authorizedShares: '2000000' };

    const flaggedToday = inline(corrupt.issuedShares) > inline(corrupt.authorizedShares);
    const flaggedAfter = numericField(corrupt.issuedShares) > numericField(corrupt.authorizedShares);

    expect(flaggedToday).toBe(true);
    expect(flaggedAfter).toBe(false);
  });

  test('capTableHealthService therefore still uses the inline form', () => {
    // Pins the decision. If someone routes it through `numericField`, this
    // fails and sends them to the reasoning above rather than letting a
    // behaviour change land as hygiene.
    const src = fs.readFileSync(
      path.join(repoRoot, 'services/capTableHealthService.js'), 'utf8'
    );
    const inlineUses = src.match(INLINE_COERCION) || [];
    expect(inlineUses.length).toBeGreaterThanOrEqual(2);
  });

  test('CONTROL: both forms still agree on the normal string-number case #1220 fixed', () => {
    // The thing #1220 was actually about must be unaffected either way, so
    // this is not an argument for leaving #1220's bug unfixed.
    expect(inline('500000')).toBe(500000);
    expect(numericField('500000')).toBe(500000);
    expect(inline('500000') > inline('2000000')).toBe(false);
    expect(numericField('500000') > numericField('2000000')).toBe(false);
  });
});
