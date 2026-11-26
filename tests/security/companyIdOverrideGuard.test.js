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
const OVERRIDE_PATTERN =
  /req\s*\.\s*(?:query|body|params)\s*\.\s*companyId\s*\|\|\s*req\s*\.\s*user|(?:^|[^.\w])(?:query|body)\s*\.\s*companyId\s*\|\|\s*req\s*\.\s*user|^\s*(?:\}\s*else\s+)?if\s*\(\s*req\s*\.\s*(?:query|body)\s*\.\s*companyId\s*\)\s*\{?\s*$|(?:^|[^.\w])companyId\s*\|\|\s*req\s*\.\s*user/;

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

  it('reports remaining #950 debt so the ratchet is visible', () => {
    const remaining = Object.values(KNOWN_UNFIXED).reduce((a, b) => a + b, 0);
    // eslint-disable-next-line no-console
    console.log(
      `[companyId override guard] ${remaining} known override(s) across `
      + `${Object.keys(KNOWN_UNFIXED).length} file(s) still to fix (#950)`
    );
    // Only asserts the ratchet is wired, not a particular debt level.
    expect(remaining).toBeGreaterThanOrEqual(0);
  });

  it('scans a meaningful surface rather than passing vacuously', () => {
    // If the scan silently stopped finding files, this suite would go green
    // while proving nothing. Assert the surface is still being walked.
    const scanned = SCAN_DIRS.reduce((n, d) => n + walk(path.join(ROOT, d)).length, 0);
    expect(scanned).toBeGreaterThan(200);
  });
});

module.exports = { findOccurrences, OVERRIDE_PATTERN, ACCEPTED };
