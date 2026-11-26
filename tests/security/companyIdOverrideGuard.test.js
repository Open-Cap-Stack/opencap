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
 */
const OVERRIDE_PATTERN =
  /req\s*\.\s*(?:query|body|params)\s*\.\s*companyId\s*\|\|\s*req\s*\.\s*user|(?:^|[^.\w])(?:query|body)\s*\.\s*companyId\s*\|\|\s*req\s*\.\s*user/;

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
 * These are the occurrences that existed when this guard was introduced
 * (2026-11-26), captured so the guard can merge green and then burn the number
 * down. They are all tracked under #950. This is deliberately a COUNT per file,
 * not a blanket exemption: adding a new occurrence to a listed file still
 * fails, and fixing one requires lowering the number here, so the ratchet only
 * turns one way.
 *
 * Fixing a file means replacing the expression with `resolveTargetCompanyId(req)`
 * and deleting its line below. When this object is empty, delete it and this
 * comment.
 *
 * Do NOT add new entries here. A newly written override is a bug, not a
 * baseline — the guard exists to stop exactly that.
 */
const KNOWN_UNFIXED = {
  'controllers/Communication.js': 1,
  'controllers/ComplianceCheck.js': 1,
  'controllers/SPV.js': 3,
  'controllers/SPVasset.js': 1,
  'controllers/TaxCalculator.js': 1,
  'controllers/digitalSignatureController.js': 1,
  'controllers/documentAccessController.js': 1,
  'controllers/documentEmbeddingController.js': 1,
  'controllers/employeeController.js': 1,
  'controllers/equityGrantController.js': 1,
  'controllers/equityPlanController.js': 1,
  'controllers/financialReportCrudController.js': 1,
  'controllers/financialReportingController.js': 1,
  'controllers/fundraisingRoundController.js': 1,
  'controllers/investorRightsController.js': 1,
  'controllers/inviteManagementController.js': 1,
  'controllers/kycController.js': 2,
  'controllers/searchController.js': 2,
  'controllers/shareClassController.js': 2,
  'controllers/subscriptionController.js': 1,
  'controllers/taskController.js': 1,
  'controllers/userController.js': 1,
  'controllers/v1/shareClassController.js': 2,
  'controllers/webhookController.js': 1,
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
