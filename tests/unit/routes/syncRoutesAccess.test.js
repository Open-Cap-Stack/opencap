/**
 * syncRoutes access control (#1830)
 *
 * routes/syncRoutes.js applied `router.use(authenticateToken)` and nothing
 * else — no role gate on any of its nine routes — in front of the ZeroDB /
 * MongoDB sync layer. Three of those routes change platform-wide state rather
 * than per-tenant state: POST /stop-all halts every active sync, /stop halts
 * one table's, /metrics/reset wipes metrics. POST /start additionally begins
 * syncing an arbitrary table→model pair. The router is not mounted in app.js,
 * so none of it was reachable; that missing mount was the only thing standing
 * between any authenticated token — `employee` included — and stopping data
 * synchronisation for the whole platform.
 *
 * What made it read as already-secured: the handlers carry JSDoc blocks
 * asserting the gate that was absent (`@access Admin only`, and on /start the
 * blunter `@access Admin only (should be protected)`), with zero enforcement
 * behind any of them. Plus the line-14 comment
 * `// T0-5: Protect all sync routes with authentication`, which makes the file
 * look like it has had a security pass. A reviewer grepping @access sees a
 * correctly-restricted admin router.
 *
 * Gated to super_admin only, matching #1191's treatment of
 * dataProcessingRoutes rather than #1181's of apiMetricsRoutes: sync moves
 * whole tables, so it is platform-scoped and cross-tenant by construction, and
 * `admin` is company-scoped, not platform-wide (#1229).
 *
 * These tests drive real requests through the router, so the protection is
 * verified by behaviour rather than by reading the source — and the mount-status
 * case keeps the file pinned as unmounted, since mounting it is what would make
 * the surface live for the first time.
 */

const express = require('express');
const request = require('supertest');
const path = require('path');
const fs = require('fs');

// The role gate reads req.user, which authenticateToken populates from a JWT.
// Stub it so each test can present an arbitrary caller without minting tokens.
let mockCurrentUser;
jest.mock('../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    if (!mockCurrentUser) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = mockCurrentUser;
    return next();
  },
}));

/**
 * Keep the sync service out of it — these tests are about reaching it at all.
 *
 * Load-bearing that these resolve rather than throw: if a destructive handler
 * were reached, a rejecting mock would surface as a 500 and a `.toBe(403)`
 * assertion would still fail, but for the wrong reason. Resolving means a
 * reached handler returns its real 200, so "reached" and "refused" stay
 * distinguishable.
 */
jest.mock('../../../services/zerodbSyncService', () => ({
  getHealthStatus: jest.fn().mockResolvedValue({ tables: [] }),
  getMetrics: jest.fn().mockReturnValue({}),
  getAuditLogs: jest.fn().mockResolvedValue([]),
  startSync: jest.fn().mockResolvedValue(undefined),
  stopSync: jest.fn().mockResolvedValue(undefined),
  stopAllSyncs: jest.fn().mockResolvedValue(undefined),
  resetMetrics: jest.fn(),
  registerCustomMergeStrategy: jest.fn(),
}));

const syncService = require('../../../services/zerodbSyncService');
const syncRoutes = require('../../../routes/syncRoutes');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sync', syncRoutes);
  return app;
};

/**
 * One representative request per route in the file, with bodies for the
 * handlers that validate input — otherwise a permitted caller would get a 400
 * and the allow case could not tell "reached the handler" from "refused".
 */
const ROUTES = [
  ['get', '/api/sync/health', undefined],
  ['get', '/api/sync/metrics', undefined],
  ['get', '/api/sync/audit/companies', undefined],
  ['post', '/api/sync/start', { tableName: 'companies', modelName: 'Company' }],
  ['post', '/api/sync/stop', { tableName: 'companies' }],
  ['post', '/api/sync/stop-all', {}],
  ['post', '/api/sync/metrics/reset', {}],
  ['post', '/api/sync/custom-strategy', { modelName: 'Company', strategyName: 'lastWriteWins' }],
  ['get', '/api/sync/status', undefined],
];

/**
 * The routes that actually change platform state, called out so a regression
 * is legible.
 *
 * THREE, not four. I first counted POST /custom-strategy among them on the
 * strength of its name and its `@access Admin only` block, and this test is
 * what disproved it: the assertion that super_admin reaches
 * registerCustomMergeStrategy failed, because the handler never calls the
 * service at all — it returns a 200 containing an example code snippet and
 * nothing else ("This endpoint is for documentation purposes"). It is still
 * correctly gated below with the rest of the router, but it is inert, and
 * listing it here would have made this set a claim the code does not support.
 */
const DESTRUCTIVE = ROUTES.filter(([, url]) => /\/(stop|stop-all|metrics\/reset)$/.test(url));

const REJECTED_ROLES = [
  'admin', // company-scoped, NOT platform-wide (#1229) — sync is platform-wide
  'founder',
  'manager',
  'accountant',
  'investor',
  'employee',
  'service_provider',
  'viewer',
];

const send = (app, method, url, body) => {
  const req = request(app)[method](url);
  return body === undefined ? req : req.send(body);
};

describe('syncRoutes access control (#1830)', () => {
  let app;

  beforeEach(() => {
    mockCurrentUser = undefined;
    jest.clearAllMocks();
    app = buildApp();
  });

  it('covers every route declared in the file', () => {
    // Anti-vacuity: if a tenth route is added, this list goes stale and every
    // it.each below silently stops covering it.
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../routes/syncRoutes.js'),
      'utf8'
    );
    const declared = [...source.matchAll(/^router\.(get|post|put|patch|delete)\(/gm)];
    expect(declared).toHaveLength(ROUTES.length);
  });

  it('identified all three genuinely destructive routes', () => {
    expect(DESTRUCTIVE).toHaveLength(3);
  });

  describe('unauthenticated callers', () => {
    it.each(ROUTES)('rejects %s %s with 401', async (method, url, body) => {
      mockCurrentUser = undefined;

      const res = await send(app, method, url, body);

      expect(res.status).toBe(401);
    });
  });

  describe('roles below the platform tier', () => {
    it.each(REJECTED_ROLES)('refuses a %s on every route with 403', async (role) => {
      mockCurrentUser = { id: 'u1', userId: 'u1', role, companyId: 'company-1' };

      for (const [method, url, body] of ROUTES) {
        const res = await send(app, method, url, body);
        expect(res.status).toBe(403);
      }
    });

    it.each(REJECTED_ROLES)('does not let a %s reach a destructive handler', async (role) => {
      // The assertion that matters most, and the one a status code alone does
      // not make: prove the SERVICE was never called, so a future refactor
      // that returns 403 after doing the work still fails here.
      mockCurrentUser = { id: 'u1', userId: 'u1', role, companyId: 'company-1' };

      for (const [method, url, body] of DESTRUCTIVE) {
        await send(app, method, url, body);
      }

      expect(syncService.stopSync).not.toHaveBeenCalled();
      expect(syncService.stopAllSyncs).not.toHaveBeenCalled();
      expect(syncService.resetMetrics).not.toHaveBeenCalled();
    });
  });

  describe('super_admin', () => {
    it.each(ROUTES)('lets a super_admin through to %s %s', async (method, url, body) => {
      mockCurrentUser = { id: 'u1', userId: 'u1', role: 'super_admin', companyId: 'company-1' };

      const res = await send(app, method, url, body);

      // Not 401/403 — the handler ran. (The health route answers 200 or 503
      // depending on the mocked table list, so assert the gate, not the body.)
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it('reaches the destructive handlers', async () => {
      // The complement of the "never called" assertion above: without this,
      // that one would also pass if the router refused EVERYONE, which is a
      // fail-closed bug rather than a fix.
      mockCurrentUser = { id: 'u1', userId: 'u1', role: 'super_admin', companyId: 'company-1' };

      for (const [method, url, body] of DESTRUCTIVE) {
        await send(app, method, url, body);
      }

      expect(syncService.stopSync).toHaveBeenCalled();
      expect(syncService.stopAllSyncs).toHaveBeenCalled();
      expect(syncService.resetMetrics).toHaveBeenCalled();
    });
  });

  describe('the @access JSDoc no longer overstates the gate', () => {
    it('has a real role gate, not just the documentation of one', () => {
      // The specific trap this issue was about: nine `@access Admin only`
      // blocks and zero enforcement. Assert the enforcement exists in source
      // too, so deleting the gate while leaving the comments cannot pass by
      // keeping the behavioural tests happy some other way.
      const source = fs.readFileSync(
        path.resolve(__dirname, '../../../routes/syncRoutes.js'),
        'utf8'
      );
      expect(source).toMatch(/hasRole\(/);
      expect(source).toMatch(/super_admin/);
    });
  });

  describe('mount status', () => {
    it('is still not mounted in app.js or server.js', () => {
      // If this fails, someone wired the router up. It is gated now, but
      // mounting makes a platform-wide destructive surface live for the first
      // time and deserves its own review — see the ledger entry for
      // routes/syncRoutes in tests/security/routeMountCoverageGuard.test.js.
      const repoRoot = path.resolve(__dirname, '../../..');
      const entrypoints = ['app.js', 'server.js']
        .map((f) => path.join(repoRoot, f))
        .filter((f) => fs.existsSync(f));

      expect(entrypoints.length).toBeGreaterThan(0);

      for (const file of entrypoints) {
        expect(fs.readFileSync(file, 'utf8')).not.toMatch(/syncRoutes/);
      }
    });
  });
});
