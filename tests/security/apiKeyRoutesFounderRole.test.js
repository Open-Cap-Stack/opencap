'use strict';

/**
 * Issue #2198 — founder role excluded from the API Keys routes.
 *
 * `founder` is the role every self-registered company's first/only user holds.
 * It is a distinct role from `admin` in rbacMiddleware's rolePermissions map
 * (not an alias), and it is the company-owner role: it carries read/write on
 * companies, equity, compliance, documents etc. at parity with `admin` for
 * everything else company-scoped, and sibling owner-gated routers
 * (accessGroupRoutes, accountantRoutes, accessPolicyRoutes, advancedAnalytics,
 * ...) already list it.
 *
 * But routes/v1/apiKeyRoutes.js gated all three routes
 * hasRole(['super_admin','admin']) with no 'founder', so a real founder on
 * their own company got 403 on GET/POST/DELETE /api/v1/api-keys every time —
 * making the Claude MCP integration the dashboard advertises to exactly that
 * role unreachable by construction for a single-founder company.
 *
 * These tests mount the real router with the real rbac hasRole gate (auth is
 * stubbed to inject req.user) and assert the gate ADMITS a founder — i.e. the
 * request reaches the controller rather than being refused at the gate. The
 * controller itself is stubbed, so this isolates the role gate, which is the
 * defect.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

// Stub the controller: we only assert whether the gate lets the request THROUGH.
jest.mock('../../controllers/apiKeyController', () => ({
  createApiKey: jest.fn((req, res) => res.status(201).json({ reached: 'create' })),
  listApiKeys: jest.fn((req, res) => res.status(200).json({ reached: 'list' })),
  revokeApiKey: jest.fn((req, res) => res.status(200).json({ reached: 'revoke' })),
}));

// Stub auth: inject whichever user the test asks for via a header.
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    const role = req.headers['x-test-role'];
    if (!role) return res.status(401).json({ message: 'Authentication required' });
    req.user = {
      userId: 'u-1',
      role,
      companyId: 'test-co',
      accountType: 'user',
    };
    next();
  },
}));

const express = require('express');
const request = require('supertest');
const apiKeyRoutes = require('../../routes/v1/apiKeyRoutes');

const app = express();
app.use(express.json());
app.use('/api/v1/api-keys', apiKeyRoutes);

const as = (role) => ({ 'x-test-role': role });

describe('Issue #2198 — founder can reach the API Keys routes', () => {
  describe('founder is admitted by the role gate (not 403)', () => {
    it('GET /api/v1/api-keys reaches listApiKeys for a founder', async () => {
      const res = await request(app).get('/api/v1/api-keys').set(as('founder'));
      expect(res.status).not.toBe(403);
      expect(res.body).toEqual({ reached: 'list' });
    });

    it('POST /api/v1/api-keys reaches createApiKey for a founder', async () => {
      const res = await request(app)
        .post('/api/v1/api-keys')
        .set(as('founder'))
        .send({ name: 'my key' });
      expect(res.status).not.toBe(403);
      expect(res.body).toEqual({ reached: 'create' });
    });

    it('DELETE /api/v1/api-keys/:keyId reaches revokeApiKey for a founder', async () => {
      const res = await request(app).delete('/api/v1/api-keys/ocs_x').set(as('founder'));
      expect(res.status).not.toBe(403);
      expect(res.body).toEqual({ reached: 'revoke' });
    });
  });

  describe('existing owner roles still admitted (no regression)', () => {
    it.each(['super_admin', 'admin', 'founder'])('%s can list keys', async (role) => {
      const res = await request(app).get('/api/v1/api-keys').set(as(role));
      expect(res.status).not.toBe(403);
    });
  });

  describe('non-owner roles are still refused', () => {
    it.each(['employee', 'investor', 'client'])('%s is 403 on list', async (role) => {
      const res = await request(app).get('/api/v1/api-keys').set(as(role));
      expect(res.status).toBe(403);
    });
  });
});
