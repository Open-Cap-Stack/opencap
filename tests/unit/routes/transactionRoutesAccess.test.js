/**
 * transactionRoutes access control (#843)
 *
 * routes/transactionRoutes.js previously applied authenticate() and nothing
 * else — no role gate on any of its ten routes — in front of a controller
 * whose list handler read companyId only from the query string. The router is
 * not mounted in app.js or server.js, so none of it was reachable; that
 * missing mount was the only thing preventing a cross-tenant read.
 *
 * PR #865 secured it with a router-level chain: authenticate, then a
 * company-association guard, then hasRole(TRANSACTION_ROLES). Nothing pinned
 * that chain, so a regression — or someone mounting the router — would go
 * unnoticed. These tests drive real requests through the router so the
 * protection is verified by behaviour, not by reading the source.
 */

const express = require('express');
const request = require('supertest');
const path = require('path');
const fs = require('fs');

// The role gate reads req.user, which authenticate() populates from a JWT.
// Stub it so each test can present an arbitrary caller without minting tokens.
let mockCurrentUser;
jest.mock('../../../middleware/authMiddleware', () => ({
  authenticate: (req, res, next) => {
    if (!mockCurrentUser) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = mockCurrentUser;
    return next();
  },
}));

// Keep the controller out of it — these tests are about reaching it at all.
jest.mock('../../../controllers/transactionController', () => {
  const reached = (req, res) => res.status(200).json({ reached: true });
  return {
    createTransaction: reached,
    getTransaction: reached,
    listTransactions: reached,
    updateTransaction: reached,
    deleteTransaction: reached,
    getTransactionsByUser: reached,
    getTransactionsByCompany: reached,
    getTransactionSummary: reached,
    processTransaction: reached,
    refundTransaction: reached,
  };
});

const transactionRoutes = require('../../../routes/transactionRoutes');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/transactions', transactionRoutes);
  return app;
};

// One representative request per route in the file.
const ROUTES = [
  ['post', '/api/transactions'],
  ['get', '/api/transactions'],
  ['get', '/api/transactions/txn-1'],
  ['put', '/api/transactions/txn-1'],
  ['delete', '/api/transactions/txn-1'],
  ['get', '/api/transactions/user/user-1'],
  ['get', '/api/transactions/company/company-1'],
  ['get', '/api/transactions/company/company-1/summary'],
  ['post', '/api/transactions/txn-1/process'],
  ['post', '/api/transactions/txn-1/refund'],
];

const ALLOWED_ROLES = ['super_admin', 'admin', 'founder', 'accountant', 'manager'];
const REJECTED_ROLES = ['investor', 'employee', 'service_provider', 'viewer'];

describe('transactionRoutes access control (#843)', () => {
  let app;

  beforeEach(() => {
    mockCurrentUser = undefined;
    app = buildApp();
  });

  it('covers every route declared in the file', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../routes/transactionRoutes.js'),
      'utf8'
    );
    const declared = [...source.matchAll(/router\.(get|post|put|patch|delete)\(\s*'/g)];
    expect(declared).toHaveLength(ROUTES.length);
  });

  describe('unauthenticated callers', () => {
    it.each(ROUTES)('rejects %s %s with 401', async (method, url) => {
      mockCurrentUser = undefined;

      const res = await request(app)[method](url);

      expect(res.status).toBe(401);
      expect(res.body.reached).toBeUndefined();
    });
  });

  describe('callers with no company association', () => {
    it.each(ROUTES)('rejects %s %s with 403', async (method, url) => {
      // A self-registered account defaults to founder with companyId null
      // (#851) — a role on the allow-list but no tenant to scope to.
      mockCurrentUser = { id: 'u1', userId: 'u1', role: 'founder' };

      const res = await request(app)[method](url);

      expect(res.status).toBe(403);
      expect(res.body.reached).toBeUndefined();
    });
  });

  describe('roles outside the allow-list', () => {
    it.each(REJECTED_ROLES)('rejects a %s on every route with 403', async (role) => {
      mockCurrentUser = { id: 'u1', userId: 'u1', role, companyId: 'company-1' };

      for (const [method, url] of ROUTES) {
        const res = await request(app)[method](url);
        expect(res.status).toBe(403);
        expect(res.body.reached).toBeUndefined();
      }
    });
  });

  describe('permitted, company-scoped roles', () => {
    it.each(ALLOWED_ROLES)('lets a %s through to the handler', async (role) => {
      mockCurrentUser = { id: 'u1', userId: 'u1', role, companyId: 'company-1' };

      for (const [method, url] of ROUTES) {
        const res = await request(app)[method](url);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ reached: true });
      }
    });
  });

  describe('mount status', () => {
    it('is still not mounted in app.js or server.js', () => {
      // If this fails, someone wired the router up. That is allowed — it is
      // gated now — but re-read the controller's company scoping first, since
      // this router's exposure is exactly what #843 was about.
      const repoRoot = path.resolve(__dirname, '../../..');
      const entrypoints = ['app.js', 'server.js']
        .map((f) => path.join(repoRoot, f))
        .filter((f) => fs.existsSync(f));

      expect(entrypoints.length).toBeGreaterThan(0);

      for (const file of entrypoints) {
        expect(fs.readFileSync(file, 'utf8')).not.toMatch(/transactionRoutes/);
      }
    });
  });
});
