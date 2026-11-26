/**
 * Regression tests for #1214 — documentAuditController's three unscoped read
 * handlers.
 *
 * WHY THIS FILE EXISTS WHEN #989 AND #1134 ALREADY FIXED THIS CONTROLLER
 *
 * Both earlier sweeps looked for a client-supplied `companyId` and pinned it.
 * getDocumentAuditTrail, getAuditByUser and getDocumentAuditStats never READ a
 * companyId at all, so there was no suspicious expression for either sweep to
 * stop on — the gap was a missing check, not a wrong one, and a missing check
 * has no greppable signature (#1033's lesson, applied to a whole handler rather
 * than to one serialised-away filter key). All three queried by `documentId` or
 * `actor.userId` alone.
 *
 * TWO DELIBERATELY DIFFERENT DENIAL SHAPES, ASSERTED AS SUCH
 *
 * The by-document handlers 404; getAuditByUser returns an empty 200. That is
 * not drift. A documentId is a per-tenant identifier worth anti-enumerating,
 * while a userId already appears in every stakeholder listing the caller
 * legitimately reads, and one userId (a service_provider's) legitimately spans
 * several companies' trails — so by-user must FILTER rather than refuse, or it
 * would break the multi-client case it exists to serve. The tests below pin
 * both shapes so a later "consistency" refactor has to argue with a test.
 *
 * THE SERVICE IS TESTED SEPARATELY FROM THE CONTROLLER, ON PURPOSE
 *
 * #973 was closed having guarded only the controller and correctly reopened;
 * #1137 was the same finding again. getAuditTrail/getAuditByUser/
 * getDocumentActionStats are public statics with no notion of a request, so a
 * controller-only guard is walked past by any job, script or MCP tool that
 * calls them. The service-level describe block asserts the filter holds with
 * no controller involved at all.
 *
 * WHY THE FILTER IS IN JAVASCRIPT AND NOT A ZeroDB `metadata.companyId` KEY
 *
 * The sibling handlers scope themselves by adding `query['metadata.companyId']`
 * and handing it to ZeroDB as a filter. Whether ZeroDB resolves a DOTTED key
 * into the stored JSON blob is server-side behaviour this repo cannot assert
 * locally, and the failure mode is invisible in the dangerous direction: if it
 * does NOT resolve, every request returns [] — which reads as "correctly
 * scoped, no entries" while being a total outage of the compliance trail. Same
 * trap as #1007's taxDocumentController narrowing. Filtering rows after they
 * are read back is correct under either behaviour, and it also sidesteps #979
 * (ZeroDB read filters substring-match, so a dotted companyId filter could
 * over-match a tenant whose id is a prefix of another's).
 *
 * Every test here was confirmed to FAIL against the pre-fix code.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  insertRow: jest.fn().mockResolvedValue({ rows: [{}] }),
  createTable: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0)
}));

const controller = require('../../controllers/documentAuditController');
const DocumentAuditService = require('../../services/documentAuditService');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';
const DOC = 'DOC-VICTIM-001';

// The route gate on all three endpoints admits these alongside super_admin.
// None of them is a platform role, which is the whole reason the gap is
// reachable by an ordinary tenant user.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { params = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  query,
  body: {},
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

// An audit row as databaseAdapter.find returns it: row_data already unwrapped,
// company nested under metadata exactly as both write paths persist it
// (documentAuditMiddleware.buildMetadata and controller.logAuditEntry).
const row = (companyId, over = {}) => ({
  row_id: `r-${Math.random().toString(36).slice(2)}`,
  auditId: 'a1',
  documentId: DOC,
  actionType: 'downloaded',
  timestamp: new Date('2026-01-02T03:04:05Z'),
  ipAddress: '203.0.113.9',
  actor: { userId: 'victim-user', email: 'cfo@victim.example', name: 'V CFO', role: 'founder' },
  metadata: companyId === null ? {} : { companyId },
  ...over
});

const dataOf = (res) => res.json.mock.calls[0][0].data;

describe('#1214 getDocumentAuditTrail is company-scoped', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(SCOPED_ROLES)('does not hand a %s another company audit trail', async (role) => {
    // The store genuinely holds the victim's rows for this documentId — the
    // query by documentId alone finds them. Only the new filter withholds them.
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(VICTIM)]);

    const res = makeRes();
    await controller.getDocumentAuditTrail(req(role, { params: { documentId: DOC } }), res);

    expect(dataOf(res)).toEqual([]);
    // And nothing leaked through the envelope either.
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('cfo@victim.example');
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('203.0.113.9');
  });

  it('still returns the caller OWN trail in full', async () => {
    // The fix must scope, not break. A narrowing that denies everyone passes a
    // leak test and is still an outage (#1007's taxDocumentController trap).
    const mine = [row(OWN), row(OWN), row(OWN)];
    databaseAdapter.find.mockResolvedValue(mine);

    const res = makeRes();
    await controller.getDocumentAuditTrail(req('founder', { params: { documentId: DOC } }), res);

    expect(dataOf(res)).toHaveLength(3);
    expect(res.json.mock.calls[0][0].count).toBe(3);
  });

  it('keeps only the caller rows from a mixed-tenant result', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(OWN), row(VICTIM)]);

    const res = makeRes();
    await controller.getDocumentAuditTrail(req('manager', { params: { documentId: DOC } }), res);

    expect(dataOf(res)).toHaveLength(1);
    expect(dataOf(res)[0].metadata.companyId).toBe(OWN);
  });

  it('drops a row whose tenancy cannot be determined (#970)', async () => {
    // Undeterminable tenancy denies rather than allows — the rule
    // isCompanyScopeSatisfied settled for single records, held here for lists.
    databaseAdapter.find.mockResolvedValue([row(null)]);

    const res = makeRes();
    await controller.getDocumentAuditTrail(req('founder', { params: { documentId: DOC } }), res);

    expect(dataOf(res)).toEqual([]);
  });

  it('404s a scopeless company-role caller instead of returning everything', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM)]);

    const res = makeRes();
    await controller.getDocumentAuditTrail(
      req('manager', { params: { documentId: DOC }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
    // The service must not even be reached — passing companyId: undefined
    // through would be read downstream as "platform caller, do not filter".
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('lets a platform role read across tenants deliberately', async () => {
    // super_admin keeps the escape hatch: platform operators legitimately read
    // any tenant trail, and #1007 narrowed this tier to super_admin only, so
    // plain `admin` is covered by the denial cases above.
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(OWN)]);

    const res = makeRes();
    await controller.getDocumentAuditTrail(
      req('super_admin', { params: { documentId: DOC }, companyId: null }),
      res
    );

    expect(dataOf(res)).toHaveLength(2);
  });

  it('does not let a client query param widen the scope', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM)]);

    const res = makeRes();
    await controller.getDocumentAuditTrail(
      req('founder', { params: { documentId: DOC }, query: { companyId: VICTIM } }),
      res
    );

    expect(dataOf(res)).toEqual([]);
  });

  it('still honours the filters it is responsible for', async () => {
    databaseAdapter.find.mockResolvedValue([row(OWN)]);

    await controller.getDocumentAuditTrail(
      req('founder', {
        params: { documentId: DOC },
        query: { actionType: 'downloaded', limit: '25', skip: '5' }
      }),
      makeRes()
    );

    const [, query, options] = databaseAdapter.find.mock.calls[0];
    expect(query.documentId).toBe(DOC);
    expect(query.actionType).toBe('downloaded');
    expect(options.limit).toBe(25);
    expect(options.skip).toBe(5);
  });
});

describe('#1214 getAuditByUser is company-scoped', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(SCOPED_ROLES)('withholds another company entries from a %s', async (role) => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(VICTIM)]);

    const res = makeRes();
    await controller.getAuditByUser(req(role, { params: { userId: 'victim-user' } }), res);

    expect(dataOf(res)).toEqual([]);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('203.0.113.9');
  });

  it('returns that user entries INSIDE the caller own company', async () => {
    // The multi-client service_provider case: one userId, several tenants. A
    // blanket 404 here would break the legitimate use this endpoint exists for.
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(OWN), row(VICTIM), row(OWN)]);

    const res = makeRes();
    await controller.getAuditByUser(
      req('service_provider', { params: { userId: 'shared-user' } }),
      res
    );

    expect(dataOf(res)).toHaveLength(2);
    expect(dataOf(res).every((e) => e.metadata.companyId === OWN)).toBe(true);
  });

  it('answers 200-with-empty rather than 404, since a userId is not a secret', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM)]);

    const res = makeRes();
    await controller.getAuditByUser(req('manager', { params: { userId: 'victim-user' } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].count).toBe(0);
  });

  it('returns nothing for a scopeless company-role caller', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM)]);

    const res = makeRes();
    await controller.getAuditByUser(
      req('founder', { params: { userId: 'victim-user' }, companyId: null }),
      res
    );

    expect(dataOf(res)).toEqual([]);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('lets a platform role read across tenants', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(OWN)]);

    const res = makeRes();
    await controller.getAuditByUser(
      req('super_admin', { params: { userId: 'shared-user' }, companyId: null }),
      res
    );

    expect(dataOf(res)).toHaveLength(2);
  });
});

describe('#1214 getDocumentAuditStats is company-scoped', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(SCOPED_ROLES)('does not aggregate another company activity for a %s', async (role) => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(VICTIM), row(VICTIM)]);

    const res = makeRes();
    await controller.getDocumentAuditStats(req(role, { params: { documentId: DOC } }), res);

    const stats = res.json.mock.calls[0][0].data;
    expect(stats.totalActions).toBe(0);
    expect(stats.uniqueUserCount).toBe(0);
    expect(stats.actionCounts).toEqual({});
    // firstAction/lastAction embed the actor verbatim, so an unscoped stats
    // response names individuals at the target company. Aggregation is not
    // anonymisation.
    expect(stats.firstAction).toBeNull();
    expect(stats.lastAction).toBeNull();
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('cfo@victim.example');
  });

  it('still computes real statistics over the caller own rows', async () => {
    databaseAdapter.find.mockResolvedValue([
      row(OWN, { actionType: 'viewed', actor: { userId: 'a' } }),
      row(OWN, { actionType: 'viewed', actor: { userId: 'b' } }),
      row(OWN, { actionType: 'downloaded', actor: { userId: 'a' } }),
      row(VICTIM, { actionType: 'downloaded', actor: { userId: 'spy' } })
    ]);

    const res = makeRes();
    await controller.getDocumentAuditStats(req('founder', { params: { documentId: DOC } }), res);

    const stats = res.json.mock.calls[0][0].data;
    expect(stats.totalActions).toBe(3);
    expect(stats.actionCounts).toEqual({ viewed: 2, downloaded: 1 });
    expect(stats.uniqueUserCount).toBe(2);
  });

  it('404s a scopeless company-role caller', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM)]);

    const res = makeRes();
    await controller.getDocumentAuditStats(
      req('manager', { params: { documentId: DOC }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('lets a platform role aggregate across tenants', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(OWN)]);

    const res = makeRes();
    await controller.getDocumentAuditStats(
      req('super_admin', { params: { documentId: DOC }, companyId: null }),
      res
    );

    expect(res.json.mock.calls[0][0].data.totalActions).toBe(2);
  });
});

describe('#1214 the guard is in the SERVICE, not only the controller', () => {
  // #973 was closed with a controller-only guard and correctly reopened; #1137
  // was the same finding again. These three are public statics reachable from
  // any job, script or MCP tool, with no req in sight.
  beforeEach(() => jest.clearAllMocks());

  it('getAuditTrail filters by options.companyId with no controller involved', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(OWN)]);

    const out = await DocumentAuditService.getAuditTrail(DOC, { companyId: OWN });

    expect(out).toHaveLength(1);
    expect(out[0].metadata.companyId).toBe(OWN);
  });

  it('getAuditByUser filters by options.companyId with no controller involved', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(OWN), row(VICTIM)]);

    const out = await DocumentAuditService.getAuditByUser('shared-user', { companyId: OWN });

    expect(out).toHaveLength(1);
  });

  it('getDocumentActionStats filters by options.companyId with no controller involved', async () => {
    databaseAdapter.find.mockResolvedValue([row(VICTIM), row(VICTIM), row(OWN)]);

    const stats = await DocumentAuditService.getDocumentActionStats(DOC, null, null, {
      companyId: OWN
    });

    expect(stats.totalActions).toBe(1);
  });

  it('getDocumentActionStats keeps its old positional signature working', async () => {
    // The companyId arrives as a trailing 4th argument precisely so existing
    // positional callers are untouched. An omitted options means "no company
    // constraint", which is why the controller refuses a scopeless caller
    // before reaching here rather than passing undefined through.
    databaseAdapter.find.mockResolvedValue([row(OWN), row(VICTIM)]);

    const stats = await DocumentAuditService.getDocumentActionStats(
      DOC,
      '2026-01-01',
      '2026-12-31'
    );

    expect(stats.totalActions).toBe(2);
    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query.timestamp.$gte).toBeInstanceOf(Date);
  });

  it('scopeEntriesToCompany does not reach into the store at all', async () => {
    // Pure function over already-read rows: the property that makes it correct
    // whether or not ZeroDB honours dotted filter keys.
    const out = DocumentAuditService.scopeEntriesToCompany(
      [row(OWN), row(VICTIM), row(null)],
      OWN
    );

    expect(out).toHaveLength(1);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('scopeEntriesToCompany tolerates a non-array result', async () => {
    expect(DocumentAuditService.scopeEntriesToCompany(undefined, OWN)).toEqual([]);
    expect(DocumentAuditService.scopeEntriesToCompany(null, OWN)).toEqual([]);
  });

  it('scopeEntriesToCompany matches EXACTLY, not by prefix (#979)', async () => {
    // ZeroDB read filters substring-match, so a dotted companyId filter could
    // over-match a tenant whose id is a prefix of another's. A JS === cannot.
    const out = DocumentAuditService.scopeEntriesToCompany(
      [row('COMP-OWN'), row('COMP-OWN-SUBSIDIARY'), row('XCOMP-OWN')],
      'COMP-OWN'
    );

    expect(out).toHaveLength(1);
    expect(out[0].metadata.companyId).toBe('COMP-OWN');
  });
});
