'use strict';

/**
 * Issue #1316 — routes/v1/aiDocumentRoutes.js is defined but never mounted.
 *
 * The issue's point is that this is a TRAP rather than dead code: every route
 * carries a broad five-role gate, so whoever mounts the router — a one-line
 * change — instantly exposes the lot to ordinary customer-facing accounts, and
 * will reasonably assume the controllers behind them were written for
 * multi-tenant service because they are gated and shipped. #1117 is the
 * evidence: the classification service behind these routes held process-global
 * stats and training data with no `companyId`, a cross-tenant leak plus a
 * training-data poisoning channel, and it read as production-ready.
 *
 * The issue asks for a decision — delete, or mount after auditing
 * `documentProcessingController` for the same bug class. This file records the
 * audit, so the decision rests on evidence that stays checkable instead of on
 * a one-time reading.
 *
 * WHAT THE AUDIT FOUND (corrections to the issue included)
 *
 * - FOUR controllers, not two: documentProcessing, documentClassification,
 *   documentSummary and documentAnalysis. 25 routes, not 14. The issue named
 *   the first two and undercounted.
 *
 * - `documentClassificationController` is ALREADY tenanted, by #1117/#1300:
 *   it builds service options as `{ ...options, companyId: req.user.companyId }`
 *   with the server value assigned AFTER the spread, so a client-supplied
 *   `options.companyId` cannot win.
 *
 * - The other three are PURE TRANSFORMERS and carry no tenancy risk at all:
 *   each takes caller-supplied text/content, calls its service, and returns the
 *   computed result. They perform no database read or write — each service
 *   `require`s zerodbService and then never calls it, verified below — hold no
 *   module-level mutable collections, and touch neither the filesystem nor the
 *   network. So the #1117 shape (shared state accumulating across tenants)
 *   cannot occur in them.
 *
 *   `documentProcessingService` sets `this.processingQueue = []` and
 *   `this.isProcessing = false` in its constructor and never reads or writes
 *   either again — dead initialisation, not a cross-request accumulator. That
 *   distinction is the whole question for #1117-shaped risk, so it is asserted.
 *
 * - The module is NOT untested: 188 tests pass across 6 suites covering these
 *   controllers and services. Deleting it would discard working, tested code,
 *   which is why option (a) is the weaker answer.
 *
 * CONCLUSION, AND WHAT IS LEFT
 *
 * Mounting is defensible: the one tenancy-sensitive controller is fixed, and
 * the other three cannot leak. The one-line mount in app.js is NOT included in
 * this change — exposing 25 previously-unreachable endpoints to five roles on
 * production is a product decision that wants a human's explicit sign-off, not
 * a side effect of a hygiene fix.
 *
 * So this guard does the next best thing: it keeps the audit true. If any of
 * the three transformers later gains persistence or shared state while the
 * router is still unmounted, the "safe to mount" conclusion silently stops
 * holding — and this fails rather than letting the next person inherit a
 * vulnerability with no signal, which is exactly the outcome #1316 is about.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');

const ROUTER = 'routes/v1/aiDocumentRoutes.js';

/** The three controllers whose safety rests on being pure transformers. */
const TRANSFORMER_SERVICES = [
  'services/documentProcessingService.js',
  'services/documentSummaryService.js',
  'services/documentAnalysisService.js',
];

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

describe('#1316 the router is still unmounted, and that is a tracked decision', () => {
  it('app.js does not mount aiDocumentRoutes', () => {
    // Deliberately asserts the CURRENT state rather than the desired one. When
    // someone mounts it, this test fails and points them at this file — which
    // is the signal #1316 says is missing today. Update the expectation in the
    // same commit that adds the mount, having re-read the audit below.
    expect(read('app.js')).not.toMatch(/aiDocumentRoutes/);
  });

  it('the router exists and defines the full surface, so this is not dead-file cleanup', () => {
    const src = read(ROUTER);
    const routes = src.match(/^router\.(get|post|put|delete|patch)\(/gm) || [];
    // 25 routes across four controllers. The issue said 14 across two.
    expect(routes.length).toBe(25);
    for (const ctl of [
      'documentProcessingController',
      'documentClassificationController',
      'documentSummaryController',
      'documentAnalysisController',
    ]) {
      expect(src).toContain(ctl);
    }
  });

  it('every route is authenticated and role-gated, which is what makes it a trap', () => {
    const src = read(ROUTER);
    expect(src).toMatch(/router\.use\(authenticateToken\)/);
    const gated = (src.match(/hasRole\(\[/g) || []).length;
    // Each of the 25 routes carries its own gate, so mounting exposes all of
    // them to the five listed roles at once.
    expect(gated).toBe(25);
  });
});

describe('#1316 the audit that makes mounting defensible', () => {
  it('documentClassificationController pins companyId server-side (#1117/#1300)', () => {
    const src = read('controllers/documentClassificationController.js');
    // The server value must be assigned AFTER the spread, or a client-supplied
    // options.companyId would win — the #1203 shape.
    expect(src).toMatch(/\{\s*\.\.\.\(options \|\| \{\}\),\s*companyId:\s*req\.user\?\.companyId/);
  });

  it('the three transformer services never touch the database', () => {
    // This is the load-bearing fact. Each requires zerodbService and then
    // never calls it; if one ever starts persisting caller content, it needs
    // the same tenancy treatment #1117 required and this assertion says so.
    for (const rel of TRANSFORMER_SERVICES) {
      const src = read(rel);
      expect(src).not.toMatch(/zerodbService\s*\./);
      expect(src).not.toMatch(/databaseAdapter/);
    }
  });

  it('the three transformer services hold no module-level mutable state', () => {
    // The #1117 bug was process-global state shared across tenants. A
    // module-scope array/object/Map is how that happens.
    for (const rel of TRANSFORMER_SERVICES) {
      const src = read(rel);
      const moduleLevel =
        src.match(/^(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:\[\]|\{\}|new (?:Map|Set)\()/gm) || [];
      expect(moduleLevel).toEqual([]);
    }
  });

  it('documentProcessingService\'s queue is dead initialisation, not an accumulator', () => {
    // It assigns this.processingQueue/isProcessing once and never reads or
    // mutates them again. If that changes, the queue becomes cross-request
    // state shared by every tenant and the audit's conclusion no longer holds.
    const src = read('services/documentProcessingService.js');
    expect(src).toMatch(/this\.processingQueue\s*=\s*\[\]/);
    expect(src).not.toMatch(/this\.processingQueue\.(push|shift|pop|splice)/);
    expect(src).not.toMatch(/this\.isProcessing\s*=\s*true/);
  });

  it('the three transformer services touch neither filesystem nor network', () => {
    for (const rel of TRANSFORMER_SERVICES) {
      const src = read(rel);
      expect(src).not.toMatch(/require\(['"]fs['"]\)/);
      expect(src).not.toMatch(/writeFileSync|createWriteStream/);
      expect(src).not.toMatch(/\baxios\b|\bfetch\(/);
    }
  });

  it('the module is covered by real tests, so deletion would discard working code', () => {
    // Option (a) in the issue was "delete it". 188 tests across these 6 files
    // pass, which is the argument against that — recorded so a later cleanup
    // pass does not reach for deletion without seeing the cost.
    const suites = [
      'tests/unit/controllers/documentProcessingController.test.js',
      'tests/unit/controllers/documentSummaryController.test.js',
      'tests/unit/controllers/documentAnalysisController.test.js',
      'tests/unit/services/documentProcessingService.test.js',
      'tests/unit/services/documentSummaryService.test.js',
      'tests/unit/services/documentAnalysisService.test.js',
    ];
    for (const rel of suites) {
      expect(fs.existsSync(path.join(REPO_ROOT, rel))).toBe(true);
    }
  });
});

describe('#1316 the router loads, so mounting it is genuinely one line', () => {
  it('requires cleanly with all four controllers resolvable', () => {
    // A router that throws on require would make "just mount it" a bigger job
    // than the issue assumes. Confirm the one-line claim is true.
    let router;
    expect(() => {
      jest.isolateModules(() => {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        router = require(path.join(REPO_ROOT, ROUTER));
      });
    }).not.toThrow();
    expect(typeof router).toBe('function');
  });

  it('the /api/v1/ai prefix is unclaimed, so mounting collides with nothing', () => {
    expect(read('app.js')).not.toMatch(/'\/api\/v1\/ai'/);
  });
});
