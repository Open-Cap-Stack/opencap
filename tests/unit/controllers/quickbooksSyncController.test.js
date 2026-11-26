/**
 * QuickBooks Sync Controller / Route Tests
 * Issue #763 (epic #759): POST /api/v1/integrations/quickbooks/sync
 *
 * Driven through a real express app mounting the route file, so the RBAC gate
 * and the tenancy resolution are both exercised as mounted rather than by
 * calling the handler directly. The lesson from #1043 earlier tonight: a test
 * that calls a controller function proves nothing about what the mounted route
 * actually does.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/quickbooksSyncService');
jest.mock('../../../services/quickbooksService');
jest.mock('../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    if (!req.testUser) return res.status(401).json({ message: 'Unauthorized' });
    req.user = req.testUser;
    next();
  },
}));

const express = require('express');
const request = require('supertest');
const quickbooksSyncService = require('../../../services/quickbooksSyncService');
const quickbooksService = require('../../../services/quickbooksService');

const COMPANY = 'COMP-OWN';
const VICTIM = 'spacetime-industries';

const buildApp = (user) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.testUser = user; next(); });
  // eslint-disable-next-line global-require
  app.use('/api/v1/integrations/quickbooks', require('../../../routes/v1/quickbooksRoutes'));
  return app;
};

const founder = (over = {}) => ({ userId: 'u-1', companyId: COMPANY, role: 'founder', ...over });

const summary = (over = {}) => ({
  companyId: COMPANY,
  mode: 'incremental',
  imported: 2,
  duplicates: 1,
  skipped: 0,
  byEntity: {},
  ...over,
});

describe('POST /api/v1/integrations/quickbooks/sync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    quickbooksService.isConfigured.mockReturnValue(true);
    quickbooksService.getConnectionStatus.mockResolvedValue({
      connected: true, provider: 'quickbooks', status: 'active',
    });
    quickbooksSyncService.syncTransactions.mockResolvedValue(summary());
  });

  describe('authentication and RBAC', () => {
    it('401s with no authenticated user', async () => {
      const res = await request(buildApp(undefined)).post('/api/v1/integrations/quickbooks/sync');
      expect(res.status).toBe(401);
    });

    it.each(['super_admin', 'admin', 'founder', 'accountant'])('allows role %s', async (role) => {
      const res = await request(buildApp(founder({ role })))
        .post('/api/v1/integrations/quickbooks/sync').send({});
      expect(res.status).toBe(200);
    });

    it.each(['employee', 'investor', 'client', 'manager'])('refuses role %s', async (role) => {
      const res = await request(buildApp(founder({ role })))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(403);
      expect(quickbooksSyncService.syncTransactions).not.toHaveBeenCalled();
    });

    it('refuses service_provider — an outside firm must not pull the general ledger', async () => {
      const res = await request(buildApp(founder({ role: 'service_provider' })))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(403);
      expect(quickbooksSyncService.syncTransactions).not.toHaveBeenCalled();
    });
  });

  describe('tenancy', () => {
    it("syncs the caller's own company", async () => {
      await request(buildApp(founder())).post('/api/v1/integrations/quickbooks/sync').send({});

      expect(quickbooksSyncService.syncTransactions).toHaveBeenCalledWith(COMPANY, expect.any(Object));
    });

    it('ignores a body companyId from a non-platform role', async () => {
      await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({ companyId: VICTIM });

      expect(quickbooksSyncService.syncTransactions.mock.calls[0][0]).toBe(COMPANY);
    });

    it('ignores a query companyId from a non-platform role', async () => {
      await request(buildApp(founder()))
        .post(`/api/v1/integrations/quickbooks/sync?companyId=${VICTIM}`).send({});

      expect(quickbooksSyncService.syncTransactions.mock.calls[0][0]).toBe(COMPANY);
    });

    it('refuses a caller with no company scope', async () => {
      const res = await request(buildApp({ userId: 'u-nc', role: 'founder' }))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(403);
      expect(quickbooksSyncService.syncTransactions).not.toHaveBeenCalled();
    });
  });

  describe('request handling', () => {
    it('returns the sync summary', async () => {
      const res = await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ imported: 2, duplicates: 1, mode: 'incremental' });
    });

    it('passes full through', async () => {
      await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({ full: true });

      expect(quickbooksSyncService.syncTransactions.mock.calls[0][1].full).toBe(true);
    });

    it('passes since through', async () => {
      await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({ since: '2026-01-01' });

      expect(quickbooksSyncService.syncTransactions.mock.calls[0][1].since).toBe('2026-01-01');
    });

    it('400s an unparseable since rather than silently syncing everything', async () => {
      const res = await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({ since: 'not-a-date' });

      expect(res.status).toBe(400);
      expect(quickbooksSyncService.syncTransactions).not.toHaveBeenCalled();
    });

    it('works with no body at all', async () => {
      const res = await request(buildApp(founder())).post('/api/v1/integrations/quickbooks/sync');
      expect(res.status).toBe(200);
    });

    it('503s when the integration is not configured on the server', async () => {
      quickbooksService.isConfigured.mockReturnValue(false);

      const res = await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(503);
      expect(quickbooksSyncService.syncTransactions).not.toHaveBeenCalled();
    });
  });

  describe('error translation', () => {
    it('409s a not-connected company — a normal first run, not an outage', async () => {
      quickbooksSyncService.syncTransactions.mockRejectedValue(
        new Error('QuickBooks is not connected for this company')
      );

      const res = await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(409);
    });

    it('409s a revoked connection', async () => {
      quickbooksSyncService.syncTransactions.mockRejectedValue(
        new Error('QuickBooks connection was disconnected; reconnect required')
      );

      const res = await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(409);
    });

    it('429s a rate limit', async () => {
      quickbooksSyncService.syncTransactions.mockRejectedValue(
        new Error('QuickBooks API rate limit exceeded')
      );

      const res = await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(429);
    });

    it('502s an upstream failure rather than blaming our own server', async () => {
      quickbooksSyncService.syncTransactions.mockRejectedValue(
        new Error('QuickBooks API request failed: HTTP 500')
      );

      const res = await request(buildApp(founder()))
        .post('/api/v1/integrations/quickbooks/sync').send({});

      expect(res.status).toBe(502);
    });
  });
});

describe('GET /api/v1/integrations/quickbooks/status', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    quickbooksService.isConfigured.mockReturnValue(true);
    quickbooksService.getConnectionStatus.mockResolvedValue({
      connected: true, provider: 'quickbooks', status: 'active', lastSyncedAt: '2026-03-01T00:00:00Z',
    });
  });

  it('returns the connection state', async () => {
    const res = await request(buildApp(founder())).get('/api/v1/integrations/quickbooks/status');

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ connected: true, configured: true });
  });

  it('allows manager to read status even though it cannot trigger a sync', async () => {
    const res = await request(buildApp(founder({ role: 'manager' })))
      .get('/api/v1/integrations/quickbooks/status');

    expect(res.status).toBe(200);
  });

  it('refuses a role outside the read set', async () => {
    const res = await request(buildApp(founder({ role: 'employee' })))
      .get('/api/v1/integrations/quickbooks/status');

    expect(res.status).toBe(403);
  });

  it("asks for the caller's own company, ignoring a query override", async () => {
    await request(buildApp(founder())).get(`/api/v1/integrations/quickbooks/status?companyId=${VICTIM}`);

    expect(quickbooksService.getConnectionStatus).toHaveBeenCalledWith(COMPANY);
  });

  it('refuses a caller with no company scope', async () => {
    const res = await request(buildApp({ userId: 'u-nc', role: 'founder' }))
      .get('/api/v1/integrations/quickbooks/status');

    expect(res.status).toBe(403);
  });
});
