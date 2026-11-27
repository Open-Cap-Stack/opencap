'use strict';

/**
 * Issue #1931 (dead-seam half) — `GeneratedReport` rows are never written, so a
 * tenancy comment that reasons from "they always carry companyId" is reasoning
 * from a path that cannot execute.
 *
 * WHAT THIS IS, AND WHAT IT IS NOT
 *
 * NOT a fix for the dead seam. #1931's remaining half is a wire-vs-delete
 * decision (persist `BulkReportJob` and wire `enqueueJob`, or delete the four
 * dead functions and their routes), and that is explicitly left to whoever
 * owns the Reports surface.
 *
 * This is the decision-free piece: `controllers/reportLibraryController.js`
 * carried a comment asserting
 *
 *   "GeneratedReport rows have always carried `companyId`
 *    (written by bulkReportsService), so there is a real owner to compare
 *    against and the #970 deny-on-absent rule applies."
 *
 * The parenthetical is false, and it is load-bearing: it is the stated
 * justification for applying deny-on-absent to reports while applying
 * shared-default to templates. A future agent reading it would conclude the
 * reports table is populated and owner-bearing, and would reason about
 * tenancy on that basis. That is the #1669 shape — a comment that contradicts
 * the code, believed because it is specific.
 *
 * THE MEASUREMENT (traced on main, not inferred)
 *
 * The write is real but unreachable, through a three-hop chain where EVERY hop
 * is dead:
 *
 *   databaseAdapter.create('GeneratedReport', …)   bulkReportsService:432
 *     <- _generateReport                            called only from :350
 *       <- processJob                               called only from
 *                                                   jobQueueService:89
 *         <- JobQueueService.enqueueJob             ZERO callers repo-wide
 *
 * And the chain is severed a second, independent time: `processJob` opens with
 * `findOne('BulkReportJob', { jobId })` and throws `Job not found` when it
 * misses — and there is **no `databaseAdapter.create('BulkReportJob', …)`
 * anywhere in the repo**. Only reads and updates. So even if `enqueueJob`
 * acquired a caller tomorrow, `processJob` could never find a job to process.
 *
 * That second severance is worth pinning separately, because it is the one
 * that makes "just wire `enqueueJob`" insufficient as a fix — which is
 * precisely the trap a future reader of the old comment would fall into.
 *
 * WHY A TEST AND NOT ONLY A COMMENT CORRECTION
 *
 * Because the corrected comment is only true until someone wires the seam, and
 * at that moment the ORIGINAL comment becomes true and this test becomes the
 * thing that tells them to update it. A comment cannot do that. This suite
 * fails the moment `BulkReportJob` rows start being created, which is exactly
 * when the tenancy reasoning in that controller needs re-reading.
 *
 * Source-level assertions rather than behavioural ones, deliberately: the
 * claim under test is "no code path reaches this write", which is a property of
 * the call graph, not of any single invocation. A behavioural test could only
 * show that one particular call did not reach it.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** Directories that can actually run in production. Tests and scripts cannot. */
const LIVE_DIRS = ['services', 'controllers', 'models', 'routes', 'jobs', 'middleware', 'utils'];

/** Every live .js file, so a claim about "nothing calls this" is checkable. */
const liveSourceFiles = () => {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
  };
  for (const d of LIVE_DIRS) {
    const full = path.join(REPO_ROOT, d);
    if (fs.existsSync(full)) walk(full);
  }
  // app.js is the mount point and is live, but sits at the root.
  const appJs = path.join(REPO_ROOT, 'app.js');
  if (fs.existsSync(appJs)) out.push(appJs);
  return out;
};

/**
 * Read a source file with comments stripped.
 *
 * Load-bearing: these files DISCUSS the dead seam at length (this change adds
 * more of that prose), so a naive substring search matches the commentary and
 * concludes the opposite of the truth. Stripping comments is the difference
 * between measuring the call graph and measuring the documentation.
 */
const codeOf = (file) => fs.readFileSync(file, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '');

/** Live files whose CODE (not comments) contains `needle`. */
const liveFilesMentioning = (needle) => liveSourceFiles()
  .filter((f) => codeOf(f).includes(needle))
  .map((f) => path.relative(REPO_ROOT, f));

describe('#1931 the GeneratedReport write is real but unreachable', () => {
  it('only bulkReportsService writes GeneratedReport rows', () => {
    // If a second writer appears, the controller's tenancy reasoning has a new
    // input and must be re-read.
    expect(liveFilesMentioning("create('GeneratedReport'")).toEqual([
      'services/bulkReportsService.js',
    ]);
  });

  it('that write sits behind _generateReport, whose only caller is processJob', () => {
    const code = codeOf(path.join(REPO_ROOT, 'services', 'bulkReportsService.js'));

    // Two occurrences in code: the definition and the single call site.
    const occurrences = code.match(/_generateReport/g) || [];
    expect(occurrences).toHaveLength(2);

    // And nothing outside this file reaches it.
    expect(liveFilesMentioning('_generateReport')).toEqual([
      'services/bulkReportsService.js',
    ]);
  });

  it('processJob is called only by jobQueueService, never by a route or controller', () => {
    expect(liveFilesMentioning('processJob').sort()).toEqual([
      'services/bulkReportsService.js',
      'services/jobQueueService.js',
    ]);
  });

  it('JobQueueService.enqueueJob has no caller, severing the chain', () => {
    // The first severance. `enqueueJob` is defined and never invoked, so
    // nothing ever reaches processJob -> _generateReport -> the write.
    expect(liveFilesMentioning('enqueueJob')).toEqual([
      'services/jobQueueService.js',
    ]);
  });

  it('NOTHING creates a BulkReportJob row, severing the chain a second time', () => {
    // The independent severance, and the reason "just wire enqueueJob" is not
    // a sufficient fix: `processJob` opens with
    // `findOne('BulkReportJob', { jobId })` and throws 'Job not found' on a
    // miss. With no creator, it could never find one.
    //
    // This is the assertion most likely to fail first when someone takes the
    // dead-seam decision — which is the point. When it does, re-read the
    // tenancy comment in reportLibraryController.
    expect(liveFilesMentioning("create('BulkReportJob'")).toEqual([]);

    const code = codeOf(path.join(REPO_ROOT, 'services', 'bulkReportsService.js'));
    // Reads and updates do exist, so this is a genuine create-only gap rather
    // than the table being unused.
    expect(code).toContain("findOne('BulkReportJob'");
  });
});

describe('#1931 the controller no longer claims a populated reports table', () => {
  const controller = () => fs.readFileSync(
    path.join(REPO_ROOT, 'controllers', 'reportLibraryController.js'),
    'utf8'
  );

  it('does not assert GeneratedReport rows are written by bulkReportsService', () => {
    // The false parenthetical.
    //
    // A bare `not.toMatch(/written by bulkReportsService/)` is WRONG here, and
    // my first version of this test used it and failed on the corrected file:
    // the correction QUOTES the old claim in order to label it false, so a
    // blunt substring ban cannot tell "asserts X" from "quotes X and refutes
    // it". Banning the quote would push the next reader into deleting the
    // explanation to satisfy a test — the opposite of the point.
    //
    // So the assertion is about the claim standing UNREFUTED: the phrase may
    // appear, but only in a passage that marks it false.
    const src = controller();
    const claimIndex = src.indexOf('written by bulkReportsService');

    if (claimIndex !== -1) {
      // Within the same comment block, the claim must be disclaimed.
      const context = src.slice(Math.max(0, claimIndex - 400), claimIndex + 400);
      expect(context).toMatch(/FALSE|was wrong|UNREACHABLE/);
    }

    // And the unqualified original sentence must be gone outright.
    expect(src).not.toMatch(
      /GeneratedReport rows have\s*\n?\s*\*?\s*always carried `companyId` \(written by bulkReportsService\), so there is a/
    );
  });

  it('still documents the deny-on-absent rule for reports, which is unchanged', () => {
    // The CONCLUSION was right even though its stated reason was wrong — an
    // absent owner on a report is missing data and denying is correct. The
    // correction must not be mistaken for a licence to relax the rule.
    const src = controller();
    expect(src).toMatch(/#970/);
    expect(src).toMatch(/deny/i);
  });
});
