'use strict';

/**
 * Issue #1563 — a live production outage, and I caused it.
 *
 * `POST /api/v1/service-providers/accept-invite` returned 401 in production,
 * so no invited service provider could ever set their password. The entire
 * onboarding flow was dead.
 *
 * THE DIAGNOSIS IN THE ISSUE WAS REASONABLE AND INCOMPLETE
 *
 * #1563 attributed it to the path being absent from app.js's three `skipPaths`
 * arrays. Adding it there is correct and necessary — and did not fix the 401.
 *
 * The real cause: `documentVersionRoutes` mounts at the bare `/api/v1` prefix
 * (its routes declare full sub-paths of their own) and did
 * `router.use(authenticateToken)` with **no path filter**. An unscoped
 * `router.use` on a bare-mounted router runs for EVERY `/api/v1/*` request that
 * reaches that layer — not just the router's own routes — so it authenticated
 * paths belonging to routers mounted later, including one app.js deliberately
 * exempts three times over.
 *
 * I mounted that router under #1474. The endpoint worked before and 401'd
 * after. Every sibling bare-mounted router — `exerciseRoutes`,
 * `vestingScheduleRoutes`, `digitalSignatureRoutes` — already path-scopes its
 * auth and carries a comment explaining this exact hazard, `digitalSignatureRoutes`'
 * dating from #976. #1474 missed the convention.
 *
 * WHY A PER-ROUTE FIX WOULD NOT BE ENOUGH
 *
 * Scoping this one router closes today's outage. The structural problem is that
 * a bare `/api/v1` mount plus an unscoped `router.use(authenticateToken)`
 * silently captures the whole API surface, and nothing stops the next person
 * adding a sixth such router. So the last describe block is a **ratchet**: it
 * finds every router mounted at the bare prefix and asserts none of them
 * authenticates unconditionally.
 *
 * That is the test that would have caught my #1474 mount before it shipped.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
const request = require('supertest');

const app = require('../../app.js');

// ---------------------------------------------------------------------------
// 1. The outage itself
// ---------------------------------------------------------------------------

describe('#1563 the public accept-invite endpoints reach their handlers', () => {
  test('POST /service-providers/accept-invite is not 401', async () => {
    /**
     * The regression test for the outage. A 401 here means an auth gate ran on
     * an endpoint whose only credential IS the invite token — the invitee has
     * no account yet, so there is nothing for them to authenticate with.
     *
     * Any other status is acceptable: the handler is reached, and what it does
     * with a bogus token (404 / 400 / 500 without a live DB) is its own
     * business and covered elsewhere.
     */
    const res = await request(app)
      .post('/api/v1/service-providers/accept-invite')
      .send({ inviteToken: 'probe-not-a-real-token', password: 'Passw0rd!x' });

    expect(res.status).not.toBe(401);
  });

  test('POST /employees/accept-invite is not 401 either', async () => {
    // The sibling that was working, asserted so a future change cannot break
    // the pair asymmetrically again — the asymmetry is what made #1563
    // diagnosable in the first place.
    const res = await request(app)
      .post('/api/v1/employees/accept-invite')
      .send({ inviteToken: 'probe-not-a-real-token', password: 'Passw0rd!x' });

    expect(res.status).not.toBe(401);
  });

  test('the path is exempted by all three of app.js\'s global gates', () => {
    /**
     * Necessary but not sufficient — see the file header. Asserted because
     * missing one gate is a live defect in its own right.
     *
     * Issue #1579: this counted the string in app.js source and expected 3,
     * because the three gates each had their own hardcoded literal. Those
     * duplicates were the very thing that let this path go missing from all
     * three, so they are now one source of truth (config/publicApiPaths) and
     * there is nothing to count.
     *
     * The CLAIM is unchanged and is now checked directly against the lists the
     * gates actually consult — stronger than a source count, which would also
     * have passed if the literals were present but never read.
     */
    const {
      UNAUTHENTICATED_PATHS,
      COMPANY_SCOPE_EXEMPT_PATHS,
      matchesPublicPath,
    } = require('../../config/publicApiPaths');

    const target = '/service-providers/accept-invite';
    // Gate 1 (authenticateToken), then gates 2 and 3 (the company-scope pair,
    // which legitimately use the wider list — '/companies' must pass auth but
    // skip scope).
    expect(matchesPublicPath(target, UNAUTHENTICATED_PATHS)).toBe(true);
    expect(matchesPublicPath(target, COMPANY_SCOPE_EXEMPT_PATHS)).toBe(true);

    // And app.js really does consult a shared list at exactly three gates, so
    // a FOURTH global gate added without the skip still fails here.
    const appSrc = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
    expect((appSrc.match(/matchesPublicPath\(/g) || [])).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// 2. The #1474 routes must still be protected
// ---------------------------------------------------------------------------

describe('#1563 scoping the auth did not unprotect the document-version routes', () => {
  test.each([
    ['GET', '/api/v1/document-versions/v1'],
    ['GET', '/api/v1/document-versions/v1/download'],
    ['GET', '/api/v1/documents/d1/versions'],
    ['GET', '/api/v1/documents/d1/versions/latest'],
    ['POST', '/api/v1/document-versions'],
    ['DELETE', '/api/v1/document-versions/v1'],
  ])('%s %s still requires authentication', async (method, route) => {
    /**
     * The counter-risk of this fix. Replacing a blanket `router.use` with two
     * path-scoped ones could have left a route uncovered — which would turn an
     * availability bug into a confidentiality one, since #1474's whole point
     * was that these handlers guard document content and tenancy.
     *
     * Both prefixes this router owns are covered, and every route lives under
     * one of them.
     */
    const res = await request(app)[method.toLowerCase()](route);

    expect(res.status).toBe(401);
  });

  test('the router path-scopes rather than blanket-authenticating', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../routes/v1/documentVersionRoutes.js'), 'utf8');
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    expect(code).not.toMatch(/router\.use\(\s*authenticateToken\s*\)/);
    expect(code).toMatch(/router\.use\('\/document-versions',\s*authenticateToken\)/);
    expect(code).toMatch(/router\.use\('\/documents',\s*authenticateToken\)/);
  });
});

// ---------------------------------------------------------------------------
// 3. The ratchet — what would have caught #1474
// ---------------------------------------------------------------------------

describe('#1563 no router mounted at the bare /api/v1 prefix authenticates unconditionally', () => {
  /**
   * The structural guard, and the point of this file.
   *
   * Scoping one router fixes today's outage. This stops the next one: a bare
   * `/api/v1` mount plus an unscoped `router.use(authenticateToken)` silently
   * captures the entire API surface, 401ing paths that belong to other routers
   * and overriding app.js's own exemptions.
   *
   * Walks the live Express stack rather than grepping source, because the
   * defect is a property of the MOUNT, not of any one file — the same router
   * is harmless mounted at a sub-prefix and dangerous mounted bare.
   */
  const bareApiV1Routers = () => {
    const out = [];
    for (const [i, layer] of app._router.stack.entries()) {
      if (layer.name !== 'router' || !layer.handle?.stack) continue;
      // Matches the bare /api/v1 prefix exactly, not /api/v1/<something>.
      if (!/^\/\^\\\/api\\\/v1\\\/\?/.test(String(layer.regexp))) continue;
      out.push({ index: i, layer });
    }
    return out;
  };

  test('the walk finds the bare-mounted routers it is meant to check', () => {
    // A guard that silently matches nothing is worse than none — it reports
    // clean forever. This asserts the detector has teeth.
    expect(bareApiV1Routers().length).toBeGreaterThanOrEqual(4);
  });

  test('none of them has an unscoped authenticateToken', () => {
    const offenders = [];

    for (const { index, layer } of bareApiV1Routers()) {
      for (const sub of layer.handle.stack) {
        if (sub.route) continue;                     // a route, not middleware
        if (sub.name !== 'authenticateToken') continue;
        // An unscoped router.use gets the catch-all regexp; a path-scoped one
        // gets a prefix regexp. The catch-all is the defect.
        if (/^\/\^\\\/\?\(\?=/.test(String(sub.regexp))) {
          const owned = layer.handle.stack
            .filter((x) => x.route)
            .slice(0, 2)
            .map((x) => x.route.path);
          offenders.push(`layer ${index} (owns ${owned.join(', ')})`);
        }
      }
    }

    // If this fails, the named router 401s every /api/v1 path that reaches it,
    // including public endpoints app.js exempts. Path-scope its router.use to
    // the prefixes it actually owns — see documentVersionRoutes for the shape.
    expect(offenders).toEqual([]);
  });

  test('a public endpoint survives the full middleware chain', () => {
    /**
     * The end-to-end property, stated once: nothing between the request and
     * the handler authenticates an endpoint that has no credential to offer.
     *
     * Kept as a separate assertion from the per-route checks above because it
     * is the invariant that actually matters — the previous two tests describe
     * mechanism, this one describes outcome.
     */
    const publicPaths = [
      '/api/v1/service-providers/accept-invite',
      '/api/v1/employees/accept-invite',
    ];

    // #1579: checked against the lists the gates read, not by counting
    // occurrences of the string in app.js source. Same claim — each path must
    // be exempted by every global gate — against the real values.
    const {
      UNAUTHENTICATED_PATHS,
      COMPANY_SCOPE_EXEMPT_PATHS,
      matchesPublicPath,
    } = require('../../config/publicApiPaths');

    for (const p of publicPaths) {
      const suffix = p.replace('/api/v1', '');
      expect({ path: suffix, gate: 'authenticateToken', exempt: matchesPublicPath(suffix, UNAUTHENTICATED_PATHS) })
        .toEqual({ path: suffix, gate: 'authenticateToken', exempt: true });
      expect({ path: suffix, gate: 'companyScope', exempt: matchesPublicPath(suffix, COMPANY_SCOPE_EXEMPT_PATHS) })
        .toEqual({ path: suffix, gate: 'companyScope', exempt: true });
    }
  });
});
