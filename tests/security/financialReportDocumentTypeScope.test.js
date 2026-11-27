'use strict';

/**
 * /financial-reports must not resolve or mutate sibling document types (#1613)
 *
 * WHY THIS EXISTS
 *
 * The `financial_reports` table hosts FIVE document types, discriminated by
 * `documentType`: financial_report, income_statement, balance_sheet,
 * cash_flow_statement and FinancialMetrics. Every model filters on it in its
 * own reads and writes (e.g. models/BalanceSheet.js:344
 * `query.documentType = 'balance_sheet'`) — a deliberate, consistently applied
 * design in the model layer.
 *
 * controllers/v1/financialReportController.zerodb.js never applies it. Its
 * by-id handlers resolve purely on `row_id`/`_id`, so a row belonging to a
 * balance sheet or income statement resolves, passes the company check (it IS
 * the caller's company), and is then acted on as if it were a financial report.
 *
 * MEASURED, NOT INFERRED
 *
 * Driving the real controller with a row whose documentType is
 * 'income_statement':
 *
 *     DELETE via /financial-reports  -> 200, deleteRows called   <- destructive
 *     GET    via /financial-reports  -> 200, contents returned
 *
 * DELETE is the serious one: an income statement is destroyed through an
 * endpoint that has nothing to do with income statements, the handler notices
 * nothing, and the caller gets a success. Same-company only, so this is
 * integrity and wrong-object addressing rather than cross-tenant — which is
 * why #1124/#1207's tenancy work did not catch it and is not weakened here.
 *
 * THE QUIETER HALF
 *
 * createFinancialReport never sets `documentType` at all, while
 * models/financialReport.js:148 does. So rows written through the API carry no
 * discriminator, and the model-layer reads that filter on
 * `documentType = 'financial_report'` do not return them. The same drift,
 * pointing the other way — and it is why fixing only the read filter would
 * make every API-created report invisible to its own endpoints.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * Each cross-type refusal is paired with a positive control on the SAME
 * handler: a genuine financial report must still resolve, still update and
 * still delete. A fix that simply 404'd everything, or that filtered on a
 * discriminator the create path never writes, would fail those — which is the
 * specific trap the two halves create together.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const controller = require('../../controllers/v1/financialReportController.zerodb');

const OWN = 'co-1';
const VALID_ID = '507f1f77bcf86cd799439011';

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

const req = (over = {}) => ({
  params: { id: VALID_ID },
  query: {},
  body: {},
  user: { userId: 'u-1', role: 'founder', companyId: OWN },
  ...over,
});

/** A genuine financial report, same company as the caller. */
const report = {
  _id: 'fr1', row_id: 'fr1', companyId: OWN,
  documentType: 'financial_report',
  reportName: 'Q4', reportType: 'quarterly',
  revenue: { sales: 100000 }, expenses: { salaries: 50000 },
  totalRevenue: 100000, totalExpenses: 50000, netIncome: 50000,
};

/** Sibling types sharing the same table — all owned by the caller's company. */
const SIBLINGS = [
  ['income_statement', { revenueTotal: 500000, netIncome: 80000 }],
  ['balance_sheet', { totalAssets: 900000, totalLiabilities: 300000 }],
  ['cash_flow_statement', { netCashFlow: 42000 }],
];

/** Make queryTable answer with one row, in the real envelope shape. */
function seed(row) {
  zerodbService.queryTable = jest.fn().mockResolvedValue({
    data: [{ row_id: row.row_id, row_data: row }],
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 1 });
  zerodbService.deleteRows = jest.fn().mockResolvedValue({ deleted_count: 1 });
  zerodbService.insertRow = jest.fn().mockImplementation(async (_t, d) => ({ ...d }));
});

describe('#1613 DELETE must not destroy a sibling document type', () => {
  it.each(SIBLINGS)('refuses to delete a %s', async (documentType, fields) => {
    seed({ _id: 's1', row_id: 's1', companyId: OWN, documentType, ...fields });
    const res = makeRes();

    await controller.deleteFinancialReport(req(), res);

    expect([400, 404]).toContain(res.status.mock.calls[0][0]);
    // The decisive assertion: nothing was destroyed. A 404 on the response
    // while still having deleted would be the worst outcome.
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });

  it('still deletes a genuine financial report', async () => {
    // Positive control. Without it, a fix that refused everything would pass
    // every assertion above while removing the endpoint.
    seed(report);
    const res = makeRes();

    await controller.deleteFinancialReport(req(), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(zerodbService.deleteRows).toHaveBeenCalled();
  });
});

describe('#1613 PUT must not mutate a sibling document type', () => {
  it.each(SIBLINGS)('refuses to update a %s', async (documentType, fields) => {
    seed({ _id: 's1', row_id: 's1', companyId: OWN, documentType, ...fields });
    const res = makeRes();

    await controller.updateFinancialReport(
      req({ body: { reportName: 'renamed by the wrong endpoint' } }), res
    );

    expect([400, 404]).toContain(res.status.mock.calls[0][0]);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('still updates a genuine financial report', async () => {
    seed(report);
    const res = makeRes();

    await controller.updateFinancialReport(
      req({ body: { reportName: 'Q4 final' } }), res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(zerodbService.updateRows).toHaveBeenCalled();
  });
});

describe('#1613 GET must not disclose a sibling document type', () => {
  it.each(SIBLINGS)('refuses to return a %s', async (documentType, fields) => {
    const row = { _id: 's1', row_id: 's1', companyId: OWN, documentType, ...fields };
    seed(row);
    const res = makeRes();

    await controller.getFinancialReportById(req(), res);

    expect([400, 404]).toContain(res.status.mock.calls[0][0]);
    // And the sibling's figures must not appear in the body.
    const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
    for (const value of Object.values(fields)) {
      expect(body).not.toContain(String(value));
    }
  });

  it('still returns a genuine financial report', async () => {
    seed(report);
    const res = makeRes();

    await controller.getFinancialReportById(req(), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(JSON.stringify(res.json.mock.calls[0][0])).toContain('Q4');
  });
});

describe('#1613 the create path stamps the discriminator', () => {
  /**
   * The quieter half, and the reason the two must be fixed together: rows
   * written through the API carried NO documentType, so filtering the reads
   * without fixing the writes would make every API-created report invisible to
   * its own endpoints.
   */
  it('writes documentType on create', async () => {
    const res = makeRes();

    await controller.createFinancialReport(
      req({
        body: {
          reportName: 'Q1', reportType: 'quarterly',
          reportingPeriod: 'Q1 2026', reportDate: '2026-03-31',
          revenue: { sales: 1000 }, expenses: { salaries: 100 },
        },
      }), res
    );

    const written = zerodbService.insertRow.mock.calls.at(-1)?.[1];
    expect(written).toBeDefined();
    expect(written.documentType).toBe('financial_report');
  });

  it('a report created through the API is then readable by its own endpoint', async () => {
    // The round trip that proves the two halves agree. If create stamped a
    // different value than the reads filter on, this fails.
    const res1 = makeRes();
    await controller.createFinancialReport(
      req({
        body: {
          reportName: 'Round trip', reportType: 'annual',
          reportingPeriod: '2026', reportDate: '2026-12-31',
          revenue: { sales: 10 }, expenses: { salaries: 1 },
        },
      }), res1
    );
    const created = zerodbService.insertRow.mock.calls.at(-1)[1];

    seed({ ...created, _id: 'new1', row_id: 'new1' });
    const res2 = makeRes();
    await controller.getFinancialReportById(req(), res2);

    expect(res2.status).toHaveBeenCalledWith(200);
  });
});

describe('#1613 tenancy is unaffected, and is a different bug', () => {
  it('still refuses another company\'s financial report', async () => {
    // Pinned so a regression in #1124/#1207's tenancy work is not mistaken for
    // this issue, and so the cases above cannot be passing because the company
    // check short-circuits first.
    seed({ ...report, companyId: 'other-co' });
    const res = makeRes();

    await controller.deleteFinancialReport(req(), res);

    expect([403, 404]).toContain(res.status.mock.calls[0][0]);
    expect(zerodbService.deleteRows).not.toHaveBeenCalled();
  });
});
