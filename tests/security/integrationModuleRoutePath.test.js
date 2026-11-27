/**
 * Issue #2040 part 1: `POST /api/v1/integration-modules` was only reachable at
 * `/api/v1/integration-modules/integration-modules`.
 *
 * ============================================================================
 * WHY THIS TEST MOUNTS A REAL EXPRESS APP
 * ============================================================================
 *
 * The naive version of this test asserts the router declares `'/'`. That
 * passes whether or not the mount composes correctly — and composition is
 * exactly what was broken. `app.js` mounted at `/api/v1/integration-modules`
 * and the router declared `/integration-modules`; each half read as sensible
 * on its own and they were wrong together. So every assertion here goes
 * through a router mounted at the real prefix and is made about the COMPOSED
 * path, the same way a client sees it.
 *
 * ============================================================================
 * AND WHY IT CANNOT BE CHECKED WITH AN UNAUTHENTICATED REQUEST
 * ============================================================================
 *
 * `integrationModuleRoutes` calls `router.use(authenticateToken)` BEFORE
 * declaring any route, so express runs the auth middleware for every path
 * under the mount — including paths that do not exist. Measured against
 * production before this fix:
 *
 *     POST /api/v1/integration-modules/integration-modules  -> 401
 *     POST /api/v1/integration-modules                      -> 401
 *     POST /api/v1/integration-modules/totally-bogus-xyz    -> 401
 *
 * All three identical. A status-code probe therefore gives a FALSE
 * CONFIRMATION in both directions: it cannot show the bug before the fix, and
 * it cannot show the fix afterwards. These tests stub the auth and role
 * middleware to pass so that the thing being measured is ROUTING, which is
 * the only thing this change touches.
 */

const path = require('path');
const express = require('express');
const request = require('supertest');

const repoRoot = path.resolve(__dirname, '..', '..');

const MOUNT = '/api/v1/integration-modules';

describe('#2040 integration-modules route path', () => {
  let handlerCalls;

  /**
   * Build an app mounting the REAL router at the REAL prefix, with auth and
   * RBAC stubbed to pass and the controller replaced by a recorder. Capturing
   * which middleware ran is what lets the gate test below be meaningful.
   */
  const buildApp = ({ roleGatePasses = true } = {}) => {
    jest.resetModules();
    handlerCalls = [];

    jest.doMock(path.join(repoRoot, 'middleware/authMiddleware'), () => ({
      authenticateToken: (req, _res, next) => { req.user = { role: 'admin', companyId: 'COMP-A' }; next(); },
    }));

    const roleCalls = [];
    jest.doMock(path.join(repoRoot, 'middleware/rbacMiddleware'), () => ({
      hasRole: (roles) => (req, res, next) => {
        roleCalls.push(roles);
        if (!roleGatePasses) return res.status(403).json({ message: 'forbidden' });
        next();
      },
    }));

    jest.doMock(path.join(repoRoot, 'controllers/integrationController'), () => ({
      createIntegrationModule: (req, res) => {
        handlerCalls.push(req.originalUrl);
        res.status(201).json({ ok: true });
      },
    }));

    const router = require(path.join(repoRoot, 'routes/v1/integrationModuleRoutes'));
    const app = express();
    app.use(express.json());
    // The prefix app.js actually uses (app.js:1189).
    app.use(MOUNT, router);
    // A terminal 404 so a miss is distinguishable from a hit.
    app.use((req, res) => res.status(404).json({ message: 'Route not found' }));
    return { app, roleCalls };
  };

  afterEach(() => jest.resetModules());

  it('the app.js mount prefix this test uses matches the real one', () => {
    // Guards against the test drifting from reality and then proving nothing
    // about the live path — the whole defect was a mount/declaration mismatch,
    // so hardcoding the prefix without checking it would reintroduce the same
    // class of error inside the test.
    const appSource = require('fs').readFileSync(path.join(repoRoot, 'app.js'), 'utf8');
    expect(appSource).toContain(`path = '${MOUNT}'`);
  });

  it('answers on the CANONICAL path — this is the fix', async () => {
    const { app } = buildApp();
    const res = await request(app).post(MOUNT).send({
      IntegrationID: 'INT-1', ToolName: 'Slack', Description: 'd', Link: 'https://x',
    });
    // Pre-fix this was 404: the only declared route was the doubled one.
    expect(res.status).toBe(201);
    expect(handlerCalls).toEqual([MOUNT]);
  });

  it('still answers on the DEPRECATED doubled path, so no caller breaks', async () => {
    const { app } = buildApp();
    const res = await request(app).post(`${MOUNT}/integration-modules`).send({
      IntegrationID: 'INT-2', ToolName: 'Slack', Description: 'd', Link: 'https://x',
    });
    expect(res.status).toBe(201);
    expect(handlerCalls).toEqual([`${MOUNT}/integration-modules`]);
  });

  it('BOTH paths carry the same role gate', async () => {
    // The hazard in adding an alias: an ungated duplicate turns a path cleanup
    // into a privilege hole (#1494's family — wiring something up is the act
    // that enlarges the surface). Asserted on both paths, not assumed from the
    // shared constant.
    for (const p of [MOUNT, `${MOUNT}/integration-modules`]) {
      const { app, roleCalls } = buildApp({ roleGatePasses: false });
      const res = await request(app).post(p).send({ IntegrationID: 'x' });
      expect(res.status).toBe(403);
      expect(roleCalls).toEqual([['super_admin', 'admin']]);
      expect(handlerCalls).toEqual([]);
    }
  });

  it('does not answer on an unrelated path under the same mount', async () => {
    // Proves the two routes above are real matches rather than a catch-all.
    // Without this, a router that answered everything would pass every test
    // in this file.
    const { app } = buildApp();
    const res = await request(app).post(`${MOUNT}/totally-bogus-xyz`).send({});
    expect(res.status).toBe(404);
    expect(handlerCalls).toEqual([]);
  });

  it('the triple-doubled path is NOT reachable', async () => {
    // The alias must be exactly one extra segment, not a prefix match that
    // accepts any depth.
    const { app } = buildApp();
    const res = await request(app)
      .post(`${MOUNT}/integration-modules/integration-modules`).send({});
    expect(res.status).toBe(404);
  });

  it('GET is not accepted on either path', async () => {
    // There is no read endpoint for these rows (#2040), and adding the
    // canonical path must not have accidentally created one.
    const { app } = buildApp();
    for (const p of [MOUNT, `${MOUNT}/integration-modules`]) {
      const res = await request(app).get(p);
      expect(res.status).toBe(404);
    }
    expect(handlerCalls).toEqual([]);
  });

  it('records why a 401 probe cannot verify this route', async () => {
    // The documented reason the production check was inconclusive, pinned as
    // behaviour: auth runs before route matching, so a bogus path under this
    // mount is indistinguishable from a real one to an unauthenticated client.
    jest.resetModules();
    jest.doMock(path.join(repoRoot, 'middleware/authMiddleware'), () => ({
      authenticateToken: (_req, res) => res.status(401).json({ message: 'No token provided' }),
    }));
    jest.doMock(path.join(repoRoot, 'middleware/rbacMiddleware'), () => ({
      hasRole: () => (_req, _res, next) => next(),
    }));
    jest.doMock(path.join(repoRoot, 'controllers/integrationController'), () => ({
      createIntegrationModule: (_req, res) => res.status(201).json({ ok: true }),
    }));

    const router = require(path.join(repoRoot, 'routes/v1/integrationModuleRoutes'));
    const app = express();
    app.use(express.json());
    app.use(MOUNT, router);
    app.use((req, res) => res.status(404).json({ message: 'Route not found' }));

    const real = await request(app).post(MOUNT).send({});
    const bogus = await request(app).post(`${MOUNT}/totally-bogus-xyz`).send({});

    // Identical. This is why the fix had to be measured in-process.
    expect(real.status).toBe(401);
    expect(bogus.status).toBe(401);
  });
});
