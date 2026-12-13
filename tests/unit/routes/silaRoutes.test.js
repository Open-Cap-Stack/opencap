'use strict';

/**
 * Sila Routes Test Suite — Issue #2283 (ACH integration phase 2, SANDBOX ONLY)
 *
 * Verifies the /api/v1/sila router:
 *   GET  /status
 *   POST /entities
 *   GET  /entities/:handle/kyc
 * are wired to the controller, require authentication, and are role-gated to
 * admin/founder/super_admin. The REAL rbac middleware is used so the 403 path is
 * genuinely exercised; the controller is mocked so no signing/HTTP happens.
 */

// silaRoutes -> silaController -> silaService, whose #2281 guard refuses to load
// outside the sandbox. Set the sandbox env before requiring the router.
process.env.SKIP_DB_SETUP = 'true';
process.env.SILA_ENV = 'sandbox';
process.env.SILA_BASE_URL = 'https://sandbox.silamoney.com/0.2';
process.env.SILA_APP_HANDLE = 'ainative';
process.env.SILA_PRIVATE_KEY =
  '0000000000000000000000000000000000000000000000000000000000000001';

const express = require('express');
const request = require('supertest');

// Controllable auth: each test sets the user the auth middleware injects.
// `mock`-prefixed so the jest.mock factory may reference it (jest hoists the
// mock above the require, and only mock-prefixed out-of-scope vars are allowed).
const mockAuthState = { user: { userId: 'u1', role: 'admin', companyId: 'c1' } };
jest.mock('../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    if (mockAuthState.user === null) {
      return res.status(401).json({ message: 'Authentication required' });
    }
    req.user = mockAuthState.user;
    next();
  },
}));

// Controller is mocked — these tests are about routing + auth, not logic.
jest.mock('../../../controllers/silaController', () => ({
  getStatus: jest.fn((req, res) => res.status(200).json({ ok: true, env: 'sandbox' })),
  registerEntity: jest.fn((req, res) => res.status(201).json({ handle: req.body.user_handle })),
  getKycStatus: jest.fn((req, res) => res.status(200).json({ handle: req.params.handle })),
  linkAccount: jest.fn((req, res) => res.status(201).json({})),
  listAccounts: jest.fn((req, res) => res.status(200).json({ handle: req.params.handle })),
}));

const silaController = require('../../../controllers/silaController');
const silaRoutes = require('../../../routes/v1/silaRoutes'); // uses REAL rbacMiddleware

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/sila', silaRoutes);
  return app;
}

describe('Sila Routes (/api/v1/sila)', () => {
  let app;

  beforeAll(() => { app = createApp(); });
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthState.user = { userId: 'u1', role: 'admin', companyId: 'c1' };
  });

  describe('bank accounts (#2288)', () => {
    it('routes a founder to link and list', async () => {
      mockAuthState.user = { userId: 'u2', role: 'founder', companyId: 'c1' };
      expect((await request(app).post('/api/v1/sila/accounts').send({})).status).toBe(201);
      expect((await request(app).get('/api/v1/sila/accounts/h')).status).toBe(200);
    });

    it('403s an investor on both', async () => {
      mockAuthState.user = { userId: 'u4', role: 'investor', companyId: 'c1' };
      expect((await request(app).post('/api/v1/sila/accounts').send({})).status).toBe(403);
      expect((await request(app).get('/api/v1/sila/accounts/h')).status).toBe(403);
      expect(silaController.linkAccount).not.toHaveBeenCalled();
    });
  });

  describe('GET /status', () => {
    it('routes an admin to the controller (200)', async () => {
      const res = await request(app).get('/api/v1/sila/status');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(silaController.getStatus).toHaveBeenCalledTimes(1);
    });

    it('allows founder', async () => {
      mockAuthState.user = { userId: 'u2', role: 'founder', companyId: 'c1' };
      const res = await request(app).get('/api/v1/sila/status');
      expect(res.status).toBe(200);
    });

    it('allows super_admin', async () => {
      mockAuthState.user = { userId: 'u3', role: 'super_admin', companyId: 'c1' };
      const res = await request(app).get('/api/v1/sila/status');
      expect(res.status).toBe(200);
    });

    it('401s an unauthenticated caller', async () => {
      mockAuthState.user = null;
      const res = await request(app).get('/api/v1/sila/status');
      expect(res.status).toBe(401);
      expect(silaController.getStatus).not.toHaveBeenCalled();
    });

    it('403s a non-privileged role (e.g. employee)', async () => {
      mockAuthState.user = { userId: 'u4', role: 'employee', companyId: 'c1' };
      const res = await request(app).get('/api/v1/sila/status');
      expect(res.status).toBe(403);
      expect(silaController.getStatus).not.toHaveBeenCalled();
    });
  });

  describe('POST /entities', () => {
    it('routes an admin to registerEntity (201)', async () => {
      const res = await request(app)
        .post('/api/v1/sila/entities')
        .send({ type: 'individual', user_handle: 'lp_jane' });
      expect(res.status).toBe(201);
      expect(res.body.handle).toBe('lp_jane');
      expect(silaController.registerEntity).toHaveBeenCalledTimes(1);
    });

    it('403s a non-privileged role', async () => {
      mockAuthState.user = { userId: 'u4', role: 'investor', companyId: 'c1' };
      const res = await request(app).post('/api/v1/sila/entities').send({ user_handle: 'x' });
      expect(res.status).toBe(403);
      expect(silaController.registerEntity).not.toHaveBeenCalled();
    });
  });

  describe('GET /entities/:handle/kyc', () => {
    it('routes an admin to getKycStatus with the handle param (200)', async () => {
      const res = await request(app).get('/api/v1/sila/entities/lp_jane/kyc');
      expect(res.status).toBe(200);
      expect(res.body.handle).toBe('lp_jane');
      expect(silaController.getKycStatus).toHaveBeenCalledTimes(1);
    });

    it('403s a non-privileged role', async () => {
      mockAuthState.user = { userId: 'u4', role: 'employee', companyId: 'c1' };
      const res = await request(app).get('/api/v1/sila/entities/lp_jane/kyc');
      expect(res.status).toBe(403);
    });
  });
});
