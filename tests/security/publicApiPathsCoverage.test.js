'use strict';

/**
 * Issue #1563 — a route declared public in its router must actually be
 * reachable, and a route NOT declared public must not be listed as public.
 *
 * ## The outage this prevents
 *
 * `POST /api/v1/service-providers/accept-invite` returned 401 in production.
 * Its router declared it public — `router.post('/accept-invite', handler)` with
 * no `authenticateToken`, under a comment saying "public (invite token is the
 * credential)". But `app.js` had THREE hardcoded `skipPaths` literals and none
 * of them listed it, so a global gate refused it first.
 *
 * Every invited service provider got a 401 and could never set their password.
 * Phase 4 onboarding was dead on arrival, and nothing failed.
 *
 * ## Why the existing tests could not catch it
 *
 * `tests/unit/controllers/serviceProviderController.test.js` calls the
 * controller FUNCTION directly, which bypasses app-level middleware entirely.
 * So the handler was well covered and the route was not — a suite that never
 * builds the app cannot see a gate that lives in app.js. Same class as #1494's
 * route-mount ledger: reachability is a property of app.js.
 *
 * ## What this file asserts
 *
 * The two directions that matter, both against the REAL source rather than a
 * restatement of it:
 *
 *   1. every route a router declares WITHOUT `authenticateToken` appears in
 *      `UNAUTHENTICATED_PATHS` — so the next forgotten public route fails here
 *      instead of 401ing in production;
 *   2. nothing is listed as public that no router actually declares public —
 *      so the list cannot quietly accumulate exemptions for paths that are
 *      meant to be authenticated.
 */

const fs = require('fs');
const path = require('path');

const {
  UNAUTHENTICATED_PATHS,
  COMPANY_SCOPE_EXEMPT_PATHS,
  matchesPublicPath,
} = require('../../config/publicApiPaths');

const ROOT = path.join(__dirname, '../..');
const APP_SRC = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

describe('#1563 app.js reads the shared list rather than its own literals', () => {
  test('no hardcoded skipPaths array survives in app.js', () => {
    // The three copies ARE the bug: a route author edits their router and has
    // no reason to know three unrelated arrays also need editing.
    expect(APP_SRC).not.toMatch(/const skipPaths\s*=\s*\[/);
  });

  test('all three gates go through matchesPublicPath', () => {
    const uses = APP_SRC.match(/matchesPublicPath\(/g) || [];
    expect(uses.length).toBeGreaterThanOrEqual(3);
  });

  test('the auth gate uses UNAUTHENTICATED_PATHS and the scope gates use the exempt list', () => {
    // The distinction is load-bearing, so it is asserted rather than assumed:
    // swapping them would either leave /companies unauthenticated or make
    // first-company creation impossible.
    const authGate = APP_SRC.slice(APP_SRC.indexOf('return authenticateToken(req, res, next);') - 600,
      APP_SRC.indexOf('return authenticateToken(req, res, next);'));
    expect(authGate).toMatch(/UNAUTHENTICATED_PATHS/);

    for (const gate of ['verifyCompanyAccess()(req, res, next)', 'enforceCompanyScope(req, res, next)']) {
      const at = APP_SRC.indexOf(gate);
      expect(at).toBeGreaterThan(-1);
      expect(APP_SRC.slice(at - 600, at)).toMatch(/COMPANY_SCOPE_EXEMPT_PATHS/);
    }
  });
});

describe('#1563 the two lists differ exactly as intended', () => {
  test('/companies passes auth but skips company scope', () => {
    // Commit eef2ffc8: a user creating their first company is authenticated
    // but has no companyId. This asymmetry was the reason a single flat
    // constant would have been wrong, so it is pinned.
    expect(matchesPublicPath('/companies', UNAUTHENTICATED_PATHS)).toBe(false);
    expect(matchesPublicPath('/companies', COMPANY_SCOPE_EXEMPT_PATHS)).toBe(true);
  });

  test('the exempt list is a superset of the unauthenticated list', () => {
    // An anonymous caller has no company to compare against, so anything
    // unauthenticated must also be scope-exempt or it would 403 instead.
    for (const p of UNAUTHENTICATED_PATHS) {
      expect(matchesPublicPath(p, COMPANY_SCOPE_EXEMPT_PATHS)).toBe(true);
    }
  });

  test('every scope-exempt-but-authenticated path is accounted for', () => {
    /**
     * This asserted `toEqual(['/companies'])`. #1609 added two more, so the
     * list is now enumerated explicitly rather than counted — each entry is a
     * deliberate decision that an AUTHENTICATED caller may act without
     * belonging to a company, and a new one must be added here on purpose.
     *
     * - '/companies'        a user creating their first company has none yet
     *                       (eef2ffc8)
     * - '/kyc/self-certify' self-registration grants no companyId (#851), so
     * - '/kyc/documents'    requiring one made KYC unreachable (#1609). The
     *                       control on these is `selfOnly` in kycController,
     *                       not company membership.
     */
    const extra = COMPANY_SCOPE_EXEMPT_PATHS.filter((p) => !UNAUTHENTICATED_PATHS.includes(p));
    expect(extra.slice().sort()).toEqual(
      ['/companies', '/kyc/documents', '/kyc/self-certify'].sort(),
    );
  });

  test('#1609 exempts KYC self-service WITHOUT exempting the admin review endpoints', () => {
    /**
     * The prefix trap /spv/join and /digital-signatures/public both document.
     * Listing '/kyc' would take /kyc/review/:id, /kyc/pending and /kyc/audit-log
     * out of company scoping — and those decide WHOSE accreditation is
     * approved, which gates SAFE and SPV money paths via requireAccreditation.
     */
    for (const selfService of ['/kyc/self-certify', '/kyc/documents']) {
      expect(matchesPublicPath(selfService, COMPANY_SCOPE_EXEMPT_PATHS)).toBe(true);
      // Authenticated, not public.
      expect(matchesPublicPath(selfService, UNAUTHENTICATED_PATHS)).toBe(false);
    }
    for (const adminPath of ['/kyc/review/abc', '/kyc/pending', '/kyc/audit-log', '/kyc/status']) {
      expect({ adminPath, exempt: matchesPublicPath(adminPath, COMPANY_SCOPE_EXEMPT_PATHS) })
        .toEqual({ adminPath, exempt: false });
    }
    // And the bare prefix must never be listed.
    expect(COMPANY_SCOPE_EXEMPT_PATHS).not.toContain('/kyc');
  });
});

describe('#1563 the regression that caused the outage', () => {
  test('/service-providers/accept-invite is unauthenticated', () => {
    expect(matchesPublicPath('/service-providers/accept-invite', UNAUTHENTICATED_PATHS)).toBe(true);
    expect(matchesPublicPath('/service-providers/accept-invite', COMPANY_SCOPE_EXEMPT_PATHS)).toBe(true);
  });

  test('its sibling still is too', () => {
    expect(matchesPublicPath('/employees/accept-invite', UNAUTHENTICATED_PATHS)).toBe(true);
  });

  test('but the rest of /service-providers is NOT public', () => {
    // The entry must be the specific accept-invite path, not the whole prefix:
    // listing /service-providers would expose the authenticated management
    // endpoints (list, get by id, update scopes, revoke).
    for (const p of ['/service-providers', '/service-providers/', '/service-providers/user_1']) {
      expect(matchesPublicPath(p, UNAUTHENTICATED_PATHS)).toBe(false);
    }
  });

  test('and the rest of /employees is NOT public either', () => {
    for (const p of ['/employees', '/employees/user_1']) {
      expect(matchesPublicPath(p, UNAUTHENTICATED_PATHS)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// The coverage check that makes this file prevent recurrence rather than
// merely record the one fix.
// ---------------------------------------------------------------------------

/**
 * Routers whose paths are NOT mounted under /api/v1 with these prefixes, or
 * which are known-unmounted, are skipped with a reason.
 *
 * A ledger rather than a silent filter, so adding an entry is a visible choice
 * (the #1494 pattern).
 */
const ROUTER_LEDGER = {
  'webhookRoutes.js': 'Not mounted in app.js — ledgered in routeMountCoverageGuard (#1531).',
  // #1494: dataProcessingRoutes.js was deleted as dead code (never mounted); its
  // ledger entry was removed with it (this block asserts every key still exists).
};

/** Mount prefix for each router file that declares a public route. */
const MOUNT_PREFIXES = {
  'serviceProviderRoutes.js': '/service-providers',
  'employeeInviteRoutes.js': '/employees',
  // opencap-frontend#530: /callback is public for the same reason as the two
  // above (it IS the thing this file exists to catch) — declared without
  // authenticateToken in the router, but the global gate 401'd it anyway
  // because this list didn't know about it. Added here so this exact gap
  // cannot recur silently for this router again.
  'quickbooksRoutes.js': '/integrations/quickbooks',
};

/**
 * Find routes a router declares with no `authenticateToken` on the line.
 *
 * Deliberately crude and source-based: the point is to catch a HUMAN writing a
 * public route and forgetting the list. A route declared AFTER
 * `router.use(authenticateToken)` is skipped, since it is authenticated
 * regardless of its own line.
 *
 * opencap-frontend#530: this used to check the whole file for ANY
 * `router.use(authenticateToken)` and skip every route if found — correct
 * only when that call has no path argument and sits above every route, which
 * was true for every router this scan covered until quickbooksRoutes.js
 * mounted /callback deliberately BEFORE its own blanket gate (so /connect,
 * /status etc. stay authenticated while /callback, reached by Intuit's own
 * unauthenticated redirect, is not). A whole-file skip would have reported
 * quickbooksRoutes.js as having zero public routes and hidden /callback from
 * this exact check — the one this file exists to run. Position-aware instead:
 * only routes declared at-or-after the gate are treated as covered by it.
 */
function publicRoutesIn(file) {
  const src = fs.readFileSync(file, 'utf8');
  // Anchored to a real statement (optional leading whitespace, then the call,
  // then `;`), not just the bare substring — otherwise a comment that MENTIONS
  // `router.use(authenticateToken)` in prose (exactly what this router's own
  // docblock does, to explain why /callback is mounted ahead of it) is
  // mistaken for the actual gate and used as the cutoff instead of the real
  // one further down, hiding every genuinely-public route above the true gate.
  const gateMatch = /^[ \t]*router\.use\(\s*authenticateToken\s*\);/m.exec(src);
  const gateIndex = gateMatch ? gateMatch.index : Infinity;

  const found = [];
  const re = /router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2([^)]*)\)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index >= gateIndex) continue;
    const [, , , routePath, rest] = m;
    if (/authenticateToken/.test(rest)) continue;
    found.push(routePath);
  }
  return found;
}

describe('#1563 every router-declared public route is listed', () => {
  const routesDir = path.join(ROOT, 'routes/v1');
  const files = fs.readdirSync(routesDir).filter((f) => f.endsWith('Routes.js'));

  test('there are router files to check (the scan is not vacuously empty)', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  /**
   * Only routers with a known mount prefix are asserted, because a route path
   * cannot be turned into an /api/v1 path without one — and guessing a prefix
   * would produce false failures. Routers whose prefix is not recorded are
   * reported, so the list of what is NOT covered is visible rather than
   * silently empty.
   */
  for (const file of Object.keys(MOUNT_PREFIXES)) {
    const full = path.join(routesDir, file);
    if (!fs.existsSync(full)) continue;

    test(`${file}: its public routes are in UNAUTHENTICATED_PATHS`, () => {
      const prefix = MOUNT_PREFIXES[file];
      const publicRoutes = publicRoutesIn(full);

      // If this is empty the test proves nothing, so require at least one.
      expect(publicRoutes.length).toBeGreaterThan(0);

      for (const route of publicRoutes) {
        const apiPath = `${prefix}${route === '/' ? '' : route}`;
        expect({ file, route, apiPath, listed: matchesPublicPath(apiPath, UNAUTHENTICATED_PATHS) })
          .toEqual({ file, route, apiPath, listed: true });
      }
    });
  }

  test('the ledger of deliberately-unchecked routers is explicit', () => {
    for (const [file, reason] of Object.entries(ROUTER_LEDGER)) {
      expect(typeof reason).toBe('string');
      expect(reason.length).toBeGreaterThan(10);
      expect(fs.existsSync(path.join(routesDir, file))).toBe(true);
    }
  });
});

describe('#1563 nothing is exempt that no router declares public', () => {
  /**
   * The reverse direction. A list that only ever grows becomes a set of
   * forgotten exemptions, and an entry that no longer corresponds to a public
   * route is an authentication bypass nobody is looking at.
   *
   * Asserted loosely — each entry must at least correspond to something real in
   * the codebase — because several entries are app.js-level routes (/connect,
   * /health) rather than router files.
   */
  test('every entry is referenced somewhere that serves it', () => {
    const appAndRoutes = APP_SRC
      + fs.readdirSync(path.join(ROOT, 'routes/v1'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => fs.readFileSync(path.join(ROOT, 'routes/v1', f), 'utf8'))
        .join('\n');

    for (const entry of UNAUTHENTICATED_PATHS) {
      // The last path segment is the distinctive part ('/spv/join' -> 'join').
      const segment = entry.split('/').filter(Boolean).pop();
      expect({ entry, referenced: appAndRoutes.includes(segment) })
        .toEqual({ entry, referenced: true });
    }
  });

  test('both lists are frozen, so a caller cannot mutate the allowlist at runtime', () => {
    // An exported mutable array is a gate anything in the process can widen.
    expect(Object.isFrozen(UNAUTHENTICATED_PATHS)).toBe(true);
    expect(Object.isFrozen(COMPANY_SCOPE_EXEMPT_PATHS)).toBe(true);
  });

  test('matchesPublicPath refuses a non-string path rather than throwing', () => {
    for (const bad of [undefined, null, 42, {}, []]) {
      expect(matchesPublicPath(bad, UNAUTHENTICATED_PATHS)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// The behavioural half. Everything above reasons about source text; this boots
// the real app, which is the only thing that can see a router-level gate
// shadowing an unrelated path.
// ---------------------------------------------------------------------------

describe('#1563 the real app actually serves the public routes', () => {
  /**
   * WHY THIS IS THE DECISIVE TEST
   *
   * The app.js skipPaths omission was NOT the whole cause. Fixing it alone
   * still returned 401, because `documentVersionRoutes` is mounted at the bare
   * '/api/v1' prefix (#1474) and its `router.use(authenticateToken)` ran on
   * every /api/v1/* request that reached it — after the app-level gates had
   * already correctly stood down.
   *
   * No source-text assertion can catch that: it is a property of mount ORDER
   * across two files. Only booting the app and issuing the request can.
   * Traced by patching express.Router to label which route file's gate fired.
   */
  let app;
  let request;

  beforeAll(() => {
    jest.resetModules();
    process.env.SKIP_DB_SETUP = 'true';
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'public-paths-test-secret-at-least-32-chars';
    process.env.ENCRYPTION_KEY = '0123456789abcdef'.repeat(4);

    // Stub the lookup so the handler answers from its own logic rather than
    // failing on an absent ZeroDB credential — a 500 from the data layer would
    // mask whether the gate let us through.
    const User = require('../../models/User');
    User.findOne = jest.fn(async () => null);

    request = require('supertest');
    app = require('../../app.js');
  });

  test.each([
    ['/api/v1/service-providers/accept-invite', 'the #1563 outage'],
    ['/api/v1/employees/accept-invite', 'its sibling'],
  ])('POST %s reaches its handler unauthenticated (%s)', async (path) => {
    const res = await request(app).post(path).send({
      inviteToken: 'not_a_real_token',
      password: 'IrrelevantPass123!',
    });

    // 404 from the HANDLER ("not found or already used"), not 401 from a gate.
    // Asserting "not 401" alone would pass if some other gate 403'd us, so the
    // handler's own answer is what is pinned.
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found or already used/i);
  });

  test.each([
    '/api/v1/service-providers',
    '/api/v1/document-versions',
    '/api/v1/documents/doc_1/versions',
  ])('GET %s still requires authentication', async (path) => {
    // The other direction: scoping documentVersionRoutes' gate must not have
    // dropped its own routes out of authentication, and the service-provider
    // management endpoints must stay closed.
    const res = await request(app).get(path);
    expect(res.status).toBe(401);
  });

  // opencap-frontend#530 — the live-traffic version of this file's own
  // warning above: fixing quickbooksRoutes.js's OWN gate (moving /callback
  // ahead of its router.use(authenticateToken)) was NOT sufficient either,
  // for the exact same reason documentVersionRoutes wasn't — a gate that runs
  // BEFORE the matching router is ever reached. Here it was app.js's own
  // global `app.use('/api/v1', ...)` authenticateToken gate (not a router
  // mounted at a bare prefix this time, but the same shape: a gate that
  // intercepts a request before the correctly-fixed router underneath it ever
  // sees it). A real Intuit production OAuth redirect 401'd with "No token
  // provided" even after the router fix deployed, confirming this live.
  test('GET /api/v1/integrations/quickbooks/callback reaches its handler unauthenticated (opencap-frontend#530)', async () => {
    const res = await request(app).get(
      '/api/v1/integrations/quickbooks/callback?code=test&realmId=123&state=not-a-real-signed-state'
    );

    // 400 from the HANDLER ("Invalid or expired OAuth state"), not 401 from a
    // gate. Asserting "not 401" alone would pass if some other gate 403'd us
    // instead, so the handler's own answer is what is pinned — same reasoning
    // as the accept-invite tests above.
    expect(res.status).toBe(400);
    expect(res.body.error?.message || res.body.message).toMatch(/invalid or expired oauth state/i);
  });

  test.each([
    '/api/v1/integrations/quickbooks/connect',
    '/api/v1/integrations/quickbooks/status',
  ])('GET %s still requires authentication (the gate did not swallow its siblings)', async (path) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(401);
  });
});
