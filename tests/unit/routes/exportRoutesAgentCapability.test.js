/**
 * /api/v1/exports/cap-table — agent-token authorization (issue #792)
 *
 * hasAgentCapability() was fully implemented in rbacMiddleware.js but never
 * wired to any route, so a correctly self-provisioned agent token (type:
 * 'agent', capabilities: [...]) was rejected by hasRole() — which only ever
 * checks req.user.role, a field agent tokens don't carry — no matter what
 * capability it held or what it had paid for. This exercises the real
 * exportRoutes router (not a replica) to prove the fix end to end.
 */

const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/x402PaymentMiddleware', () => ({
  // Requests in this suite always carry a credential, so the real
  // requirePaymentOrAuth() would fall straight through anyway — stub it to
  // keep the test focused on the authorization branch under test.
  requirePaymentOrAuth: () => (req, res, next) => next(),
}));

jest.mock('../../../controllers/exportController', () => ({
  exportCapTable: (req, res) => res.status(200).json({ ok: true }),
  exportStakeholders: (req, res) => res.status(200).json({ ok: true }),
  exportDocuments: (req, res) => res.status(200).json({ ok: true }),
}));

let mockUser;
jest.mock('../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = mockUser;
    next();
  },
}));

const exportRoutes = require('../../../routes/v1/exportRoutes');

function buildApp() {
  const app = express();
  app.use('/api/v1/exports', exportRoutes);
  return app;
}

describe('GET /api/v1/exports/cap-table — agent vs human authorization', () => {
  let app;

  beforeEach(() => {
    app = buildApp();
  });

  it('allows an agent token with the read:cap-table capability', async () => {
    mockUser = {
      type: 'agent',
      status: 'active',
      capabilities: ['read:cap-table'],
    };

    const res = await request(app).get('/api/v1/exports/cap-table');

    expect(res.status).toBe(200);
  });

  it('rejects an agent token lacking the read:cap-table capability', async () => {
    mockUser = {
      type: 'agent',
      status: 'active',
      capabilities: ['read:documents'],
    };

    const res = await request(app).get('/api/v1/exports/cap-table');

    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/read:cap-table/);
  });

  it('allows a pending_review agent whose token actually carries read:cap-table', async () => {
    mockUser = {
      type: 'agent',
      status: 'pending_review',
      capabilities: ['read:cap-table'],
    };

    const res = await request(app).get('/api/v1/exports/cap-table');

    expect(res.status).toBe(200);
  });

  it('still rejects a pending_review agent claiming admin:all but not read:cap-table', async () => {
    mockUser = {
      type: 'agent',
      status: 'pending_review',
      capabilities: ['admin:all'],
    };

    const res = await request(app).get('/api/v1/exports/cap-table');

    // pending_review status caps which capability CAN be granted, but the
    // token's own capabilities array is still checked honestly — claiming
    // admin:all does not substitute for actually holding read:cap-table.
    expect(res.status).toBe(403);
  });

  it('still rejects a human user without an allowed role (regression guard)', async () => {
    mockUser = { role: 'employee' };

    const res = await request(app).get('/api/v1/exports/cap-table');

    expect(res.status).toBe(403);
  });

  it('still allows a human user with an allowed role (regression guard)', async () => {
    mockUser = { role: 'founder' };

    const res = await request(app).get('/api/v1/exports/cap-table');

    expect(res.status).toBe(200);
  });
});
