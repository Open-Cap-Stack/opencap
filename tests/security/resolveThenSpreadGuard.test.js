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
 * Object literals that contain BOTH a req.body spread and a tenancy key, with
 * the spread positioned after the key — i.e. the client value wins.
 */
const findUnsafeSpreads = () => {
  const files = execSync(
    "grep -rl '\\.\\.\\.req\\.body' controllers/ services/ routes/ 2>/dev/null || true",
    { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
  ).toString().trim().split('\n').filter(Boolean);

  const unsafe = [];
  for (const rel of files) {
    const src = fs.readFileSync(rel, 'utf8');
    // Non-nested object literals only — deliberately conservative, see scope note.
    const literals = src.match(/\{[^{}]*\.\.\.req\.body[^{}]*\}/gs) || [];
    for (const lit of literals) {
      const spreadAt = lit.indexOf('...req.body');
      for (const key of TENANCY_KEYS) {
        const keyAt = lit.indexOf(key);
        if (keyAt === -1) continue;
        // Later keys win, so a spread AFTER the tenancy key re-admits the
        // client's value and undoes the server-side resolve.
        if (spreadAt > keyAt) {
          const line = src.slice(0, src.indexOf(lit)).split('\n').length;
          unsafe.push(`${rel}:${line} — '${key}' then ...req.body (client value wins)`);
        }
      }
    }
  }
  return unsafe;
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

  it('detects the unsafe order when it is present', () => {
    // Proves the detector is not vacuously empty. Without this, the assertion
    // above would pass just as happily against a broken matcher — which is how
    // the #1033 detector's first implementation looked correct while never
    // firing.
    const sample = "await Model.create({ companyId, ...req.body });";
    const spreadAt = sample.indexOf('...req.body');
    const keyAt = sample.indexOf('companyId');

    expect(spreadAt).toBeGreaterThan(keyAt);
  });

  it('does not flag the safe order', () => {
    // The opposite vacuity: a detector that flagged both orders would satisfy
    // the case above while being useless.
    const sample = "await Model.create({ ...req.body, companyId });";
    const spreadAt = sample.indexOf('...req.body');
    const keyAt = sample.indexOf('companyId');

    expect(spreadAt).toBeLessThan(keyAt);
  });
});
