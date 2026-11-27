'use strict';

/**
 * companyId-override guard
 *
 * WHY THIS EXISTS — and why it is a SEPARATE test from the route guard
 *
 * There are two distinct systemic bug classes in this codebase, and conflating
 * them is why the second one kept being rediscovered:
 *
 *   Class 1 (tests/security/companyScopingRouteGuard.test.js): a route resolves
 *   a record by id and never checks whose company it belongs to. That is a
 *   BEHAVIOURAL property — you can only see it by driving the route — so it is
 *   tested at runtime.
 *
 *   Class 2 (this file, #950): a handler lets a CLIENT-SUPPLIED companyId
 *   override the authenticated user's own, with no role check:
 *
 *       const companyId = req.query.companyId || req.user?.companyId;
 *
 *   The query param wins. Any caller the route's hasRole() gate admits — down
 *   to `employee` and `service_provider` on some routes — reads another
 *   tenant's data by passing `?companyId=<other company>`. #948 is this exact
 *   line in getAllStakeholders, on one of the most sensitive datasets on the
 *   platform (the full stakeholder roster: names, roles, status, founders,
 *   employees, advisors, board members).
 *
 * Class 2 is a SYNTACTIC property, which makes it reliably detectable by
 * reading source — unlike Class 1, where a source-text assertion produced 433
 * false positives out of 560 routes and flagged the best-written fixes as
 * failures (handlers that delegate to `assertCompanyOwnership` never mention
 * `companyId` in the handler body). So Class 2 gets a static guard and Class 1
 * gets a runtime one. Using the right tool per class is the whole point.
 *
 * THE CANONICAL FIX
 *
 * `resolveTargetCompanyId(req)` in middleware/companyScope.js already
 * implements the correct precedence: an admin-tier caller may target another
 * company deliberately, everyone else is pinned to their JWT companyId. That is
 * what #795 used to fix documentController and dataRoomController, and it is
 * the replacement this guard steers new code toward:
 *
 *       const companyId = resolveTargetCompanyId(req);   // not `||`
 *
 * READING A FAILURE
 *
 * The failure names each file:line still using the raw override. Replace the
 * expression with `resolveTargetCompanyId(req)` (importing it from
 * middleware/companyScope), or — if the handler genuinely must accept an
 * arbitrary companyId — add it to ACCEPTED with a reason naming why. A vague
 * reason is rejected by an assertion below, because a permissive allowlist
 * defeats the guard.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SCAN_DIRS = ['controllers', 'routes', 'services'];

/**
 * The pattern: a companyId taken from the request, falling back to the user's
 * own. The fallback is what makes it look safe — it is not, because the
 * client-supplied value takes precedence.
 *
 * Two spellings, both real. The `||` form was the one swept in #950; the
 * if/else form escaped that pass entirely and was found by hand in
 * customReportController (#916), so both are matched now:
 *
 *     const companyId = req.query.companyId || req.user?.companyId;   // A
 *
 *     if (req.query.companyId) {                                      // B
 *       query.companyId = req.query.companyId;
 *     } else if (user.companyId) { ... }
 *
 * Form B is matched on its `if (req.query.companyId)` guard line, which is
 * specific enough in this codebase to avoid false positives while catching the
 * shape. A legitimate use pairs the param with a role check instead, which does
 * not match either form.
 */
/**
 * Form C added for #1041/#1042: the DESTRUCTURED override.
 *
 *     const { companyId } = req.query;          // earlier line
 *     const scoped = companyId || req.user?.companyId;   // <- no `query.` here
 *
 * Forms A and B both require a literal `req.query.companyId` / `query.companyId`
 * on the override line. Both #1041 and #1042 destructured first, so the
 * override line was a BARE identifier and matched neither — the guard passed
 * with an empty ledger while two live overrides remained.
 *
 * That is the same failure mode as #1081 (role sets matched, bare string
 * comparisons missed): the pattern matched one SPELLING of the property rather
 * than the property. Form C matches `companyId || req.user`, which is the
 * override regardless of how companyId got its value.
 *
 * Deliberately anchored on `|| req.user` rather than on `companyId` alone, so
 * it describes the fallback-to-caller shape and not every mention of the word.
 */
/**
 * Issue #1815: every `.` here accepts `?.` as well.
 *
 * This pattern previously required a LITERAL `req.query.companyId`, and by the
 * time every site it was built for had been fixed the codebase had moved to
 * optional chaining. So it matched ZERO live code repo-wide while the suite
 * stayed green:
 *
 *     files scanned                      587
 *     OVERRIDE_PATTERN hits                8   <- all 8 in COMMENTS
 *     hits in live code                    0
 *
 *     req.query?.companyId || req.user?.companyId   <- could not match
 *     req.query.companyId  || req.user.companyId    <- the only form it saw
 *
 * A reintroduced #950 override written in today's prevailing style landed with
 * this guard passing. That class produced #834, #843, #950, #988, #989, #1003,
 * #1018, #1041 and #1042, so it is not a hypothetical shape.
 *
 * `D` below is "a dot, optionally a safe-navigation dot". Written once rather
 * than spelled out at each of the eleven positions, because the previous
 * version's failure was a missing `?` at one position among many.
 */
const D = '\\s*\\??\\.\\s*';
const OVERRIDE_PATTERN = new RegExp(
  // Form A: req.query.companyId || req.user
  `req${D}(?:query|body|params)${D}companyId\\s*\\|\\|\\s*req${D}user`
  // Form B: a destructured `query`/`body` local
  + `|(?:^|[^.\\w])(?:query|body)${D}companyId\\s*\\|\\|\\s*req${D}user`
  // Form C: a bare `if (req.query.companyId) {` scope widening
  + `|^\\s*(?:\\}\\s*else\\s+)?if\\s*\\(\\s*req${D}(?:query|body)${D}companyId\\s*\\)\\s*\\{?\\s*$`
  // Form D: a bare identifier destructured on an earlier line
  + `|(?:^|[^.\\w])companyId\\s*\\|\\|\\s*req${D}user`
);

/**
 * Occurrences that are legitimate, each with a reason that names WHY.
 *
 * The bar is high and deliberately visible. "Legacy" or "not sure" is not an
 * acceptable reason — if you are not confident an occurrence belongs here, it
 * is a finding: fix it or file an issue rather than allowlisting it to make
 * this test green.
 *
 * Keyed by `relative/path.js`, value is an array of reasons (one per expected
 * occurrence in that file) so the count is pinned too — adding a NEW occurrence
 * to an allowlisted file still fails.
 */
const ACCEPTED = {
  // resolveTargetCompanyId itself IS the admin-aware implementation this guard
  // steers callers toward; the expression inside it is the correct one.
  'middleware/companyScope.js': 1,
};

/**
 * KNOWN_UNFIXED — a ratchet, not an allowlist.
 *
 * This held the occurrences that existed when the guard was introduced
 * (2026-11-26) so it could merge green while the backlog was worked down. The
 * #950 sweep has since emptied it: every occurrence was replaced with
 * resolveTargetCompanyId(req).
 *
 * It is kept as an empty object, rather than deleted, so the mechanism stays
 * documented — if this pattern ever needs a temporary baseline again, the shape
 * and the one-way rule are already here. A COUNT per file, never a blanket
 * exemption.
 *
 * Do NOT add new entries here. A newly written override is a bug, not a
 * baseline — the guard exists to stop exactly that.
 */
const KNOWN_UNFIXED = {
  // Issue #1041/#1042: Form C (the DESTRUCTURED override) was added to the
  // pattern and immediately found 5 genuine overrides that Forms A and B could
  // not see, because the override line is a bare identifier:
  //
  //     const { companyId } = req.query;                    // earlier line
  //     const scoped = companyId || req.user?.companyId;    // no `query.` here
  //
  // These are REAL and each one lets a caller name another company. They are
  // recorded as dated debt rather than swept blind, because #1007's
  // taxDocumentController and SPV.js regressions came from exactly that —
  // changing many role/scope sites at once without checking each for a
  // legitimate narrower purpose. securityIssuanceController's occurrence turned
  // out to be correctly admin-gated, which is the proof that this list needs
  // reading one site at a time.
  //
  // ONE-WAY: lower a count when a site is fixed; never raise one.
  //
  // #1126 UPDATE: all 5 genuine overrides are fixed and their entries deleted
  // (accountantController, dataRoomController, safeController,
  // scenarioFundraiseController, vestingScheduleController). Only the
  // admin-gated securityIssuanceController occurrence remains below — the
  // ratchet tightened from 5 to 0 real sites, which is what it is for.

  // NOT a bug — recorded here rather than in ACCEPTED because that list is
  // deliberately restricted to the canonical resolver alone, and weakening
  // that assertion to make room would damage the guard. #876 already made this
  // site admin-aware; the expression Form C matches sits INSIDE a ternary
  // gated on `isAdmin`:
  //
  //     const scopedCompanyId = isAdmin ? (companyId || req.user?.companyId)
  //                                     : req.user?.companyId;
  //
  // so a non-admin never reaches the client value. Lowering this entry means
  // rewriting the ternary to use resolveTargetCompanyId, which is tidier but
  // not a security fix. Flagged so nobody "fixes" it expecting a vulnerability.
  'controllers/securityIssuanceController.js': 1,

  // The #950 sweep itself is complete — all 30 of ITS occurrences across 24
  // files were
  // comfort.
  //
  // Do NOT add entries here. A newly written override is a bug, not a baseline:
  // the guard exists to fail on it immediately.
};

function walk(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walk(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      acc.push(full);
    }
  }
  return acc;
}

function findOccurrences() {
  const hits = [];
  for (const dir of SCAN_DIRS) {
    for (const file of walk(path.join(ROOT, dir))) {
      const rel = path.relative(ROOT, file);
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        // Skip comments — a comment explaining the bug is not the bug.
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
        if (OVERRIDE_PATTERN.test(line)) {
          hits.push({ file: rel, line: i + 1, text: trimmed.slice(0, 120) });
        }
      });
    }
  }
  return hits;
}

/**
 * Issue #1815: the ledger's upper bound, so the reporting assertion is
 * two-sided instead of the `>= 0` tautology it used to be. Lower it when a
 * site is fixed; never raise it — a newly written override is a bug, not a
 * baseline.
 *
 * A LITERAL, deliberately. My first version computed it from KNOWN_UNFIXED
 * itself, which makes `sum(KNOWN_UNFIXED) <= LEDGER_CEILING` true for every
 * possible ledger — the identical tautology this issue exists to remove, just
 * spelled with more arithmetic. A ceiling has to be stated independently of
 * the thing it bounds or it is not a ceiling.
 */
const LEDGER_CEILING = 1;

const occurrences = findOccurrences();

describe('companyId-override guard (#950)', () => {
  it('keeps the accepted list minimal and the ratchet one-way', () => {
    // Only the canonical resolver itself is permanently accepted. Everything
    // else lives in KNOWN_UNFIXED, which is a debt ledger to burn down.
    expect(Object.keys(ACCEPTED)).toEqual(['middleware/companyScope.js']);

    for (const count of Object.values(KNOWN_UNFIXED)) {
      expect(typeof count).toBe('number');
      expect(count).toBeGreaterThan(0);
    }
  });

  it('introduces no NEW client-supplied companyId override', () => {
    const counts = {};
    for (const o of occurrences) {
      counts[o.file] = (counts[o.file] || 0) + 1;
    }

    const regressions = [];
    for (const [file, count] of Object.entries(counts)) {
      const budget = (ACCEPTED[file] || 0) + (KNOWN_UNFIXED[file] || 0);
      if (count > budget) {
        regressions.push(
          `${file}: ${count} occurrence(s), baseline allows ${budget}`
        );
      }
    }

    if (regressions.length) {
      const detail = occurrences
        .filter((o) => regressions.some((r) => r.startsWith(`${o.file}:`)))
        .map((o) => `${o.file}:${o.line}  ${o.text}`);
      // eslint-disable-next-line no-console
      console.error(
        '\nNew client-supplied companyId override(s) introduced:\n  '
        + regressions.join('\n  ')
        + '\n\n'
        + detail.join('\n  ')
        + '\n\nReplace with `resolveTargetCompanyId(req)` from '
        + 'middleware/companyScope — it honours a caller-supplied companyId for '
        + 'admin tiers only and pins everyone else to their own company. See '
        + '#795 (documentController, dataRoomController) for the precedent.\n'
      );
    }

    expect(regressions).toEqual([]);
  });

  it('reports remaining #950 debt, and the ledger may only shrink', () => {
    const remaining = Object.values(KNOWN_UNFIXED).reduce((a, b) => a + b, 0);
    // eslint-disable-next-line no-console
    console.log(
      `[companyId override guard] ${remaining} known override(s) across `
      + `${Object.keys(KNOWN_UNFIXED).length} file(s) still to fix (#950)`
    );
    // Issue #1815: this was `expect(remaining).toBeGreaterThanOrEqual(0)` — the
    // tautology #1235 part (1) removed from companyScopingRouteGuard, which
    // cannot fail for any value. Two-sided now: the ledger may shrink (and the
    // ceiling must be lowered with it) but never grow.
    expect(remaining).toBeLessThanOrEqual(LEDGER_CEILING);
  });

  /**
   * Issue #1815: THE FLOOR MUST BE ON THE DETECTOR'S OUTPUT, NOT ON ITS INPUT.
   *
   * This case used to assert `scanned > 200` — the number of FILES WALKED. It
   * read 587 and passed happily while `OVERRIDE_PATTERN` matched zero live
   * lines, because the file walk was perfectly healthy and the matcher was
   * dead. Its own comment said "this suite would go green while proving
   * nothing", which is precisely the state it failed to detect.
   *
   * An anti-vacuity floor has to measure the thing that can break. The file
   * walk cannot silently stop; a regex can silently stop matching. So the floor
   * is now: the pattern must still find the occurrence the ledger says exists.
   *
   * Modelled on businessIdResolutionGuard, which derives its cases by parsing
   * databaseAdapter.js and THROWS rather than yielding zero.
   */
  it('the detector still matches real code, not just comments', () => {
    const scanned = SCAN_DIRS.reduce((n, d) => n + walk(path.join(ROOT, d)).length, 0);
    expect(scanned).toBeGreaterThan(200);

    // The load-bearing half. If the pattern ages out again — a new syntax, a
    // refactor of how tenancy is read — this goes red instead of the suite
    // quietly covering nothing.
    expect(occurrences.length).toBeGreaterThan(0);

    // And specifically the site the ledger accounts for. A pattern that
    // matched something ELSE while losing this one would still pass the
    // count check above.
    const ledgered = Object.keys(KNOWN_UNFIXED);
    expect(ledgered.length).toBeGreaterThan(0);
    for (const file of ledgered) {
      expect(occurrences.some((o) => o.file === file)).toBe(true);
    }
  });

  it('matches the optional-chaining spelling, which is what aged it out', () => {
    // A direct regression test for #1815 rather than a property of the tree:
    // if someone re-narrows the pattern, this fails even if the repo happens
    // to contain no `?.` override at that moment.
    expect(OVERRIDE_PATTERN.test('const c = req.query?.companyId || req.user?.companyId;')).toBe(true);
    expect(OVERRIDE_PATTERN.test('const c = req.body?.companyId || req.user?.companyId;')).toBe(true);
    expect(OVERRIDE_PATTERN.test('const c = req.params?.companyId || req.user?.companyId;')).toBe(true);
    // The old literal form must keep matching too — this is a widening, not a
    // replacement.
    expect(OVERRIDE_PATTERN.test('const c = req.query.companyId || req.user.companyId;')).toBe(true);
    // And it must still NOT match the canonical resolver's own shape, or the
    // guard fires on correct code and gets allowlisted into uselessness.
    expect(OVERRIDE_PATTERN.test('const c = resolveTargetCompanyId(req);')).toBe(false);
    expect(OVERRIDE_PATTERN.test('const c = req.user?.companyId || null;')).toBe(false);
  });
});

module.exports = { findOccurrences, OVERRIDE_PATTERN, ACCEPTED };
