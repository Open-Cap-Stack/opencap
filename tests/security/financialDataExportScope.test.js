'use strict';

/**
 * Issue #1069 — financialDataRoutes gated import/export with a stub that
 * always returned true.
 *
 * Both call sites read as real authorization:
 *
 *     if (companyId && !await validateCompanyAccess(req.user.id, companyId)) {
 *       return res.status(403).json({ error: 'Access denied to specified company' });
 *     }
 *
 * …while the function itself was:
 *
 *     async function validateCompanyAccess(userId, companyId) {
 *       // This would implement proper authorization logic
 *       // For now, return true as placeholder
 *       return true;
 *     }
 *
 * That is the #1002/#1099 shape and it is worse than a missing check: a
 * reviewer grepping for an ownership guard finds one, at the right place, with
 * the right 403, and moves on. The original signature also could not have done
 * the job — a bare userId cannot answer "is this the caller's company" without
 * another lookup — so it now takes req.user.
 *
 * TWO PROBLEMS BEYOND THE STUB, both found by reading the handlers rather than
 * just the function:
 *
 *   1. The `if (companyId && ...)` guard SKIPS ENTIRELY when companyId is
 *      omitted. On /export, `companyId` was then placed into the query
 *      unconditionally as `undefined` — the #1033 shape, where an undefined
 *      filter value serialises away and matches EVERY TENANT. So the single
 *      cheapest request against this endpoint, omitting the one parameter the
 *      guard keyed on, was a platform-wide dump of every company's financial
 *      data. The guard was bypassed precisely in the case that leaked the most.
 *
 *   2. On /import the same omission filed the imported records under
 *      `companyId: undefined`, so an import could be attributed to no company
 *      at all — unreadable afterwards under the #970 rule.
 *
 * The export assertions therefore check the QUERY HANDED TO THE SERVICE, not
 * only the status code: a 200 whose filter carries `companyId: undefined` is
 * the whole bug, and a status-only test would pass straight through it.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/financialDataService', () => ({
  importFinancialData: jest.fn(),
  exportFinancialData: jest.fn(),
  parseCsvFile: jest.fn(),
  parseJsonFile: jest.fn(),
  validateImportData: jest.fn(),
}));
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, _res, next) => next(),
}));
jest.mock('../../middleware/rbacMiddleware', () => ({
  hasRole: () => (_req, _res, next) => next(),
  hasPermission: () => (_req, _res, next) => next(),
}));
jest.mock('../../middleware/securityAuditLogger', () => ({
  securityLogger: { log: jest.fn(), logSecurityEvent: jest.fn() },
}));

const express = require('express');
const request = require('supertest');
const financialDataService = require('../../services/financialDataService');

const OWN_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

/**
 * Mount the real router behind a middleware that injects req.user, so the
 * handler bodies under test run exactly as they do in production. Auth and RBAC
 * are stubbed open deliberately: this suite is about COMPANY scoping, and
 * leaving the role gate real would mean a refusal never reached the handler and
 * the suite would pass without testing anything (the vacuity trap the
 * companyScopingRouteGuard suite documents).
 */
const appFor = (user) => {
  jest.resetModules();
  jest.doMock('../../middleware/authMiddleware', () => ({
    authenticateToken: (req, _res, next) => { req.user = user; next(); },
  }));
  jest.doMock('../../middleware/rbacMiddleware', () => ({
    hasRole: () => (_req, _res, next) => next(),
    hasPermission: () => (_req, _res, next) => next(),
  }));
  jest.doMock('../../middleware/securityAuditLogger', () => ({
    securityLogger: { log: jest.fn(), logSecurityEvent: jest.fn() },
  }));
  jest.doMock('../../services/financialDataService', () => financialDataService);

  const router = require('../../routes/v1/financialDataRoutes');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/financial-data', router);
  return app;
};

const ACCOUNTANT = { id: 'u-acc', userId: 'u-acc', role: 'accountant', companyId: OWN_CO };
const FOUNDER = { id: 'u-f', userId: 'u-f', role: 'founder', companyId: OWN_CO };
const MANAGER = { id: 'u-m', userId: 'u-m', role: 'manager', companyId: OWN_CO };
const ADMIN = { id: 'u-a', userId: 'u-a', role: 'admin', companyId: OWN_CO };
const SUPER_ADMIN = { id: 'u-sa', userId: 'u-sa', role: 'super_admin', companyId: OWN_CO };
const SCOPELESS = { id: 'u-n', userId: 'u-n', role: 'admin', companyId: null };

beforeEach(() => {
  jest.clearAllMocks();
  financialDataService.exportFinancialData.mockResolvedValue({ data: [], format: 'json' });
  financialDataService.importFinancialData.mockResolvedValue({ imported: 0, errors: [] });
});

describe('Issue #1069 — financial data export/import company scope', () => {
  describe('GET /export — the undefined-filter platform-wide dump', () => {
    // NOTE ON 403-vs-IGNORE, because it is a real design choice and the first
    // draft of this suite asserted the wrong one.
    //
    // resolveTargetCompanyId IGNORES a non-platform caller's companyId override
    // and substitutes their own, rather than rejecting the request. So a
    // foreign companyId yields 200 with the CALLER'S OWN data, not a 403. That
    // is the established #950 behaviour across this codebase and is the safer
    // of the two: the decisive property is "foreign data is never returned",
    // and ignoring guarantees it without depending on every call site
    // remembering to check a rejection. A 403 would additionally confirm that
    // the named company exists, which ignoring does not.
    //
    // These tests therefore assert the property that matters — the service is
    // never asked for another tenant's rows — rather than a status code.
    it('ignores an explicit foreign companyId and serves only the caller\'s own', async () => {
      const res = await request(appFor(ACCOUNTANT))
        .get('/api/v1/financial-data/export')
        .query({ exportType: 'transactions', format: 'json', companyId: VICTIM_CO });

      expect(res.status).toBe(200);
      const query = financialDataService.exportFinancialData.mock.calls[0][0];
      expect(query.companyId).toBe(OWN_CO);
      expect(query.companyId).not.toBe(VICTIM_CO);
    });

    it.each([
      ['accountant', ACCOUNTANT],
      ['founder', FOUNDER],
      ['manager', MANAGER],
      ['admin', ADMIN],
    ])('never asks the service for another company\'s rows as %s', async (_l, user) => {
      // admin included: post-#1007/#1008 it is company-scoped, so it must be
      // pinned to its own company like the rest.
      await request(appFor(user))
        .get('/api/v1/financial-data/export')
        .query({ exportType: 'transactions', format: 'json', companyId: VICTIM_CO });

      const calls = JSON.stringify(financialDataService.exportFinancialData.mock.calls);
      expect(calls).not.toContain(VICTIM_CO);
      expect(calls).toContain(OWN_CO);
    });

    it('NEVER passes an undefined companyId into the export query', async () => {
      // THE decisive assertion. Omitting companyId used to skip the guard AND
      // put `companyId: undefined` into the filter, which matches every tenant
      // (#1033) — a platform-wide financial dump from the cheapest possible
      // request. A status-only test would pass straight through this.
      await request(appFor(ACCOUNTANT))
        .get('/api/v1/financial-data/export')
        .query({ exportType: 'transactions', format: 'json' });

      expect(financialDataService.exportFinancialData).toHaveBeenCalled();
      const query = financialDataService.exportFinancialData.mock.calls[0][0];
      expect(query.companyId).toBe(OWN_CO);
      expect(query.companyId).not.toBeUndefined();
    });

    it('scopes an omitted companyId to the caller rather than to everything', async () => {
      await request(appFor(FOUNDER))
        .get('/api/v1/financial-data/export')
        .query({ exportType: 'balances', format: 'csv' });

      const query = financialDataService.exportFinancialData.mock.calls[0][0];
      expect(query.companyId).toBe(OWN_CO);
    });

    it('refuses a scopeless non-platform caller instead of exporting everything', async () => {
      const res = await request(appFor({ id: 'x', userId: 'x', role: 'accountant', companyId: null }))
        .get('/api/v1/financial-data/export')
        .query({ exportType: 'transactions', format: 'json' });

      expect(res.status).toBe(403);
      expect(financialDataService.exportFinancialData).not.toHaveBeenCalled();
    });

    it('allows the caller to export its OWN company explicitly', async () => {
      const res = await request(appFor(ACCOUNTANT))
        .get('/api/v1/financial-data/export')
        .query({ exportType: 'transactions', format: 'json', companyId: OWN_CO });

      expect(res.status).toBe(200);
      const query = financialDataService.exportFinancialData.mock.calls[0][0];
      expect(query.companyId).toBe(OWN_CO);
    });

    it('lets a platform operator export across companies', async () => {
      // The legitimate operator use for a data-export endpoint.
      const res = await request(appFor(SUPER_ADMIN))
        .get('/api/v1/financial-data/export')
        .query({ exportType: 'transactions', format: 'json', companyId: VICTIM_CO });

      expect(res.status).toBe(200);
      const query = financialDataService.exportFinancialData.mock.calls[0][0];
      expect(query.companyId).toBe(VICTIM_CO);
    });

    it('still requires exportType and format', async () => {
      const res = await request(appFor(ACCOUNTANT))
        .get('/api/v1/financial-data/export')
        .query({ companyId: OWN_CO });

      expect(res.status).toBe(400);
      expect(financialDataService.exportFinancialData).not.toHaveBeenCalled();
    });
  });

  describe('POST /import — attribution could be forged or omitted', () => {
    const upload = (app, fields = {}) => {
      const req = request(app)
        .post('/api/v1/financial-data/import')
        .attach('file', Buffer.from('date,amount\n2024-01-01,100\n'), 'data.csv');
      for (const [k, v] of Object.entries(fields)) req.field(k, v);
      return req;
    };

    it('never attributes an import to another company', async () => {
      // Same ignore-not-reject semantics as /export above: the import is
      // re-attributed to the caller rather than refused, so the decisive
      // assertion is that the victim's id never reaches the service.
      await upload(appFor(ACCOUNTANT), {
        companyId: VICTIM_CO,
        importType: 'transactions',
        format: 'csv',
      });

      const calls = JSON.stringify(financialDataService.importFinancialData.mock.calls);
      expect(calls).not.toContain(VICTIM_CO);
      if (financialDataService.importFinancialData.mock.calls.length) {
        expect(financialDataService.importFinancialData.mock.calls[0][2].companyId).toBe(OWN_CO);
      }
    });

    it('never files an import under an undefined companyId', async () => {
      // The omitted-companyId case skipped the guard, so records landed with
      // companyId undefined — unreadable afterwards under #970.
      const res = await upload(appFor(ACCOUNTANT), { importType: 'transactions', format: 'csv' });

      expect(res.status).not.toBe(403);
      if (financialDataService.importFinancialData.mock.calls.length) {
        const opts = financialDataService.importFinancialData.mock.calls[0][2];
        expect(opts.companyId).toBe(OWN_CO);
        expect(opts.companyId).not.toBeUndefined();
      }
    });

    it('refuses a scopeless caller rather than filing a tenant-less import', async () => {
      const res = await upload(appFor(SCOPELESS), { importType: 'transactions', format: 'csv' });

      expect(res.status).toBe(403);
      expect(financialDataService.importFinancialData).not.toHaveBeenCalled();
    });

    it('allows an import into the caller\'s own company', async () => {
      const res = await upload(appFor(ACCOUNTANT), {
        companyId: OWN_CO,
        importType: 'transactions',
        format: 'csv',
      });

      expect(res.status).not.toBe(403);
      const opts = financialDataService.importFinancialData.mock.calls[0][2];
      expect(opts.companyId).toBe(OWN_CO);
    });
  });

  describe('the guard itself is no longer a placeholder', () => {
    it('is not a function that returns true unconditionally', () => {
      // Anti-regression on the exact defect: the source must no longer contain
      // the placeholder, and must consult the caller.
      const src = require('fs').readFileSync(
        require('path').join(__dirname, '../../routes/v1/financialDataRoutes.js'),
        'utf8'
      );
      const fn = src.slice(src.indexOf('function validateCompanyAccess'));
      const body = fn.slice(0, fn.indexOf('\n}'));

      expect(body).not.toMatch(/return true;\s*\n\}/);
      expect(body).toMatch(/user\?\.companyId|user\.companyId/);
      expect(body).toMatch(/isPlatformRole/);
    });
  });
});
