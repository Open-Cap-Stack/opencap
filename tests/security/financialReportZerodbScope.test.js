/**
 * Issues #1124 and #1207 — four company-scoping gaps in the LIVE financial
 * report controller, `controllers/v1/financialReportController.zerodb.js`.
 *
 * WHICH FILE THIS IS — AND WHY THE OTHERS NO LONGER EXIST
 *
 * This file is the only financial-report controller in the tree, routed at
 * /api/v1/financial-reports via routes/v1/financialReportingRoutes.js
 * (app.js:285).
 *
 * It used not to be. When this suite was written, five dead twins shadowed it:
 * `controllers/v1/financialReportController.js` (#1212),
 * `financialReportCrudController.js` / `financialReportBusinessController.js`
 * (#1151), `financialReportAuthController.js` (#1154), and
 * `controllers/backup.js` / `financialReportingController.js` (#1256) — none
 * mounted, all containing real cross-tenant bugs. All five are now deleted;
 * tests/security/deadControllerTwinGuard.test.js asserts they cannot return.
 *
 * That history mattered for test coverage, not just trivia, and is worth
 * keeping written down because it is the reason the four gaps below survived a
 * well-tested file. The pre-existing suite
 * `tests/unit/controllers/v1/financialReportController.test.js` exercised the
 * DEAD twin via a Mongoose `FinancialReport.find` mock, so its four
 * searchFinancialReports cases passed whatever THIS controller did — 84 green
 * assertions attesting to nothing on the request path. It was deleted with its
 * subject. This file's own suite
 * (`financialReportController.zerodb.test.js`) covers regex escaping, numeric
 * coercion and the #835 id/signature fixes — real coverage, with no tenancy
 * assertion anywhere. Four gaps in a well-tested file, because nothing tested
 * this axis and a decoy suite made it look as though something did.
 *
 * THE FOUR GAPS
 *
 * 1. searchFinancialReports (#1124) — NO companyId term in the filter at all.
 *    Not an override to pin; nothing. The worst of the four, and not because
 *    of the role gate (super_admin/admin/founder/accountant, three of them
 *    ordinary customer roles) but because `notes` is searchable: an attacker
 *    needs no ids and no period names, they fish free-text commentary with a
 *    one-character query. #845 fixed this exact shape in
 *    getAllFinancialReports and could not reach here — there was no companyId
 *    expression for that sweep to notice.
 *
 * 2. getFinancialReportAnalytics (#1124) — `if (companyId) filter.companyId =
 *    companyId`. Override when supplied, and when OMITTED a filter constrained
 *    by nothing but an optional reportType/year, aggregating every tenant's
 *    revenue and margins (#834/#1033). The omitted half needs no attacker
 *    input.
 *
 * 3. createFinancialReport (#1124) — `if (!body.companyId && req.user...)`.
 *    The body won whenever present. A PLANT, not a read leak: the row survives
 *    the request and looks native to the victim company thereafter.
 *
 * 4. updateFinancialReport (#1207) — ownership checked, payload not scrubbed.
 *    `isCompanyScopeSatisfied` answers "may this caller edit this?" and never
 *    "may they change who owns it?". The check sitting immediately above the
 *    write is what makes the handler read as complete. Reassignment MOVES the
 *    report, and is self-legitimising: afterwards every ownership comparison
 *    agrees the attacker owns it.
 *
 * THE DETAIL THAT MADE THE FIX NON-OBVIOUS
 *
 * search and analytics never unwrapped ZeroDB's `{ data: [{ row_id, row_data }]
 * }` envelope, unlike their siblings. So a post-filter on `row.companyId` would
 * have inspected the WRAPPER — which has no companyId — and dropped every row,
 * for every caller. An empty list reads as "correctly scoped, no reports",
 * which is indistinguishable from a working fix and is actually a total
 * outage. The suite below therefore feeds WRAPPED rows, the shape ZeroDB
 * really returns, and asserts a legitimate caller still gets their data.
 *
 * Analytics had a second, pre-existing consequence of the same omission:
 * `r.totalRevenue` over wrapped rows reads undefined, every `|| 0` fires, and
 * the endpoint reports zeros. That is #1080's shape, and it means the pre-fix
 * leak was quieter than it looks — rows were read cross-tenant, then mis-summed.
 * Fixed incidentally here, and asserted, since a reviewer would otherwise read
 * the new numbers as a regression.
 *
 * Every bug case below was confirmed to FAIL against the pre-fix controller.
 */

process.env.SKIP_DB_SETUP = 'true';

const zerodbService = require('../../services/zerodbService');

jest.mock('../../services/zerodbService');

const controller = require('../../controllers/v1/financialReportController.zerodb');

// The real prefix collision in this deployment, not an invented pair.
const OWN = 'ainative-studio';
const SIBLING = 'ainative-studio-team';
const VICTIM = 'spacetime-industries';

// The route gate is hasRole(['super_admin','admin','founder','accountant']).
// After #1007/#1008 narrowed the platform tier to super_admin, `admin` is
// company-scoped too, so it belongs here rather than with the platform role.
const SCOPED_ROLES = ['admin', 'founder', 'accountant'];

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { body = {}, params = {}, query = {}, companyId = OWN } = {}) => ({
  body,
  params,
  query,
  user: companyId
    ? { userId: 'u', _id: 'u', role, companyId }
    : { userId: 'u', _id: 'u', role }
});

// A report as the store really holds it: wrapped in row_data, which is the
// detail a naive post-filter gets wrong.
const wrapped = (companyId, over = {}) => ({
  row_id: `row-${Math.random().toString(36).slice(2)}`,
  row_data: {
    reportId: 'FR-001',
    companyId,
    reportType: 'quarterly',
    reportingPeriod: 'Q1 2026',
    notes: 'Margin compression in EMEA; renegotiating the Acme master agreement.',
    totalRevenue: 1000,
    totalExpenses: 400,
    netIncome: 600,
    reportDate: '2026-03-31T00:00:00.000Z',
    ...over
  }
});

const envelope = (rows) => ({ data: rows });
const filterSent = () => zerodbService.queryTable.mock.calls[0][1].filter;
const payload = (res) => res.json.mock.calls[0][0];

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable.mockResolvedValue(envelope([]));
  zerodbService.insertRow.mockImplementation((t, d) => Promise.resolve({ rows: [d] }));
  zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
});

describe('#1124 searchFinancialReports', () => {
  it.each(SCOPED_ROLES)('constrains the search to the %s own company', async (role) => {
    await controller.searchFinancialReports(req(role, { query: { q: 'margin' } }), makeRes());

    expect(filterSent().companyId).toBe(OWN);
  });

  it('sends companyId as the whole wire filter, with no $or to widen it (#2017)', async () => {
    // Pre-#2017 this asserted companyId sat OUTSIDE a three-branch $or, so it
    // conjoined rather than became a fourth alternative. The $or is gone — the
    // keyword is matched in JS because ZeroDB implements neither $or nor
    // $regex — so the tenant term is now the entire store filter.
    await controller.searchFinancialReports(req('founder', { query: { q: 'margin' } }), makeRes());

    expect(filterSent()).toEqual({ companyId: OWN });
  });

  it('a keyword that matches another tenant row still never returns it (#2017)', async () => {
    zerodbService.queryTable.mockResolvedValue(
      envelope([wrapped(VICTIM), wrapped(OWN, { notes: 'unrelated' }), wrapped(OWN)])
    );

    const res = makeRes();
    await controller.searchFinancialReports(req('founder', { query: { q: 'acme' } }), res);

    expect(payload(res)).toHaveLength(1);
    expect(payload(res)[0].companyId).toBe(OWN);
  });

  it('does not return another tenant notes even when the store hands them over', async () => {
    zerodbService.queryTable.mockResolvedValue(envelope([wrapped(VICTIM), wrapped(VICTIM)]));

    const res = makeRes();
    await controller.searchFinancialReports(req('accountant', { query: { q: 'margin' } }), res);

    expect(payload(res)).toEqual([]);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('Acme master agreement');
  });

  it('STILL RETURNS the caller own reports, unwrapped', async () => {
    // The case that fails if the post-filter inspects the envelope instead of
    // row_data: an empty array for everyone looks like correct scoping and is
    // an outage.
    zerodbService.queryTable.mockResolvedValue(envelope([wrapped(OWN), wrapped(OWN)]));

    const res = makeRes();
    await controller.searchFinancialReports(req('founder', { query: { q: 'margin' } }), res);

    const out = payload(res);
    expect(out).toHaveLength(2);
    expect(out[0].companyId).toBe(OWN);
    expect(out[0].totalRevenue).toBe(1000);
    expect(out[0].row_id).toBeDefined();
    // Flat rows, not the raw ZeroDB envelope this handler used to return.
    expect(out[0].row_data).toBeUndefined();
  });

  it('excludes a prefix-sibling tenant (#979)', async () => {
    zerodbService.queryTable.mockResolvedValue(envelope([wrapped(OWN), wrapped(SIBLING)]));

    const res = makeRes();
    await controller.searchFinancialReports(req('founder', { query: { q: 'margin' } }), res);

    expect(payload(res)).toHaveLength(1);
    expect(payload(res)[0].companyId).toBe(OWN);
  });

  it('drops a row whose tenancy cannot be determined (#970)', async () => {
    zerodbService.queryTable.mockResolvedValue(envelope([wrapped(undefined)]));

    const res = makeRes();
    await controller.searchFinancialReports(req('founder', { query: { q: 'margin' } }), res);

    expect(payload(res)).toEqual([]);
  });

  it('returns nothing for a scopeless company-role caller, without querying', async () => {
    const res = makeRes();
    await controller.searchFinancialReports(
      req('founder', { query: { q: 'margin' }, companyId: null }),
      res
    );

    expect(payload(res)).toEqual([]);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('still 400s a missing query before anything else', async () => {
    const res = makeRes();
    await controller.searchFinancialReports(req('founder', { query: {} }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('still treats regex metacharacters literally (the handler existing job)', async () => {
    // Pre-#2017 this read the escaped `$regex` out of `filter.$or[0]` — the
    // shape of a filter ZeroDB cannot execute. The match is now a literal JS
    // substring test, so the escaping's purpose is asserted directly.
    zerodbService.queryTable.mockResolvedValue(envelope([
      wrapped(OWN, { reportId: 'hit', reportingPeriod: 'Q1 (2026)' }),
      wrapped(OWN, { reportId: 'miss', reportingPeriod: 'Q1 2026', notes: 'n/a' })
    ]));

    const res = makeRes();
    await controller.searchFinancialReports(req('founder', { query: { q: 'Q1 (2026)' } }), res);

    expect(payload(res).map((r) => r.reportId)).toEqual(['hit']);
    expect(JSON.stringify(filterSent())).not.toMatch(/\$or|\$regex/);
  });
});

describe('#1124 getFinancialReportAnalytics', () => {
  it('ALWAYS constrains by company, even with no query params', async () => {
    await controller.getFinancialReportAnalytics(req('founder', { query: {} }), makeRes());

    expect(filterSent().companyId).toBe(OWN);
  });

  it.each(SCOPED_ROLES)('ignores a client companyId for a %s', async (role) => {
    await controller.getFinancialReportAnalytics(
      req(role, { query: { companyId: VICTIM } }),
      makeRes()
    );

    expect(filterSent().companyId).toBe(OWN);
  });

  it('does not aggregate another tenant revenue', async () => {
    zerodbService.queryTable.mockResolvedValue(
      envelope([wrapped(VICTIM, { totalRevenue: 9_000_000 })])
    );

    const res = makeRes();
    await controller.getFinancialReportAnalytics(
      req('accountant', { query: { companyId: VICTIM } }),
      res
    );

    expect(payload(res).totalReports).toBe(0);
    expect(payload(res).totalRevenue).toBe(0);
  });

  it('STILL computes real figures for the caller own reports', async () => {
    // Fails if the post-filter reads the envelope, AND fails pre-fix for a
    // different reason: unwrapped rows made every revenue undefined, so this
    // reported zeros over real data (#1080's shape).
    zerodbService.queryTable.mockResolvedValue(
      envelope([
        wrapped(OWN, { totalRevenue: 1000, totalExpenses: 400, netIncome: 600 }),
        wrapped(OWN, { totalRevenue: 3000, totalExpenses: 1000, netIncome: 2000 })
      ])
    );

    const res = makeRes();
    await controller.getFinancialReportAnalytics(req('founder', { query: {} }), res);

    const a = payload(res);
    expect(a.totalReports).toBe(2);
    expect(a.totalRevenue).toBe(4000);
    expect(a.totalExpenses).toBe(1400);
    expect(a.totalNetIncome).toBe(2600);
    expect(a.averageRevenue).toBe(2000);
    expect(a.maxRevenue).toBe(3000);
    expect(a.minRevenue).toBe(1000);
  });

  it('excludes a prefix-sibling tenant from the aggregate (#979)', async () => {
    zerodbService.queryTable.mockResolvedValue(
      envelope([
        wrapped(OWN, { totalRevenue: 1000 }),
        wrapped(SIBLING, { totalRevenue: 500000 })
      ])
    );

    const res = makeRes();
    await controller.getFinancialReportAnalytics(req('founder', { query: {} }), res);

    expect(payload(res).totalReports).toBe(1);
    expect(payload(res).totalRevenue).toBe(1000);
  });

  it('returns empty analytics for a scopeless caller rather than everyone else figures', async () => {
    const res = makeRes();
    await controller.getFinancialReportAnalytics(
      req('founder', { query: {}, companyId: null }),
      res
    );

    expect(payload(res).totalReports).toBe(0);
    expect(payload(res).totalRevenue).toBe(0);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('still honours reportType and year alongside the company', async () => {
    await controller.getFinancialReportAnalytics(
      req('founder', { query: { reportType: 'annual', year: '2026' } }),
      makeRes()
    );

    const f = filterSent();
    expect(f.companyId).toBe(OWN);
    expect(f.reportType).toBe('annual');
    expect(f.reportDate.$gte).toContain('2026-01-01');
  });

  it('lets a super_admin aggregate another company deliberately', async () => {
    zerodbService.queryTable.mockResolvedValue(envelope([wrapped(VICTIM, { totalRevenue: 50 })]));

    const res = makeRes();
    await controller.getFinancialReportAnalytics(
      req('super_admin', { query: { companyId: VICTIM }, companyId: null }),
      res
    );

    expect(filterSent().companyId).toBe(VICTIM);
    expect(payload(res).totalReports).toBe(1);
  });
});

describe('#1124 createFinancialReport', () => {
  it.each(SCOPED_ROLES)('persists the %s OWN company, not the body value', async (role) => {
    // A plant, not a read leak — so the assertion is on what was WRITTEN. A
    // handler that refuses after persisting has already planted the row.
    await controller.createFinancialReport(
      req(role, { body: { reportType: 'quarterly', companyId: VICTIM } }),
      makeRes()
    );

    expect(zerodbService.insertRow).toHaveBeenCalled();
    const [, written] = zerodbService.insertRow.mock.calls[0];
    expect(written.companyId).toBe(OWN);
    expect(written.companyId).not.toBe(VICTIM);
  });

  it('refuses a scopeless caller and persists nothing', async () => {
    const res = makeRes();
    await controller.createFinancialReport(
      req('founder', { body: { reportType: 'quarterly', companyId: VICTIM }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('still creates a normal report for a legitimate caller', async () => {
    const res = makeRes();
    await controller.createFinancialReport(
      req('founder', {
        body: {
          reportType: 'quarterly',
          revenue: { sales: 1000, services: 2000, other: 0 },
          expenses: { salaries: 500, marketing: 0, operations: 0, other: 0 }
        }
      }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(201);
    const [, written] = zerodbService.insertRow.mock.calls[0];
    expect(written.companyId).toBe(OWN);
    // The handler's real job, unchanged.
    expect(written.totalRevenue).toBe(3000);
    expect(written.netIncome).toBe(2500);
  });

  it('lets a super_admin create on behalf of another company', async () => {
    await controller.createFinancialReport(
      req('super_admin', {
        body: { reportType: 'quarterly', companyId: VICTIM },
        companyId: null
      }),
      makeRes()
    );

    const [, written] = zerodbService.insertRow.mock.calls[0];
    expect(written.companyId).toBe(VICTIM);
  });
});

describe('#1207 updateFinancialReport does not let a report be retenanted', () => {
  const ROW = '11111111-1111-4111-8111-111111111111';

  const armExisting = (companyId) => {
    zerodbService.queryTable.mockResolvedValue(
      envelope([{ row_id: ROW, row_data: { reportId: 'FR-001', companyId, totalRevenue: 1000 } }])
    );
  };

  it.each(SCOPED_ROLES)('strips a body companyId for a %s who legitimately owns the report', async (role) => {
    // The precondition is that the caller PASSES the ownership check. The
    // report is theirs; the question is whether they can move it elsewhere.
    armExisting(OWN);

    await controller.updateFinancialReport(
      req(role, { params: { id: ROW }, body: { companyId: VICTIM, totalRevenue: 2000 } }),
      makeRes()
    );

    expect(zerodbService.updateRows).toHaveBeenCalled();
    const [, { update }] = zerodbService.updateRows.mock.calls[0];
    expect(update.companyId).toBeUndefined();
  });

  it('strips every tenancy ALIAS, not just companyId', async () => {
    // resourceCompanyId READS six spellings, so writing any one of them is
    // enough to retenant a row. A companyId-only strip would leave five open.
    armExisting(OWN);

    await controller.updateFinancialReport(
      req('founder', {
        params: { id: ROW },
        body: {
          companyId: VICTIM,
          company_id: VICTIM,
          ownerCompany: VICTIM,
          ownerCompanyId: VICTIM,
          ParentCompanyID: VICTIM,
          parentCompanyId: VICTIM,
          totalRevenue: 2000
        }
      }),
      makeRes()
    );

    const [, { update }] = zerodbService.updateRows.mock.calls[0];
    for (const alias of [
      'companyId',
      'company_id',
      'ownerCompany',
      'ownerCompanyId',
      'ParentCompanyID',
      'parentCompanyId'
    ]) {
      expect(update[alias]).toBeUndefined();
    }
  });

  it('STILL applies the legitimate parts of the update', async () => {
    // A strip that drops the whole body is an outage, not a fix.
    armExisting(OWN);

    await controller.updateFinancialReport(
      req('founder', {
        params: { id: ROW },
        body: {
          companyId: VICTIM,
          reportType: 'annual',
          revenue: { sales: 5000, services: 0, other: 0 },
          expenses: { salaries: 1000, marketing: 0, operations: 0, other: 0 }
        }
      }),
      makeRes()
    );

    const [, { update }] = zerodbService.updateRows.mock.calls[0];
    expect(update.reportType).toBe('annual');
    expect(update.totalRevenue).toBe(5000);
    expect(update.netIncome).toBe(4000);
    expect(update.lastModifiedBy).toBe('u');
  });

  it('still refuses a caller who does NOT own the report (#984 check intact)', async () => {
    // #1207's fix must not displace the ownership check it sits beside.
    armExisting(VICTIM);

    const res = makeRes();
    await controller.updateFinancialReport(
      req('founder', { params: { id: ROW }, body: { totalRevenue: 2000 } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('lets a super_admin move a report between tenants deliberately', async () => {
    armExisting(OWN);

    await controller.updateFinancialReport(
      req('super_admin', { params: { id: ROW }, body: { companyId: VICTIM } }),
      makeRes()
    );

    const [, { update }] = zerodbService.updateRows.mock.calls[0];
    expect(update.companyId).toBe(VICTIM);
  });

  it('still writes by the key that actually resolved the row (#835)', async () => {
    armExisting(OWN);

    await controller.updateFinancialReport(
      req('founder', { params: { id: ROW }, body: { totalRevenue: 2000 } }),
      makeRes()
    );

    const [, { filter }] = zerodbService.updateRows.mock.calls[0];
    expect(filter).toEqual({ row_id: ROW });
  });
});
