'use strict';

/**
 * Resolve-then-spread guard — the #1128 shape, generalised
 *
 * THE BUG THIS PREVENTS
 *
 * A handler resolves the company server-side, then spreads the raw request
 * body OVER it, putting the client's value straight back:
 *
 *     const companyId = resolveTargetCompanyId(req);     // correct
 *     await Model.create({ companyId, ...req.body });    // UNDONE
 *
 * Found by the other backend agent in `createModel` during #1128. Their
 * framing is the important part: **this is worse than not resolving at all**,
 * because the resolve is exactly what makes a reviewer stop reading. The
 * handler scans as fixed.
 *
 * WHY ORDER IS THE WHOLE SIGNAL
 *
 * In a JS object literal, later keys win. So the two orders have opposite
 * security properties and look nearly identical:
 *
 *     { companyId, ...req.body }    // client value WINS   <- the bug
 *     { ...req.body, companyId }    // resolved value WINS <- correct
 *
 * Line proximity is not the signal and neither is co-occurrence: 20 files both
 * resolve a company and spread req.body somewhere, and nearly all are fine.
 * The signal is specifically a spread positioned AFTER a companyId key inside
 * the SAME object literal.
 *
 * CURRENT STATE
 *
 * All 8 live instances are in the SAFE order. This guard therefore prevents a
 * regression rather than recording debt — which is the right time to add one,
 * while the count is zero and the ledger cannot quietly grow.
 *
 * SCOPE, STATED HONESTLY
 *
 * This matches a single-line-ish object literal containing both tokens. It
 * does NOT catch:
 *   - a spread into a variable that is later passed to create/update,
 *   - `Object.assign(record, req.body)`,
 *   - a nested literal more than one brace deep,
 *   - the same shape with a tenancy ALIAS (ownerCompany, ParentCompanyID) —
 *     those are checked too, but only where they appear literally.
 *
 * So it is a tripwire for the common spelling, not a proof of absence. Saying
 * so because three detection methods today found less than they appeared to
 * (role sets missing bare strings, a NUL byte hiding a whole file, and a
 * static import check that could not see a runtime ReferenceError).
 */

const { execSync } = require('child_process');
const fs = require('fs');

const TENANCY_KEYS = ['companyId', 'ownerCompany', 'ownerCompanyId', 'ParentCompanyID', 'parentCompanyId'];

/**
 * Issue #1635: the matching logic, as a PURE function of one file's source.
 *
 * Split out of findUnsafeSpreads so the anti-vacuity cases below can feed it a
 * sample and assert on what it actually returns. They previously could not:
 * findUnsafeSpreads takes no arguments and does its own `grep` + `readFileSync`,
 * so there was nowhere to put a sample, and the two cases named "detects the
 * unsafe order" / "does not flag the safe order" ended up reimplementing
 * `indexOf` inline and never calling the detector at all. They asserted that
 * `"…{ companyId, ...req.body }"` has `...req.body` at a later string index
 * than `companyId` — a fact about two string constants, true whether or not
 * this detector exists, works, or has been deleted.
 *
 * That is precisely the failure their own comments named ("would pass just as
 * happily against a broken matcher — which is how the #1033 detector's first
 * implementation looked correct while never firing"), and naming it without
 * checking for it is worse than omitting the cases: it tells the next reader
 * the detector is pinned when nothing pins it but the live sweep, which is
 * green both when the matcher works and when it returns [] unconditionally.
 *
 * Object literals that contain BOTH a req.body spread and a tenancy key, with
 * the spread positioned after the key — i.e. the client value wins.
 */
const findUnsafeSpreadsInSource = (src, rel = '<sample>') => {
  const unsafe = [];
  // Non-nested object literals only — deliberately conservative, see scope note.
  const literals = src.match(/\{[^{}]*\.\.\.req\.body[^{}]*\}/gs) || [];
  for (const lit of literals) {
    const spreadAt = lit.indexOf('...req.body');
    for (const key of TENANCY_KEYS) {
      // Issue #1635: WHOLE-IDENTIFIER match, not indexOf.
      //
      // The per-alias cases added for #1635 caught this immediately on their
      // first run: `ownerCompanyId` contains `ownerCompany` as a prefix, so a
      // plain indexOf matched both aliases in one literal and the detector
      // reported the same site twice —
      //   ["'ownerCompany' then ...req.body", "'ownerCompanyId' then ...req.body"]
      // for a literal naming only `ownerCompanyId`. Harmless today because the
      // live sweep only asserts the list is EMPTY, but it misattributes the
      // alias in the failure message a future engineer has to act on, and it
      // would have double-counted had the assertion ever become a count.
      //
      // The old inline-indexOf self-tests could not have surfaced this: they
      // never ran the matcher, and only ever used `companyId`, which has no
      // prefix relative among the aliases.
      const keyAt = lit.search(new RegExp(`(?<![A-Za-z0-9_$])${key}(?![A-Za-z0-9_$])`));
      if (keyAt === -1) continue;
      // Later keys win, so a spread AFTER the tenancy key re-admits the
      // client's value and undoes the server-side resolve.
      if (spreadAt > keyAt) {
        const line = src.slice(0, src.indexOf(lit)).split('\n').length;
        unsafe.push(`${rel}:${line} — '${key}' then ...req.body (client value wins)`);
      }
    }
  }
  return unsafe;
};

/** The I/O half: enumerate the files, delegate the matching. */
const findUnsafeSpreads = () => {
  const files = execSync(
    "grep -rl '\\.\\.\\.req\\.body' controllers/ services/ routes/ 2>/dev/null || true",
    { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
  ).toString().trim().split('\n').filter(Boolean);

  return files.flatMap((rel) => findUnsafeSpreadsInSource(fs.readFileSync(rel, 'utf8'), rel));
};

describe('resolve-then-spread guard (#1128 shape)', () => {
  it('finds files to inspect, so the grep still works', () => {
    // Anti-vacuity. If the pattern or paths ever stop matching, every
    // assertion below passes while measuring nothing — the exact failure that
    // let Form A/B miss the destructured overrides and let a NUL byte hide a
    // whole file from a sweep.
    const files = execSync(
      "grep -rl '\\.\\.\\.req\\.body' controllers/ services/ routes/ 2>/dev/null || true",
      { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
    ).toString().trim().split('\n').filter(Boolean);

    expect(files.length).toBeGreaterThan(5);
  });

  it('no object literal spreads req.body over a resolved tenancy key', () => {
    // Currently zero. Keeping it at zero is the point: a spread that lands
    // after the tenancy key silently reinstates the client's company on a
    // write path.
    expect(findUnsafeSpreads()).toEqual([]);
  });

  // Issue #1635: these two now call the real matcher. Previously they computed
  // `indexOf` on a string literal and asserted on that, so they certified
  // nothing — see the note on findUnsafeSpreadsInSource.
  it('detects the unsafe order when it is present', () => {
    // Proves the detector is not vacuously empty. Without this, the assertion
    // above would pass just as happily against a broken matcher — which is how
    // the #1033 detector's first implementation looked correct while never
    // firing.
    const found = findUnsafeSpreadsInSource('await Model.create({ companyId, ...req.body });');

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("'companyId' then ...req.body");
  });

  it('does not flag the safe order', () => {
    // The opposite vacuity: a detector that flagged both orders would satisfy
    // the case above while being useless.
    expect(findUnsafeSpreadsInSource('await Model.create({ ...req.body, companyId });')).toEqual([]);
  });

  // Issue #1635: one case per TENANCY_KEYS entry. Only `companyId` appeared in
  // any sample before, so a typo in the other four — each a real alias this
  // detector is supposed to cover — would have been invisible. These are the
  // spellings resourceCompanyId actually READS, so a key the detector misses
  // is a key a caller can use to win the merge.
  describe('covers every tenancy alias, not just companyId', () => {
    it.each(TENANCY_KEYS)('flags the unsafe order for %s', (key) => {
      const found = findUnsafeSpreadsInSource(`await Model.create({ ${key}, ...req.body });`);

      expect(found).toHaveLength(1);
      expect(found[0]).toContain(`'${key}' then ...req.body`);
    });

    it.each(TENANCY_KEYS)('leaves the safe order alone for %s', (key) => {
      expect(findUnsafeSpreadsInSource(`await Model.create({ ...req.body, ${key} });`)).toEqual([]);
    });

    it('the alias list is non-empty, so the cases above are not vacuous', () => {
      // it.each over an empty array silently runs zero tests and reports green
      // — the #1355 shape. Pin the count so shrinking the list is deliberate.
      expect(TENANCY_KEYS.length).toBeGreaterThanOrEqual(5);
    });
  });

  // Issue #1635: a literal carrying NO tenancy key must not be flagged, and a
  // literal carrying no spread must not be either. Without these, a matcher
  // that flagged every object literal it saw would still satisfy every case
  // above.
  it('ignores a req.body spread with no tenancy key in the literal', () => {
    expect(findUnsafeSpreadsInSource('await Model.create({ name, ...req.body });')).toEqual([]);
  });

  it('ignores a tenancy key with no req.body spread', () => {
    expect(findUnsafeSpreadsInSource('await Model.create({ companyId, name });')).toEqual([]);
  });

  // Issue #1635: pins the prefix-collision fix the per-alias cases exposed.
  // `ownerCompanyId` contains `ownerCompany`, so a plain indexOf reported one
  // site under two aliases. Also pins the inverse — a key must still be found
  // when it is genuinely present alongside its prefix-relative.
  it('does not misattribute a prefix-relative alias (ownerCompany vs ownerCompanyId)', () => {
    const found = findUnsafeSpreadsInSource('Model.create({ ownerCompanyId, ...req.body });');

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("'ownerCompanyId' then");
    expect(found.join('\n')).not.toContain("'ownerCompany' then");
  });

  it('still flags a key embedded in a longer identifier only as itself', () => {
    // `notACompanyIdField` must not register as `companyId`.
    expect(findUnsafeSpreadsInSource('Model.create({ notACompanyIdField, ...req.body });')).toEqual([]);
  });

  it('reports the file and line it was given', () => {
    const src = ['// line 1', '// line 2', 'Model.create({ companyId, ...req.body });'].join('\n');
    const found = findUnsafeSpreadsInSource(src, 'controllers/sample.js');

    expect(found).toHaveLength(1);
    expect(found[0]).toContain('controllers/sample.js:3');
  });
});
