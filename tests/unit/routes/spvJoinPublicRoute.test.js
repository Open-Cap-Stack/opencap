/**
 * GET /api/v1/spv/join/:token must stay reachable without a token (#755)
 *
 * This route is only useful if an unauthenticated request reaches it — the
 * person holding an invite link does not have an account yet. Three separate
 * things in this codebase would each silently break that, and each has
 * actually broken a public endpoint here before:
 *
 *   1. app.js has THREE global '/api/v1' gates (authenticateToken,
 *      verifyCompanyAccess, enforceCompanyScope), each with its own skipPaths
 *      list. A path missing from any one of them gets 401/403 before the
 *      router is consulted. This is what shadowed the x402 402 challenge in
 *      #201/#204.
 *   2. spvRoutes.js calls router.use(authenticateToken) partway down the
 *      file, so a public route declared after it is re-gated.
 *   3. spvRoutes.js has a catch-all GET /:id. Declared before the join route,
 *      it matches the literal string "join" as an SPV id — which is exactly
 *      why GET /api/v1/spv/join/abc returned 401 before this endpoint
 *      existed, making it look routed when nothing served it.
 *
 * These assertions are deliberately about wiring rather than handler logic
 * (covered in spvInviteToken.test.js), because wiring is what fails here.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const APP_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8');
const ROUTES_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'routes/v1/spvRoutes.js'),
  'utf8'
);

const PUBLIC_PREFIX = '/spv/join';

describe('GET /api/v1/spv/join/:token stays public (#755)', () => {
  describe('global gates in app.js', () => {
    /**
     * Issue #1563: the three inline `skipPaths` literals were consolidated
     * into config/publicApiPaths, because they were three copies of one list
     * that had drifted — none listed /service-providers/accept-invite, which
     * 401'd in production. The gate COUNT is still read from app.js, so a
     * fourth gate added without the skip still fails here.
     */
    const { UNAUTHENTICATED_PATHS, COMPANY_SCOPE_EXEMPT_PATHS } =
      require('../../../config/publicApiPaths');
    const skipPathArrays = [
      [...UNAUTHENTICATED_PATHS],
      [...COMPANY_SCOPE_EXEMPT_PATHS],
      [...COMPANY_SCOPE_EXEMPT_PATHS],
    ];

    it('finds the three global gates', () => {
      // If this count changes, a gate was added or removed and the new one
      // needs the same skip or this route breaks.
      expect((APP_SOURCE.match(/matchesPublicPath\(/g) || [])).toHaveLength(3);
      expect(skipPathArrays).toHaveLength(3);
    });

    it.each([0, 1, 2])('gate %i lets the join path through', (i) => {
      expect(skipPathArrays[i]).toContain(PUBLIC_PREFIX);
    });

    it('skips only the join path, never all of /spv', () => {
      // '/spv' here would unauthenticate every SPV route in the app — the
      // whole cap-table-adjacent surface. The prefix must stay narrow.
      for (const list of skipPathArrays) {
        expect(list).not.toContain('/spv');
      }
    });

    it('matches the join path by prefix as the gates actually test it', () => {
      // The gates use req.path.startsWith(p), so verify the real predicate
      // rather than assuming the string lines up.
      for (const list of skipPathArrays) {
        const matches = list.some((p) => '/spv/join/sometoken'.startsWith(p));
        expect(matches).toBe(true);
      }
      // And confirm it does not accidentally open a sibling path.
      for (const list of skipPathArrays) {
        const leaks = list.some((p) => '/spv/SPV-1/investors'.startsWith(p));
        expect(leaks).toBe(false);
      }
    });
  });

  describe('ordering within spvRoutes.js', () => {
    const joinAt = ROUTES_SOURCE.indexOf("router.get('/join/:token'");
    // Match the statement at the start of a line, not the same text quoted
    // inside the explanatory comment above the join route.
    const authAt = ROUTES_SOURCE.search(/^router\.use\(authenticateToken\);/m);
    const catchAllAt = ROUTES_SOURCE.search(/^router\.get\('\/:id'/m);

    it('declares the join route', () => {
      expect(joinAt).toBeGreaterThan(-1);
    });

    it('declares it before router.use(authenticateToken)', () => {
      expect(authAt).toBeGreaterThan(-1);
      expect(joinAt).toBeLessThan(authAt);
    });

    it('declares it before the catch-all GET /:id', () => {
      expect(catchAllAt).toBeGreaterThan(-1);
      expect(joinAt).toBeLessThan(catchAllAt);
    });
  });

  describe('behaviour through the real router', () => {
    let app;
    let validateInviteToken;

    beforeEach(() => {
      jest.resetModules();

      // Fail loudly if the request is authenticated — reaching the auth
      // middleware at all means the route is no longer public.
      jest.doMock('../../../middleware/authMiddleware', () => ({
        authenticateToken: (req, res) =>
          res.status(401).json({ error: 'auth middleware ran' }),
      }));

      validateInviteToken = jest.fn((req, res) =>
        res.status(200).json({ valid: true, token: req.params.token })
      );

      // A Proxy stands in for every other handler, so this mock cannot fall
      // out of sync with the route file. Naming them individually meant a
      // renamed handler failed here as "requires a callback function" rather
      // than telling us anything about the route under test.
      const handlers = { validateInviteToken };
      jest.doMock('../../../controllers/SPVInvestor', () =>
        new Proxy(handlers, {
          get: (target, prop) => {
            if (prop in target) return target[prop];
            return (req, res) => res.status(200).json({ other: true });
          },
        })
      );

      const router = require('../../../routes/v1/spvRoutes');
      app = express();
      app.use(express.json());
      app.use('/api/v1/spv', router);
    });

    it('reaches the handler with no credentials at all', async () => {
      const res = await request(app).get('/api/v1/spv/join/tok-abc');

      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(true);
      expect(validateInviteToken).toHaveBeenCalledTimes(1);
    });

    it('passes the token through rather than treating it as an SPV id', async () => {
      await request(app).get('/api/v1/spv/join/' + 'f'.repeat(64));

      const req = validateInviteToken.mock.calls[0][0];
      expect(req.params.token).toBe('f'.repeat(64));
      expect(req.params.id).toBeUndefined();
    });

    it('still gates a sibling SPV route', async () => {
      // The narrow skip must not have opened anything else up.
      const res = await request(app).get('/api/v1/spv/SPV-1/investors');

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('auth middleware ran');
    });
  });
});
