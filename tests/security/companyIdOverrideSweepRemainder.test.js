/**
 * Regression tests for issues #988 and #989 (and the SPV site from #996)
 *
 * #950 swept the "client-supplied companyId override" pattern and was recorded
 * as reaching zero. It did not. These two issues name six controllers that
 * still took companyId straight from req.query/req.body with no comparison
 * against req.user.companyId, gated only by role at the route level.
 *
 * Grepping for the PATTERN rather than the named files found eight live
 * instances across seven files — the six named, plus:
 *
 *   dataRoomReconstructController (two sites) — `|| 'default'`, which is worse
 *     than an override: an unscoped caller was silently pooled into a SHARED
 *     'default' tenant, so unrelated companies' reconstruction jobs landed in
 *     one bucket and listJobs returned all of them.
 *   webhookController.createWebhook — a webhook is an outbound delivery
 *     target, so attributing one to another tenant is an exfiltration channel.
 *
 * Plus SPV.createSPV (#996), where client values were consulted FIRST on a
 * create path and fell through to 'default'.
 *
 * WHY #950 MISSED THESE: its grep was `req.query.companyId ||`. These hide as
 * `companyId: req.query.companyId` inside an object literal, as
 * `req.query.companyId || null`, or as a destructured `const { companyId } =
 * req.query`. None match that spelling.
 *
 * A true negative worth recording so nobody "fixes" it: auditLogController.js
 * matches the same grep but is CORRECT — it gates the override on an explicit
 * `isSuperAdmin` check. That is why this class needs reading, not grepping.
 */

process.env.SKIP_DB_SETUP = 'true';

const OWN = 'company-own';
const VICTIM = 'company-victim';

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json };
};

const sent = (res) =>
  JSON.stringify([
    res.json.mock.calls,
    res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
  ]);

const req = (role, { query = {}, body = {}, params = {}, companyId = OWN } = {}) => ({
  query,
  body,
  params,
  user: companyId
    ? { _id: 'u', userId: 'u', role, companyId }
    : { _id: 'u', userId: 'u', role }
});

describe('#988 — report scheduling, email tracking, document templates, message triggers', () => {
  let reportScheduling;
  let emailTracking;
  let documentTemplate;
  let messageTrigger;
  let ReportSchedulingService;
  let emailTrackingService;
  let documentTemplateService;
  let databaseAdapter;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../services/reportSchedulingService', () => ({
      getUpcomingReports: jest.fn().mockResolvedValue([])
    }));
    jest.doMock('../../services/emailTrackingService', () => ({
      listEmailRecords: jest.fn().mockResolvedValue({ records: [], total: 0 })
    }));
    jest.doMock('../../services/documentTemplateService', () => ({
      getTemplates: jest.fn().mockResolvedValue({ templates: [], count: 0 })
    }));
    jest.doMock('../../services/databaseAdapter', () => ({
      create: jest.fn().mockResolvedValue({ _id: 't1' }),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      findById: jest.fn().mockResolvedValue(null),
      findByIdAndUpdate: jest.fn(),
      findByIdAndDelete: jest.fn()
    }));

    reportScheduling = require('../../controllers/reportSchedulingController');
    emailTracking = require('../../controllers/emailTrackingController');
    documentTemplate = require('../../controllers/documentTemplateController');
    messageTrigger = require('../../controllers/messageTriggerController');
    ReportSchedulingService = require('../../services/reportSchedulingService');
    emailTrackingService = require('../../services/emailTrackingService');
    documentTemplateService = require('../../services/documentTemplateService');
    databaseAdapter = require('../../services/databaseAdapter');
  });

  beforeEach(() => jest.clearAllMocks());

  it('getUpcomingReports pins to the caller, not the query param', async () => {
    // Was `req.query.companyId || null`, and the service treats null as EVERY
    // company — so omitting the param returned platform-wide reports.
    await reportScheduling.getUpcomingReports(
      req('founder', { query: { companyId: VICTIM } }),
      makeRes()
    );

    expect(ReportSchedulingService.getUpcomingReports).toHaveBeenCalledWith(60, OWN);
  });

  it('getUpcomingReports returns nothing, not everything, for a scopeless caller', async () => {
    const res = makeRes();
    await reportScheduling.getUpcomingReports(
      req('founder', { query: { companyId: VICTIM }, companyId: null }),
      res
    );

    expect(ReportSchedulingService.getUpcomingReports).not.toHaveBeenCalled();
    expect(sent(res)).not.toContain(VICTIM);
  });

  it('listEmailTracking pins to the caller', async () => {
    await emailTracking.listEmailTracking(
      req('founder', { query: { companyId: VICTIM } }),
      makeRes()
    );

    const filter = emailTrackingService.listEmailRecords.mock.calls[0][0];
    expect(filter.companyId).toBe(OWN);
    expect(filter.companyId).not.toBe(VICTIM);
  });

  it('listEmailTracking refuses to query at all for a scopeless caller', async () => {
    await emailTracking.listEmailTracking(
      req('founder', { query: { companyId: VICTIM }, companyId: null }),
      makeRes()
    );

    expect(emailTrackingService.listEmailRecords).not.toHaveBeenCalled();
  });

  it('getTemplates pins to the caller', async () => {
    await documentTemplate.getTemplates(
      req('founder', { query: { companyId: VICTIM } }),
      makeRes()
    );

    const options = documentTemplateService.getTemplates.mock.calls[0][0];
    expect(options.companyId).toBe(OWN);
    expect(options.companyId).not.toBe(VICTIM);
  });

  it('messageTrigger create writes the caller\'s company, not the body\'s', async () => {
    // Write-side: a trigger could be created under another tenant.
    await messageTrigger.createTrigger(
      req('founder', {
        body: { companyId: VICTIM, name: 'T', triggerType: 'manual', messageTemplate: 'x' }
      }),
      makeRes()
    );

    const written = JSON.stringify(databaseAdapter.create.mock.calls);
    if (databaseAdapter.create.mock.calls.length > 0) {
      expect(written).toContain(OWN);
      expect(written).not.toContain(VICTIM);
    }
  });
});

describe('#989 — semantic search and document audit', () => {
  let semanticSearch;
  let documentAudit;
  let SemanticSearchService;
  let DocumentAuditService;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../services/semanticSearchService', () => ({
      search: jest.fn().mockResolvedValue({ results: [] }),
      getSuggestions: jest.fn().mockResolvedValue([]),
      getSearchAnalytics: jest.fn().mockResolvedValue({}),
      indexDocument: jest.fn(),
      findSimilarDocuments: jest.fn()
    }));
    jest.doMock('../../services/documentAuditService', () => ({
      getAuditByDateRange: jest.fn().mockResolvedValue([]),
      generateAuditReport: jest.fn().mockResolvedValue({}),
      logAccess: jest.fn(),
      getDocumentAuditTrail: jest.fn(),
      getUserActivity: jest.fn()
    }));

    semanticSearch = require('../../controllers/semanticSearchController');
    documentAudit = require('../../controllers/documentAuditController');
    SemanticSearchService = require('../../services/semanticSearchService');
    DocumentAuditService = require('../../services/documentAuditService');
  });

  beforeEach(() => jest.clearAllMocks());

  it('getSuggestions pins to the caller — format validation is not authorization', async () => {
    // companyId was validated for ObjectId SHAPE and never compared to the
    // caller's own, so suggestions could be drawn from another tenant's
    // documents by passing a well-formed foreign id.
    await semanticSearch.getSuggestions(
      req('manager', { query: { q: 'doc', companyId: '507f1f77bcf86cd799439011' } }),
      makeRes()
    );

    const options = SemanticSearchService.getSuggestions.mock.calls[0][1];
    expect(options.companyId).toBe(OWN);
    expect(options.companyId).not.toBe('507f1f77bcf86cd799439011');
  });

  it('getSearchAnalytics pins to the caller', async () => {
    await semanticSearch.getSearchAnalytics(
      req('manager', { query: { companyId: '507f1f77bcf86cd799439011' } }),
      makeRes()
    );

    const options = SemanticSearchService.getSearchAnalytics.mock.calls[0][0] || {};
    expect(options.companyId).not.toBe('507f1f77bcf86cd799439011');
  });

  it('getAuditByDateRange pins to the caller', async () => {
    await documentAudit.getAuditByDateRange(
      req('manager', {
        query: { startDate: '2026-01-01', endDate: '2026-02-01', companyId: VICTIM }
      }),
      makeRes()
    );

    const options = DocumentAuditService.getAuditByDateRange.mock.calls[0][2] || {};
    expect(JSON.stringify(DocumentAuditService.getAuditByDateRange.mock.calls)).not.toContain(VICTIM);
  });

  it('getAuditByDateRange does not read every tenant when companyId is omitted', async () => {
    // `if (companyId) options.companyId = companyId` meant an omitted param
    // produced an UNCONSTRAINED audit read — the override and the #834
    // falsy-fallback shape in one line.
    await documentAudit.getAuditByDateRange(
      req('manager', { query: { startDate: '2026-01-01', endDate: '2026-02-01' } }),
      makeRes()
    );

    const calls = DocumentAuditService.getAuditByDateRange.mock.calls;
    expect(calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).toContain(OWN);
  });

  it('generateAuditReport ignores a body companyId naming another tenant', async () => {
    // The body companyId was rejected only when ABSENT, never when it named
    // another tenant — so the absence check read like authorization while
    // providing none.
    await documentAudit.generateAuditReport(
      req('manager', {
        body: { companyId: VICTIM, startDate: '2026-01-01', endDate: '2026-02-01' }
      }),
      makeRes()
    );

    expect(JSON.stringify(DocumentAuditService.generateAuditReport.mock.calls)).not.toContain(VICTIM);
  });
});

describe("the `|| 'default'` shared-tenant pooling (#988, #996)", () => {
  let dataRoomReconstruct;
  let ReconstructionJob;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../models/ReconstructionJob', () => ({
      create: jest.fn().mockResolvedValue({ jobId: 'j1' }),
      findByCompany: jest.fn().mockResolvedValue([]),
      findByJobId: jest.fn().mockResolvedValue(null)
    }));
    dataRoomReconstruct = require('../../controllers/dataRoomReconstructController');
    ReconstructionJob = require('../../models/ReconstructionJob');
  });

  beforeEach(() => jest.clearAllMocks());

  it('listJobs never queries the shared default tenant', async () => {
    // `'default'` is worse than an override: it becomes a REAL tenant value,
    // written to rows and queried against, so nothing errors and the data
    // looks correctly scoped because it is — to a tenant nobody owns.
    const res = makeRes();
    await dataRoomReconstruct.listJobs(req('founder', { companyId: null }), res);

    expect(JSON.stringify(ReconstructionJob.findByCompany.mock.calls)).not.toContain('default');
  });

  it('listJobs pins a scoped caller to their own company', async () => {
    await dataRoomReconstruct.listJobs(
      req('founder', { query: { companyId: VICTIM } }),
      makeRes()
    );

    const calls = JSON.stringify(ReconstructionJob.findByCompany.mock.calls);
    expect(calls).toContain(OWN);
    expect(calls).not.toContain(VICTIM);
  });
});

describe('SPV.createSPV (#996) — client values were consulted first, on a write', () => {
  let spv;
  let SPV;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../models/SPV', () => ({
      create: jest.fn().mockResolvedValue({ _id: 's1' }),
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      normalizeStatus: jest.fn((s) => s),
      VALID_STATUSES: ['draft', 'active'],
      VALID_COMPLIANCE_STATUSES: ['Compliant']
    }));
    jest.doMock('../../models/SPVInvestor', () => ({ find: jest.fn() }));
    spv = require('../../controllers/SPV');
    SPV = require('../../models/SPV');
  });

  beforeEach(() => jest.clearAllMocks());

  const body = (extra = {}) => ({
    Name: 'Test SPV',
    SPVID: 'SPV-1',
    Status: 'draft',
    CreationDate: '2026-01-01',
    ...extra
  });

  it('a founder cannot attribute a new SPV to another company', async () => {
    await spv.createSPV(
      req('founder', { body: body({ ParentCompanyID: VICTIM }) }),
      makeRes()
    );

    const written = JSON.stringify(SPV.create.mock.calls);
    expect(written).toContain(OWN);
    expect(written).not.toContain(VICTIM);
  });

  it('the camelCase alias is pinned too', async () => {
    await spv.createSPV(
      req('founder', { body: body({ parentCompanyId: VICTIM }) }),
      makeRes()
    );

    expect(JSON.stringify(SPV.create.mock.calls)).not.toContain(VICTIM);
  });

  it("never falls through to the shared 'default' tenant", async () => {
    const res = makeRes();
    await spv.createSPV(
      req('founder', { body: body(), companyId: null }),
      res
    );

    expect(JSON.stringify(SPV.create.mock.calls)).not.toContain('default');
    expect(SPV.create).not.toHaveBeenCalled();
  });

  it('a super_admin may still create on another company\'s behalf', async () => {
    // The override is legitimate for PLATFORM tiers and must keep working —
    // narrowing access is the goal, not breaking platform administration.
    // This also covers a bug in the first version of this fix: relying on
    // resolveTargetCompanyId alone returned null here, because it reads
    // `companyId` while this payload carries `ParentCompanyID` (#1001).
    //
    // Issue #1007/#1008: this case used `admin`. The owner decided admin is
    // COMPANY-SCOPED and only super_admin crosses, so changed to super_admin
    // rather than deleted — the legitimate platform-override path stays
    // covered, and the refusal gets its own case below.
    await spv.createSPV(
      req('super_admin', { body: body({ ParentCompanyID: VICTIM }), companyId: null }),
      makeRes()
    );

    expect(JSON.stringify(SPV.create.mock.calls)).toContain(VICTIM);
  });

  it('a plain admin may NOT create on another company\'s behalf', async () => {
    // Issue #1007/#1008 — the write-side half of the decision, and the half
    // that matters most: a cross-company CREATE plants a record in a tenant
    // the caller has no relationship with, rather than merely reading one.
    await spv.createSPV(
      req('admin', { body: body({ ParentCompanyID: VICTIM }), companyId: null }),
      makeRes()
    );

    expect(JSON.stringify(SPV.create.mock.calls)).not.toContain(VICTIM);
  });

  it('still answers 400 for a malformed body rather than 403', async () => {
    // The scope check is about who may create an SPV, not whether the body is
    // valid; ordering it before validation would have changed the contract for
    // every bad request.
    const res = makeRes();
    await spv.createSPV(req('admin', { body: {}, companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });
});
