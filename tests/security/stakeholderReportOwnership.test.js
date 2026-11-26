/**
 * Regression tests for issue #930.
 *
 * controllers/stakeholderReportController.js had no ownership check anywhere.
 * Every route is gated hasRole([...]) which only proves the caller holds a
 * privileged role at SOME company, and then:
 *
 *   - five generators took `companyId` from req.body and checked only that it
 *     was PRESENT, so naming another tenant generated their stakeholder's
 *     holdings, transaction history, valuations or tax documents;
 *   - every by-ID handler resolved a report purely by reportId and acted on it;
 *   - getStakeholderReports listed a stakeholder's report history with no
 *     company term at all.
 *
 * The sharpest case is emailReport: it resolves any report by id and sends it
 * to a CALLER-SUPPLIED address. That is exfiltration of another tenant's
 * financial data to an attacker-chosen recipient, not a read that stays inside
 * the response. downloadReport is next, handing out the file itself.
 *
 * Why this suite exists rather than relying on the existing one: reverting the
 * controller makes only 2 of its 28 cases fail, because they almost all supply
 * a companyId that happens to match the caller. A test that always supplies
 * the right company cannot see cross-tenant access — the same blind spot that
 * let the bug survive.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/stakeholderReportService', () => ({
  getStakeholderReports: jest.fn(),
  generateHoldingsReport: jest.fn(),
  generateTransactionsReport: jest.fn(),
  generateValuationsReport: jest.fn(),
  generateTaxReport: jest.fn(),
  emailReport: jest.fn(),
  getReportById: jest.fn(),
  downloadReport: jest.fn(),
  scheduleAutomatedDelivery: jest.fn()
}));

const controller = require('../../controllers/stakeholderReportController');
const service = require('../../services/stakeholderReportService');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

// Content that must never reach the caller.
const MARKER = 'victim-holdings-4812-shares-preferred';

// Non-admin roles only: assertCompanyOwnership currently exempts `admin` and
// whether that is correct is an open product decision (#1008), so this suite
// deliberately does not bake in either answer.
const ROLES = ['founder', 'manager'];

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  user: companyId
    ? { _id: 'u', userId: 'u', role, companyId }
    : { _id: 'u', userId: 'u', role }
});

const sent = (res) => JSON.stringify(res.json.mock.calls);

describe('stakeholderReport generators ignore a client-supplied company (#930)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.generateHoldingsReport.mockResolvedValue({ reportId: 'SR-1' });
    service.generateTransactionsReport.mockResolvedValue({ reportId: 'SR-2' });
    service.generateValuationsReport.mockResolvedValue({ reportId: 'SR-3' });
    service.generateTaxReport.mockResolvedValue({ reportId: 'SR-4' });
  });

  const generators = [
    ['generateHoldingsReport', 'generateHoldingsReport'],
    ['generateTransactionsReport', 'generateTransactionsReport'],
    ['generateValuationsReport', 'generateValuationsReport'],
    ['generateTaxReport', 'generateTaxReport']
  ];

  describe.each(generators)('%s', (handler, svcFn) => {
    it.each(ROLES)('a %s naming another company generates nothing for it', async (role) => {
      await controller[handler](
        req(role, { params: { id: 'STK-1' }, body: { companyId: VICTIM, taxYear: 2026 } }),
        makeRes()
      );

      // The service must never be asked for the victim's company.
      const calls = JSON.stringify(service[svcFn].mock.calls);
      expect(calls).not.toContain(VICTIM);
      if (service[svcFn].mock.calls.length > 0) {
        expect(calls).toContain(OWN);
      }
    });

    it('a scopeless caller is refused rather than passed a falsy company', async () => {
      // A falsy company reaching a report service is the #1030 unscoped class.
      const res = makeRes();
      await controller[handler](
        req('manager', { params: { id: 'STK-1' }, body: { companyId: VICTIM, taxYear: 2026 }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(service[svcFn]).not.toHaveBeenCalled();
    });

    it('still serves the caller for their own company', async () => {
      await controller[handler](
        req('manager', { params: { id: 'STK-1' }, body: { taxYear: 2026 } }),
        makeRes()
      );

      expect(service[svcFn]).toHaveBeenCalled();
    });
  });
});

describe('stakeholderReport by-ID handlers check ownership (#930)', () => {
  const victimReport = () => ({
    reportId: 'SR-VICTIM',
    companyId: VICTIM,
    status: 'completed',
    reportType: 'holdings',
    notes: MARKER
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service.getReportById.mockResolvedValue(victimReport());
    service.emailReport.mockResolvedValue({ status: 'sent' });
    service.downloadReport.mockResolvedValue({ fileUrl: `/files/${MARKER}.pdf` });
  });

  const byId = [
    { name: 'getReportById', run: (q, s) => controller.getReportById(q, s) },
    {
      name: 'emailReport',
      run: (q, s) => controller.emailReport(q, s),
      body: { to: 'attacker@example.com', subject: 's', message: 'm' },
      effect: () => service.emailReport
    },
    {
      name: 'downloadReport',
      run: (q, s) => controller.downloadReport(q, s),
      effect: () => service.downloadReport
    }
  ];

  describe.each(byId)('$name', ({ run, body = {}, effect }) => {
    it.each(ROLES)('refuses a %s on another company\'s report', async (role) => {
      const res = makeRes();
      await run(
        req(role, { params: { id: 'STK-1', reportId: 'SR-VICTIM' }, body: { ...body } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) expect(effect()).not.toHaveBeenCalled();
    });

    it.each(ROLES)('never leaks the victim report content to a %s', async (role) => {
      const res = makeRes();
      await run(
        req(role, { params: { id: 'STK-1', reportId: 'SR-VICTIM' }, body: { ...body } }),
        res
      );

      expect(sent(res)).not.toContain(MARKER);
    });

    it('serves the owning company', async () => {
      service.getReportById.mockResolvedValue({ ...victimReport(), companyId: OWN });

      const res = makeRes();
      await run(
        req('manager', { params: { id: 'STK-1', reportId: 'SR-OWN' }, body: { ...body } }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  it('emailReport does not send another tenant\'s report to a caller-chosen address', async () => {
    // The most consequential case in this file: the recipient is attacker-
    // controlled, so a successful call exfiltrates outside the response.
    const res = makeRes();
    await controller.emailReport(
      req('manager', {
        params: { id: 'STK-1', reportId: 'SR-VICTIM' },
        body: { to: 'attacker@example.com', subject: 's', message: 'm' }
      }),
      res
    );

    expect(service.emailReport).not.toHaveBeenCalled();
    expect(sent(res)).not.toContain('attacker@example.com');
  });

  it('downloadReport resolves the report before producing a download', async () => {
    // Previously keyed purely on reportId with no resolve at all.
    const res = makeRes();
    await controller.downloadReport(
      req('manager', { params: { id: 'STK-1', reportId: 'SR-VICTIM' } }),
      res
    );

    expect(service.downloadReport).not.toHaveBeenCalled();
    expect(sent(res)).not.toContain(MARKER);
  });
});

describe('stakeholderReport list is company-scoped (#930)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.getStakeholderReports.mockResolvedValue([
      { reportId: 'SR-OWN', companyId: OWN, reportType: 'holdings' },
      { reportId: 'SR-VICTIM', companyId: VICTIM, reportType: 'holdings', notes: MARKER }
    ]);
  });

  it.each(ROLES)('a %s sees only their own company\'s reports', async (role) => {
    const res = makeRes();
    await controller.getStakeholderReports(req(role, { params: { id: 'STK-1' } }), res);

    const body = sent(res);
    expect(body).toContain('SR-OWN');
    expect(body).not.toContain('SR-VICTIM');
    expect(body).not.toContain(MARKER);
  });

  it('a scopeless caller gets nothing rather than everything', async () => {
    const res = makeRes();
    await controller.getStakeholderReports(
      req('manager', { params: { id: 'STK-1' }, companyId: null }),
      res
    );

    expect(sent(res)).not.toContain('SR-VICTIM');
    expect(sent(res)).not.toContain(MARKER);
  });

  it('excludes rows with no companyId rather than sharing them', async () => {
    // An unattributed report cannot be proven to be the caller's, and
    // withholding is the safe direction for an unprovable record.
    service.getStakeholderReports.mockResolvedValue([
      { reportId: 'SR-LEGACY', reportType: 'holdings', notes: MARKER }
    ]);

    const res = makeRes();
    await controller.getStakeholderReports(req('manager', { params: { id: 'STK-1' } }), res);

    expect(sent(res)).not.toContain(MARKER);
  });
});
