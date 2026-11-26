'use strict';

/**
 * Issue #1050 — what the global `verifyCompanyAccess` gate actually covers.
 *
 * WHY THIS FILE EXISTS
 *
 * Two agents independently concluded the global gate mitigated the
 * `:companyId` IDOR in #1016/#1019, and nearly had both de-prioritised. It
 * does not. The reasoning was superficially sound in a way worth recording,
 * because the same mistake is available to the next reader:
 *
 *   1. The route was observed to 401 unauthenticated — true, but that is
 *      `authenticateToken`, which runs before any param matching and is
 *      unaffected. An unauthenticated probe CANNOT distinguish "company
 *      scoped" from "merely requires a token", which is exactly the
 *      distinction at issue.
 *   2. `extractRequestCompanyId` reads `req.params?.companyId`, so it LOOKS
 *      like it covers path params.
 *   3. Nobody tested a path-param case specifically. Testing with a body or
 *      query `companyId` shows the gate working correctly, which reinforces
 *      the wrong conclusion.
 *
 * So this suite pins the real boundary as a checked property rather than
 * folklore. It is deliberately written to FAIL if someone later "fixes" the
 * gate to appear to cover path params without actually doing so.
 *
 * THE MECHANISM
 *
 * `app.js` mounts it as `app.use('/api/v1', verifyCompanyAccess())`. At the
 * point an `app.use(path, mw)` callback runs, Express has not yet matched the
 * specific route, so `req.params` is EMPTY for any `:companyId` declared in a
 * nested sub-router. Reproduced independently before writing this, against the
 * real mount shape:
 *
 *     req.params AT GLOBAL MIDDLEWARE : {}
 *     req.params AT ROUTE HANDLER     : {"companyId":"VICTIM-CO"}
 *
 * This is Express's design, not a bug in the middleware, and it CANNOT be
 * fixed from the global mount. Per-route or per-router placement is required —
 * which is what the controller-level fixes in #1016/#1019 already do.
 */

const express = require('express');

jest.unmock('../../middleware/companyAuth');
jest.unmock('../../middleware/companyScope');

const { verifyCompanyAccess } = require('../../middleware/companyAuth');
const { COMPANY_ID_ALIASES } = require('../../middleware/companyScope');

/**
 * Build an app shaped like the real one: an authenticated user injected, the
 * gate mounted at a PREFIX via app.use, and the protected route declared
 * inside a nested sub-router — which is what makes path params invisible.
 */
const appWithGlobalGate = (user) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use('/api/v1', verifyCompanyAccess());

  const sub = express.Router();
  sub.get('/health-score/:companyId', (req, res) =>
    res.json({ reached: true, params: req.params, query: req.query })
  );
  sub.post('/thing', (req, res) => res.json({ reached: true, body: req.body }));
  sub.get('/thing', (req, res) => res.json({ reached: true, query: req.query }));
  app.use('/api/v1/cap-table', sub);

  return app;
};

const CALLER = { userId: 'u1', role: 'manager', companyId: 'ainative-studio' };
const VICTIM = 'spacetime-industries';

/** Minimal request driver, so this suite needs no supertest dependency. */
const call = (app, method, path, body) =>
  new Promise((resolve, reject) => {
    const server = app.listen(0, async () => {
      try {
        const { port } = server.address();
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.status, body: json, text });
      } catch (e) { reject(e); } finally { server.close(); }
    });
  });

describe('#1050 — the documented boundary of the global verifyCompanyAccess gate', () => {
  it('DOES block a cross-tenant companyId in the BODY', async () => {
    const app = appWithGlobalGate(CALLER);

    const res = await call(app, 'POST', '/api/v1/cap-table/thing', { companyId: VICTIM });

    expect(res.status).toBe(403);
  });

  it('DOES block a cross-tenant companyId in the QUERY', async () => {
    const app = appWithGlobalGate(CALLER);

    const res = await call(app, 'GET', `/api/v1/cap-table/thing?companyId=${VICTIM}`);

    expect(res.status).toBe(403);
  });

  it('DOES NOT block a cross-tenant companyId in a nested route PATH PARAM', async () => {
    // THE POINT OF THIS FILE. This assertion documents a real, live gap — it
    // is NOT asserting desirable behaviour. If it ever starts failing because
    // the request is now blocked, that is good news: delete this test and the
    // warnings in companyAuth.js, because the gap closed.
    //
    // Until then: a `:companyId` route is protected ONLY by whatever its own
    // controller does. Do not cite the global gate as mitigation.
    const app = appWithGlobalGate(CALLER);

    const res = await call(app, 'GET', `/api/v1/cap-table/health-score/${VICTIM}`);

    expect(res.status).toBe(200);
    expect(res.body.reached).toBe(true);
    expect(res.body.params.companyId).toBe(VICTIM);
  });

  it('req.params really is empty at the global mount (the mechanism itself)', async () => {
    // Pinning the CAUSE and not only the symptom, so a future reader does not
    // have to rediscover why per-route placement is required.
    const seen = [];
    const app = express();
    app.use((req, _res, next) => { req.user = CALLER; next(); });
    app.use('/api/v1', (req, _res, next) => { seen.push({ ...req.params }); next(); });
    const sub = express.Router();
    sub.get('/x/:companyId', (req, res) => res.json({ params: req.params }));
    app.use('/api/v1/cap-table', sub);

    const res = await call(app, 'GET', '/api/v1/cap-table/x/VICTIM-CO');

    expect(seen[0]).toEqual({});                         // invisible here
    expect(res.body.params.companyId).toBe('VICTIM-CO');  // visible here
  });

  it('a 401 on an unauthenticated probe proves nothing about company scope', async () => {
    // The specific wrong inference that nearly de-prioritised #1016/#1019.
    // authenticateToken runs before param matching, so an unauthenticated
    // probe 401s whether or not the route is company-scoped. This asserts the
    // two are independent.
    const app = express();
    app.use((req, res, next) => (req.user ? next() : res.status(401).json({ error: 'auth' })));
    app.use('/api/v1', verifyCompanyAccess());
    const sub = express.Router();
    sub.get('/x/:companyId', (_req, res) => res.json({ reached: true }));
    app.use('/api/v1/cap-table', sub);

    const unauth = await call(app, 'GET', '/api/v1/cap-table/x/VICTIM-CO');

    expect(unauth.status).toBe(401);
    // ...and the SAME route, authenticated as a foreign tenant, still gets in.
    const app2 = appWithGlobalGate(CALLER);
    const authed = await call(app2, 'GET', `/api/v1/cap-table/health-score/${VICTIM}`);
    expect(authed.status).toBe(200);
  });
});

describe('#1050 — alias coverage in extractRequestCompanyId', () => {
  /**
   * Axis 2. The gate matched the literal key `companyId` only, while
   * `resourceCompanyId` has read six spellings since #970 and
   * `stripTenancyFields`/`resolveTargetCompanyId` cover all of them since
   * #999/#1001. So a payload naming its tenancy `company_id` or
   * `ownerCompanyId` passed the gate untested — the same asymmetry #1001
   * fixed on the write-side resolver, still present here.
   */
  it('blocks a cross-tenant value under EVERY alias the rest of the system reads', async () => {
    expect(COMPANY_ID_ALIASES.length).toBeGreaterThan(1);

    for (const alias of COMPANY_ID_ALIASES) {
      const app = appWithGlobalGate(CALLER);
      const res = await call(app, 'POST', '/api/v1/cap-table/thing', { [alias]: VICTIM });

      expect({ alias, status: res.status }).toEqual({ alias, status: 403 });
    }
  });

  it('blocks a cross-tenant alias in the QUERY too', async () => {
    for (const alias of COMPANY_ID_ALIASES) {
      const app = appWithGlobalGate(CALLER);
      const res = await call(
        app, 'GET', `/api/v1/cap-table/thing?${encodeURIComponent(alias)}=${VICTIM}`
      );

      expect({ alias, status: res.status }).toEqual({ alias, status: 403 });
    }
  });

  it('allows the caller\'s OWN company under every alias', async () => {
    // The mirror case. Widening the alias list must not start refusing
    // legitimate requests — that is the #1007 trap, and it is exactly how
    // #1001's "obvious fix" broke legitimate admins.
    for (const alias of COMPANY_ID_ALIASES) {
      const app = appWithGlobalGate(CALLER);
      const res = await call(
        app, 'POST', '/api/v1/cap-table/thing', { [alias]: CALLER.companyId }
      );

      expect({ alias, status: res.status }).toEqual({ alias, status: 200 });
    }
  });

  it('super_admin still crosses companies; plain admin does not', async () => {
    // #1007/#1008: `admin` is a per-company role in this product. Re-asserted
    // here because this middleware is the broadest of the three sites that
    // fix touched, so a regression here is a regression everywhere it mounts.
    const asSuper = appWithGlobalGate({ ...CALLER, role: 'super_admin' });
    const superRes = await call(asSuper, 'POST', '/api/v1/cap-table/thing', { companyId: VICTIM });
    expect(superRes.status).toBe(200);

    const asAdmin = appWithGlobalGate({ ...CALLER, role: 'admin' });
    const adminRes = await call(asAdmin, 'POST', '/api/v1/cap-table/thing', { companyId: VICTIM });
    expect(adminRes.status).toBe(403);
  });

  it('still injects the caller company when the request names none', async () => {
    // Pre-existing behaviour the alias change must not disturb.
    const app = appWithGlobalGate(CALLER);

    const res = await call(app, 'GET', '/api/v1/cap-table/thing');

    expect(res.status).toBe(200);
    expect(res.body.query.companyId).toBe(CALLER.companyId);
  });
});

describe('#1050 — the gap is documented where a reader will look', () => {
  /**
   * The issue's step 1, as a test. The highest-value part of this fix is that
   * the next person reading the mount site or the middleware header does not
   * repeat the inference — so the warning has to actually be there, in both
   * places, and stay there.
   */
  const read = (p) => require('fs').readFileSync(require('path').join(__dirname, '../../', p), 'utf8');

  it('companyAuth.js warns that path params are NOT covered', () => {
    const src = read('middleware/companyAuth.js');

    expect(src).toMatch(/#1050/);
    expect(src).toMatch(/path param/i);
    expect(src).toMatch(/req\.params/);
  });

  it('the app.js mount site carries the same warning', () => {
    // Because the mount site is where the gate reads as "global", and that
    // reading is the whole problem.
    const src = read('app.js');
    const mount = src.slice(Math.max(0, src.indexOf('verifyCompanyAccess()') - 1500));

    expect(mount).toMatch(/#1050/);
    expect(mount).toMatch(/path param|params/i);
  });
});
