/**
 * Issues #1006 and #1230 — the four AGGREGATE/LIST reads in
 * securityIssuanceController that trusted a client-supplied companyId.
 *
 * #876 (see securityIssuanceOwnership.test.js) closed the SINGLE-RECORD IDOR in
 * this file, and #858 closed the list handler. Four sibling handlers over the
 * same table were left behind, in two distinct shapes:
 *
 *   PURE OVERRIDE — getComplianceStatus (#1006), getUpcomingDeadlines (#1230)
 *     `const { companyId } = req.query; if (!companyId) return 400;`
 *     The 400-when-absent READS like authorization and provides none: it
 *     establishes that a companyId was supplied, never that it is the caller's.
 *     This is the more deceptive of the two shapes, which is why #1006's own
 *     body describes getComplianceStatus as having "no fallback" — true, and
 *     irrelevant to whether it is authorized.
 *
 *   OVERRIDE + FALSY-FALLBACK — getOverdueFilings (#1006),
 *   getByExemptionType (#1230)
 *     `if (companyId) filter.companyId = companyId;`
 *     Both defects in one line. The omitted-param half is the worse one: it
 *     needs no attacker input at all, just the endpoint called exactly as
 *     documented, and it returns every tenant's rows constrained only by a
 *     status or a low-cardinality exemption enum (#834/#1033's shape).
 *
 * WHY #1006 MISSED TWO OF ITS OWN SIBLINGS
 *
 * #1006 named getComplianceStatus and getOverdueFilings; #1230 had to be filed
 * separately for getUpcomingDeadlines and getByExemptionType — the same
 * expression, in the same file, four times. That is the #1148/#984 drift
 * pattern, so the fix introduces ONE resolveReadCompanyId/filterRowsToCompany
 * pair and routes all five handlers (the four here plus the already-correct
 * getAllSecurityIssuances) through it, rather than leaving five inline copies
 * for a fifth issue to find.
 *
 * TWO THINGS THE TESTS BELOW ASSERT THAT A STATUS-CODE TEST WOULD NOT
 *
 * 1. WHAT FILTER REACHED ZeroDB, not just what status came back. A handler that
 *    pins the company and then also returns the right status is correct; a
 *    handler that returns 200 with an unconstrained filter is the bug. Only the
 *    filter distinguishes them.
 * 2. THE EXACT-MATCH POST-FILTER. Pinning the filter is necessary and not
 *    sufficient: ZeroDB substring-matches string fields with no exact-match
 *    post-filter (#876/#875/#979), and this deployment really does host
 *    'ainative-studio' alongside 'ainative-studio-team'. A fix that only pins
 *    the filter still leaks between those two.
 *
 * Every bug case below was confirmed to FAIL against the pre-fix controller.
 */

process.env.SKIP_DB_SETUP = 'true';

const zerodbService = require('../../services/zerodbService');

jest.mock('../../services/zerodbService');
jest.mock('../../services/complianceTrackingService', () => ({
  checkCompliance: jest.fn(),
  trackDeadlines: jest.fn()
}));

const controller = require('../../controllers/securityIssuanceController');

// The real prefix collision in this deployment, not an invented one.
const OWN = 'ainative-studio';
const SIBLING = 'ainative-studio-team';
const VICTIM = 'spacetime-industries';

// The route gate on all four endpoints is
// hasRole(['super_admin','admin','founder','manager']). After #1007/#1008
// narrowed the platform tier to super_admin, `admin` is company-scoped too, so
// it belongs in this list rather than with the platform role.
const SCOPED_ROLES = ['admin', 'founder', 'manager'];

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { query = {}, companyId = OWN } = {}) => ({
  params: {},
  body: {},
  query,
  user: companyId
    ? { userId: 'u', _id: 'u', role, companyId }
    : { userId: 'u', _id: 'u', role }
});

const issuance = (companyId, over = {}) => ({
  row_id: `row-${Math.random().toString(36).slice(2)}`,
  issuanceId: 'ISS-001',
  companyId,
  securityType: 'preferred_stock',
  exemptionType: 'regulation_d_506b',
  numberOfShares: 25000,
  pricePerShare: 1,
  totalConsideration: 25000,
  stakeholderId: 'f321a619-0000-0000-0000-000000000000',
  complianceStatus: 'compliant',
  federalFilingStatus: 'pending',
  federalFilingDeadline: new Date(Date.now() + 5 * 86400000).toISOString(),
  ...over
});

const filterSentToZeroDB = () => zerodbService.queryTable.mock.calls[0][1].filter;
const payload = (res) => res.json.mock.calls[0][0];

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable.mockResolvedValue([]);
});

describe('#1006 getComplianceStatus', () => {
  it.each(SCOPED_ROLES)('ignores a client companyId and pins a %s to their JWT company', async (role) => {
    await controller.getComplianceStatus(req(role, { query: { companyId: VICTIM } }), makeRes());

    expect(filterSentToZeroDB()).toEqual({ companyId: OWN });
  });

  it('does not leak the victim rows even if ZeroDB returns them', async () => {
    // Belt and braces: even granting a filter that somehow over-matched, the
    // post-filter must withhold the foreign rows. This is the half a
    // filter-only fix leaves open.
    zerodbService.queryTable.mockResolvedValue([issuance(VICTIM), issuance(VICTIM)]);

    const res = makeRes();
    await controller.getComplianceStatus(req('founder', { query: { companyId: VICTIM } }), res);

    expect(payload(res).data.totalIssuances).toBe(0);
    // stats.issuances returns the RAW rows, so this endpoint is not an
    // aggregate-only disclosure — share counts and stakeholder ids ride along.
    expect(payload(res).data.issuances).toEqual([]);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('f321a619');
  });

  it('does not match a sibling tenant whose id merely shares the prefix (#979)', async () => {
    zerodbService.queryTable.mockResolvedValue([issuance(OWN), issuance(SIBLING)]);

    const res = makeRes();
    await controller.getComplianceStatus(req('founder'), res);

    expect(payload(res).data.totalIssuances).toBe(1);
    expect(payload(res).data.issuances[0].companyId).toBe(OWN);
  });

  it('still aggregates the caller own rows correctly', async () => {
    zerodbService.queryTable.mockResolvedValue([
      issuance(OWN, { complianceStatus: 'compliant', federalFilingStatus: 'filed' }),
      issuance(OWN, { complianceStatus: 'pending_review', federalFilingStatus: 'pending' }),
      issuance(OWN, { complianceStatus: 'non_compliant', federalFilingStatus: 'overdue' })
    ]);

    const res = makeRes();
    await controller.getComplianceStatus(req('founder'), res);

    const stats = payload(res).data;
    expect(stats.totalIssuances).toBe(3);
    expect(stats.compliant).toBe(1);
    expect(stats.pendingReview).toBe(1);
    expect(stats.nonCompliant).toBe(1);
    expect(stats.federalFilingStatus).toEqual({ filed: 1, pending: 1, overdue: 1 });
  });

  it('lets a super_admin target a company deliberately', async () => {
    zerodbService.queryTable.mockResolvedValue([issuance(VICTIM)]);

    const res = makeRes();
    await controller.getComplianceStatus(
      req('super_admin', { query: { companyId: VICTIM }, companyId: null }),
      res
    );

    expect(filterSentToZeroDB()).toEqual({ companyId: VICTIM });
    expect(payload(res).data.totalIssuances).toBe(1);
  });

  it('400s a scopeless company-role caller without querying', async () => {
    const res = makeRes();
    await controller.getComplianceStatus(req('manager', { companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });
});

describe('#1006 getOverdueFilings', () => {
  it('ALWAYS constrains by company, even with no query params at all', async () => {
    // The falsy-fallback half: previously this built the $or alone and returned
    // every tenant's overdue filings to an ordinary, parameterless request.
    await controller.getOverdueFilings(req('manager', { query: {} }), makeRes());

    expect(filterSentToZeroDB().companyId).toBe(OWN);
  });

  it.each(SCOPED_ROLES)('ignores a client companyId for a %s', async (role) => {
    await controller.getOverdueFilings(req(role, { query: { companyId: VICTIM } }), makeRes());

    expect(filterSentToZeroDB().companyId).toBe(OWN);
  });

  it('keeps the overdue $or it is responsible for', async () => {
    // The fix must scope the query, not replace it.
    await controller.getOverdueFilings(req('founder'), makeRes());

    expect(filterSentToZeroDB().$or).toEqual([
      { federalFilingStatus: 'overdue' },
      { 'stateFilings.filingStatus': 'overdue' }
    ]);
  });

  it('post-filters a foreign row out of the response', async () => {
    zerodbService.queryTable.mockResolvedValue([issuance(VICTIM), issuance(OWN)]);

    const res = makeRes();
    await controller.getOverdueFilings(req('founder'), res);

    expect(payload(res).count).toBe(1);
    expect(payload(res).data[0].companyId).toBe(OWN);
  });

  it('returns empty for a scopeless company-role caller rather than everything', async () => {
    const res = makeRes();
    await controller.getOverdueFilings(req('manager', { companyId: null }), res);

    expect(payload(res)).toEqual({ success: true, data: [], count: 0 });
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('lets a super_admin read across tenants', async () => {
    zerodbService.queryTable.mockResolvedValue([issuance(VICTIM)]);

    const res = makeRes();
    await controller.getOverdueFilings(
      req('super_admin', { query: { companyId: VICTIM }, companyId: null }),
      res
    );

    expect(payload(res).count).toBe(1);
  });
});

describe('#1230 getUpcomingDeadlines', () => {
  it.each(SCOPED_ROLES)('ignores a client companyId and pins a %s to their JWT company', async (role) => {
    await controller.getUpcomingDeadlines(
      req(role, { query: { companyId: VICTIM, daysAhead: '30' } }),
      makeRes()
    );

    expect(filterSentToZeroDB()).toEqual({ companyId: OWN });
  });

  it('does not echo the attacker requested companyId back in the response', async () => {
    // This handler puts companyId in its own payload. Echoing the client's
    // value would make a scoped response LOOK like a successful cross-tenant
    // read, which is its own hazard for anyone reading logs or a UI.
    const res = makeRes();
    await controller.getUpcomingDeadlines(req('founder', { query: { companyId: VICTIM } }), res);

    expect(payload(res).data.companyId).toBe(OWN);
  });

  it('withholds a foreign company deadlines', async () => {
    zerodbService.queryTable.mockResolvedValue([
      issuance(VICTIM, { federalFilingStatus: 'pending' })
    ]);

    const res = makeRes();
    await controller.getUpcomingDeadlines(req('manager', { query: { companyId: VICTIM } }), res);

    expect(payload(res).data.deadlines).toEqual([]);
  });

  it('still computes the caller own deadlines, federal and state', async () => {
    const soon = new Date(Date.now() + 3 * 86400000).toISOString();
    zerodbService.queryTable.mockResolvedValue([
      issuance(OWN, {
        federalFilingStatus: 'pending',
        federalFilingDeadline: soon,
        stateFilings: [{ filingStatus: 'pending', filingDeadline: soon, stateCode: 'CA' }]
      })
    ]);

    const res = makeRes();
    await controller.getUpcomingDeadlines(req('founder', { query: { daysAhead: '30' } }), res);

    const { deadlines } = payload(res).data;
    expect(deadlines).toHaveLength(2);
    expect(deadlines.map((d) => d.type).sort()).toEqual(['federal', 'state']);
  });

  it('excludes a prefix-sibling tenant deadlines (#979)', async () => {
    const soon = new Date(Date.now() + 2 * 86400000).toISOString();
    zerodbService.queryTable.mockResolvedValue([
      issuance(SIBLING, { federalFilingStatus: 'pending', federalFilingDeadline: soon })
    ]);

    const res = makeRes();
    await controller.getUpcomingDeadlines(req('founder'), res);

    expect(payload(res).data.deadlines).toEqual([]);
  });

  it('400s a scopeless company-role caller without querying', async () => {
    const res = makeRes();
    await controller.getUpcomingDeadlines(req('manager', { companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });
});

describe('#1230 getByExemptionType', () => {
  it('ALWAYS constrains by company, even when only exemptionType is supplied', async () => {
    // The worst of the four: an exemption type is a low-cardinality enum, so an
    // unconstrained filter here returned most of the table across every tenant.
    await controller.getByExemptionType(
      req('manager', { query: { exemptionType: 'regulation_d_506b' } }),
      makeRes()
    );

    expect(filterSentToZeroDB()).toEqual({
      exemptionType: 'regulation_d_506b',
      companyId: OWN
    });
  });

  it.each(SCOPED_ROLES)('ignores a client companyId for a %s', async (role) => {
    await controller.getByExemptionType(
      req(role, { query: { exemptionType: 'regulation_d_506b', companyId: VICTIM } }),
      makeRes()
    );

    expect(filterSentToZeroDB().companyId).toBe(OWN);
  });

  it('post-filters foreign rows out of the response', async () => {
    zerodbService.queryTable.mockResolvedValue([
      issuance(VICTIM),
      issuance(OWN),
      issuance(SIBLING)
    ]);

    const res = makeRes();
    await controller.getByExemptionType(
      req('founder', { query: { exemptionType: 'regulation_d_506b' } }),
      res
    );

    expect(payload(res).count).toBe(1);
    expect(payload(res).data[0].companyId).toBe(OWN);
  });

  it('still validates exemptionType before anything else', async () => {
    // The scope fix must not shadow the handler's existing 400s, or a bad
    // request would start reporting an empty result instead of an error.
    const res = makeRes();
    await controller.getByExemptionType(req('founder', { query: {} }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('returns empty for a scopeless company-role caller rather than everything', async () => {
    const res = makeRes();
    await controller.getByExemptionType(
      req('manager', { query: { exemptionType: 'regulation_d_506b' }, companyId: null }),
      res
    );

    expect(payload(res)).toEqual({ success: true, data: [], count: 0 });
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('lets a super_admin read across tenants', async () => {
    zerodbService.queryTable.mockResolvedValue([issuance(VICTIM)]);

    const res = makeRes();
    await controller.getByExemptionType(
      req('super_admin', { query: { exemptionType: 'regulation_d_506b', companyId: VICTIM }, companyId: null }),
      res
    );

    expect(payload(res).count).toBe(1);
  });
});

describe('#1006/#1230 the already-correct list handler was not regressed', () => {
  // getAllSecurityIssuances was refactored onto the shared helpers. Its
  // behaviour from #858/#876 must be unchanged — a cleanup that quietly alters
  // a working handler is how a fix for four bugs creates a fifth.
  it('still pins a company-scoped caller to their own company', async () => {
    await controller.getAllSecurityIssuances(
      req('founder', { query: { companyId: VICTIM } }),
      makeRes()
    );

    expect(filterSentToZeroDB().companyId).toBe(OWN);
  });

  it('still returns an empty list for a scopeless caller', async () => {
    const res = makeRes();
    await controller.getAllSecurityIssuances(req('manager', { companyId: null }), res);

    expect(payload(res)).toEqual({ success: true, data: [] });
  });

  it('still honours its other query filters alongside the company', async () => {
    await controller.getAllSecurityIssuances(
      req('founder', { query: { securityType: 'preferred_stock', status: 'issued' } }),
      makeRes()
    );

    expect(filterSentToZeroDB()).toMatchObject({
      companyId: OWN,
      status: 'issued'
    });
  });

  it('still lets a super_admin target another company', async () => {
    await controller.getAllSecurityIssuances(
      req('super_admin', { query: { companyId: VICTIM }, companyId: null }),
      makeRes()
    );

    expect(filterSentToZeroDB().companyId).toBe(VICTIM);
  });
});

describe('#1006/#1230 untenanted rows are KEPT, matching the sibling handler', () => {
  // Deliberately looser than #970's "indeterminable tenancy denies", and the
  // divergence is intentional: #970 governs reaching ONE named record, where
  // the attacker picks the id. Silently dropping untenanted rows from a
  // compliance aggregate would understate a filing obligation, and diverging
  // from getAllSecurityIssuances would leave two endpoints over one table
  // disagreeing about what they cover. Pinned so the choice is visible rather
  // than incidental.
  it('keeps a row with no companyId in an aggregate read', async () => {
    zerodbService.queryTable.mockResolvedValue([issuance(undefined), issuance(VICTIM)]);

    const res = makeRes();
    await controller.getOverdueFilings(req('founder'), res);

    expect(payload(res).count).toBe(1);
    expect(payload(res).data[0].companyId).toBeUndefined();
  });
});
