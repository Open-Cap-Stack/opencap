/**
 * x402 export route mount-order regression test.
 *
 * Issue #201 (Open-Cap-Stack/opencap) follow-up, second layer. The global
 * skipPaths fix (x402GlobalAuthGateOrdering.test.js) made the three
 * app.use('/api/v1', ...) gates correctly skip '/exports' — but
 * GET /api/v1/exports/cap-table still 401'd live, through a different
 * mechanism those tests cannot see: app.js mounts three UNRELATED routers
 * (exerciseRoutes, vestingScheduleRoutes, waterfallAnalysisRoutes) at the
 * bare '/api/v1' prefix (because their own routes already carry a full
 * sub-path, e.g. '/exercise-requests'), and each does an unconditional
 * `router.use(authenticateToken)` with no path filter. Since Express tries
 * routers in mount order and these three were registered (in the
 * routeModules object literal) before exportRoutes, the first one reached
 * for ANY /api/v1/* request — including /exports/cap-table — 401s it via
 * its own internal gate, before exportRoutes.js's own route-level
 * requirePaymentOrAuth() middleware is ever reached.
 *
 * This file requires the REAL app.js (not a replica router mount) for the
 * same reason x402GlobalAuthGateOrdering.test.js does: a test against an
 * isolated router can never see a cross-router mount-order bug.
 */

/**
 * Issue #1652: this suite exercises the x402 CHALLENGE, which presupposes a
 * receivable wallet.
 *
 * `requirePaymentOrAuth` now answers 503 instead of a 402 when no platform
 * wallet is configured, because production was serving a live challenge naming
 * the PLACEHOLDER address — an agent that correctly honoured it sent 1 USDC to
 * a null address with no refund path. A 402 with nowhere to pay is the bug, so
 * a test asserting one must configure a wallet rather than assert the old
 * behaviour.
 *
 * Set before `app.js` is required: the middleware reads
 * `isPlatformWalletConfigured()` per request, but the app is built at import.
 */
process.env.X402_PLATFORM_WALLET_ADDRESS =
  process.env.X402_PLATFORM_WALLET_ADDRESS
  || '0x00000000000000000000000000000000000000A1';

const request = require('supertest');

describe('x402 export route survives real app mount order', () => {
  let app;

  beforeAll(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-mount-order-spec-32-chars';
    process.env.DISABLE_RATE_LIMIT = 'true';
    app = require('../../../app');
  });

  it('GET /api/v1/exports/cap-table issues the x402 402 challenge, not a 401, with no credential', async () => {
    const res = await request(app).get('/api/v1/exports/cap-table');

    expect(res.status).toBe(402);
    expect(res.headers['www-authenticate']).toBeDefined();
    expect(res.headers['www-authenticate']).toMatch(/^Payment /);
  });

  it('GET /api/v1/vesting-schedules still requires auth (unrelated router unaffected)', async () => {
    const res = await request(app).get('/api/v1/vesting-schedules');
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/exercise-requests still requires auth (unrelated router unaffected)', async () => {
    const res = await request(app).get('/api/v1/exercise-requests');
    expect(res.status).toBe(401);
  });

  it('GET /api/v1/waterfall-analyses still requires auth (unrelated router unaffected)', async () => {
    const res = await request(app).get('/api/v1/waterfall-analyses');
    expect(res.status).toBe(401);
  });
});
