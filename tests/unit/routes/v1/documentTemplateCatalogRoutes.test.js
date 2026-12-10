/**
 * Document Template Catalog Routes — route/integration tests
 * Issue #2275: expose the document-template library over the API.
 *
 * Mounts the real router on a bare express app with supertest. The service is
 * REAL (it is pure static data, no DB), so these tests assert the full path
 * from the HTTP request through the controller to the catalog.
 *
 * authenticateToken is mocked to honour the Authorization header: present →
 * inject a user and continue; absent → 401. This lets one suite cover both the
 * happy path and the "JWT required" acceptance criterion without a real JWT.
 * hasRole is mocked to a pass-through — role enforcement is route wiring here,
 * not the subject of this suite.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const express = require('express');

jest.mock('../../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ message: 'No token provided' });
    }
    req.user = { userId: 'test-user-123', companyId: 'ainative-studio', role: 'founder' };
    return next();
  },
}));

jest.mock('../../../../middleware/rbacMiddleware', () => ({
  hasRole: () => (req, res, next) => next(),
  hasPermission: () => (req, res, next) => next(),
  requireUserNotAgent: (req, res, next) => next(),
}));

const documentTemplateCatalogRoutes = require('../../../../routes/v1/documentTemplateCatalogRoutes');

const AUTH = ['Authorization', 'Bearer test-token'];

describe('Document Template Catalog Routes (/api/v1/document-templates)', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/v1/document-templates', documentTemplateCatalogRoutes);
  });

  describe('GET /api/v1/document-templates', () => {
    it('lists the template library (>= the six families the issue names)', async () => {
      const res = await request(app).get('/api/v1/document-templates').set(...AUTH);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(res.body.count).toBe(res.body.data.length);
      expect(res.body.data.length).toBeGreaterThanOrEqual(6);

      const ids = res.body.data.map((t) => t.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          'stock-option-grant',
          'rspa',
          'board-consent-option-grant',
          'section-83b-election',
          'ciia-agreement',
          'safe-yc-post-money',
        ])
      );
    });

    it('does not include body/mergeFields in the list items', async () => {
      const res = await request(app).get('/api/v1/document-templates').set(...AUTH);
      expect(res.body.data[0]).not.toHaveProperty('body');
      expect(res.body.data[0]).not.toHaveProperty('mergeFields');
      expect(res.body.data[0]).toHaveProperty('description');
    });

    it('filters by ?category=equity', async () => {
      const res = await request(app)
        .get('/api/v1/document-templates?category=equity')
        .set(...AUTH);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThan(0);
      expect(res.body.data.every((t) => t.categorySlug === 'equity')).toBe(true);
    });

    it('filters by a Title-Case category (?category=Cap Table)', async () => {
      const res = await request(app)
        .get('/api/v1/document-templates')
        .query({ category: 'Cap Table' })
        .set(...AUTH);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].id).toBe('cap-table-snapshot');
    });

    it('returns an empty list (count 0) for an unknown category', async () => {
      const res = await request(app)
        .get('/api/v1/document-templates?category=zzz')
        .set(...AUTH);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.count).toBe(0);
    });

    it('returns 401 without a JWT', async () => {
      const res = await request(app).get('/api/v1/document-templates');
      expect(res.status).toBe(401);
    });
  });

  describe('GET /api/v1/document-templates/categories', () => {
    it('returns the distinct categories', async () => {
      const res = await request(app)
        .get('/api/v1/document-templates/categories')
        .set(...AUTH);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      const slugs = res.body.data.map((c) => c.categorySlug).sort();
      expect(slugs).toEqual(['board', 'cap-table', 'equity', 'legal', 'safe']);
    });

    it('is not swallowed as a template id', async () => {
      const res = await request(app)
        .get('/api/v1/document-templates/categories')
        .set(...AUTH);
      // A by-id miss would be 404; categories must resolve to its own handler.
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.data)).toBe(true);
    });
  });

  describe('GET /api/v1/document-templates/:id', () => {
    it('returns one template with body + merge fields', async () => {
      const res = await request(app)
        .get('/api/v1/document-templates/stock-option-grant')
        .set(...AUTH);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.id).toBe('stock-option-grant');
      expect(res.body.data.body).toContain('[GRANTEE NAME]');
      expect(res.body.data.mergeFields).toEqual(
        expect.arrayContaining(['[GRANTEE NAME]', '[NUMBER]', '[DATE]'])
      );
    });

    it('returns 404 for an unknown id', async () => {
      const res = await request(app)
        .get('/api/v1/document-templates/no-such-template')
        .set(...AUTH);
      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toMatch(/not found/i);
    });

    it('returns 401 without a JWT', async () => {
      const res = await request(app).get('/api/v1/document-templates/stock-option-grant');
      expect(res.status).toBe(401);
    });
  });
});
