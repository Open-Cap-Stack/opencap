/**
 * Routers mounted at the bare /api/v1 prefix must not gate other routers
 * (#755, same defect as #201/#204)
 *
 * exerciseRoutes, vestingScheduleRoutes and waterfallAnalysisRoutes are each
 * mounted at '/api/v1' rather than at their own sub-path, because their routes
 * carry the full path themselves. Each one also called:
 *
 *     router.use(authenticateToken);
 *
 * with no path argument. Express applies that to every request reaching the
 * router, so whichever of them mounted first answered EVERY /api/v1/* request
 * — including paths owned by completely different routers, and including
 * endpoints that are deliberately public.
 *
 * It broke the x402 402 challenge on /exports/cap-table (#201/#204), and then
 * broke GET /spv/join/:token (#755): that endpoint was correctly declared
 * public, correctly added to all three global skipPaths lists in app.js, and
 * still returned 401 {"message":"No token provided"} in production, because
 * one of these routers answered first.
 *
 * Both times the workaround was to reorder mounts in app.js. That is fragile
 * — it silently breaks the next public route anyone adds. The gates are now
 * path-scoped, so the interception is impossible rather than just unlikely.
 *
 * These tests drive real requests through the real routers.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

const REPO_ROOT = path.resolve(__dirname, '../../..');

// Each bare-mounted router and the single path prefix it legitimately owns.
const BARE_MOUNTED = [
  ['routes/v1/exerciseRoutes.js', '/exercise-requests'],
  ['routes/v1/vestingScheduleRoutes.js', '/vesting-schedules'],
  ['routes/v1/waterfallAnalysisRoutes.js', '/waterfall-analyses'],
];

describe('bare-mounted routers do not gate foreign paths (#755)', () => {
  describe('source shape', () => {
    it.each(BARE_MOUNTED)('%s scopes its auth gate to %s', (relPath, prefix) => {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

      // An unscoped gate is the bug. Match the statement, not a comment.
      expect(source).not.toMatch(/^router\.use\(authenticateToken\);/m);
      expect(source).toContain(`router.use('${prefix}', authenticateToken)`);
    });

    it.each(BARE_MOUNTED)('%s still gates every one of its own routes', (relPath, prefix) => {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

      // Scoping must not have left any route in this file outside the gate:
      // every declared path has to sit under the scoped prefix.
      const declared = [...source.matchAll(/router\.(?:get|post|put|patch|delete)\('([^']+)'/g)]
        .map((m) => m[1]);

      expect(declared.length).toBeGreaterThan(0);
      const outside = declared.filter((p) => !p.startsWith(prefix));
      expect(outside).toEqual([]);
    });
  });

  describe('behaviour through the real routers', () => {
    let app;

    beforeEach(() => {
      jest.resetModules();

      // Any call to the auth middleware is reported rather than silently
      // passing, so an unexpected interception is visible.
      jest.doMock('../../../middleware/authMiddleware', () => ({
        authenticateToken: (req, res) =>
          res.status(401).json({ message: 'No token provided' }),
        authenticate: (req, res) =>
          res.status(401).json({ message: 'No token provided' }),
      }));
      jest.doMock('../../../middleware/rbacMiddleware', () => ({
        hasRole: () => (req, res, next) => next(),
        hasPermission: () => (req, res, next) => next(),
      }));

      app = express();
      app.use(express.json());

      // Mount all three at the bare prefix, exactly as app.js does.
      for (const [relPath] of BARE_MOUNTED) {
        const router = require(path.join(REPO_ROOT, relPath));
        app.use('/api/v1', router);
      }

      // A public endpoint owned by a different router, mounted after them —
      // the position /spv/join/:token is really in.
      const publicRouter = express.Router();
      publicRouter.get('/join/:token', (req, res) =>
        res.status(200).json({ reached: true, token: req.params.token })
      );
      app.use('/api/v1/spv', publicRouter);
    });

    it('lets a foreign public route answer for itself', async () => {
      const res = await request(app).get('/api/v1/spv/join/tok-abc');

      // Before the fix this was 401 {"message":"No token provided"} —
      // observed in production after #755 merged.
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ reached: true, token: 'tok-abc' });
    });

    it('does not intercept an unrelated unmatched path', async () => {
      const res = await request(app).get('/api/v1/some/other/thing');

      // 404 from Express, not 401 from a router that does not own this path.
      expect(res.status).toBe(404);
    });

    it.each(BARE_MOUNTED)('still requires a token for %s', async (relPath, prefix) => {
      const res = await request(app).get(`/api/v1${prefix}`);

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('No token provided');
    });
  });
});
