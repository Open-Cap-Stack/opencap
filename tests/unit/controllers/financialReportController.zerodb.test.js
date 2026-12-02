/**
 * Financial Report Controller (ZeroDB) Tests
 * Tests for type coercion, regex escaping, and ownership checks
 */

const zerodbService = require('../../../services/zerodbService');

// Import the controller by requiring the module
const controller = require('../../../controllers/v1/financialReportController.zerodb');

// Mock zerodbService
jest.mock('../../../services/zerodbService');

describe('Financial Report Controller - calculateTotals', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      user: { userId: 'user-1', companyId: 'company-1' },
      body: {},
      params: {},
      query: {}
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
  });

  it('should coerce string revenue values to numbers (prevent string concat)', async () => {
    req.body = {
      companyId: 'company-1',
      reportingPeriod: 'Q1 2026',
      reportType: 'quarterly',
      revenue: { sales: '1000', services: '2000', other: '500' },
      expenses: { salaries: '500', marketing: '200', operations: '100', other: '50' }
    };

    zerodbService.insertRow.mockResolvedValue({
      rows: [{
        ...req.body,
        totalRevenue: 3500,
        totalExpenses: 850,
        netIncome: 2650
      }]
    });

    await controller.createFinancialReport(req, res);

    expect(res.status).toHaveBeenCalledWith(201);

    // Verify the data passed to insertRow has numeric totals
    const insertedData = zerodbService.insertRow.mock.calls[0][1];
    expect(typeof insertedData.totalRevenue).toBe('number');
    expect(insertedData.totalRevenue).toBe(3500);
    expect(typeof insertedData.totalExpenses).toBe('number');
    expect(insertedData.totalExpenses).toBe(850);
    expect(insertedData.netIncome).toBe(2650);
  });

  // Issue #1603: this asserted the PRE-FIX behaviour that the fix exists to
  // remove — a caller-supplied total with no line items being stored verbatim.
  // That is the #1565/#1574 shape (a guard disarmed by OMITTING a field), and
  // a stored report whose totals reconcile to nothing feeds 409A exports.
  // Inverted rather than deleted, the way #1303 inverted the query-param
  // companyId case in the sibling suite: the point being pinned is still type
  // coercion, so it must stay asserted — just on the DERIVED figures, which is
  // where coercion actually matters now ('1000' + 1 must be 1001, not '10001').
  it('ignores a caller-supplied total with no breakdown, and coerces the derived figures (#1603)', async () => {
    req.body = {
      companyId: 'company-1',
      reportingPeriod: 'Q1 2026',
      reportType: 'quarterly',
      totalRevenue: '5000',
      totalExpenses: '3000',
      revenue: { sales: '1000', other: '500' },
      expenses: { salaries: '200' }
    };

    zerodbService.insertRow.mockResolvedValue({ rows: [req.body] });

    await controller.createFinancialReport(req, res);

    const insertedData = zerodbService.insertRow.mock.calls[0][1];
    // Derived from the breakdown, NOT the '5000'/'3000' the caller sent.
    expect(typeof insertedData.totalRevenue).toBe('number');
    expect(insertedData.totalRevenue).toBe(1500);
    expect(typeof insertedData.totalExpenses).toBe('number');
    expect(insertedData.totalExpenses).toBe(200);
    expect(insertedData.netIncome).toBe(1300);
  });

  // Issue #1603: and with no breakdown at all, the supplied totals are simply
  // discarded rather than stored — a report cannot be born asserting revenue
  // it has no line items for.
  it('stores zero rather than a caller-supplied total when there is no breakdown (#1603)', async () => {
    req.body = {
      companyId: 'company-1',
      reportingPeriod: 'Q1 2026',
      reportType: 'quarterly',
      totalRevenue: '5000',
      totalExpenses: '3000'
    };

    zerodbService.insertRow.mockResolvedValue({ rows: [req.body] });

    await controller.createFinancialReport(req, res);

    const insertedData = zerodbService.insertRow.mock.calls[0][1];
    expect(insertedData.totalRevenue).toBe(0);
    expect(insertedData.totalExpenses).toBe(0);
    expect(insertedData.netIncome).toBe(0);
  });
});

describe('Financial Report Controller - Ownership Checks', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      user: { userId: 'user-1', companyId: 'company-1' },
      body: {},
      params: { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
      query: {}
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
  });

  it('getById should return 403 for report from another company', async () => {
    zerodbService.queryTable.mockResolvedValue([
      { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', companyId: 'company-2', totalRevenue: 1000 }
    ]);

    await controller.getFinancialReportById(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('Access denied') })
    );
  });

  it('getById should return report if same company', async () => {
    const report = { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', companyId: 'company-1', totalRevenue: 1000 };
    zerodbService.queryTable.mockResolvedValue([report]);

    await controller.getFinancialReportById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(report);
  });

  it('updateFinancialReport should return 403 for report from another company', async () => {
    zerodbService.queryTable.mockResolvedValue([
      { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', companyId: 'company-2' }
    ]);

    await controller.updateFinancialReport(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('deleteFinancialReport should return 403 for report from another company', async () => {
    zerodbService.queryTable.mockResolvedValue([
      { _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', companyId: 'company-2' }
    ]);

    await controller.deleteFinancialReport(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('Financial Report Controller - Search Regex Escaping', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      user: { userId: 'user-1', companyId: 'company-1' },
      body: {},
      params: {},
      query: {}
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
  });

  // Issue #2017 site 3. These two cases used to read the `$regex` string out
  // of `filter.$or[0]` — i.e. they asserted the shape of a filter ZeroDB cannot
  // execute (it implements neither `$or` nor `$regex`). The match now runs in
  // JS as a literal case-insensitive substring test, so "escaping" is asserted
  // as what it was for: metacharacters in `q` match themselves.
  it('matches regex special characters in the query literally', async () => {
    req.query = { q: 'Q1 (2026)' };
    zerodbService.queryTable.mockResolvedValue([
      { reportId: 'A', companyId: 'company-1', reportingPeriod: 'Q1 (2026)' },
      { reportId: 'B', companyId: 'company-1', reportingPeriod: 'Q1 2026' }
    ]);

    await controller.searchFinancialReports(req, res);

    expect(res.json.mock.calls[0][0].map((r) => r.reportId)).toEqual(['A']);
    expect(JSON.stringify(zerodbService.queryTable.mock.calls[0][1].filter)).not.toMatch(/\$or|\$regex/);
  });

  it('does not let a pattern-like query match everything', async () => {
    req.query = { q: '.*+?^${}()|[]\\' };
    zerodbService.queryTable.mockResolvedValue([
      { reportId: 'A', companyId: 'company-1', reportingPeriod: 'Q1 2026', notes: 'anything' }
    ]);

    await controller.searchFinancialReports(req, res);

    expect(res.json.mock.calls[0][0]).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Issue #835 — delete 500'd and update silently affected zero rows
// ---------------------------------------------------------------------------

/**
 * Two id/signature defects, both the same family as #829:
 *
 * 1. deleteRows was called as deleteRows(table, { _id: id }) — the filter
 *    passed directly as the second argument instead of { filter: {...} }. That
 *    left options.filter undefined, so the #818 no-constraint guard threw and
 *    the handler returned 500. That is the reported "API 500s" symptom, and
 *    also explains the "UI never sends DELETE" one: the request was sent, it
 *    just failed.
 * 2. Both delete and update filtered on `_id` even when the record had been
 *    located by `row_id` immediately above. Real rows carry row_id, so the
 *    write matched nothing.
 */
describe('Financial Report delete/update id resolution (#835)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      user: { userId: 'user-1', companyId: 'company-1' },
      body: {},
      params: { id: '243d9f5f-6670-43a0-b0eb-3b007ff0b946' },
      query: {}
    };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  });

  const rowFoundBy = (field, id) => {
    // queryTable is called with { _id } first, then { row_id }.
    zerodbService.queryTable.mockImplementation((table, opts) => {
      const f = opts?.filter || {};
      if (f[field] === id) {
        return Promise.resolve({
          data: [{ row_id: id, row_data: { companyId: 'company-1', reportType: 'balance_sheet' } }]
        });
      }
      return Promise.resolve({ data: [] });
    });
  };

  describe('deleteFinancialReport', () => {
    it('deletes by row_id using the object call form, not a bare filter', async () => {
      rowFoundBy('row_id', req.params.id);
      zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });

      await controller.deleteFinancialReport(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      const [table, opts] = zerodbService.deleteRows.mock.calls[0];
      expect(table).toBe('financial_reports');
      // The two bugs, pinned: object form, and keyed on row_id.
      expect(opts).toEqual({ filter: { row_id: req.params.id } });
      expect(opts.filter).not.toHaveProperty('_id');
    });

    it('404s and issues no delete when the record does not exist', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      await controller.deleteFinancialReport(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('403s and issues no delete for a report owned by another company', async () => {
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: req.params.id, row_data: { companyId: 'other-company' } }]
      });

      await controller.deleteFinancialReport(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('400s on a malformed id without querying at all', async () => {
      req.params.id = 'not-a-valid-id';

      await controller.deleteFinancialReport(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });

  describe('updateFinancialReport', () => {
    it('updates by row_id rather than an _id that matches nothing', async () => {
      rowFoundBy('row_id', req.params.id);
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
      req.body = { reportType: 'income_statement' };

      await controller.updateFinancialReport(req, res);

      const [, opts] = zerodbService.updateRows.mock.calls[0];
      expect(opts.filter).toEqual({ row_id: req.params.id });
      expect(opts.filter).not.toHaveProperty('_id');
      expect(opts.update).toBeDefined();
    });

    it('404s and issues no update when the record does not exist', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      await controller.updateFinancialReport(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });
  });
});
