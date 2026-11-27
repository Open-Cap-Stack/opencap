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
// Not stubbed, and not re-stated as a literal list: the role matrix below is
// derived from the same source of truth the gate reads, so the two cannot drift.
const { rolePermissions } = require('../../../middleware/rbacMiddleware');
const { isPlatformRole } = require('../../../middleware/companyScope');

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

/**
 * Every role that rolePermissions actually defines, minus the platform tier.
 *
 * Derived from rolePermissions rather than hand-listed, because the hand-listed
 * version had the #1165 shape in miniature: it included 'viewer', which is
 * defined in no role map anywhere (`grep "'viewer'" middleware/rbacMiddleware.js
 * middleware/companyScope.js` is zero hits), and omitted 'client' and
 * 'security_analyst', which are real roles. The 'viewer' case passed, but it
 * proved only "an unrecognised role string is denied" — it was not exercising a
 * role any account can hold, while two roles that accounts CAN hold went
 * untested. Deriving the list means adding a role to rolePermissions
 * automatically extends this matrix instead of silently leaving it short.
 *
 * 'admin' is in here deliberately: it is company-scoped, NOT platform-wide
 * (#1229), and it is the role the file's own `@access Admin only` comments
 * named — so it is the one caller a reader of those comments would have
 * expected to be let through.
 */
const REJECTED_ROLES = Object.keys(rolePermissions).filter(
  (role) => !isPlatformRole(role)
);

/**
 * An unrecognised role string, kept as its own case rather than smuggled into
 * REJECTED_ROLES. This is what 'viewer' was actually testing, and it is worth
 * testing — a role spelling nothing defines must not fall through — but it is a
 * different assertion from "a real, lesser-privileged role is refused", and
 * conflating them is how the matrix came to be missing two real roles.
 */
const UNDEFINED_ROLE = 'viewer';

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

  describe('the role matrix is exhaustive, not a hand-maintained list', () => {
    it('covers every non-platform role rolePermissions defines', () => {
      // Anti-vacuity for the derivation itself. If rolePermissions is ever
      // reduced to just the platform tier, REJECTED_ROLES becomes empty and
      // every it.each above would pass by iterating nothing.
      expect(REJECTED_ROLES.length).toBeGreaterThanOrEqual(9);
      expect(REJECTED_ROLES).toContain('admin');
      expect(REJECTED_ROLES).toContain('client');
      expect(REJECTED_ROLES).toContain('security_analyst');
      expect(REJECTED_ROLES).not.toContain('super_admin');
    });

    it('is not accidentally testing a role that does not exist', () => {
      // Pins the correction: 'viewer' is defined nowhere, so it must not be
      // standing in for a real role in the matrix.
      expect(Object.keys(rolePermissions)).not.toContain(UNDEFINED_ROLE);
      expect(REJECTED_ROLES).not.toContain(UNDEFINED_ROLE);
    });
  });

  describe('principals other than a plain JWT user', () => {
    // authenticateToken has four paths that populate req.user, each with its
    // own role resolution, and hasRole reads `role` from whichever ran. The
    // gate therefore has to be correct for all four, and a role gate that
    // reads a field one path leaves unset fails open or closed by accident.
    // On an unmounted router no live traffic would ever reveal which, so these
    // are pinned by test rather than by reading the two middlewares side by
    // side.

    it('refuses an agent token even when it carries the admin:all capability', async () => {
      // authMiddleware.js:215 gives every agent token `role: 'agent'`
      // regardless of its capabilities array, so hasRole denies it. Pinned
      // because an agent provisioned with admin:all is exactly the principal
      // someone would assume gets through, and the sync layer is cross-tenant
      // by construction — an agent halting platform-wide sync is the worst
      // version of this bug.
      mockCurrentUser = {
        userId: 'agent-1',
        _id: 'agent-1',
        type: 'agent',
        role: 'agent',
        capabilities: ['admin:all'],
        status: 'active',
        companyId: 'company-1',
        isAgent: true,
      };

      for (const [method, url, body] of ROUTES) {
        const res = await send(app, method, url, body);
        expect(res.status).toBe(403);
      }

      expect(syncService.stopAllSyncs).not.toHaveBeenCalled();
      expect(syncService.stopSync).not.toHaveBeenCalled();
      expect(syncService.resetMetrics).not.toHaveBeenCalled();
    });

    it('refuses an API-key principal resolved at the employee default', async () => {
      // The `ocs_` fast-path (authMiddleware.js:171) sets req.user to whatever
      // resolveApiKey returns, which is the key owner's role defaulting to
      // 'employee' (apiKeyController.js:284). Distinct from the employee case
      // above because it arrives by a different code path and carries extra
      // fields, so it confirms the gate keys off `role` and is not confused by
      // the apiKey* properties.
      mockCurrentUser = {
        userId: 'u1',
        email: 'holder@example.com',
        role: 'employee',
        companyId: 'company-1',
        apiKeyId: 'key-1',
        apiKeyName: 'ci',
      };

      const res = await send(app, 'post', '/api/sync/stop-all', {});

      expect(res.status).toBe(403);
      expect(syncService.stopAllSyncs).not.toHaveBeenCalled();
    });

    it('refuses a principal carrying no role at all', async () => {
      // The gate must fail CLOSED on a malformed principal rather than fall
      // through. hasRole stringifies `req.user.role || ''`, so this lands on
      // the empty string rather than on undefined — worth pinning, because a
      // comparison written the other way round would admit it.
      mockCurrentUser = { userId: 'u1', _id: 'u1', companyId: 'company-1' };

      const res = await send(app, 'post', '/api/sync/stop-all', {});

      expect(res.status).toBe(403);
      expect(syncService.stopAllSyncs).not.toHaveBeenCalled();
    });

    it('refuses a role string nothing defines', async () => {
      mockCurrentUser = { userId: 'u1', _id: 'u1', role: UNDEFINED_ROLE, companyId: 'company-1' };

      const res = await send(app, 'post', '/api/sync/stop-all', {});

      expect(res.status).toBe(403);
      expect(syncService.stopAllSyncs).not.toHaveBeenCalled();
    });
  });

  describe('the platform spellings the gate resolves', () => {
    // hasRole defers to companyScope's isPlatformRole for any gate that lists
    // super_admin (#1252), so the tier is wider than the one literal in
    // SYNC_ROLES. Pinned so a later narrowing — e.g. replacing hasRole with a
    // direct `=== 'super_admin'` — does not silently lock out accounts stored
    // with another recognised spelling. That would be a fail-closed lockout
    // rather than an escalation, which is exactly the kind of regression that
    // goes unnoticed on an unmounted router.

    it('admits superadmin, the alternate spelling without the underscore', async () => {
      expect(isPlatformRole('superadmin')).toBe(true);

      mockCurrentUser = { userId: 'u1', _id: 'u1', role: 'superadmin', companyId: null };

      const res = await send(app, 'post', '/api/sync/stop-all', {});

      expect(res.status).toBe(200);
      expect(syncService.stopAllSyncs).toHaveBeenCalled();
    });

    it('is case-insensitive on the stored role', async () => {
      // Roles come from a stored row, not a validated enum, and the codebase
      // demonstrably writes non-lowercase values (#1252). A case-sensitive
      // gate would 403 a genuine platform operator here.
      mockCurrentUser = { userId: 'u1', _id: 'u1', role: 'SUPER_ADMIN', companyId: null };

      const res = await send(app, 'post', '/api/sync/stop-all', {});

      expect(res.status).toBe(200);
      expect(syncService.stopAllSyncs).toHaveBeenCalled();
    });

    it('does not require a company association', async () => {
      // Unlike #843's transactionRoutes, this router must NOT demand
      // req.user.companyId: sync is platform-scoped, and a platform operator
      // legitimately has no single tenant. Pinned so the transactionRoutes
      // pattern is not copied here by analogy, which would lock out the only
      // role allowed through.
      mockCurrentUser = { userId: 'u1', _id: 'u1', role: 'super_admin', companyId: null };

      const res = await send(app, 'post', '/api/sync/stop-all', {});

      expect(res.status).toBe(200);
    });
  });

  describe('the gate is router-level, not per-route', () => {
    it('applies hasRole once, so a route added later inherits it', () => {
      // Nine per-route gates is how one gets forgotten on route ten — the
      // failure mode this issue is an instance of. Assert the gate is a single
      // router.use rather than merely present somewhere in the file, which is
      // all the existing source assertion checks.
      const source = fs.readFileSync(
        path.resolve(__dirname, '../../../routes/syncRoutes.js'),
        'utf8'
      );

      expect([...source.matchAll(/router\.use\(\s*hasRole\(/g)]).toHaveLength(1);
      // And no per-route gate that could mask the router-level one going away.
      expect(source).not.toMatch(/router\.(get|post|put|patch|delete)\([^)]*hasRole\(/);
    });

    it('registers the gate before any route handler', () => {
      // A guard placed after the handlers never runs on the input it exists to
      // catch. Express matches in registration order, so assert the position
      // rather than the presence.
      const source = fs.readFileSync(
        path.resolve(__dirname, '../../../routes/syncRoutes.js'),
        'utf8'
      );

      const gateAt = source.search(/router\.use\(\s*hasRole\(/);
      const firstRouteAt = source.search(/^router\.(get|post|put|patch|delete)\(/m);

      expect(gateAt).toBeGreaterThan(-1);
      expect(firstRouteAt).toBeGreaterThan(-1);
      expect(gateAt).toBeLessThan(firstRouteAt);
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
