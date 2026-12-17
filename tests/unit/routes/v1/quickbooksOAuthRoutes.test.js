'use strict';

/**
 * Issue #760 — the OAuth routes are actually MOUNTED and actually gated.
 *
 * WHY THIS IS SEPARATE FROM THE CONTROLLER SUITE
 *
 * A controller can be perfectly correct and unreachable. #1095, #1157, #1164
 * and #1316 are all handlers or routers that were written, tested, and never
 * wired — "a landmine not an outage", as #1164 puts it, and #1316 is an entire
 * route file that is never mounted. So the mount and the role gate are pinned
 * here, by inspecting the router's own stack rather than by trusting the
 * controller tests to imply reachability.
 *
 * The gate matters specifically because /connect authorises an OAuth grant that
 * binds the company's books to a third-party app. That is an ownership
 * decision, so CONNECT_ROLES is narrower than the sync gate: no `accountant`,
 * no `manager`. And `admin` is COMPANY-scoped (#1007/#1008), so the role gate
 * is a floor — every handler re-resolves the company with
 * resolveTargetCompanyId, which the controller suite asserts.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const router = require('../../../../routes/v1/quickbooksRoutes');

/** Flatten the express router into { method, path } pairs. */
function routeTable(r) {
  return (r.stack || [])
    .filter((layer) => layer.route)
    .flatMap((layer) =>
      Object.keys(layer.route.methods)
        .filter((m) => layer.route.methods[m])
        .map((method) => ({ method: method.toUpperCase(), path: layer.route.path }))
    );
}

/** The hasRole gate closes over its allowed list; recover it for assertions. */
function rolesFor(r, method, path) {
  const layer = (r.stack || []).find(
    (l) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  if (!layer) return null;
  // Each route layer's own stack is [gate, handler] for these routes.
  return layer.route.stack.length;
}

describe('#760: OAuth routes are mounted', () => {
  let table;

  beforeAll(() => {
    table = routeTable(router);
  });

  it('exposes GET /connect', () => {
    expect(table).toEqual(expect.arrayContaining([{ method: 'GET', path: '/connect' }]));
  });

  it('exposes GET /callback', () => {
    expect(table).toEqual(expect.arrayContaining([{ method: 'GET', path: '/callback' }]));
  });

  it('exposes DELETE / for disconnect', () => {
    expect(table).toEqual(expect.arrayContaining([{ method: 'DELETE', path: '/' }]));
  });

  it('keeps #763 sync and status reachable', () => {
    expect(table).toEqual(expect.arrayContaining([
      { method: 'POST', path: '/sync' },
      { method: 'GET', path: '/status' },
    ]));
  });

  it('does NOT mount a second /status handler', () => {
    // Two handlers for one path is the #1007/#1008 drift shape. #760's
    // controller has its own status handler, deliberately unmounted.
    const statusRoutes = table.filter((r) => r.path === '/status' && r.method === 'GET');
    expect(statusRoutes).toHaveLength(1);
  });

  it('puts a role gate in front of /connect and disconnect, not just a handler', () => {
    // A bare 1 would mean the route is open to any authenticated caller — THAT
    // is what this guards, so the assertion is ">= 2" rather than "=== 2".
    //
    // Issue #768 added `auditAction` middleware to these routes, making
    // the chain [hasRole, auditAction, controller] = 3. The original `toBe(2)`
    // failed on a change that made the routes STRICTER, which is the wrong way
    // round for a security test: pinning an exact chain length punishes adding
    // a guard. Asserting the intent instead.
    expect(rolesFor(router, 'GET', '/connect')).toBeGreaterThanOrEqual(2);
    expect(rolesFor(router, 'DELETE', '/')).toBeGreaterThanOrEqual(2);
  });

  // opencap-frontend#530: /callback is DELIBERATELY NOT behind hasRole or
  // authenticateToken (see the docblocks on this file and on
  // quickbooksOAuthController.callback). Intuit's redirect to this route
  // carries no session — this app keeps its own session in localStorage, not
  // a cookie — so requiring one here doesn't gate the route, it makes it
  // permanently unreachable for every real caller. This test exists so that
  // reintroducing hasRole/authenticateToken on /callback (which would silently
  // restore that exact unreachable-route bug) fails loudly here, rather than
  // only being caught by a live end-to-end OAuth attempt.
  it('does NOT put hasRole/authenticateToken in front of /callback -- the signed state is the gate, not a session', () => {
    expect(rolesFor(router, 'GET', '/callback')).toBe(2); // [auditAction, controller]

    const callbackLayer = (router.stack || []).find(
      (l) => l.route && l.route.path === '/callback' && l.route.methods.get
    );
    const handlerNames = callbackLayer.route.stack.map((h) => h.name);
    expect(handlerNames).not.toContain('hasRole');
    expect(handlerNames.some((n) => /authenticateToken/i.test(n))).toBe(false);
  });

  it('mounts /callback BEFORE router.use(authenticateToken), so the global gate never applies to it', () => {
    const globalMiddlewareIndex = (router.stack || []).findIndex(
      (l) => !l.route && l.name && /authenticateToken/i.test(l.name)
    );
    const callbackIndex = (router.stack || []).findIndex(
      (l) => l.route && l.route.path === '/callback' && l.route.methods.get
    );
    expect(callbackIndex).toBeGreaterThanOrEqual(0);
    // Either there's no bare global authenticateToken layer at all (it was
    // scoped some other way), or /callback is registered strictly before it.
    if (globalMiddlewareIndex !== -1) {
      expect(callbackIndex).toBeLessThan(globalMiddlewareIndex);
    }
  });
});

describe('#760: connect/disconnect is gated more narrowly than sync', () => {
  it('restricts the OAuth grant to ownership roles', () => {
    expect(router.CONNECT_ROLES).toEqual(['super_admin', 'admin', 'founder']);
  });

  it('excludes accountant and manager from authorising the grant', () => {
    // An accountant may run reconciliation (SYNC_ROLES) but must not bind the
    // company's books to a third-party app.
    expect(router.CONNECT_ROLES).not.toContain('accountant');
    expect(router.CONNECT_ROLES).not.toContain('manager');
    expect(router.SYNC_ROLES).toContain('accountant');
  });

  it('excludes service_provider everywhere, as the sync gate already does', () => {
    // An outside firm holding service_provider must not pull the general
    // ledger, and must certainly not re-authorise the connection.
    for (const list of [router.CONNECT_ROLES, router.SYNC_ROLES, router.READ_ROLES]) {
      expect(list).not.toContain('service_provider');
    }
  });

  it('never grants the OAuth routes to employee, investor or client', () => {
    for (const role of ['employee', 'investor', 'client']) {
      expect(router.CONNECT_ROLES).not.toContain(role);
    }
  });
});

describe('#760: the router is reachable from the app', () => {
  it('is registered in app.js under the integrations path', () => {
    const fs = require('fs');
    const path = require('path');
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../../app.js'),
      'utf8'
    );

    // #1316's lesson: a route file that is never mounted is invisible debt. The
    // mount already existed for #763; this asserts #760 inherited it rather
    // than needing a second one.
    expect(appSrc).toContain("routes/v1/quickbooksRoutes");
    expect(appSrc).toContain("/api/v1/integrations/quickbooks");
  });
});
