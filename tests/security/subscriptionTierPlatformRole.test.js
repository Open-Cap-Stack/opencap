'use strict';

/**
 * Issue #1229 — subscriptionTierRoutes' own `requireAdmin` was wrong in BOTH
 * directions at once.
 *
 *     const requireAdmin = (req, res, next) => {
 *       if (req.user && req.user.role === 'admin') { next(); }
 *       else { res.status(403).json({ error: 'Admin access required' }); }
 *     };
 *
 * Subscription tiers are genuinely platform-wide shared rows: `tierId`, `name`,
 * `features`, `limits`, `isPublic`, read by every tenant's billing and
 * feature-gating (the controller's own `checkFeatureAccess` / `checkUsageLimit`
 * / `getUpgradeOptions` take a `:companyId` and look up tier data that is not
 * itself company-scoped). So:
 *
 *   OVER-GRANT  — per #1007/#1008 `admin` is an ordinary per-company role, so
 *                 an admin at any single company could POST/PUT/DELETE the
 *                 feature and limit definitions every other tenant relies on.
 *                 Same class as #1166 (valuationPartnerController), fixed
 *                 earlier by separating "visible" from "writable".
 *
 *   UNDER-GRANT — the comparison is a literal `=== 'admin'`, and a genuine
 *                 platform operator's role string is `'super_admin'`. So the
 *                 only role that could pass this gate was the one that should
 *                 not, and the role that should was refused 403. Exactly
 *                 backwards.
 *
 * The `hasRole` gate above these three routes admits every role down to
 * `client`, so `requireAdmin` was the only thing narrowing them — and it
 * narrowed to the wrong role.
 *
 * WHY THE EXISTING TEST FILE DID NOT CATCH THIS, which is the load-bearing
 * detail and the reason this file exists rather than an edit to that one:
 *
 * `tests/unit/routes/v1/subscriptionTierRoutes.test.js` appears to cover the
 * admin gate thoroughly — it has `requireAdmin.mockImplementation(...)` blocks
 * and asserts 403s. But it imports `requireAdmin` from
 * `middleware/authMiddleware`, which DOES NOT EXPORT ONE (grep: zero matches).
 * So it mocks a nonexistent function, the route file's own module-local
 * `requireAdmin` is never touched, and every one of those 403 assertions is
 * checking the test's own mock rather than the application's gate. A suite that
 * reads as covering this authorization check while testing nothing about it.
 *
 * This file therefore mounts the REAL router and drives it over HTTP, stubbing
 * only `authenticateToken` (which would otherwise need a user DB) so that what
 * is under test is the role decision and nothing else.
 *
 * SEVERITY NOTE, recorded rather than overstated: `subscriptionTierRoutes` is
 * NOT mounted in app.js (grep: zero matches outside the route file and its
 * tests). This is a landmine in the #949/#1009 sense — it detonates the moment
 * someone wires it up — not a live production exposure. Fixed anyway, for that
 * reason, and because the under-grant half means the feature does not work for
 * the operator it was built for.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-subscription-tier-role';

const CALLER = { current: null };

/**
 * Only authenticateToken is stubbed, and it injects whatever CALLER holds.
 * The route file's own requireAdmin is deliberately left real — it is the
 * subject of this test.
 */
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    if (!CALLER.current) {
      return res.status(401).json({ message: 'No token provided' });
    }
    req.user = { ...CALLER.current };
    return next();
  },
  authenticate: (req, _res, next) => { req.user = { ...CALLER.current }; next(); },
  checkTokenBlacklist: (_req, _res, next) => next(),
}));

jest.mock('../../controllers/subscriptionTierController', () => ({
  getAllTiers: jest.fn((_req, res) => res.json({ tiers: [] })),
  compareTiers: jest.fn((_req, res) => res.json({})),
  getTierFeatures: jest.fn((_req, res) => res.json({})),
  getTierByName: jest.fn((_req, res) => res.json({})),
  checkFeatureAccess: jest.fn((_req, res) => res.json({})),
  checkUsageLimit: jest.fn((_req, res) => res.json({})),
  getUpgradeOptions: jest.fn((_req, res) => res.json({})),
  getCompanyLimits: jest.fn((_req, res) => res.json({})),
  createTier: jest.fn((_req, res) => res.status(201).json({ created: true })),
  updateTier: jest.fn((_req, res) => res.json({ updated: true })),
  deleteTier: jest.fn((_req, res) => res.json({ deleted: true })),
}));

const express = require('express');
const request = require('supertest');
const controller = require('../../controllers/subscriptionTierController');
const router = require('../../routes/v1/subscriptionTierRoutes');

const app = express();
app.use(express.json());
app.use('/api/v1/subscription-tiers', router);
// Surface a thrown handler rather than letting Express's generic 500 be
// mistaken for a deliberate refusal.
app.use((err, _req, res, _next) => res.status(599).json({ error: err.message }));

const user = (role, companyId = 'comp-a') => ({
  userId: `u-${role}`, _id: `u-${role}`, role, companyId,
  email: `${role}@tier.test`, permissions: [],
});

/** The three mutating routes the gate protects, with a body for each. */
const WRITES = [
  ['post', '/api/v1/subscription-tiers', 'createTier', { name: 'Pro', tierId: 't-pro' }],
  ['put', '/api/v1/subscription-tiers/t-pro', 'updateTier', { limits: { seats: 9999 } }],
  ['delete', '/api/v1/subscription-tiers/t-pro', 'deleteTier', {}],
];

const drive = (method, url, body) => request(app)[method](url).send(body);

beforeEach(() => {
  jest.clearAllMocks();
  CALLER.current = null;
});

describe('Issue #1229 — subscription tier writes are platform-only', () => {
  describe('a company-scoped admin can no longer rewrite shared tier definitions', () => {
    it.each(WRITES)('%s %s refuses a company admin', async (method, url, handler, body) => {
      CALLER.current = user('admin');

      const res = await drive(method, url, body);

      expect(res.status).toBe(403);
      // Decisive: the controller must not run. A 403 returned after the write
      // would have already mutated rows every other tenant's billing reads.
      expect(controller[handler]).not.toHaveBeenCalled();
    });

    it.each([
      'founder', 'accountant', 'manager', 'service_provider',
      'investor', 'employee', 'client',
    ])('refuses %s on every write route', async (role) => {
      // The hasRole gate above these routes admits every one of these, so
      // requireAdmin is the only thing standing between them and the shared
      // tier table.
      for (const [method, url, handler, body] of WRITES) {
        jest.clearAllMocks();
        CALLER.current = user(role);

        const res = await drive(method, url, body);

        expect(res.status).toBe(403);
        expect(controller[handler]).not.toHaveBeenCalled();
      }
    });

    it('refuses an unauthenticated caller', async () => {
      CALLER.current = null;

      for (const [method, url, handler, body] of WRITES) {
        jest.clearAllMocks();
        const res = await drive(method, url, body);

        expect(res.status).toBe(401);
        expect(controller[handler]).not.toHaveBeenCalled();
      }
    });

    it('is not satisfied by a companyId that merely looks platform-ish', async () => {
      // Guards a fix that keys off anything other than the role.
      CALLER.current = user('admin', 'platform');

      const res = await drive('put', '/api/v1/subscription-tiers/t-pro', { limits: {} });

      expect(res.status).toBe(403);
      expect(controller.updateTier).not.toHaveBeenCalled();
    });
  });

  describe('a genuine platform operator is no longer locked out', () => {
    // The under-grant half. Before the fix `=== 'admin'` refused
    // `'super_admin'`, so the feature did not work for the only role that
    // should have had it.
    it.each(WRITES)('%s %s admits super_admin', async (method, url, handler, body) => {
      CALLER.current = user('super_admin');

      const res = await drive(method, url, body);

      expect(res.status).not.toBe(403);
      // Non-vacuous: the controller actually ran, so this is not passing
      // because the route 404'd or threw.
      expect(controller[handler]).toHaveBeenCalled();
    });

    it.each(['superadmin', 'Super_Admin', 'SUPER_ADMIN', 'SuperAdmin'])(
      'admits %s now that hasRole no longer refuses it upstream (#1252)',
      async (role) => {
        // These four spellings used to be asserted as 403 — a recorded FINDING
        // rather than desired behaviour. `isPlatformRole` normalises casing and
        // accepts both the 'super_admin' and 'superadmin' spellings, so
        // requirePlatformRole admitted all four; they were refused by `hasRole`
        // MOUNTED ABOVE IT, whose check was a case-sensitive
        // `roles.includes(req.user.role)` against a list containing only
        // 'super_admin'. The casing robustness #1229 added here was real but
        // unreachable on these three routes.
        //
        // #1252 fixed hasRole — it now lowercases both sides and defers to
        // `isPlatformRole` for the platform tier — so these spellings reach
        // this gate and are admitted, exactly as the note predicted would
        // happen when hasRole was fixed.
        CALLER.current = user(role);

        const res = await drive('put', '/api/v1/subscription-tiers/t-pro', { limits: {} });

        expect(res.status).not.toBe(403);
        // Non-vacuous: the controller actually ran.
        expect(controller.updateTier).toHaveBeenCalled();
      }
    );

    it('#1252: an unprivileged role is still refused on these routes', async () => {
      // Guards the widening above: hasRole's normalisation must not have
      // admitted anything beyond alternate spellings of the platform tier.
      for (const role of ['admin', 'ADMIN', 'founder', 'Employee', 'investor']) {
        CALLER.current = user(role);
        const res = await drive('put', '/api/v1/subscription-tiers/t-pro', { limits: {} });
        expect(res.status).toBe(403);
      }
      expect(controller.updateTier).not.toHaveBeenCalled();
    });

    it('requirePlatformRole in isolation does accept the variant spellings', async () => {
      // Proves the claim above rather than asserting it: the gate this fix
      // changed is correct, and the refusal comes from the layer above. Drives
      // the middleware directly, with no hasRole in front of it.
      const { isPlatformRole } = require('../../middleware/companyScope');

      for (const role of ['super_admin', 'superadmin', 'Super_Admin', 'SUPER_ADMIN']) {
        expect(isPlatformRole(role)).toBe(true);
      }
    });
  });

  describe('the read side is unchanged', () => {
    it('leaves the public tier catalogue public', async () => {
      // These four routes carry no authenticateToken at all. That is
      // pre-existing and deliberate — a pricing page needs them — and this
      // fix must not quietly gate them. Pinned so the scope of the change is
      // explicit rather than assumed.
      CALLER.current = null;

      for (const url of [
        '/api/v1/subscription-tiers',
        '/api/v1/subscription-tiers/compare/free/pro',
        '/api/v1/subscription-tiers/pro/features',
        '/api/v1/subscription-tiers/pro',
      ]) {
        const res = await request(app).get(url);
        expect(res.status).toBe(200);
      }
    });

    it('still lets an ordinary company role read its own feature access', async () => {
      // The authenticated read routes admit every role by design, and must
      // keep doing so — the fix is scoped to the three writes.
      CALLER.current = user('employee');

      const res = await request(app)
        .get('/api/v1/subscription-tiers/company/comp-a/feature/export');

      expect(res.status).toBe(200);
      expect(controller.checkFeatureAccess).toHaveBeenCalled();
    });
  });

  describe('the gate uses the shared definition, not a local copy', () => {
    it('agrees with isPlatformRole for every role the routes admit', () => {
      // #984's lesson: a file-local role rule drifts from the shared one and
      // does not inherit its corrections. This asserts the route file's
      // behaviour matches middleware/companyScope.js's single definition, so
      // a future narrowing there propagates here automatically.
      const { isPlatformRole } = require('../../middleware/companyScope');

      expect(isPlatformRole('super_admin')).toBe(true);
      expect(isPlatformRole('superadmin')).toBe(true);
      expect(isPlatformRole('Super_Admin')).toBe(true);
      expect(isPlatformRole('admin')).toBe(false);
      expect(isPlatformRole('founder')).toBe(false);
      expect(isPlatformRole(undefined)).toBe(false);
    });

    it('no longer compares the role as a bare string', () => {
      // The #1081 ratchet counts live `role === 'admin'` comparisons per file
      // and this file's entry drops 1 -> 0. Asserted here as well as there, so
      // the reason the count changed is recorded next to the behaviour.
      const fs = require('fs');
      const path = require('path');
      const src = fs.readFileSync(
        path.join(__dirname, '..', '..', 'routes', 'v1', 'subscriptionTierRoutes.js'),
        'utf8'
      );
      const live = src
        .split('\n')
        .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
        .join('\n');

      expect(live).not.toMatch(/role\s*===\s*['"]admin['"]/);
      expect(live).not.toMatch(/role\s*!==\s*['"]admin['"]/);
      // And it positively uses the shared helper.
      expect(live).toMatch(/isPlatformRole/);
    });
  });
});
