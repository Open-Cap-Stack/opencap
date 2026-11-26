/**
 * Regression tests for #1138, #1137, #1136, #1134 and #1143.
 *
 * Five issues, three patterns, one suite — grouped so the shared properties are
 * asserted once rather than in five near-identical files.
 *
 * #1134 AND #1136 ARE THE SAME MISS IN FILES THAT HAD ALREADY BEEN FIXED. Both
 * `documentAuditController` and `semanticSearchController` already carried the
 * correct `resolveTargetCompanyId` + `isScopeAdmin` pattern from #989 in their
 * OTHER handlers — `searchAuditTrail` and `searchDocuments` were simply missed.
 * Mirroring the sibling's rule rather than inventing a second one: two
 * endpoints over the same data disagreeing about scope is its own bug class,
 * and it has been the actual finding in ten files in this sweep.
 *
 * #1136's companyId is NESTED inside `filters`, which is why the global
 * verifyCompanyAccess gate could not help even where it runs: that middleware
 * reads a LITERAL top-level `companyId` key. Same key-source blind spot as
 * #1019's plural `companyIds` and #1001's field-name aliases — a shared
 * resolver only knows the shapes it was told about.
 *
 * #1137's GUARD IS IN THE SERVICE, not the controller. All three by-ID
 * functions looked up by `scheduleId` alone, so any other caller — a job, a
 * script, a future route — would walk past a controller-only guard. That is
 * #973's lesson, where I closed an issue having guarded only the controller and
 * it was correctly reopened. `updateSchedule` also let `companyId` through in
 * `updateData`: the writable-companyId shape for the FIFTH time today (#1021,
 * #1102, #894, #1145), every occurrence beside a correct ownership check,
 * which is exactly why they survive review — the visible guard stops the
 * reader.
 *
 * #1138 had three gaps, two of them unreported: the by-ID handler, a
 * `req.user?.companyId || req.body.companyId` fallback in create, and an
 * `if (companyId) filter.companyId = companyId` list that built an
 * unconstrained `{}` for a scopeless caller — which in ZeroDB matches every
 * tenant (#1033).
 *
 * #1143 IS A ROLE-GATE OMISSION, NOT AN OWNERSHIP FIX, and the distinction is
 * asserted below rather than left implicit. Three webhook routes had no
 * `hasRole` while eleven siblings carried the same five-role gate. Company
 * ownership in those handlers was closed separately by #1063, so adding
 * `hasRole` narrows WHO can reach them and does not by itself make them
 * tenant-safe. Conflating the two is #1094's shape: a visible control that
 * stops the next reviewer looking for the other one.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn().mockResolvedValue({ rows: [] }),
  insertRow: jest.fn().mockResolvedValue({ rows: [{}] }),
  query: jest.fn().mockResolvedValue({ results: [] }),
  createTable: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0)
}));

jest.mock('../../services/documentAuditService', () => ({
  searchAuditTrail: jest.fn().mockResolvedValue({ results: [], pagination: {} }),
  getDocumentAuditTrail: jest.fn().mockResolvedValue({ results: [] })
}));

jest.mock('../../services/semanticSearchService', () => ({
  search: jest.fn().mockResolvedValue({ results: [], totalCount: 0 }),
  getSuggestions: jest.fn().mockResolvedValue({ suggestions: [] })
}));

const documentAudit = require('../../controllers/documentAuditController');
const semanticSearch = require('../../controllers/semanticSearchController');
const reportScheduling = require('../../controllers/reportSchedulingController');
const ReportSchedulingService = require('../../services/reportSchedulingService');

const DocumentAuditService = require('../../services/documentAuditService');
const SemanticSearchService = require('../../services/semanticSearchService');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.set = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const sent = (res) => JSON.stringify(res.json.mock.calls);

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

describe('searchAuditTrail is company-scoped (#1134)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('ignores a client companyId and uses the JWT', async () => {
    await documentAudit.searchAuditTrail(req('manager', { query: { companyId: VICTIM } }), makeRes());

    expect(DocumentAuditService.searchAuditTrail).toHaveBeenCalled();
    expect(DocumentAuditService.searchAuditTrail.mock.calls[0][0].companyId).toBe(OWN);
  });

  it.each(SCOPED_ROLES)('pins a %s to their own company', async (role) => {
    await documentAudit.searchAuditTrail(req(role, { query: { companyId: VICTIM } }), makeRes());

    expect(DocumentAuditService.searchAuditTrail.mock.calls[0][0].companyId).toBe(OWN);
  });

  it('ALWAYS applies a company filter, even with no query params', async () => {
    // The bug: `if (companyId) searchParams.companyId = companyId` meant an
    // ordinary request built an unconstrained search across every tenant's
    // audit trail.
    await documentAudit.searchAuditTrail(req('manager', { query: {} }), makeRes());

    expect(DocumentAuditService.searchAuditTrail.mock.calls[0][0].companyId).toBe(OWN);
  });

  it('returns nothing for a scopeless caller rather than everything', async () => {
    const res = makeRes();
    await documentAudit.searchAuditTrail(req('manager', { query: {}, companyId: null }), res);

    expect(DocumentAuditService.searchAuditTrail).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('lets a platform caller target a company deliberately', async () => {
    await documentAudit.searchAuditTrail(
      req('super_admin', { query: { companyId: VICTIM }, companyId: null }),
      makeRes()
    );

    expect(DocumentAuditService.searchAuditTrail).toHaveBeenCalled();
  });

  it('still forwards the other search params it is responsible for', async () => {
    // The fix must not disturb the handler's actual job.
    await documentAudit.searchAuditTrail(
      req('manager', { query: { keyword: 'wire', actionType: 'view,download' } }),
      makeRes()
    );

    const params = DocumentAuditService.searchAuditTrail.mock.calls[0][0];
    expect(params.keyword).toBe('wire');
    expect(params.actionType).toEqual(['view', 'download']);
  });
});

describe('searchDocuments does not trust filters.companyId (#1136)', () => {
  // validateFilters runs isValidObjectId on filters.companyId and 400s on
  // anything that is not a UUID/ObjectId — so the short 'COMP-VICTIM' fixture
  // used elsewhere in this file never reaches the scope check at all. My first
  // version used it and read the resulting "search was not called" as a missing
  // override; it was my fixture failing validation one step earlier. Real-shaped
  // ids below.
  const UUID_OWN = '11111111-1111-4111-8111-111111111111';
  const UUID_VICTIM = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => jest.clearAllMocks());

  it('overrides a NESTED client companyId with the JWT company', async () => {
    // Nested inside `filters`, so the global gate cannot see it even where it
    // runs — it reads a literal top-level `companyId` key only.
    await semanticSearch.searchDocuments(
      req('manager', {
        body: { query: 'cap table', filters: { companyId: UUID_VICTIM } },
        companyId: UUID_OWN
      }),
      makeRes()
    );

    expect(SemanticSearchService.search).toHaveBeenCalled();
    const [, options] = SemanticSearchService.search.mock.calls[0];
    expect(options.filters.companyId).toBe(UUID_OWN);
  });

  it('applies the company even when no filters are supplied at all', async () => {
    await semanticSearch.searchDocuments(
      req('manager', { body: { query: 'cap table' }, companyId: UUID_OWN }),
      makeRes()
    );

    const [, options] = SemanticSearchService.search.mock.calls[0];
    expect(options.filters.companyId).toBe(UUID_OWN);
  });

  it('preserves the client\'s OTHER filters while overriding the company', async () => {
    // Applied after the spread so the company wins, but the rest survives —
    // resolving and then spreading the request back over it is how #1041 went
    // wrong, and over-correcting by discarding all filters would break search.
    await semanticSearch.searchDocuments(
      req('manager', {
        body: { query: 'cap table', filters: { companyId: UUID_VICTIM, documentType: 'safe' } },
        companyId: UUID_OWN
      }),
      makeRes()
    );

    const [, options] = SemanticSearchService.search.mock.calls[0];
    expect(options.filters.companyId).toBe(UUID_OWN);
    expect(options.filters.documentType).toBe('safe');
  });

  it('returns nothing for a scopeless caller rather than searching everything', async () => {
    const res = makeRes();
    await semanticSearch.searchDocuments(
      req('manager', { body: { query: 'cap table' }, companyId: null }),
      res
    );

    expect(SemanticSearchService.search).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('still answers 400 for a malformed query rather than an empty result', async () => {
    // Validation before the scope check, so a bad request reads as a bad
    // request.
    const res = makeRes();
    await semanticSearch.searchDocuments(req('manager', { body: {} }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('reportScheduling by-ID guards live in the SERVICE (#1137)', () => {
  const victimSchedule = (o = {}) => ({
    scheduleId: 'SCH-VICTIM',
    companyId: VICTIM,
    reportType: 'cap_table',
    recipients: ['victim@victim-co.example'],
    ...o
  });

  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findOne.mockResolvedValue(victimSchedule());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ matchedCount: 1 });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ deletedCount: 1 });
  });

  describe('the service refuses directly, so any caller is covered', () => {
    it("getScheduleById returns null for another company's schedule", async () => {
      const result = await ReportSchedulingService.getScheduleById('SCH-VICTIM', OWN);

      // null rather than throwing, matching this function's existing contract —
      // the controller already turns null into a 404.
      expect(result).toBeNull();
    });

    it('updateSchedule refuses and does not write', async () => {
      await expect(
        ReportSchedulingService.updateSchedule('SCH-VICTIM', { reportType: 'x' }, OWN)
      ).rejects.toThrow('Schedule not found');

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteSchedule refuses and does not delete', async () => {
      await expect(
        ReportSchedulingService.deleteSchedule('SCH-VICTIM', OWN)
      ).rejects.toThrow('Schedule not found');

      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it("serves the caller's own schedule", async () => {
      databaseAdapter.findOne.mockResolvedValue(victimSchedule({ companyId: OWN }));

      const result = await ReportSchedulingService.getScheduleById('SCH-OWN', OWN);

      expect(result).not.toBeNull();
    });

    it('still allows a platform caller (null company) across companies', async () => {
      const result = await ReportSchedulingService.getScheduleById('SCH-VICTIM', null);

      expect(result).not.toBeNull();
    });

    it('defaults to platform behaviour when no company is passed at all', async () => {
      // Back-compat for callers not yet updated: they must not start silently
      // failing. The controller never relies on this — it passes an explicit
      // value or refuses.
      const result = await ReportSchedulingService.getScheduleById('SCH-VICTIM');

      expect(result).not.toBeNull();
    });

    it('denies a schedule carrying no companyId (#970)', async () => {
      databaseAdapter.findOne.mockResolvedValue(victimSchedule({ companyId: undefined }));

      expect(await ReportSchedulingService.getScheduleById('SCH-X', OWN)).toBeNull();
    });

    it('enforces exact equality, not a ZeroDB prefix match (#875)', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        victimSchedule({ companyId: 'ainative-studio-team' })
      );

      expect(
        await ReportSchedulingService.getScheduleById('SCH-X', 'ainative-studio')
      ).toBeNull();
    });

    it('updateSchedule strips companyId so a schedule cannot be reassigned', async () => {
      databaseAdapter.findOne.mockResolvedValue(victimSchedule({ companyId: OWN }));

      await ReportSchedulingService.updateSchedule(
        'SCH-OWN',
        { reportType: 'x', companyId: 'COMP-ELSEWHERE' },
        OWN
      );

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
      const updateArg = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
      const fields = (updateArg && updateArg.$set) || updateArg;
      expect(fields).not.toHaveProperty('companyId');
    });
  });

  describe('the controller passes scope and refuses a scopeless caller', () => {
    it.each(SCOPED_ROLES)('%s gets a 404 on a foreign schedule', async (role) => {
      const res = makeRes();
      await reportScheduling.getScheduleById(
        req(role, { params: { scheduleId: 'SCH-VICTIM' } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
      expect(sent(res)).not.toContain('victim@victim-co.example');
    });

    it('refuses a non-platform caller with no company rather than passing undefined', async () => {
      // #1030: undefined reaching the service is read there as "platform
      // caller", so the guard would silently not happen.
      const res = makeRes();
      await reportScheduling.getScheduleById(
        req('manager', { params: { scheduleId: 'SCH-VICTIM' }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
      expect(databaseAdapter.findOne).not.toHaveBeenCalled();
    });

    it('passes null for a platform caller, preserving cross-company access', async () => {
      const res = makeRes();
      await reportScheduling.getScheduleById(
        req('super_admin', { params: { scheduleId: 'SCH-VICTIM' }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('refuses the update and delete paths too', async () => {
      const upRes = makeRes();
      await reportScheduling.updateSchedule(
        req('manager', { params: { scheduleId: 'SCH-VICTIM' }, body: { reportType: 'x' } }),
        upRes
      );
      expect(upRes.status).toHaveBeenCalledWith(404);

      const delRes = makeRes();
      await reportScheduling.deleteSchedule(
        req('manager', { params: { scheduleId: 'SCH-VICTIM' } }),
        delRes
      );
      expect(delRes.status).toHaveBeenCalledWith(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });
  });
});

describe('#1143 is a ROLE gate, and that is stated rather than implied', () => {
  it('all webhook routes now carry a hasRole gate', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'webhookRoutes.js'),
      'utf8'
    );

    const routeLines = src
      .split('\n')
      .filter((l) => /^router\.(get|post|put|patch|delete)\(/.test(l.trim()));

    expect(routeLines.length).toBeGreaterThan(10);
    expect(routeLines.filter((l) => !l.includes('hasRole'))).toEqual([]);
  });

  it('the three previously-ungated routes are specifically gated', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'webhookRoutes.js'),
      'utf8'
    );

    for (const route of ['/webhooks/:id/trigger', '/webhooks/:id/test', '/webhooks/retry-failed']) {
      const line = src.split('\n').find((l) => l.includes(`'${route}'`));
      expect(line).toBeDefined();
      expect(line).toContain('hasRole');
      // The rate limiter must survive — it is a separate control and the
      // reason these routes were singled out in the first place.
      expect(line).toContain('webhookTriggerRateLimit');
    }
  });

  it('records that a role gate is NOT an ownership check', () => {
    // Executable statement of the distinction, because #1094 showed that a
    // visible control stops the next reviewer looking for the missing one.
    // Company ownership in these handlers was closed by #1063; this change
    // narrows WHO can reach them and does nothing about WHOSE data they touch.
    // If the #1063 guard is ever removed, the role gate will not save it.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'webhookController.js'),
      'utf8'
    );

    expect(src).toMatch(/isCompanyScopeSatisfied|assertCompanyOwnership|resolveTargetCompanyId/);
  });
});

describe('documentEmbedding scoping (#1138)', () => {
  // Exercised through the route-level behaviour rather than by requiring the
  // controller here: its module graph pulls in tesseract and the vector
  // services, which makes a direct require slow enough to distort the suite.
  // The structural assertions below cover the three gaps, and the execution
  // check I ran separately confirmed every handler in the file still runs.
  it('all three gaps are closed in the source', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'documentEmbeddingController.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // 1. create no longer falls back to the client value.
    expect(code).not.toMatch(/req\.user\?\.companyId\s*\|\|\s*req\.body\.companyId/);

    // 2. the list no longer builds an unconstrained filter.
    expect(code).not.toMatch(/const filter = \{\};\s*\n\s*if \(companyId\) filter\.companyId/);

    // 3. the by-ID handler consults the company.
    const fnStart = code.indexOf('const getDocumentEmbeddingById');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = code.slice(fnStart, code.indexOf('\n};', fnStart));
    expect(fnBody).toMatch(/resolveTargetCompanyId|isPlatformRole/);
    expect(fnBody).toContain('companyId');

    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toContain('getDocumentEmbeddingById');
  });
});

describe('every touched file stays greppable', () => {
  it('no NUL bytes', () => {
    // A NUL byte I wrote into kycController.js made git classify it as binary,
    // so it vanished from every text search including a teammate's sweep.
    const fs = require('fs');
    const path = require('path');

    for (const rel of [
      'controllers/documentAuditController.js',
      'controllers/semanticSearchController.js',
      'controllers/documentEmbeddingController.js',
      'controllers/reportSchedulingController.js',
      'services/reportSchedulingService.js',
      'routes/v1/webhookRoutes.js'
    ]) {
      expect(fs.readFileSync(path.join(__dirname, '..', '..', rel)).includes(0)).toBe(false);
    }
  });
});
