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

/**
 * Issue #1743: `app.js` also mounts routers by DIRECT `app.use(...)` calls,
 * outside the `routes` loop. Resolve the local variable in such a call back to
 * the route file it was required from.
 */
function directMountDeclarations() {
  const varToFile = {};
  const pats = [
    /const\s+(\w+)\s*=\s*safeRequire\(path\.join\(__dirname,\s*'([^']+)'\)\)/g,
    /const\s+(\w+)\s*=\s*require\('\.\/(routes\/[^']+)'\)/g,
  ];
  for (const re of pats) {
    for (const m of appSrc.matchAll(re)) varToFile[m[1]] = m[2];
  }

  const out = [];
  const seen = new Set();
  for (const m of appSrc.matchAll(/app\.use\('(\/api\/v1[^']*)',\s*(\w+)\)/g)) {
    const file = varToFile[m[2]];
    if (!file) continue; // an inline middleware, not a route module
    const line = appSrc.slice(0, m.index).split('\n').length;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push({ line, mount: m[1], file });
  }
  return out;
}

/** Source line of the `routes` registration loop, for ordering. */
function loopLine() {
  return appSrc.slice(0, appSrc.indexOf('Object.entries(routes)')).split('\n').length;
}

/** Load a route module by repo-relative path and read its declared routes. */
function loadRouterByFile(relFile) {
  for (const candidate of [
    path.join(repoRoot, `${relFile}.js`),
    path.join(repoRoot, relFile),
  ]) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const r = require(candidate);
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

/** Load a router named by its `routes`-object key. */
function loadRouter(key) {
  for (const dir of ['routes/v1', 'routes']) {
    const found = loadRouterByFile(`${dir}/${key}`);
    if (found) return found;
    if (fs.existsSync(path.join(repoRoot, dir, `${key}.js`))) return null;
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

/**
 * Build the mount table.
 *
 * Issue #1743: this covers BOTH registration mechanisms, because the first
 * version of this guard saw only the `routes` loop — 102 of the 114 real
 * mounts. The other 12 are direct `app.use(...)` calls, and four of them
 * register BEFORE the loop (`/api/v1/agents`, `/api/v1/companies`,
 * `/api/v1/newsletter`, `/api/v1/support`). Those four are the sharper half:
 * registering first, a bare-root or param route on any of them wins over every
 * loop-registered router at a deeper prefix, and #1713's deepest-first sort
 * cannot help because it only orders mounts WITHIN the loop.
 *
 * Nothing is broken today — verified by running this analysis over all 114
 * mounts on both sides of #1713's fix: 3 shadowed before, 0 after. But the 12
 * were clean by luck, and a reviewer seeing this guard pass would reasonably
 * conclude a new direct mount was safe. That is the same false-clean shape as
 * #1494's green-tests-over-unloadable-code.
 *
 * ORDERING. Each entry carries its real `order` position:
 *   - a direct mount's own source line;
 *   - a loop mount's position is the loop's line plus a fractional offset for
 *     its index in the loop's POST-SORT (deepest-first) sequence, so the table
 *     reflects what app.js actually does rather than declaration order.
 *
 * The direct mounts are deliberately NOT re-sorted. Several are early for
 * stated reasons (see app.js:331 and :1094 on why `employeeRoutes` is handled
 * specially), so the guard's job is to report the real order and fail on a real
 * collision, not to impose an order of its own.
 */
function buildMounts() {
  const paths = mountPaths();
  const atLoop = loopLine();
  const out = [];

  for (const d of directMountDeclarations()) {
    const routes = loadRouterByFile(d.file);
    if (!routes) continue;
    out.push({ key: d.file, mount: d.mount, routes, order: d.line, via: 'direct' });
  }

  // The loop's own registration order is deepest-prefix-first (#1713).
  const loopEntries = [];
  for (const key of declarationOrder()) {
    const routes = loadRouter(key);
    if (!routes) continue;
    loopEntries.push({ key, mount: paths[key] || defaultMount(key), routes, via: 'loop' });
  }
  depthSorted(loopEntries).forEach((e, i) => {
    out.push({ ...e, order: atLoop + (i + 1) / 10000 });
  });

  return out.sort((a, b) => a.order - b.order);
}

/** Deepest mount prefix first — app.js's registration rule for the loop. */
function depthSorted(entries) {
  return [...entries].sort(
    (a, b) =>
      b.mount.split('/').filter(Boolean).length - a.mount.split('/').filter(Boolean).length
  );
}

/**
 * The table as app.js registers it: `order` already encodes both mechanisms.
 */
function realOrder(mounts) {
  return [...mounts].sort((a, b) => a.order - b.order).map((m) => m.key);
}

/**
 * The table as it would be WITHOUT #1713's sort: direct mounts keep their
 * source lines, loop mounts fall back to declaration order.
 */
function preFixOrder(mounts) {
  const atLoop = loopLine();
  const decl = declarationOrder();
  return [...mounts]
    .map((m) =>
      m.via === 'loop'
        ? { key: m.key, order: atLoop + (decl.indexOf(m.key) + 1) / 10000 }
        : { key: m.key, order: m.order }
    )
    .sort((a, b) => a.order - b.order)
    .map((m) => m.key);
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
    // Both registration mechanisms must be represented (#1743).
    expect(mounts.some((m) => m.via === 'loop')).toBe(true);
    expect(mounts.some((m) => m.via === 'direct')).toBe(true);
    // Every entry must carry a real order, or the ordering cases are nonsense.
    expect(mounts.every((m) => Number.isFinite(m.order))).toBe(true);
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
    expect(findShadowed(mounts, realOrder(mounts))).toEqual([]);
  });

  it('detects the three real #1713 regressions if declaration order returns', () => {
    // Non-vacuity, measured rather than asserted: under the OLD order the
    // detector must find exactly the three routes the issue reported. If this
    // goes green with an empty list, the detector has stopped working and the
    // test above means nothing.
    const shadowed = findShadowed(mounts, preFixOrder(mounts));

    expect(shadowed.join('\n')).toMatch(/DELETE \/api\/v1\/integrations\/quickbooks/);
    expect(shadowed.join('\n')).toMatch(/POST \/api\/v1\/documents\/search/);
    expect(shadowed.join('\n')).toMatch(/GET \/api\/v1\/documents\/search\/analytics/);
    expect(shadowed.length).toBeGreaterThanOrEqual(3);
  });

  it('a deeper sibling with a bare-root route is safe under the new order', () => {
    // mercury and clerky sit under /api/v1/integrations and are unshadowed
    // today only because neither declares a bare-root route. Assert the
    // ORDERING protects them, so adding one later cannot silently break.
    const mercury = mounts.find((m) => m.key === 'mercuryRoutes');
    expect(mounts.find((m) => m.key === 'integrationMarketplaceRoutes')).toBeTruthy();
    expect(mercury).toBeTruthy();

    const hypothetical = mounts.map((m) =>
      m.key === 'mercuryRoutes'
        ? { ...m, routes: [...m.routes, { declared: '/', methods: ['DELETE'] }] }
        : m
    );

    expect(findShadowed(hypothetical, realOrder(hypothetical))).toEqual([]);
    // ...and would have been broken under the old order, which is the point.
    expect(findShadowed(hypothetical, preFixOrder(hypothetical)).join('\n')).toMatch(
      /DELETE \/api\/v1\/integrations\/mercury/
    );
  });

  /**
   * Issue #1743: the direct `app.use(...)` mounts.
   */
  describe('#1743 the direct app.use mounts are covered too', () => {
    const direct = mounts.filter((m) => m.via === 'direct');

    it('the direct mounts are actually in the table, by name', () => {
      // Anti-decoration. If the `app.use` parser silently stops matching, the
      // extension becomes ornamental and the "no route is shadowed" case
      // quietly narrows back to the loop — green, and checking less.
      expect(direct.length).toBeGreaterThanOrEqual(8);
      const byMount = direct.map((m) => m.mount);
      for (const m of ['/api/v1/companies', '/api/v1/api-keys', '/api/v1/securities']) {
        expect(byMount).toContain(m);
      }
    });

    it('includes mounts registered BEFORE the routes loop', () => {
      // These are the sharp ones: registering first, they beat every
      // loop-registered router at a deeper prefix, and #1713's sort cannot
      // reach them because it only orders mounts within the loop.
      const atLoop = loopLine();
      const early = direct.filter((m) => m.order < atLoop);
      expect(early.length).toBeGreaterThan(0);
      expect(early.map((m) => m.mount)).toContain('/api/v1/companies');
    });

    it('a colliding route on a pre-loop direct mount is CAUGHT', () => {
      // The real non-vacuity proof for this extension. `/api/v1/companies` is
      // mounted early and shallow, with loop routers beneath it; give it a
      // `/:id` and the deeper router's bare-root route must be reported.
      const companies = direct.find((m) => m.mount === '/api/v1/companies');
      expect(companies).toBeTruthy();

      const victim = mounts.find(
        (m) =>
          m.mount.startsWith('/api/v1/companies/') &&
          m.routes.some((r) => r.declared === '/' && r.methods.length)
      );
      const deeper =
        victim ||
        // No real router sits under /api/v1/companies with a bare-root route
        // today, so synthesise one rather than skipping the assertion.
        {
          key: 'syntheticDeepRouter',
          mount: '/api/v1/companies/widgets',
          routes: [{ declared: '/', methods: ['DELETE'] }],
          order: loopLine() + 0.5,
          via: 'loop',
        };

      const hypothetical = [
        ...mounts.filter((m) => m.key !== deeper.key),
        deeper,
        {
          ...companies,
          routes: [...companies.routes, { declared: '/:id', methods: ['DELETE'] }],
        },
      ].filter((m, i, a) => a.findIndex((x) => x.key === m.key) === i);

      const found = findShadowed(hypothetical, realOrder(hypothetical));
      expect(found.join('\n')).toMatch(/DELETE \/api\/v1\/companies\/widgets/);
    });
  });

  /**
   * Issue #1754: `agentOnboardingRoutes` was registered BOTH directly and via
   * the `routes` object, mounting the same module twice at `/api/v1/agents`.
   *
   * That duplicate was inert — the file gates per route rather than with a
   * blanket `router.use`, so the first mount served everything with each
   * route's own correct gate and the second was unreachable. But it was inert
   * because of a property of a DIFFERENT file: convert that file to a blanket
   * `router.use(authenticateToken)` and the two mounts stop being equivalent,
   * because the direct one sits ahead of the global /api/v1 gates and the loop
   * one sits behind them. That is #1563's shape.
   *
   * THE PREDICATE IS "SAME FILE AT THE SAME PATH", NOT "SAME FILE".
   *
   * My first attempt asserted that no route file appears in both mechanisms.
   * That failed with 8 hits, and the 8 are all CORRECT — they are the
   * deliberate frontend-compatibility aliases under app.js's own "Route
   * aliases for frontend compatibility" heading, each mounting a shared file
   * at a DIFFERENT second path:
   *
   *   stakeholderRoutes           /api/v1/shareholders  <- /api/v1/stakeholders
   *   securityIssuanceRoutes      /api/v1/securities    <- /api/v1/security-issuances
   *   safeRoutes                  /api/v1/safe-agreements
   *   spvRoutes                   /api/v1/spv
   *   investorRoutes              /api/v1/investors
   *   documentAccessRoutes        /api/v1/document-access
   *   fundraisingAnalyticsRoutes  /api/v1/fundraising-analytics
   *
   * Mounting one router at two paths is a normal, intentional thing to do.
   * #1754's defect was narrower: the same file at the SAME path, which is pure
   * duplication with no second path to serve — and whose two registrations land
   * on opposite sides of the global /api/v1 gates.
   *
   * Recording the wrong first predicate because it is the trap: "no duplicate
   * registrations" sounds like the right rule and would have condemned seven
   * deliberate aliases (lesson of #1650 — check whether instances of a pattern
   * are deliberate before treating the pattern as the bug).
   */
  describe('#1754 no route file is registered twice at the SAME path', () => {
    /** file -> the mount path the routes loop gives it. */
    function loopMountByFile() {
      const paths = mountPaths();
      const out = new Map();
      for (const key of declarationOrder()) {
        out.set(`routes/v1/${key}`, paths[key] || defaultMount(key));
      }
      return out;
    }

    it('no direct mount duplicates its own loop mount', () => {
      const loopMount = loopMountByFile();
      const doubled = directMountDeclarations()
        .filter((d) => loopMount.get(d.file) === d.mount)
        .map(
          (d) =>
            `${d.file} is mounted at ${d.mount} BOTH directly (app.js:${d.line}) and via the routes object`
        );

      expect(doubled).toEqual([]);
    });

    it('that check can actually fail, and spares the deliberate aliases', () => {
      const loopMount = loopMountByFile();
      expect(loopMount.size).toBeGreaterThan(50);
      const direct = directMountDeclarations();
      expect(direct.length).toBeGreaterThanOrEqual(8);

      // The seven frontend aliases share a file with the loop at a DIFFERENT
      // path and must NOT be reported. If this count drops to zero the
      // predicate has become trivially true and proves nothing.
      const aliases = direct.filter(
        (d) => loopMount.has(d.file) && loopMount.get(d.file) !== d.mount
      );
      expect(aliases.length).toBeGreaterThanOrEqual(7);
      expect(aliases.map((d) => d.mount)).toContain('/api/v1/shareholders');

      // And #1754's exact regression IS reported: a direct mount landing on
      // the same path the loop already gives that same file.
      const sameFileSamePath = [
        ...direct,
        { line: 321, mount: loopMount.get('routes/v1/documentRoutes'), file: 'routes/v1/documentRoutes' },
      ].filter((d) => loopMount.get(d.file) === d.mount);
      expect(sameFileSamePath.length).toBe(1);

      // agentOnboardingRoutes is out of the routes object entirely now.
      expect(loopMount.has('routes/v1/agentOnboardingRoutes')).toBe(false);
    });

    it('agentOnboardingRoutes keeps its pre-auth-gate position', () => {
      // The reason the loop entry was the one removed rather than the direct
      // mount. Two of its routes are public by design, so a mount behind the
      // global /api/v1 gates would break agent self-provisioning silently.
      const direct = directMountDeclarations().find(
        (d) => d.file === 'routes/v1/agentOnboardingRoutes'
      );
      expect(direct).toBeTruthy();
      expect(direct.mount).toBe('/api/v1/agents');
      // The global gates are `app.use('/api/v1', ...)` inline middlewares,
      // registered well after this mount. Compare source positions.
      const firstGlobalGate = appSrc.slice(0, appSrc.indexOf("app.use('/api/v1', (req, res, next)")).split('\n').length;
      expect(direct.line).toBeLessThan(firstGlobalGate);
    });
  });
});
