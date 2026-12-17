'use strict';

/**
 * Issue #1033 — the STATIC half of a leak with no greppable signature.
 *
 *     JSON.stringify({ companyId: undefined })   // => '{}'
 *
 * So `databaseAdapter.find(MODEL, { companyId })` with an undefined binding
 * sends a filter carrying NO constraint and matches every tenant's rows. The
 * call site reads as correctly scoped: there is no guard clause, no fallback
 * literal, nothing for a reviewer to catch.
 *
 * ================================================================
 * WHY THIS FILE EXISTS WHEN THE RUNTIME DETECTOR ALREADY DOES
 * ================================================================
 *
 * `unscopedTenancyFilterDetector.test.js` pins a detector inside the adapter
 * (#1447, extended to `count` in #2106). That detector is the right mitigation
 * and it covers all five read entry points. But it is a RUNTIME instrument, and
 * a runtime instrument can only report a site that a test or a user actually
 * executed. It says nothing about the call site nobody exercised tonight.
 *
 * #1033 asks for an inventory. The runtime detector builds that inventory from
 * traffic; this file builds it from the source. The two are complements, not
 * duplicates, and the distinction matters in a specific way:
 *
 *   - the detector fires on the shape AS EXECUTED, so it is authoritative about
 *     severity (it caught the quota reads in #2106) but silent about coverage;
 *   - this ledger enumerates the shape AS WRITTEN, so it is authoritative about
 *     coverage but says nothing about whether a given line is ever reached.
 *
 * The leak #1033 reports is a WRITTEN property. A site can be dormant for a
 * release and then leak the first time an unauthenticated path reaches it —
 * which is exactly how #1028's handler survived three passes over one file
 * (#988 fixed one function, #1030 fixed another, #1033 found the third).
 *
 * ================================================================
 * WHAT THIS FILE IS, AND IS NOT
 * ================================================================
 *
 * It is a LEDGER with a ratchet, in the shape #1748 established and
 * #1906's undeclaredFieldReadLedger refined — NOT a demand that 64 call sites
 * be fixed in this PR.
 *
 * Grandfathering is deliberate and is the only honest option here. Deciding
 * whether a given site needs `if (!companyId) throw`, a 403, or is a legitimate
 * platform-wide read by `super_admin` is a per-call-site product judgment — the
 * same judgment `modelTenancyLedger` (#1188) refused to make mechanically for
 * 34 models, for the same stated reason: a wrong default here converts a
 * confidentiality bug into an availability one.
 *
 * What the ratchet buys, which prose cannot:
 *   - upward, a NEW unguarded site fails the build, so the population cannot
 *     grow silently while the issue sits open;
 *   - downward, fixing one without moving it out of the ledger ALSO fails, so
 *     a stale ceiling cannot masquerade as progress. The numeric ledger's own
 *     header documents making that exact mistake twice in one night.
 *
 * ================================================================
 * HOW THE DETECTOR WAS VALIDATED — WHICH MATTERS MORE THAN THE COUNT
 * ================================================================
 *
 * A static scan for this family is the thing that killed the first draft of the
 * companyId route guard, where grepping handler source for /companyId/ flagged
 * 433 of 560 routes INCLUDING the best-written fixes, because they delegate
 * through helpers. `businessIdResolutionGuard` records the same lesson, and
 * `modelTenancyLedger` records its opposite twin: a zero-primitives grep cannot
 * tell "missing check" from "nothing to check".
 *
 * So the classifier here was built against measured false positives, not
 * assumed correct. FOUR were found, each a distinct structural gap rather than
 * a typo, and each is regression-pinned below:
 *
 *   1. `controllers/exportController.js` — SIX sites, all flagged by the first
 *      draft, all correct. They delegate to `refuseIfNoCompanyScope(req,res)`,
 *      which 403s before the read. A guard in a DIFFERENT function is still a
 *      guard; only the delegated-guard vocabulary sees it.
 *   2. `controllers/userController.js:529` — `{ companyId: user.companyId }` is
 *      not shorthand at all. An explicit value cannot evaporate from a
 *      shorthand binding, so the whole family is inapplicable.
 *   3. `controllers/equityGrantController.js:247` — guarded by `!companyId`
 *      inside an `||` compound, which an `if (!companyId)` pattern anchored to
 *      the open paren does not match.
 *   4. `services/similarityService.js:463,494` —
 *      `find(companyId ? { companyId } : {})` with an explicit
 *      `companyId = null` default: a deliberate, defaulted platform-wide read,
 *      and #1109 is cited right above it. The guard sits on the SAME LINE as
 *      the read, so a function-body slice ending before the read line could
 *      not see it.
 *
 * Nos. 1-3 were found by reading the flagged code. No. 4 was found by this
 * suite's own first red run — which is the argument for the anti-vacuity probes
 * below: the scan's output had to be checked against the source rather than
 * trusted, and two of its 66 findings did not survive that check.
 *
 * Each is a test below, so a future loosening of the classifier that
 * reintroduces one fails loudly instead of quietly re-padding the ledger with
 * working code.
 *
 * MEASURED FIRST RUN: 122 shorthand tenancy filter sites, 58 guarded, 64 not.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** Directories that ship. A fixture under tests/ cannot leak a tenant's rows. */
const PRODUCTION_DIRS = ['services', 'controllers', 'middleware', 'routes', 'models', 'utils'];

/**
 * The #970 tenancy aliases. Imported rather than retyped so this ledger and the
 * runtime detector cannot drift apart on which keys count — a divergence would
 * make one of them quietly narrower than the other.
 */
const { COMPANY_ID_ALIASES } = require('../../middleware/companyScope');
const TENANCY_KEYS = Array.from(new Set([...COMPANY_ID_ALIASES, 'company_id']));

/** Adapter and model methods whose first/only filter argument reaches the wire. */
const READ_METHODS = [
  'find', 'findOne', 'findById', 'count', 'aggregate',
  'updateOne', 'updateMany', 'deleteOne', 'deleteMany',
];

/**
 * Names whose CALL implies the scope was already refused-if-absent. A guard
 * living in another function is still a guard — missing this is false positive
 * #1 above, and it was six real sites in one file.
 */
const DELEGATED_GUARD = new RegExp([
  'refuseIfNoCompanyScope', 'requireCompanyScope', 'requireCompany',
  'assertCompany', 'assertTenancy', 'resolveCompanyId',
  'isCompanyScopeSatisfied', 'verifyCompanyAccess', 'enforceCompanyScope',
  'requireBoardScope',
].join('|'));

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

function listJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      listJsFiles(p, out);
    } else if (entry.name.endsWith('.js')) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Blank out comment bodies while preserving line numbering, so a documented
 * example of the bug — and this repo's comments are full of them, deliberately —
 * is not counted as an occurrence of it.
 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + m.slice(p1.length).replace(/./g, ' '));
}

/** Start line of the function enclosing `idx`, as a conservative lower bound. */
function enclosingFunctionStart(lines, idx) {
  for (let i = idx; i >= 0; i--) {
    const l = lines[i];
    if (/^(async\s+)?function\s/.test(l)
      || /^\s{0,4}(async\s+)?[\w$]+\s*\([^)]*\)\s*\{\s*$/.test(l)
      || /^(const|let|var)\s+[\w$]+\s*=\s*(async\s*)?\(/.test(l)
      || /^\s{0,8}async\s+[\w$]+\s*\(/.test(l)) {
      return i;
    }
  }
  return 0;
}

/**
 * Every TRUE-shorthand tenancy filter passed to a read, with whether the
 * binding is provably non-absent before it is used.
 */
function scanRepo() {
  const sites = [];

  const files = PRODUCTION_DIRS
    .flatMap((d) => listJsFiles(path.join(REPO_ROOT, d)))
    .sort();

  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    const code = stripComments(raw);
    const lines = code.split('\n');
    const rawLines = raw.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Must be a read whose filter argument is on this line.
      if (!READ_METHODS.some((m) => new RegExp(`\\.${m}\\s*\\(`).test(line))) continue;

      const key = TENANCY_KEYS.find((k) => {
        // `{ key }` or `{ key, ... }` — shorthand, so the value is a BINDING
        // and can be undefined without the source showing it.
        if (!new RegExp(`\\{[^{}]*\\b${k}\\b\\s*[,}]`).test(line)) return false;
        // `{ key: expr }` is an explicit value. Different family entirely:
        // false positive #2. The binding cannot evaporate from a name it
        // never had.
        if (new RegExp(`\\b${k}\\s*:`).test(line)) return false;
        return true;
      });
      if (!key) continue;

      const start = enclosingFunctionStart(lines, i);
      // INCLUSIVE of the read line itself. A guard is frequently written on the
      // same line as the read — `Stakeholder.find(companyId ? { companyId } : {})`
      // is an explicit, defaulted platform-wide read (similarityService:463,494),
      // and an exclusive slice reported both as unguarded. That was false
      // positive #4, found by this suite's own first red run.
      const body = lines.slice(start, i + 1).join('\n');

      const guarded = [
        // `!companyId` anywhere in a condition. NOT anchored to `if (` —
        // `if (rows.length === 0 || !companyId) return rows;` guards fine, and
        // anchoring was false positive #3.
        new RegExp(`!\\s*${key}\\b`),
        new RegExp(`if\\s*\\(\\s*${key}\\s*\\)`),
        new RegExp(`\\b${key}\\s*=\\s*[^;\\n]*\\|\\|`),
        new RegExp(`\\b${key}\\s*\\?`),
        new RegExp(`\\b${key}\\s*&&`),
        new RegExp(`throw[^;\\n]*\\b${key}\\b`),
      ].some((re) => re.test(body)) || DELEGATED_GUARD.test(body);

      sites.push({
        file: path.relative(REPO_ROOT, file),
        line: i + 1,
        key,
        guarded,
        text: (rawLines[i] || '').trim(),
      });
    }
  }

  return sites;
}

const ALL_SITES = scanRepo();
const UNGUARDED = ALL_SITES.filter((s) => !s.guarded);
const GUARDED = ALL_SITES.filter((s) => s.guarded);

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

/**
 * GRANDFATHERED: every site whose tenancy binding is not provably resolved
 * before the read, as measured on the commit that added this file.
 *
 * An entry here is NOT a certified bug — it is a site where the source alone
 * cannot tell, which is precisely the property #1033 reports. Resolving each
 * one needs the per-site judgment this file deliberately does not make.
 *
 * The grouping note on each file says what the callers look like, so the next
 * reader triages from here rather than re-deriving it. The dominant shape by
 * far is "a method takes `companyId` as a parameter and trusts it", which is
 * the shape with no signature at the call site.
 */
const LEDGER = {
  // requireBoardScope returns before this read when there is no company
  'routes/v1/boardMemberRoutes.js': [121],
  // importStakeholders refuses a missing company before the job starts
  'services/stakeholderImportService.js': [454],
  // the only caller, createEquityGrant, refuses a missing company first
  'services/equityGrantService.js': [282],
  // getAnalyticsSummary refuses a missing companyId before these private helpers run
  'services/advancedAnalyticsService.js': [551, 588, 589, 648],
  // --- model statics: `findByCompany(companyId)`-style, parameter trusted ---
  'models/ASC718Expense.js': [446],
  'models/Form3921.js': [419, 501],
  'models/Investor.js': [336, 345, 355],
  'models/MaterialEvent.js': [695, 747],
  'models/SAFE.js': [555, 565],
  'models/StakeholderReport.js': [172],
  'models/TaxWithholding.js': [362, 403, 412],
  'models/Valuation409A.js': [900],

  // --- services: aggregate/report helpers taking a companyId parameter ---
  'services/billingService.js': [208, 213, 235, 236, 1147, 1323, 1401],
  'services/capitalReconciliationService.js': [212],
  'services/dilutionCalculationService.js': [646, 667],
  'services/eightythreeBService.js': [117],
  'services/emailTrackingService.js': [771],
  'services/equityPlanReportService.js': [108, 327],
  'services/fundraisingAnalyticsService.js': [243],
  'services/integrationMarketplaceService.js': [127],
  'services/investorRightsService.js': [795],
  'services/optionPoolCalculatorService.js': [302, 303],
  'services/safeConversionService.js': [496],
  'services/secondaryTransactionService.js': [595, 596],
  'services/similarityService.js': [396],
  'services/stakeholderReportService.js': [242, 244, 813, 816, 1279, 1296, 1298],
  'services/subscriptionService.js': [540, 545],
  'services/valuation409AAgentService.js': [98, 109],
  'services/valuationAuditService.js': [212],

  // --- controllers: req.user.companyId read without a refuse-if-absent gate ---
  'controllers/analyticsController.js': [783],
  'controllers/bulkMessageController.js': [558],
  'controllers/capitalReconciliationController.js': [105],
  'controllers/employeeSelfServiceController.js': [146, 312],
  'controllers/investorDocumentsController.js': [253, 254],
  'controllers/settingsController.js': [384],
  'controllers/valuation409AExportController.js': [699, 812],

  // --- a detector shape this file's own enclosingFunctionStart() cannot see ---
  // opencap-frontend#530 moved this call's companyId OFF req.user entirely —
  // it is `payload.companyId` from the signed, HMAC-verified OAuth state, with
  // an explicit `if (!companyId) return errorResponse(...)` four lines above
  // it in the SAME function. That is a real, present guard; it is unguarded
  // here only because enclosingFunctionStart()'s four patterns (line 173-176)
  // don't recognise `exports.callback = async (req, res) => {` as a function
  // start, so the scan's body slice for this read starts at the WRONG
  // function (or line 0) and never reaches the real guard above it. This is
  // pre-existing in the detector, not introduced by this change: the same
  // declaration shape was already on this ledger (at the old line 284)
  // before opencap-frontend#530 touched this file.
  'controllers/quickbooksOAuthController.js': [311],
};

const LEDGER_TOTAL = Object.values(LEDGER).reduce((n, ls) => n + ls.length, 0);

/** `file:line` for set comparison, which is what makes this EXACT-match. */
const key = (s) => `${s.file}:${s.line}`;
const ledgerKeys = new Set(
  Object.entries(LEDGER).flatMap(([f, ls]) => ls.map((l) => `${f}:${l}`))
);

// ---------------------------------------------------------------------------

describe('#1033 unscoped tenancy filter ledger', () => {
  /**
   * The ratchet. Set equality in BOTH directions, not a count comparison:
   * a count alone passes when one site is fixed and another is added, which is
   * the exact event the ledger exists to catch.
   */
  describe('the ratchet', () => {
    it('no NEW unguarded tenancy filter has been introduced', () => {
      const added = UNGUARDED.map(key).filter((k) => !ledgerKeys.has(k)).sort();

      expect(added).toEqual([]);
    });

    it('no ledger entry has been fixed without being removed from the ledger', () => {
      const liveKeys = new Set(UNGUARDED.map(key));
      const stale = [...ledgerKeys].filter((k) => !liveKeys.has(k)).sort();

      // A stale entry is not a reason to celebrate — it is a ceiling that no
      // longer describes the code. Fix the site AND delete its line here, in
      // one commit, so the ledger never over-reports.
      expect(stale).toEqual([]);
    });

    it('the ledger total is exactly the measured unguarded population', () => {
      // Still 68: controllers/quickbooksOAuthController.js:284 moved to :311
      // (opencap-frontend#530 added a docblock above exports.callback, which
      // pushed every line below it down). The call's companyId no longer
      // reads req.user.companyId at all -- it's payload.companyId from the
      // signed, verified OAuth state, with an explicit `if (!companyId)`
      // gate four lines above it in the same function -- but the detector
      // still reports it unguarded because enclosingFunctionStart() doesn't
      // recognise `exports.callback = async (req, res) => {` as a function
      // start (same gap this ledger entry already lived with at the old line
      // number), so its body slice never reaches that real guard. A genuine
      // fix for THIS entry is a detector change, not a route/controller one;
      // out of scope for opencap-frontend#530. The line-number update is the
      // only thing that changed here.
      expect(LEDGER_TOTAL).toBe(68);
      expect(UNGUARDED).toHaveLength(LEDGER_TOTAL);
    });
  });

  /**
   * ANTI-VACUITY. Every assertion above is a comparison against a scanner's
   * output, so a scanner that silently found NOTHING would make all three pass
   * while proving nothing at all. These pin that it is still looking.
   */
  describe('the scan cannot pass vacuously', () => {
    it('finds a substantial population of tenancy filters overall', () => {
      // If a refactor moves these reads behind a helper this number drops
      // legitimately — but it should never be near zero while the ledger is
      // non-empty, and a zero here means the scanner broke, not that the repo
      // got clean.
      expect(ALL_SITES.length).toBeGreaterThanOrEqual(100);
    });

    it('classifies BOTH ways — a scan that only ever says "unguarded" is broken', () => {
      // The guarded population is the control. Without it, a classifier whose
      // guard detection was inverted or dead would report every site as
      // unguarded and the ledger would look authoritative while being noise.
      expect(GUARDED.length).toBeGreaterThanOrEqual(40);
      expect(UNGUARDED.length).toBeGreaterThan(0);
    });

    it('reads real source — the known reported site is present and unguarded', () => {
      // emailTrackingService.getEngagementReport(companyId) passes the
      // parameter straight into a find with no validation. It is the clearest
      // instance of the reported shape, so it anchors the scan to real code.
      const site = UNGUARDED.find((s) => s.file === 'services/emailTrackingService.js');

      expect(site).toBeDefined();
      expect(site.text).toContain('companyId');
      expect(site.text).toMatch(/\.find\s*\(/);
    });

    it('every ledger entry names a line that really is a tenancy read', () => {
      // Guards against a ledger padded with line numbers that have since moved.
      // Without this, the two set assertions could agree on a shared delusion.
      for (const [file, lines] of Object.entries(LEDGER)) {
        const src = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8').split('\n');
        for (const line of lines) {
          const text = src[line - 1] || '';
          expect(TENANCY_KEYS.some((k) => text.includes(k))).toBe(true);
        }
      }
    });
  });

  /**
   * REGRESSION PINS FOR THE THREE MEASURED FALSE POSITIVES.
   *
   * These are the reason to believe the ledger's 64 rather than treat it as a
   * grep's opinion. Each was flagged by an earlier draft and is correct code;
   * if the classifier is ever loosened back, these fail rather than quietly
   * re-padding the ledger with working fixes — the failure mode that flagged
   * 433 of 560 routes when the companyId route guard was first attempted.
   */
  describe('measured false positives stay cleared', () => {
    it('exportController delegates to refuseIfNoCompanyScope and is fully cleared', () => {
      // Six sites in one file, every one correct: a 403 is returned before the
      // read whenever the token carries no company.
      const flagged = UNGUARDED.filter((s) => s.file === 'controllers/exportController.js');
      expect(flagged).toEqual([]);

      // And the file really does contain sites to classify — otherwise this
      // passes because the scanner skipped the file entirely.
      const seen = ALL_SITES.filter((s) => s.file === 'controllers/exportController.js');
      expect(seen.length).toBeGreaterThanOrEqual(6);
    });

    it('an explicit `companyId: expr` value is not treated as shorthand', () => {
      // userController:529 is `{ companyId: user.companyId }`. There is no
      // shorthand binding to evaporate, so the family does not apply.
      const flagged = UNGUARDED.filter(
        (s) => s.file === 'controllers/userController.js' && s.line === 529
      );
      expect(flagged).toEqual([]);
    });

    it('a `!companyId` guard inside an || compound counts as a guard', () => {
      // equityGrantController:247, guarded four lines earlier by
      // `if (rows.length === 0 || !companyId) return rows;`
      const flagged = UNGUARDED.filter(
        (s) => s.file === 'controllers/equityGrantController.js' && s.line === 247
      );
      expect(flagged).toEqual([]);
    });

    it('a same-line ternary guard counts as a guard', () => {
      // similarityService:463,494 — `find(companyId ? { companyId } : {})` with
      // an explicit `companyId = null` parameter default. That is a deliberate
      // platform-wide read with an opt-in scope, not a failure to resolve one;
      // #1109 is cited directly above it for exactly this reason.
      //
      // This is the one false positive this suite found on itself, so it is the
      // one most worth pinning: the guard is on the read line, and a
      // function-body slice that stopped short of it reported both as unguarded.
      const flagged = UNGUARDED.filter((s) => s.file === 'services/similarityService.js'
        && [463, 494].includes(s.line));
      expect(flagged).toEqual([]);

      // Anti-vacuity: the file still has a site in the ledger (396), so this
      // cannot pass because the scanner skipped similarityService altogether.
      expect(UNGUARDED.some((s) => s.file === 'services/similarityService.js')).toBe(true);
    });

    it('comments are not scanned — this repo documents the bug in prose constantly', () => {
      // billingService:167 and webhookService:410-414 both spell the defective
      // filter out inside a comment explaining it. Counting those would inflate
      // the ledger with its own documentation.
      const commentOnly = UNGUARDED.filter(
        (s) => s.file === 'services/billingService.js' && s.line === 167
      );
      expect(commentOnly).toEqual([]);
    });
  });

  /**
   * The ledger is a triage aid, so it has to stay readable as one.
   */
  describe('the ledger stays usable', () => {
    it('every ledger file exists, so a deleted file cannot leave a phantom entry', () => {
      for (const file of Object.keys(LEDGER)) {
        expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(true);
      }
    });

    it('the ledger shares its key list with the runtime detector', () => {
      // The two halves of #1033 must agree on what counts as tenancy. If the
      // detector's alias list grows, this ledger's scan has to grow with it or
      // it becomes the narrower of the two without anyone noticing.
      for (const alias of COMPANY_ID_ALIASES) {
        expect(TENANCY_KEYS).toContain(alias);
      }
      expect(TENANCY_KEYS).toContain('company_id');
    });
  });
});
