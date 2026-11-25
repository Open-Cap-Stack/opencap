/**
 * Health Check Routes — x402 wallet check (issue #791)
 *
 * Exercises the REAL healthRoutes router (not the hand-rolled mock app in
 * healthRoutes.test.js) to prove GET /health/ready actually surfaces an
 * unconfigured X402_PLATFORM_WALLET_ADDRESS as a warning.
 */

const request = require('supertest');
const express = require('express');

jest.mock('../../../services/zerodbService', () => ({
  projectId: null,
  getDatabaseStatus: jest.fn(),
}));

jest.mock('../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => next(),
}));

describe('GET /health/ready — x402 platform wallet check', () => {
  let app;
  const ENV_VAR = 'X402_PLATFORM_WALLET_ADDRESS';
  const ORIGINAL = process.env[ENV_VAR];

  beforeEach(() => {
    jest.resetModules();
    delete process.env[ENV_VAR];
    const healthRoutes = require('../../../routes/v1/healthRoutes');
    app = express();
    app.use('/health', healthRoutes);
  });

  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = ORIGINAL;
  });

  it('warns when the platform wallet is unconfigured', async () => {
    const res = await request(app).get('/health/ready');

    const walletCheck = res.body.checks.find((c) => c.name === 'x402_wallet');
    expect(walletCheck).toBeDefined();
    expect(walletCheck.status).toBe('warn');
    expect(walletCheck.message).toMatch(/X402_PLATFORM_WALLET_ADDRESS/);
    expect(res.body.status).toBe('ready_with_warnings');
    // A warning is non-fatal — the service is still reported ready.
    expect(res.status).toBe(200);
    expect(res.body.ready).toBe(true);
  });

  it('passes when a real platform wallet is configured', async () => {
    process.env[ENV_VAR] = '0x1111111111111111111111111111111111111b';
    jest.resetModules();
    const healthRoutes = require('../../../routes/v1/healthRoutes');
    app = express();
    app.use('/health', healthRoutes);

    const res = await request(app).get('/health/ready');

    const walletCheck = res.body.checks.find((c) => c.name === 'x402_wallet');
    expect(walletCheck).toBeDefined();
    expect(walletCheck.status).toBe('pass');
  });
});
