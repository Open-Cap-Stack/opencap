/**
 * Integration Tests: Financial Report Lifecycle
 * Issue #42: Implement Integration Test Suite
 *
 * Covers create, list, read, update and delete through the HTTP routes.
 */

const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createApp } = require('../setup/app');
const { useStatefulZeroDB } = require('../utils/statefulZeroDB');

const BASE = '/api/v1/financial-reports';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

const quarterly = {
  reportType: 'quarterly',
  reportingPeriod: 'Q1 2024',
  revenue: { sales: 75000, services: 25000 },
  expenses: { salaries: 50000, marketing: 20000 },
};

describe('Financial Reports Lifecycle Integration Tests', () => {
  let app;
  let authToken;
  let otherCompanyToken;
  let employeeToken;

  const tokenFor = (claims) => jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '1h' });
  const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
  const create = (body = quarterly, token = authToken) => as(token, request(app).post(BASE)).send(body);

  beforeAll(() => {
    process.env.NODE_ENV = 'test';
    app = createApp();
    authToken = tokenFor({ userId: 'fr-accountant', role: 'accountant', companyId: 'company-123' });
    otherCompanyToken = tokenFor({ userId: 'fr-other', role: 'accountant', companyId: 'company-999' });
    employeeToken = tokenFor({ userId: 'fr-employee', role: 'employee', companyId: 'company-123' });
  });

  beforeEach(() => {
    useStatefulZeroDB();
  });

  describe('POST /financial-reports', () => {
    it('creates a report, computes the totals and returns its row_id', async () => {
      const res = await create().expect(201);

      expect(res.body.row_id).toEqual(expect.any(String));
      expect(res.body).toMatchObject({
        companyId: 'company-123',
        reportType: 'quarterly',
        documentType: 'financial_report',
        totalRevenue: 100000,
        totalExpenses: 70000,
        netIncome: 30000,
      });
    });

    it('replaces client-supplied totals with computed ones', async () => {
      const res = await create({ ...quarterly, totalRevenue: 999999, netIncome: 999999 }).expect(201);

      expect(res.body.totalRevenue).toBe(100000);
      expect(res.body.netIncome).toBe(30000);
    });

    it('pins the report to the caller\'s company', async () => {
      const res = await create({ ...quarterly, companyId: 'company-999' }).expect(201);

      expect(res.body.companyId).toBe('company-123');
    });

    it('rejects a report with no reportType', async () => {
      const res = await create({ revenue: { sales: 1 } }).expect(400);

      expect(res.body.error).toContain('reportType');
    });

    it('rejects a caller without a finance role', async () => {
      await create(quarterly, employeeToken).expect(403);
    });

    it('rejects a request without authentication', async () => {
      await request(app).post(BASE).send(quarterly).expect(401);
    });
  });

  describe('GET /financial-reports', () => {
    it('lists only the caller\'s company reports', async () => {
      await create().expect(201);
      await create(quarterly, otherCompanyToken).expect(201);

      const res = await as(authToken, request(app).get(BASE)).expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0].companyId).toBe('company-123');
    });

    it('paginates', async () => {
      await create().expect(201);
      await create().expect(201);

      const res = await as(authToken, request(app).get(`${BASE}?page=1&limit=1`)).expect(200);

      expect(res.body).toHaveLength(1);
    });

    it('rejects a request without authentication', async () => {
      await request(app).get(BASE).expect(401);
    });
  });

  describe('single report', () => {
    let id;

    beforeEach(async () => {
      id = (await create().expect(201)).body.row_id;
    });

    it('is retrieved by row_id', async () => {
      const res = await as(authToken, request(app).get(`${BASE}/${id}`)).expect(200);

      expect(res.body.totalRevenue).toBe(100000);
    });

    it('is refused to another company', async () => {
      await as(otherCompanyToken, request(app).get(`${BASE}/${id}`)).expect(403);
      await as(otherCompanyToken, request(app).delete(`${BASE}/${id}`)).expect(403);
    });

    it('recomputes totals on update and keeps untouched line items', async () => {
      const res = await as(authToken, request(app).put(`${BASE}/${id}`))
        .send({ revenue: { sales: 95000 } })
        .expect(200);

      expect(res.body.totalRevenue).toBe(120000);
      expect(res.body.netIncome).toBe(50000);
    });

    it('is deleted', async () => {
      const res = await as(authToken, request(app).delete(`${BASE}/${id}`)).expect(200);

      expect(res.body.message).toContain('deleted');
      await as(authToken, request(app).get(`${BASE}/${id}`)).expect(404);
    });
  });

  describe('unknown and malformed ids', () => {
    it('returns 404 for an unknown id', async () => {
      await as(authToken, request(app).get(`${BASE}/${UNKNOWN_ID}`)).expect(404);
      await as(authToken, request(app).put(`${BASE}/${UNKNOWN_ID}`)).send({}).expect(404);
      await as(authToken, request(app).delete(`${BASE}/${UNKNOWN_ID}`)).expect(404);
    });

    it('returns 400 for a malformed id', async () => {
      await as(authToken, request(app).get(`${BASE}/NOT-AN-ID`)).expect(400);
    });
  });
});
