/**
 * Issue #1713: a router mounted at a PREFIX of another router's mount can
 * silently swallow the deeper router's routes, because Express matches layers
 * in registration order and `routes` was registered in declaration order.
 *
 * Three real routes were lost on `main`:
 *
 *   DELETE /api/v1/integrations/quickbooks
 *     owned by  quickbooksRoutes        (DELETE /)
 *     stolen by integrationMarketplaceRoutes (DELETE /:id)
 *
 *   POST   /api/v1/documents/search
 *     owned by  semanticSearchRoutes    (POST /)
 *     stolen by documentRoutes          (POST /search)
 *
 *   GET    /api/v1/documents/search/analytics
 *     owned by  semanticSearchRoutes    (GET /analytics)
 *     stolen by documentRoutes          (GET /:id/analytics)
 *
 * This is a cousin of #1563 (a path-less `router.use` at a shared prefix
 * applying to a different router) but a distinct mechanism: not middleware
 * bleed, route-pattern shadowing between two routers at nested mounts. Both
 * routers are correct in isolation, which is why reading either one finds
 * nothing.
 *
 * WHY A GUARD AND NOT JUST THE REORDER.
 * The reorder in app.js fixes all three. It does not stop the next sibling
 * under a shared prefix from being added with a bare-root route and a parent
 * that gained a `/:id` in between. `mercuryRoutes` and `clerkyIntegrationRoutes`
 * already sit under `/api/v1/integrations`; they are safe today only because
 * neither declares a bare-root route. That is luck, not design.
 *
 * HOW IT DECIDES, which is the part that has to be right.
 * It reads the REAL route files' REAL stacks and app.js's REAL key->path
 * mapping, then asks Express's own path-to-regexp whether an earlier layer
 * matches a later layer's URL. No hand-written list of known pairs: a guard
 * whose coverage is a literal is a guard that goes stale (#1494's ledger went
 * stale against a concurrent mount within hours).
 *
 * It deliberately does NOT boot the app or execute handlers — doing so drags in
 * every service and DB client, and an earlier attempt at exactly that produced
 * 500s from unrelated dependencies that looked like routing results.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const appSrc = fs.readFileSync(path.join(repoRoot, 'app.js'), 'utf8');

/** Registration order: the `routes` object's `key: safeRequire(...)` lines. */
function declarationOrder() {
  const keys = [];
  for (const m of appSrc.matchAll(/^\s{2}(\w+):\s*safeRequire\(/gm)) keys.push(m[1]);
  return keys;
}

/** key -> mount path, from app.js's if/else-if chain, else its default rule. */
function mountPaths() {
  const map = {};
  for (const m of appSrc.matchAll(/key === '(\w+)'\)\s*\{\s*(?:\/\/[^\n]*\n\s*)?path = '([^']+)'/g)) {
    if (!(m[1] in map)) map[m[1]] = m[2];
  }
  return map;
}

function defaultMount(key) {
  return `/api/v1/${key.replace('Routes', '').toLowerCase()}`;
}

/** Load a router and read its declared routes, or null if it will not load. */
function loadRouter(key) {
  for (const dir of ['routes/v1', 'routes']) {
    const file = path.join(repoRoot, dir, `${key}.js`);
    if (!fs.existsSync(file)) continue;
    try {
      const r = require(file);
      if (!r || !Array.isArray(r.stack)) return null;
      return r.stack
        .filter((l) => l.route)
        .map((l) => ({
          declared: l.route.path,
          methods: Object.keys(l.route.methods || {})
            .filter((x) => x !== '_all')
            .map((x) => x.toUpperCase()),
        }));
    } catch (e) {
      // A router that cannot load is a different problem (#1494) and is not
      // this guard's business. Skipping it is correct: it mounts nothing, so
      // it shadows nothing and is shadowed by nothing.
      return null;
    }
  }
  return null;
}

function joinMount(mount, declared) {
  return `${mount}${declared === '/' ? '' : declared}`.replace(/\/+$/, '') || '/';
}

/**
 * Does the express pattern `patternFull` match the concrete url `url`?
 * Segment-wise, treating `:param` as a single-segment wildcard — which is
 * exactly what Express does for these patterns, and avoids depending on which
 * path-to-regexp major version is installed.
 */
function patternMatches(patternFull, url) {
  const ps = patternFull.split('/').filter(Boolean);
  const us = url.split('/').filter(Boolean);
  if (ps.length !== us.length) return false;
  return ps.every((seg, i) => seg.startsWith(':') || seg === us[i]);
}

/** Build the ordered mount table once. */
function buildMounts() {
  const paths = mountPaths();
  const out = [];
  for (const key of declarationOrder()) {
    const routes = loadRouter(key);
    if (!routes) continue;
    out.push({ key, mount: paths[key] || defaultMount(key), routes });
  }
  return out;
}

/**
 * Every route that a DEEPER-mounted router owns but a shallower-mounted router
 * would match first — evaluated in the order app.js actually registers them.
 */
function findShadowed(mounts, registrationOrder) {
  const pos = new Map(registrationOrder.map((k, i) => [k, i]));
  const findings = [];

  for (const child of mounts) {
    for (const r of child.routes) {
      const url = joinMount(child.mount, r.declared);
      // A concrete URL is only probeable when it contains no params of its own.
      if (url.split('/').some((s) => s.startsWith(':'))) continue;

      for (const other of mounts) {
        if (other.key === child.key) continue;
        // Only a STRICTLY shallower prefix of this child's mount can collide.
        const parent = other.mount.replace(/\/$/, '');
        if (parent === child.mount) continue;
        if (!`${child.mount}/`.startsWith(`${parent}/`)) continue;
        // ...and only if it registers FIRST.
        if (pos.get(other.key) >= pos.get(child.key)) continue;

        for (const or of other.routes) {
          const shared = or.methods.filter((m) => r.methods.includes(m));
          if (!shared.length) continue;
          if (patternMatches(joinMount(other.mount, or.declared), url)) {
            findings.push(
              `${shared.join('/')} ${url}` +
                ` — owned by ${child.key} (${child.mount}${r.declared})` +
                `, stolen by ${other.key} (${other.mount}${or.declared})`
            );
          }
        }
      }
    }
  }
  return findings;
}

describe('#1713 no router shadows a more deeply-mounted router', () => {
  const mounts = buildMounts();

  it('the mount table was actually built (guard is not vacuously empty)', () => {
    // Without this, a regex that silently stops matching turns the whole file
    // green while checking nothing — the failure mode this repo keeps hitting.
    expect(mounts.length).toBeGreaterThan(50);
    const nested = mounts.filter((m) => m.mount.split('/').filter(Boolean).length > 3);
    expect(nested.length).toBeGreaterThan(0);
    const qb = mounts.find((m) => m.key === 'quickbooksRoutes');
    expect(qb && qb.mount).toBe('/api/v1/integrations/quickbooks');
    expect(qb.routes.some((r) => r.declared === '/' && r.methods.includes('DELETE'))).toBe(true);
  });

  it('app.js registers deepest-prefix-first, not in declaration order', () => {
    // The actual fix. Pinned as source structure because the ordering is what
    // makes every other case in this file safe by construction.
    expect(appSrc).toMatch(/pendingMounts\s*\.slice\(\)\s*\.sort\(/);
    expect(appSrc).toMatch(/b\.path\.split\('\/'\)\.filter\(Boolean\)\.length\s*-\s*a\.path/);
    // And nothing mounts directly inside the collection loop any more.
    const loop = appSrc.slice(appSrc.indexOf('const pendingMounts'), appSrc.indexOf('// Register deepest prefix first'));
    expect(loop).not.toMatch(/app\.use\(path, route\)/);
  });

  it('no route is shadowed under the real registration order', () => {
    const order = [...mounts]
      .sort(
        (a, b) =>
          b.mount.split('/').filter(Boolean).length - a.mount.split('/').filter(Boolean).length
      )
      .map((m) => m.key);

    const shadowed = findShadowed(mounts, order);
    expect(shadowed).toEqual([]);
  });

  it('detects the three real #1713 regressions if declaration order returns', () => {
    // Non-vacuity, measured rather than asserted: under the OLD order the
    // detector must find exactly the three routes the issue reported. If this
    // goes green with an empty list, the detector has stopped working and the
    // test above means nothing.
    const shadowed = findShadowed(mounts, declarationOrder());

    expect(shadowed.join('\n')).toMatch(/DELETE \/api\/v1\/integrations\/quickbooks/);
    expect(shadowed.join('\n')).toMatch(/POST \/api\/v1\/documents\/search/);
    expect(shadowed.join('\n')).toMatch(/GET \/api\/v1\/documents\/search\/analytics/);
    expect(shadowed.length).toBeGreaterThanOrEqual(3);
  });

  it('a deeper sibling with a bare-root route is safe under the new order', () => {
    // mercury and clerky sit under /api/v1/integrations and are unshadowed
    // today only because neither declares a bare-root route. Assert the
    // ORDERING protects them, so adding one later cannot silently break.
    const marketplace = mounts.find((m) => m.key === 'integrationMarketplaceRoutes');
    const mercury = mounts.find((m) => m.key === 'mercuryRoutes');
    expect(marketplace && mercury).toBeTruthy();

    const withBareRoot = {
      ...mercury,
      routes: [...mercury.routes, { declared: '/', methods: ['DELETE'] }],
    };
    const hypothetical = mounts.map((m) => (m.key === 'mercuryRoutes' ? withBareRoot : m));

    const order = [...hypothetical]
      .sort(
        (a, b) =>
          b.mount.split('/').filter(Boolean).length - a.mount.split('/').filter(Boolean).length
      )
      .map((m) => m.key);

    expect(findShadowed(hypothetical, order)).toEqual([]);
    // ...and would have been broken under the old order, which is the point.
    expect(findShadowed(hypothetical, declarationOrder()).join('\n')).toMatch(
      /DELETE \/api\/v1\/integrations\/mercury/
    );
  });
});
