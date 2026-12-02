/**
 * Unit Tests for Financial Report Controller (ZeroDB Migration)
 *
 * Feature: OCAE-18: Migrate Financial controllers to ZeroDB
 * TDD Red Phase: Tests written before implementation
 */

const financialReportController = require('../../../../controllers/v1/financialReportController.zerodb');
const zerodbService = require('../../../../services/zerodbService');

// Mock ZeroDB service
jest.mock('../../../../services/zerodbService');

describe('Financial Report Controller (ZeroDB)', () => {
  let mockReq;
  let mockRes;
  let mockNext;

  beforeEach(() => {
    jest.clearAllMocks();

    mockReq = {
      params: {},
      query: {},
      body: {},
      // Issue #984: this caller previously had NO companyId while the report
      // fixtures carry companyId 'company-123'. The old inline check was
      //   if (report.companyId && req.user?.companyId && report.companyId !== ...)
      // so a scopeless caller skipped the comparison entirely — the test was
      // passing through the bypass. authMiddleware resolves companyId from the
      // DB user record, so a real caller always has one; give the fixture the
      // owning company so it describes a genuine request. The cross-company
      // and scopeless cases are asserted in
      // tests/security/sharedCompanyScopeDelegation.test.js.
      user: { userId: 'user-123', role: 'employee', companyId: 'company-123' }
    };

    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };

    mockNext = jest.fn();

    // Reset ZeroDB mock
    zerodbService.queryTable = jest.fn();
    zerodbService.insertRow = jest.fn();
    zerodbService.updateRows = jest.fn();
    zerodbService.deleteRows = jest.fn();
    zerodbService.countRows = jest.fn();
  });

  describe('createFinancialReport', () => {
    const validReportData = {
      companyId: 'company-123',
      reportingPeriod: 'Q1 2024',
      reportType: 'quarterly',
      revenue: { sales: 100000, services: 50000, other: 5000 },
      expenses: { salaries: 60000, marketing: 20000, operations: 15000, other: 5000 }
    };

    it('should create a new financial report using ZeroDB', async () => {
      mockReq.body = validReportData;
      const createdReport = {
        ...validReportData,
        id: 'report-123',
        userId: 'user-123',
        totalRevenue: 155000,
        totalExpenses: 100000,
        netIncome: 55000,
        createdAt: new Date().toISOString()
      };

      zerodbService.insertRow.mockResolvedValue({ rows: [createdReport] });

      await financialReportController.createFinancialReport(mockReq, mockRes);

      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          companyId: 'company-123',
          reportingPeriod: 'Q1 2024',
          reportType: 'quarterly',
          userId: 'user-123'
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
    });

    it('should return 400 for missing required fields', async () => {
      mockReq.body = { companyId: 'company-123' }; // Missing reportingPeriod and reportType

      await financialReportController.createFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.any(String) })
      );
    });

    it('should calculate totals before saving', async () => {
      mockReq.body = validReportData;
      zerodbService.insertRow.mockResolvedValue({ rows: [mockReq.body] });

      await financialReportController.createFinancialReport(mockReq, mockRes);

      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          totalRevenue: 155000,
          totalExpenses: 100000,
          netIncome: 55000
        })
      );
    });

    // Issue #1603 defect 2 on the create path: the same disarmable guard let a
    // report be born with totals that reconcile to no line items at all.
    // `POST { reportType: 'annual', totalRevenue: 500000 }` inserted
    // totalRevenue 500000 / netIncome 500000 against an empty breakdown.
    it('ignores client-supplied totals on create and derives them (#1603)', async () => {
      mockReq.body = {
        companyId: 'company-123',
        reportType: 'annual',
        reportingPeriod: 'FY 2024',
        totalRevenue: 500000,
        totalExpenses: 0,
        netIncome: 500000
      };
      zerodbService.insertRow.mockResolvedValue({ rows: [] });

      await financialReportController.createFinancialReport(mockReq, mockRes);

      const inserted = zerodbService.insertRow.mock.calls[0][1];
      expect(inserted.totalRevenue).toBe(0);
      expect(inserted.totalExpenses).toBe(0);
      expect(inserted.netIncome).toBe(0);
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.body = validReportData;
      zerodbService.insertRow.mockRejectedValue(new Error('ZeroDB connection failed'));

      await financialReportController.createFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Failed to create financial report' })
      );
    });

    it('should handle duplicate report error', async () => {
      mockReq.body = validReportData;
      const duplicateError = new Error('Duplicate key');
      duplicateError.code = 11000;

      zerodbService.insertRow.mockRejectedValue(duplicateError);

      await financialReportController.createFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(409);
    });
  });

  describe('getAllFinancialReports', () => {
    const mockReports = [
      { id: 'report-1', companyId: 'company-123', reportingPeriod: 'Q1 2024' },
      { id: 'report-2', companyId: 'company-123', reportingPeriod: 'Q2 2024' }
    ];

    it('should retrieve all financial reports with pagination', async () => {
      mockReq.query = { page: 1, limit: 10 };
      zerodbService.queryTable.mockResolvedValue(mockReports);

      await financialReportController.getAllFinancialReports(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          skip: 0,
          limit: 10,
          sort: { reportDate: -1 }
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(mockReports);
    });

    // Issue #1303: this asserted the PRE-FIX behaviour that #1124/#1207 exists
    // to remove — a query-param companyId reaching the filter. #1271 pinned the
    // company to req.user.companyId, so the old expectation was asserting the
    // vulnerability. Inverted rather than deleted: naming another company must
    // be IGNORED, not honoured, and the caller's own must still be applied.
    it('ignores a query-supplied companyId and pins the caller\'s own', async () => {
      mockReq.query = { companyId: 'company-456' };
      zerodbService.queryTable.mockResolvedValue([]);

      await financialReportController.getAllFinancialReports(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          filter: expect.objectContaining({ companyId: 'company-123' })
        })
      );
      // Non-vacuous: absence of the victim's id is not enough on its own —
      // a fix that dropped the filter entirely would satisfy that and leak
      // every tenant (the #1030 absent-filter shape).
      const filter = zerodbService.queryTable.mock.calls[0][1].filter;
      expect(filter.companyId).not.toBe('company-456');
    });

    it('should filter reports by reportType', async () => {
      mockReq.query = { reportType: 'quarterly' };
      zerodbService.queryTable.mockResolvedValue([]);

      await financialReportController.getAllFinancialReports(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          filter: expect.objectContaining({ reportType: 'quarterly' })
        })
      );
    });

    it('should filter reports by date range', async () => {
      mockReq.query = {
        startDate: '2024-01-01',
        endDate: '2024-06-30'
      };
      zerodbService.queryTable.mockResolvedValue([]);

      await financialReportController.getAllFinancialReports(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          filter: expect.objectContaining({
            reportDate: expect.any(Object)
          })
        })
      );
    });

    it('should handle ZeroDB errors gracefully', async () => {
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB query failed'));

      await financialReportController.getAllFinancialReports(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Failed to retrieve financial reports' })
      );
    });
  });

  describe('getFinancialReportById', () => {
    const mockReport = {
      id: '507f1f77bcf86cd799439011',
      companyId: 'company-123',
      reportingPeriod: 'Q1 2024',
      totalRevenue: 155000,
      totalExpenses: 100000,
      netIncome: 55000
    };

    it('should retrieve a financial report by ID', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      zerodbService.queryTable.mockResolvedValue([mockReport]);

      await financialReportController.getFinancialReportById(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          filter: { _id: '507f1f77bcf86cd799439011' }
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(mockReport);
    });

    it('should return 400 for invalid report ID format', async () => {
      mockReq.params.id = 'invalid-id';

      await financialReportController.getFinancialReportById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Invalid financial report ID format' })
      );
    });

    it('should return 404 when report not found', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011'; // Valid ObjectId format
      zerodbService.queryTable.mockResolvedValue([]);

      await financialReportController.getFinancialReportById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Financial report not found' })
      );
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB query failed'));

      await financialReportController.getFinancialReportById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Failed to retrieve financial report' })
      );
    });
  });

  describe('updateFinancialReport', () => {
    const updateData = {
      revenue: { sales: 120000, services: 60000, other: 8000 },
      expenses: { salaries: 70000, marketing: 25000, operations: 18000, other: 7000 }
    };

    it('should update a financial report successfully', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = updateData;

      // Issue #1303: the fixture used `{ id: ... }`, a row shape ZeroDB never
      // produces — its rows carry `row_id` (and the query envelope wraps them
      // as `{ row_id, row_data }`). #835 fixed the handler to write by
      // whichever key actually resolved the record, so with neither `row_id`
      // nor `_id` present it correctly 404s before reaching updateRows. The
      // handler was right; the fixture described an impossible row.
      zerodbService.queryTable.mockResolvedValue({
        data: [{
          row_id: 'row-abc',
          row_data: { companyId: 'company-123', reportingPeriod: 'Q1 2024' }
        }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      // Writes by row_id, not by the caller-supplied id (#835).
      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'financial_reports',
        {
          filter: { row_id: 'row-abc' },
          update: expect.objectContaining({
            lastModifiedBy: 'user-123'
          })
        }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });

    // Issue #1303: pins the #1207 half of the fix that the stale cases above
    // were masking — ownership passing must not also let the body retenant the
    // row. Without this, a regression that dropped stripTenancyFields would
    // leave the whole updateFinancialReport block green.
    it('does not let the body reassign the company (#1207)', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = { ...updateData, companyId: 'company-456' };

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: { companyId: 'company-123' } }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      const update = zerodbService.updateRows.mock.calls[0][1].update;
      expect(update.companyId).toBeUndefined();
      // Non-vacuous: the legitimate part of the update still went through.
      expect(update.revenue).toBeDefined();
    });

    it('refuses to update another company\'s report', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = updateData;

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-x', row_data: { companyId: 'company-999' } }]
      });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('should return 400 for invalid report ID format', async () => {
      mockReq.params.id = 'invalid-id';
      mockReq.body = updateData;

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 when report not found', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = updateData;
      zerodbService.queryTable.mockResolvedValue([]);

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    it('should recalculate totals on update', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = updateData;

      // Issue #1303: see the note on the success case — `{ id: ... }` is a row
      // shape ZeroDB never produces, and a row with NO companyId is denied
      // outright under #970 rather than matching everyone.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: { companyId: 'company-123' } }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'financial_reports',
        {
          filter: expect.any(Object),
          update: expect.objectContaining({
            totalRevenue: 188000,
            totalExpenses: 120000,
            netIncome: 68000
          })
        }
      );
    });

    // Issue #1603 defect 1: the case above passes BOTH `revenue` and
    // `expenses`, so the partial-update path — by far the common one — was
    // never exercised. calculateTotals was called with the request body alone,
    // so a body with neither breakdown derived both totals from `{}` and wrote
    // three zeroes over real figures. updateRows is a merge, so the breakdowns
    // survived and the row became internally inconsistent: revenue says $155k,
    // totalRevenue says 0. getFinancialReportAnalytics sums totalRevenue, so
    // the whole company then reported zero revenue — the #1080 shape, a
    // plausible zero rather than an error, which is why nothing surfaced.
    //
    // Asserts the WRITTEN PAYLOAD, not the status code: the broken handler
    // returned 200.
    const storedReport = {
      companyId: 'company-123',
      reportingPeriod: 'Q1 2024',
      reportName: 'Q4 draft',
      revenue: { sales: 100000, services: 50000, other: 5000 },
      expenses: { salaries: 60000, marketing: 20000, operations: 15000, other: 15000 },
      totalRevenue: 155000,
      totalExpenses: 110000,
      netIncome: 45000
    };

    it('does not zero the totals on a rename-only update (#1603)', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = { reportName: 'Q4 final' };

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: storedReport }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      const update = zerodbService.updateRows.mock.calls[0][1].update;
      expect(update.reportName).toBe('Q4 final');
      // Recomputed from the STORED breakdown, not from an absent one.
      expect(update.totalRevenue).toBe(155000);
      expect(update.totalExpenses).toBe(110000);
      expect(update.netIncome).toBe(45000);
    });

    // Issue #1603 defect 1, the other partial shape: editing ONE side of the
    // ledger must recompute that side from the new values and leave the other
    // side at its stored figure rather than zeroing it.
    it('recomputes only the edited side of a one-sided update (#1603)', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = { expenses: { salaries: 70000, marketing: 25000, operations: 18000, other: 7000 } };

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: storedReport }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      const update = zerodbService.updateRows.mock.calls[0][1].update;
      expect(update.totalExpenses).toBe(120000);
      expect(update.totalRevenue).toBe(155000);
      expect(update.netIncome).toBe(35000);
    });

    // Issue #1603 defect 2: `data.totalRevenue !== undefined && !data.revenue`
    // is the #1565/#1574 shape — a guard the caller disarms by OMITTING a
    // field. Omit the breakdown and the total was taken verbatim, so a stored
    // report's totals need not reconcile to any line items. These figures feed
    // 409A exports, so the totals must be derived-only.
    it('ignores client-supplied totals and derives them (#1603)', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = { totalRevenue: 99999999, totalExpenses: 0, netIncome: 99999999 };

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: storedReport }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      const update = zerodbService.updateRows.mock.calls[0][1].update;
      expect(update.totalRevenue).toBe(155000);
      expect(update.totalExpenses).toBe(110000);
      expect(update.netIncome).toBe(45000);
    });

    // Issue #1603: the 200 response body is what the UI re-renders from, so a
    // response that still echoed the caller's bogus total would show it as
    // accepted even though the stored row is correct.
    it('returns the derived totals, not the submitted ones (#1603)', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = { totalRevenue: 99999999 };

      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: storedReport }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const body = mockRes.json.mock.calls[0][0];
      expect(body.totalRevenue).toBe(155000);
    });

    // Issue #1603, found while fixing it rather than in the report:
    // `financial_reports` is a SHARED table. models/IncomeStatement,
    // models/BalanceSheet, models/CashFlowStatement and models/FinancialMetrics
    // all live in it, discriminated by `documentType` — and this controller
    // never filters on it, so any of their row_ids resolves here and passes the
    // ownership check.
    //
    // An IncomeStatement stores `netIncome` as incomeBeforeTax -
    // incomeTaxExpense over FLAT `revenueTotal`/`cogsTotal` fields, with no
    // `revenue` object. So an unconditional derive would compute 0 - 0 and
    // overwrite a real netIncome with a plausible zero — defect 1 again, across
    // document types, and the naive "merge then always derive" fix would have
    // introduced it. The totals are only recomputed for rows that actually
    // carry the revenue/expenses shape.
    it('does not write report totals onto a foreign document type in the shared table (#1603)', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = { reportingPeriod: 'FY2025 restated' };

      zerodbService.queryTable.mockResolvedValue({
        data: [{
          row_id: 'row-is',
          row_data: {
            companyId: 'company-123',
            documentType: 'income_statement',
            revenueTotal: 4000000,
            cogsTotal: 1500000,
            incomeBeforeTax: 900000,
            incomeTaxExpense: 200000,
            netIncome: 700000
          }
        }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      // Issue #1613 supersedes this and makes it STRICTER. #1603's fix made
      // the totals write safe on a foreign document type; #1613 refuses the
      // write entirely, because the deeper bug is that a sibling type in this
      // shared table should never be addressable through the financial-report
      // endpoints at all (DELETE on one actually destroyed it).
      //
      // So the original assertions — write proceeds, derived totals absent —
      // are replaced by the stronger guarantee they were approximating. The
      // #1603 property still holds a fortiori: no write means no clobbered
      // netIncome.
      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      mockReq.body = updateData;
      // Issue #1303: see the note on the success case — `{ id: ... }` is a row
      // shape ZeroDB never produces, and a row with NO companyId is denied
      // outright under #970 rather than matching everyone.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: { companyId: 'company-123' } }]
      });
      zerodbService.updateRows.mockRejectedValue(new Error('ZeroDB update failed'));

      await financialReportController.updateFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('deleteFinancialReport', () => {
    it('should delete a financial report successfully', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';

      // Issue #1303: see the note on the success case — `{ id: ... }` is a row
      // shape ZeroDB never produces, and a row with NO companyId is denied
      // outright under #970 rather than matching everyone.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: { companyId: 'company-123' } }]
      });
      zerodbService.deleteRows.mockResolvedValue({ deletedCount: 1 });

      await financialReportController.deleteFinancialReport(mockReq, mockRes);

      // Issue #1303: this also asserted the signature #835 FIXED. deleteRows
      // takes (table, { filter }) — passing the filter directly made it the
      // options object, so no filter was sent at all. And it deleted by `_id`
      // even when the row had been located by `row_id`, matching nothing. Both
      // halves of #835 were still being asserted in their broken form here.
      expect(zerodbService.deleteRows).toHaveBeenCalledWith(
        'financial_reports',
        { filter: { row_id: 'row-abc' } }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Financial report deleted successfully'
        })
      );
    });

    // Issue #1303: the delete block had NO ownership coverage at all — its
    // fixtures carried no companyId, so the stale cases were passing through
    // the #970 deny rather than exercising the check. Without this, a
    // regression that dropped the scope check would leave the block green.
    it('refuses to delete another company\'s report', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-x', row_data: { companyId: 'company-999' } }]
      });

      await financialReportController.deleteFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('refuses to delete an untenanted report (#970)', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-orphan', row_data: { reportingPeriod: 'Q1 2024' } }]
      });

      await financialReportController.deleteFinancialReport(mockReq, mockRes);

      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('should return 400 for invalid report ID format', async () => {
      mockReq.params.id = 'invalid-id';

      await financialReportController.deleteFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 when report not found', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      zerodbService.queryTable.mockResolvedValue([]);

      await financialReportController.deleteFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.params.id = '507f1f77bcf86cd799439011';
      // Issue #1303: see the note on the success case — `{ id: ... }` is a row
      // shape ZeroDB never produces, and a row with NO companyId is denied
      // outright under #970 rather than matching everyone.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-abc', row_data: { companyId: 'company-123' } }]
      });
      zerodbService.deleteRows.mockRejectedValue(new Error('ZeroDB delete failed'));

      await financialReportController.deleteFinancialReport(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('searchFinancialReports', () => {
    it('should search financial reports by keyword', async () => {
      mockReq.query = { q: 'Q2 2024' };
      // Issue #1124: this fixture carried NO companyId — a row belonging to
      // nobody, which is exactly what the unscoped search returned
      // indiscriminately. Now that search post-filters on exact company
      // equality (#970: indeterminable tenancy denies), an untenanted fixture
      // is correctly withheld, and leaving it would make this test assert the
      // outage rather than the behaviour. Tenanted to the caller's own
      // company ('company-123', see mockReq) so it exercises the legitimate
      // path it was written for.
      const searchResults = [
        { id: 'report-1', reportingPeriod: 'Q2 2024', companyId: 'company-123' }
      ];

      zerodbService.queryTable.mockResolvedValue(searchResults);

      await financialReportController.searchFinancialReports(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'financial_reports',
        expect.objectContaining({
          filter: expect.objectContaining({
            // Issue #1124: the company term is asserted here too, not only in
            // tests/security/financialReportZerodbScope.test.js. This test
            // already pinned the filter's shape, so leaving it company-blind
            // would let a revert pass the file that looks most relevant.
            companyId: 'company-123'
          })
        })
      );
      // Issue #2017 site 3: this used to require a `$or` of `$regex` terms on
      // the wire — a filter ZeroDB implements neither half of. The keyword is
      // matched in JS now, so the wire filter is the tenant term alone.
      expect(zerodbService.queryTable.mock.calls[0][1].filter).toEqual({ companyId: 'company-123' });
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(searchResults);
    });

    describe('keyword matching in JS (#2017 site 3)', () => {
      const rows = [
        { id: 'r1', companyId: 'company-123', reportingPeriod: 'Q2 2024', reportType: 'quarterly', notes: '' },
        { id: 'r2', companyId: 'company-123', reportingPeriod: 'FY 2024', reportType: 'annual', notes: 'Strong q2 2024 close' },
        { id: 'r3', companyId: 'company-123', reportingPeriod: 'Q3 2024', reportType: 'quarterly', notes: 'EMEA' },
        { id: 'r4', companyId: 'company-999', reportingPeriod: 'Q2 2024', reportType: 'quarterly', notes: 'other tenant' }
      ];

      const search = async (q) => {
        mockReq.query = { q };
        zerodbService.queryTable.mockResolvedValue(rows);
        await financialReportController.searchFinancialReports(mockReq, mockRes);
        return mockRes.json.mock.calls[0][0].map((r) => r.id);
      };

      it('finds a keyword in any of reportingPeriod / reportType / notes, case-insensitively', async () => {
        expect(await search('q2 2024')).toEqual(['r1', 'r2']);
      });

      it('matches on reportType', async () => {
        expect(await search('ANNUAL')).toEqual(['r2']);
      });

      it('excludes rows that match on no searched field', async () => {
        expect(await search('emea')).toEqual(['r3']);
        mockRes.json.mockClear();
        expect(await search('nothing-matches')).toEqual([]);
      });

      it('never returns another company row, even one that matches the keyword', async () => {
        const ids = await search('q2 2024');
        expect(ids).not.toContain('r4');
        expect(JSON.stringify(mockRes.json.mock.calls)).not.toContain('other tenant');
      });

      it('scans up to the documented row cap rather than the 100-row default', async () => {
        const { KEYWORD_SEARCH_SCAN_LIMIT } = require('../../../../utils/keywordSearch');
        await search('q2');
        expect(zerodbService.queryTable.mock.calls[0][1].limit).toBe(KEYWORD_SEARCH_SCAN_LIMIT);
      });

      it('signals a capped scan with a response header', async () => {
        const { KEYWORD_SEARCH_SCAN_LIMIT } = require('../../../../utils/keywordSearch');
        mockRes.set = jest.fn().mockReturnThis();
        mockReq.query = { q: 'q' };
        zerodbService.queryTable.mockResolvedValue(
          Array.from({ length: KEYWORD_SEARCH_SCAN_LIMIT }, (_, i) => ({ id: `x${i}`, companyId: 'company-123', reportingPeriod: 'Q1' }))
        );
        await financialReportController.searchFinancialReports(mockReq, mockRes);
        expect(mockRes.set).toHaveBeenCalledWith('X-Search-Scan-Truncated', 'true');
      });
    });

    it('should return 400 for missing search query', async () => {
      mockReq.query = {};

      await financialReportController.searchFinancialReports(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Search query is required' })
      );
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.query = { q: 'test' };
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB search failed'));

      await financialReportController.searchFinancialReports(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('getFinancialReportAnalytics', () => {
    // Issue #1124: same correction as the search fixture above — these rows
    // carried no companyId, so the newly-scoped analytics correctly withholds
    // them (#970). Tenanted to the caller's own company so the aggregate is
    // computed over rows they may actually see.
    const mockReports = [
      { companyId: 'company-123', totalRevenue: 100000, totalExpenses: 60000, netIncome: 40000 },
      { companyId: 'company-123', totalRevenue: 120000, totalExpenses: 70000, netIncome: 50000 },
      { companyId: 'company-123', totalRevenue: 150000, totalExpenses: 80000, netIncome: 70000 }
    ];

    it('should calculate analytics for financial reports', async () => {
      mockReq.query = { companyId: 'company-123', year: '2024' };
      zerodbService.queryTable.mockResolvedValue(mockReports);

      await financialReportController.getFinancialReportAnalytics(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        totalReports: 3,
        averageRevenue: expect.any(Number),
        averageExpenses: expect.any(Number),
        totalRevenue: expect.any(Number),
        totalExpenses: expect.any(Number),
        totalNetIncome: expect.any(Number)
      }));
    });

    it('should return empty analytics when no reports found', async () => {
      mockReq.query = { companyId: 'company-456' };
      zerodbService.queryTable.mockResolvedValue([]);

      await financialReportController.getFinancialReportAnalytics(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        totalReports: 0,
        averageRevenue: 0,
        totalRevenue: 0
      }));
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.query = { companyId: 'company-123' };
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB aggregation failed'));

      await financialReportController.getFinancialReportAnalytics(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('bulkCreateFinancialReports', () => {
    const bulkReports = [
      {
        companyId: 'company-123',
        reportingPeriod: 'Q1 2024',
        reportType: 'quarterly',
        revenue: { sales: 100000 },
        expenses: { salaries: 50000 }
      },
      {
        companyId: 'company-123',
        reportingPeriod: 'Q2 2024',
        reportType: 'quarterly',
        revenue: { sales: 120000 },
        expenses: { salaries: 60000 }
      }
    ];

    it('should create multiple financial reports', async () => {
      mockReq.body = bulkReports;
      zerodbService.insertRow.mockResolvedValue({ rows: bulkReports });

      await financialReportController.bulkCreateFinancialReports(mockReq, mockRes);

      expect(zerodbService.insertRow).toHaveBeenCalled();
      expect(mockRes.status).toHaveBeenCalledWith(201);
    });

    // Issue #1603: the third calculateTotals call site, which the report did
    // not mention. Same disarmable guard, same consequence, and bulk import is
    // the likeliest place for a spreadsheet to carry pre-totalled columns with
    // no line-item breakdown.
    it('ignores client-supplied totals in bulk create (#1603)', async () => {
      mockReq.body = [
        { companyId: 'company-123', reportType: 'quarterly', totalRevenue: 777777, netIncome: 777777 }
      ];
      zerodbService.insertRow.mockResolvedValue({ rows: [] });

      await financialReportController.bulkCreateFinancialReports(mockReq, mockRes);

      const inserted = zerodbService.insertRow.mock.calls[0][1];
      expect(inserted[0].totalRevenue).toBe(0);
      expect(inserted[0].netIncome).toBe(0);
    });

    it('should return 400 for non-array input', async () => {
      mockReq.body = { notAnArray: true };

      await financialReportController.bulkCreateFinancialReports(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Bulk operation requires an array of financial reports'
        })
      );
    });

    it('should handle partial failures', async () => {
      mockReq.body = bulkReports;
      const duplicateError = new Error('Duplicate key');
      duplicateError.code = 11000;

      zerodbService.insertRow.mockRejectedValue(duplicateError);

      await financialReportController.bulkCreateFinancialReports(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(409);
    });

    it('should add userId to each report', async () => {
      mockReq.body = bulkReports;
      zerodbService.insertRow.mockResolvedValue({ rows: [] });

      await financialReportController.bulkCreateFinancialReports(mockReq, mockRes);

      const insertedReports = zerodbService.insertRow.mock.calls[0][1];
      if (Array.isArray(insertedReports)) {
        insertedReports.forEach(report => {
          expect(report.userId).toBe('user-123');
        });
      }
    });
  });
});
