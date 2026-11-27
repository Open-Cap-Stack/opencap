'use strict';

/**
 * Issue #1931 — POST /api/v1/reports/bulk never reported a success count.
 *
 * The controller read `job.completedReports` and `job.status`; `createBulkJob`
 * returns neither. Its real keys (bulkReportsService.js:181-192) are
 * `success, jobId, totalReports, successfulReports, failedReports, reports,
 * errors, createdAt, completedAt, estimatedCompletionTime` — the count lives at
 * `successfulReports` (line 185).
 *
 * Both reads were `undefined`, JSON drops undefined, so a run that generated
 * 3 of 3 reports answered with a total and a failure count but no success count
 * and no status.
 *
 * WHY A SECOND FILE RATHER THAN ONLY FIXING THE EXISTING MOCK
 *
 * The bug was invisible because two suites encoded incompatible contracts and
 * both passed: `bulkReportsController.test.js` mocked a stale shape
 * (`status: 'queued'`, `completedReports: 0`) that the service stopped
 * returning when `createBulkJob` became synchronous, while
 * `bulkReportsService.test.js:82,222,250` asserted the real `successfulReports`.
 * A mock-based controller test can only ever prove the controller reads what
 * the mock invents, so the decisive test here is the last one in this file:
 * it runs the REAL service through the REAL controller with no service mock, so
 * the two sides cannot drift apart again without this failing.
 *
 * Assertions are on exact values rather than truthiness throughout. `undefined`
 * is absent from the serialized body, so `toBeDefined()` is the weakest check
 * that would have caught the original bug, and an exact count also catches a
 * miscount.
 */

const httpMocks = require('node-mocks-http');

const USER = { userId: 'user-1931', email: 't@example.com', role: 'admin', companyId: 'COMP-1931' };

const makeReq = (reports) => httpMocks.createRequest({
  method: 'POST',
  url: '/api/v1/reports/bulk',
  body: { reports },
  user: USER,
});

describe('Issue #1931 — the bulk-reports response reports what the service returned', () => {
  describe('against a mocked service in its real shape', () => {
    let controller;
    let BulkReportsService;

    beforeEach(() => {
      jest.resetModules();
      jest.doMock('../../../services/bulkReportsService');
      BulkReportsService = require('../../../services/bulkReportsService');
      controller = require('../../../controllers/bulkReportsController');
    });

    const serviceResult = (totalReports, successfulReports, failedReports) => ({
      success: failedReports === 0,
      jobId: 'JOB-1931',
      totalReports,
      successfulReports,
      failedReports,
      reports: Array.from({ length: successfulReports }, (_, i) => ({
        reportType: 'financial', format: 'pdf', status: 'completed', index: i,
      })),
      errors: Array.from({ length: failedReports }, () => ({ error: 'boom' })),
      createdAt: new Date('2026-11-27T00:00:00Z'),
      completedAt: new Date('2026-11-27T00:00:05Z'),
      estimatedCompletionTime: 15,
    });

    it('reports the real success count instead of dropping the key', async () => {
      BulkReportsService.createBulkJob.mockResolvedValue(serviceResult(3, 3, 0));

      const res = httpMocks.createResponse();
      await controller.generateBulkReports(
        makeReq([{ reportType: 'financial', format: 'pdf' }]), res
      );

      const data = res._getJSONData();

      // Was absent from the body entirely.
      expect(data.successfulReports).toBe(3);
      expect(data.totalReports).toBe(3);
      expect(data.failedReports).toBe(0);
    });

    it('derives status completed when nothing failed', async () => {
      BulkReportsService.createBulkJob.mockResolvedValue(serviceResult(2, 2, 0));

      const res = httpMocks.createResponse();
      await controller.generateBulkReports(
        makeReq([{ reportType: 'equity', format: 'csv' }]), res
      );

      expect(res._getJSONData().status).toBe('completed');
    });

    it('derives status partial when some succeeded and some failed', async () => {
      BulkReportsService.createBulkJob.mockResolvedValue(serviceResult(3, 2, 1));

      const res = httpMocks.createResponse();
      await controller.generateBulkReports(
        makeReq([{ reportType: 'equity', format: 'csv' }]), res
      );

      const data = res._getJSONData();
      expect(data.status).toBe('partial');
      expect(data.successfulReports).toBe(2);
      expect(data.failedReports).toBe(1);
    });

    it('derives status failed when nothing succeeded', async () => {
      BulkReportsService.createBulkJob.mockResolvedValue(serviceResult(2, 0, 2));

      const res = httpMocks.createResponse();
      await controller.generateBulkReports(
        makeReq([{ reportType: 'equity', format: 'csv' }]), res
      );

      const data = res._getJSONData();
      expect(data.status).toBe('failed');
      // 0 must survive serialization as 0, not be confused with absent.
      expect(data.successfulReports).toBe(0);
    });

    it('never emits the two keys the service does not return', async () => {
      BulkReportsService.createBulkJob.mockResolvedValue(serviceResult(1, 1, 0));

      const res = httpMocks.createResponse();
      await controller.generateBulkReports(
        makeReq([{ reportType: 'financial', format: 'pdf' }]), res
      );

      // Guards against a "fix" that merely renames the service's key to match
      // the controller's invented one.
      expect(res._getJSONData()).not.toHaveProperty('completedReports');
    });
  });

  describe('against the REAL service, with no service mock', () => {
    // The decisive test: the stale-mock drift that hid this bug cannot recur
    // without failing here, because nothing stands between the two sides.
    let controller;

    beforeEach(() => {
      // No service mock — the real createBulkJob runs. Its report generation
      // fails in this environment (no live data layer), which is fine and in
      // fact useful: the response contract must hold for a failed run too, and
      // a failed run is where `successfulReports: 0` has to survive
      // serialization as 0 rather than vanish the way `undefined` did.
      //
      // `resetModules` alone is NOT enough here: the `doMock` registered by the
      // sibling describe above survives it, so the "real service" test silently
      // kept running against the mock — it 500ed because the mock's
      // createBulkJob returns undefined. Caught only because this test asserts
      // the status code; the sibling assertion below passed either way, which
      // is precisely the #1931 shape (a test that looks like it covers the real
      // path while exercising a mock) reappearing inside its own regression
      // suite. `resetModules` + explicit `unmock` is what actually restores it.
      jest.resetModules();
      jest.unmock('../../../services/bulkReportsService');
      controller = require('../../../controllers/bulkReportsController');
    });

    it('emits a numeric successfulReports and a real status', async () => {
      const res = httpMocks.createResponse();

      await controller.generateBulkReports(
        makeReq([{ reportType: 'financial', format: 'pdf', parameters: { year: 2026 } }]),
        res
      );

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();

      // Whatever the generation outcome, these two must be present and of the
      // right type — that is exactly what the field-name mismatch broke.
      expect(typeof data.successfulReports).toBe('number');
      expect(['completed', 'partial', 'failed']).toContain(data.status);
      expect(data.successfulReports + data.failedReports).toBe(data.totalReports);
    });

    it('keeps the key the controller used to read absent from the body', async () => {
      const res = httpMocks.createResponse();

      await controller.generateBulkReports(
        makeReq([{ reportType: 'financial', format: 'pdf' }]), res
      );

      expect(res._getJSONData()).not.toHaveProperty('completedReports');
    });
  });
});
