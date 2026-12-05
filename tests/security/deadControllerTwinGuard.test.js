'use strict';

/**
 * Issues #1151 / #1154 / #1212 / #1215 / #1256 — the dead-code twin series
 *
 * WHAT WAS DELETED AND WHY IT WAS DANGEROUS
 *
 * Seven controller files sat in the tree that no route file and no line of
 * app.js ever required. Each was a stale snapshot of a controller that has
 * since been hardened, left behind at a path one segment away from the live
 * one:
 *
 *   controllers/backup.js                           (#1256)
 *   controllers/financialReportingController.js     (what backup.js is a copy of)
 *   controllers/financialReportCrudController.js    (#1151)
 *   controllers/financialReportBusinessController.js(#1151)
 *   controllers/financialReportAuthController.js    (#1154)
 *   controllers/v1/financialReportController.js     (#1212)
 *   controllers/v1/shareClassController.js          (#1215)
 *
 * The live files they shadow are
 * `controllers/v1/financialReportController.zerodb.js` (routed at
 * /api/v1/financial-reports via routes/v1/financialReportingRoutes.js, and
 * hardened by #1124/#1207/#984/#835) and `controllers/shareClassController.js`
 * (routed by routes/v1/shareClassRoutes.js, and hardened by #1170's
 * stripTenancyFields). Note how little distinguishes the names: one `.zerodb`
 * suffix, and one `v1/` path segment. That similarity is the hazard — a future
 * refactor or a reviewer skimming the route table can reach for the wrong one.
 *
 * Every deleted file contained real tenancy bugs, not merely stale style:
 *
 *   - `listFinancialReports` in backup.js / financialReportingController.js
 *     queried `FinancialReport.find()` with NO filter argument — the #834
 *     empty-filter shape, every tenant's reports, unconditionally.
 *   - `getFinancialReport` / `updateFinancialReport` / `deleteFinancialReport`
 *     across all the financial-report twins resolved purely on
 *     `{ ReportID: req.params.id }` with no companyId comparison anywhere.
 *   - `createFinancialReport` took `companyId` straight from `req.body`, a
 *     plant rather than a read leak: the row survives the request and reads as
 *     native to the victim company thereafter.
 *   - `v1/shareClassController.updateShareClass` resolved the record only to
 *     validate field VALUES, then wrote raw `req.body` through
 *     `findByIdAndUpdate` — no ownership check and no tenancy strip, so it
 *     permitted companyId reassignment, which is self-legitimising (after the
 *     move, every later ownership comparison agrees).
 *   - `financialReportAuthController.validateApiKey` was a no-op auth stub:
 *     any non-empty `x-api-key` header passed and was granted
 *     `['read:reports']`, with a comment admitting "This is a placeholder that
 *     always succeeds". That is the #1094 shape — a control visible enough to
 *     stop a reviewer while providing nothing.
 *
 * WHY DELETING BEAT ANNOTATING
 *
 * The alternative was a "superseded — do NOT mount" header comment, the
 * pattern app.js uses for employeeRoutes.js. Deleting is strictly better here
 * for two reasons found while doing it:
 *
 * 1. Two test suites (`tests/unit/controllers/v1/financialReportController.test.js`,
 *    84 assertions, and `shareClassController.comprehensive.test.js`) were
 *    exercising the DEAD files and passing. That is worse than no coverage: it
 *    is coverage that reads as proof the surface is tested while asserting
 *    nothing about the code that actually serves requests. The header comment
 *    on tests/security/financialReportZerodbScope.test.js already documents
 *    this exact illusion. Those suites are deleted with their subjects.
 * 2. `controllers/financialReportingController.js` carried a live entry in
 *    `tests/security/bareAdminRoleComparisonGuard.test.js`'s ledger (2 bare
 *    `role === 'admin'` comparisons). A dead file holding debt in a ratchet
 *    makes the ratchet's total look larger than the real surface, which
 *    dilutes the signal the ratchet exists to give.
 *
 * WHAT THIS GUARD ASSERTS
 *
 * Deletion alone is not a fix that holds — nothing stops the next merge from
 * restoring a file, or from adding an eighth twin. So:
 *
 *   (a) none of the seven paths exist;
 *   (b) nothing anywhere requires them;
 *   (c) the live replacements ARE still wired, so a future "cleanup" cannot
 *       satisfy (a) and (b) by deleting the wrong file; and
 *   (d) no NEW unreferenced controller appears in controllers/ — the general
 *       form of the bug, ratcheted against the files that are legitimately
 *       unreferenced today.
 *
 * (d) is the one that would have caught this series on the first instance
 * rather than the sixth.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');

/** The seven files this series removed. */
const DELETED_TWINS = [
  'controllers/backup.js',
  'controllers/financialReportingController.js',
  'controllers/financialReportCrudController.js',
  'controllers/financialReportBusinessController.js',
  'controllers/financialReportAuthController.js',
  'controllers/v1/financialReportController.js',
  'controllers/v1/shareClassController.js',
];

/**
 * The live controllers the deleted twins shadowed. Asserting these still exist
 * and are still required by a route is what keeps (a) from being satisfiable by
 * deleting the live file instead — the twins' names differ from these by one
 * suffix and one path segment, which is precisely how the confusion arises.
 */
const LIVE_REPLACEMENTS = [
  {
    file: 'controllers/v1/financialReportController.zerodb.js',
    routedBy: 'routes/v1/financialReportingRoutes.js',
    requireSpec: '../../controllers/v1/financialReportController.zerodb',
  },
  {
    file: 'controllers/shareClassController.js',
    routedBy: 'routes/v1/shareClassRoutes.js',
    requireSpec: '../../controllers/shareClassController',
  },
];

const listControllerFiles = () =>
  execSync("find controllers -name '*.js' | sort", {
    cwd: repoRoot,
    maxBuffer: 10 * 1024 * 1024,
  })
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean);

/**
 * Every require/import specifier appearing in routes/, app.js, middleware/,
 * services/ and controllers/ — i.e. the production request path, excluding
 * tests. A controller reachable only from a test is still dead for serving
 * purposes, which is the state all seven deleted files were in.
 */
const productionRequireText = () =>
  execSync(
    "grep -rhoE \"require\\(['\\\"][^'\\\"]+['\\\"]\\)\" app.js routes/ controllers/ middleware/ services/ utils/ || true",
    { cwd: repoRoot, maxBuffer: 20 * 1024 * 1024 }
  ).toString();

/**
 * Controllers with no require from anywhere in the production path. Ratcheted,
 * not banned: some genuinely-unreferenced files may be legitimate (barrel
 * files, or a controller reached via a dynamic path). The point is that the
 * SET may only shrink, so an eighth twin fails this test on the day it lands.
 *
 * ONE-WAY: remove an entry when the file is deleted or wired up. Never add.
 *
 * The ones below are NOT twins of a live file — that is why they are ledgered
 * rather than deleted with the rest. Each is a whole feature's controller that
 * no route ever mounted, reachable only from its own unit test:
 *
 *   controllers/Communication.js, controllers/ComplianceCheck.js,
 *   controllers/analyticsController.js, controllers/monitoringController.js,
 *   controllers/partnerApiController.js,
 *   controllers/transferApprovalController.js
 *
 * Deleting those is a product decision (is the feature abandoned, or
 * unfinished?), not a hygiene one, and two of them are already tracked
 * elsewhere — tests/security/reportPreviewSortRegression.test.js:33 notes
 * analyticsController.js is unmounted, and the partner-API surface is circled
 * by #1020/#1095. So they are recorded here as visible, one-way debt instead,
 * which is the same reasoning bareAdminRoleComparisonGuard.test.js applies to
 * its 44 sites.
 *
 * #2189: controllers/reportSchedulingController.js WAS on this ledger. That
 * product decision has now been taken — the whole report-scheduling subsystem
 * (controller, service, ScheduledReport/ReportExecution models, tests) was dead
 * and has been deleted — so its entry is removed from the ledger. It is not
 * added to DELETED_TWINS below: those are duplicates that shadowed a live
 * replacement, which this controller never had.
 *
 * Verified unreferenced the same way the twins were: `grep -rn
 * "controllers/<name>" app.js routes/ controllers/ middleware/ services/
 * utils/` returns nothing for any of them; every hit is under tests/.
 */
const KNOWN_UNREFERENCED_CONTROLLERS = [
  'controllers/Communication.js',
  'controllers/ComplianceCheck.js',
  'controllers/analyticsController.js',
  'controllers/monitoringController.js',
  'controllers/partnerApiController.js',
  'controllers/transferApprovalController.js',
];

describe('dead-code controller twins (#1151/#1154/#1212/#1215/#1256)', () => {
  describe('(a) the seven twins are gone', () => {
    it.each(DELETED_TWINS)('%s does not exist', (relPath) => {
      expect(fs.existsSync(path.join(repoRoot, relPath))).toBe(false);
    });
  });

  describe('(b) nothing requires them', () => {
    const requireText = productionRequireText();
    const testRequireText = execSync(
      "grep -rhoE \"require\\(['\\\"][^'\\\"]+['\\\"]\\)\" tests/ || true",
      { cwd: repoRoot, maxBuffer: 20 * 1024 * 1024 }
    ).toString();

    it.each(DELETED_TWINS)('no production require resolves to %s', (relPath) => {
      // Match on the basename-with-parent rather than the full relative path,
      // because requires are written relative to the requiring file
      // ('../../controllers/v1/financialReportController'). Stripping .js
      // matters: requires usually omit the extension.
      const spec = relPath.replace(/\.js$/, '');
      const tail = spec.split('/').slice(-2).join('/');

      // A require for 'controllers/v1/financialReportController' must not be
      // confused with its live '.zerodb' sibling, whose specifier CONTAINS the
      // dead one as a prefix. So require that the matched specifier ENDS at the
      // dead name — the next character must be a quote, not more path.
      const pattern = new RegExp(
        `require\\(['"][^'"]*${tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]\\)`
      );

      expect(requireText).not.toMatch(pattern);
    });

    it.each(DELETED_TWINS)('no test requires %s either', (relPath) => {
      const spec = relPath.replace(/\.js$/, '');
      const tail = spec.split('/').slice(-2).join('/');
      const pattern = new RegExp(
        `require\\(['"][^'"]*${tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]\\)`
      );

      // Tests requiring a deleted file would simply crash, but asserting it
      // here names the cause instead of leaving a MODULE_NOT_FOUND to debug.
      expect(testRequireText).not.toMatch(pattern);
    });
  });

  describe('(c) the live replacements are still wired', () => {
    it.each(LIVE_REPLACEMENTS)(
      '$file exists and is required by $routedBy',
      ({ file, routedBy, requireSpec }) => {
        expect(fs.existsSync(path.join(repoRoot, file))).toBe(true);

        const routeSource = fs.readFileSync(path.join(repoRoot, routedBy), 'utf8');
        expect(routeSource).toContain(requireSpec);
      }
    );

    it('the live financial-report controller still enforces company scope', () => {
      // Anti-vacuity for (c): "the live file exists" would still pass if
      // someone replaced its contents with one of the deleted twins' bodies.
      // The shared helper's presence is the thing that distinguished the live
      // file from all five dead financial-report twins, none of which imported
      // it.
      const live = fs.readFileSync(
        path.join(repoRoot, 'controllers/v1/financialReportController.zerodb.js'),
        'utf8'
      );
      expect(live).toMatch(/isCompanyScopeSatisfied|assertCompanyOwnership/);
      expect(live).toMatch(/companyScope/);
    });

    it('the live share-class controller still strips tenancy on write', () => {
      // Same anti-vacuity, for the #1170 fix that v1/shareClassController.js
      // lacked. If this regresses, the dead twin's exact bug is live.
      const live = fs.readFileSync(
        path.join(repoRoot, 'controllers/shareClassController.js'),
        'utf8'
      );
      expect(live).toMatch(/stripTenancyFields/);
    });
  });

  describe('(d) no new unreferenced controller appears (ratchet)', () => {
    const controllers = listControllerFiles();
    const requireText = productionRequireText();

    const unreferenced = controllers.filter((relPath) => {
      const spec = relPath.replace(/\.js$/, '');
      const tail = spec.split('/').slice(-2).join('/');
      const pattern = new RegExp(
        `require\\(['"][^'"]*${tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]\\)`
      );
      return !pattern.test(requireText);
    });

    it('finds controllers at all, so the scan is not vacuous', () => {
      // Without this, a broken find/grep makes every assertion below pass
      // while measuring nothing — the failure mode that let five twins
      // accumulate before anyone counted them.
      expect(controllers.length).toBeGreaterThan(50);
      expect(requireText.length).toBeGreaterThan(1000);
    });

    it('introduces no controller unreferenced from the production path', () => {
      const unexpected = unreferenced
        .filter((f) => !KNOWN_UNREFERENCED_CONTROLLERS.includes(f))
        .sort();

      expect(unexpected).toEqual([]);
    });

    it('does not keep stale ledger entries', () => {
      // A ledger entry for a file that is now referenced (or gone) has stopped
      // ratcheting. Surfacing it keeps the list honest rather than decorative.
      const stale = KNOWN_UNREFERENCED_CONTROLLERS.filter(
        (f) => !unreferenced.includes(f)
      );
      expect(stale).toEqual([]);
    });
  });
});
