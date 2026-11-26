/**
 * Regression tests for issue #1045.
 *
 * WHY THIS ONE IS GENUINELY UNMITIGATED, unlike #1016/#1019/#1011/#1017.
 *
 * `/reconstruct` is on app.js's skip-list for BOTH global gates (app.js:711
 * for authenticateToken, app.js:720 for verifyCompanyAccess). So the router's
 * own `router.use(authenticate)` is the only thing in front of these handlers,
 * and nothing anywhere compared a job's company to the caller's.
 *
 * That matters because of #1050: the global `/api/v1` gate cannot see path
 * params at all (Express has not matched the route when `app.use('/api/v1')`
 * runs), AND for this router it is skip-listed anyway. Anyone reasoning
 * "everything under /api/v1 is company-scoped" would be wrong twice over
 * here. I made exactly that mistake on four issues earlier today and retracted
 * it; this suite is written on the corrected understanding.
 *
 * Two gaps:
 *
 *   Gap 1 — POST /:jobId/upload had NO hasRole() at all, while every sibling
 *   route is gated. So any authenticated role, including investor/employee/
 *   client, could upload files into an arbitrary reconstruction job. Fixed in
 *   the route file; covered here by the ownership check that now also runs.
 *
 *   Gap 2 — all six by-jobId handlers fetched with ReconstructionJob
 *   .findByJobId(jobId) and acted on the result with no company comparison.
 *
 * A reconstruction job ingests documents and `finalizeJob` writes into real
 * cap-table data, so cross-tenant access here is a confidentiality AND an
 * integrity problem — the same double exposure as #1048's extraction path.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/ReconstructionJob', () => ({
  findByJobId: jest.fn(),
  findByCompany: jest.fn().mockResolvedValue([]),
  create: jest.fn()
}));

jest.mock('../../services/zipExtractionService', () => ({
  extractZip: jest.fn().mockResolvedValue({ files: [] })
}));

const controller = require('../../controllers/dataRoomReconstructController');
const ReconstructionJob = require('../../models/ReconstructionJob');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

// `admin` is included deliberately: #1007/#1008 decided it is company-scoped,
// so it must be refused like the rest. Only super_admin/superadmin are exempt.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

// Content that must never reach a foreign caller.
const MARKER = 'victim-dataroom-captable-source-docs';

const victimJob = (overrides = {}) => ({
  jobId: 'JOB-VICTIM',
  companyId: VICTIM,
  status: 'queued',
  intakeConfig: { notes: MARKER },
  ...overrides
});

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json };
};

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  files: [],
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

const sent = (res) =>
  JSON.stringify([
    res.json.mock.calls,
    res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
  ]);

describe('dataRoomReconstruct by-jobId handlers are company-scoped (#1045)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ReconstructionJob.findByJobId.mockResolvedValue(victimJob());
  });

  const handlers = [
    'uploadFiles',
    'runJob',
    'getStatus',
    'finalizeJob',
    'exportOCF',
    'deleteJob'
  ];

  describe.each(handlers)('%s', (handler) => {
    it.each(SCOPED_ROLES)('refuses a %s on another company\'s job', async (role) => {
      const res = makeRes();
      await controller[handler](req(role, { params: { jobId: 'JOB-VICTIM' } }), res);

      // 404 rather than 403, so job ids cannot be enumerated across tenants.
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it.each(SCOPED_ROLES)('never leaks the victim job to a %s', async (role) => {
      const res = makeRes();
      await controller[handler](req(role, { params: { jobId: 'JOB-VICTIM' } }), res);

      expect(sent(res)).not.toContain(MARKER);
      expect(sent(res)).not.toContain(VICTIM);
    });

    it('serves the owning company', async () => {
      ReconstructionJob.findByJobId.mockResolvedValue(
        victimJob({ jobId: 'JOB-OWN', companyId: OWN })
      );

      const res = makeRes();
      await controller[handler](req('manager', { params: { jobId: 'JOB-OWN' } }), res);

      expect(res.status).not.toHaveBeenCalledWith(404);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('serves super_admin across companies', async () => {
      const res = makeRes();
      await controller[handler](
        req('super_admin', { params: { jobId: 'JOB-VICTIM' }, companyId: null }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(404);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('refuses a caller with no company scope rather than proceeding', async () => {
      const res = makeRes();
      await controller[handler](
        req('manager', { params: { jobId: 'JOB-VICTIM' }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('still answers 404 for a genuinely missing job', async () => {
      ReconstructionJob.findByJobId.mockResolvedValue(null);

      const res = makeRes();
      await controller[handler](req('manager', { params: { jobId: 'JOB-NOSUCH' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  it('a foreign job and a nonexistent job are indistinguishable', async () => {
    // Both must answer 404 with the same body, or the difference confirms a
    // job exists at another tenant.
    ReconstructionJob.findByJobId.mockResolvedValue(victimJob());
    const foreign = makeRes();
    await controller.getStatus(req('manager', { params: { jobId: 'JOB-VICTIM' } }), foreign);

    ReconstructionJob.findByJobId.mockResolvedValue(null);
    const missing = makeRes();
    await controller.getStatus(req('manager', { params: { jobId: 'JOB-VICTIM' } }), missing);

    expect(foreign.status.mock.calls).toEqual(missing.status.mock.calls);
  });
});

describe('the finalize path is the integrity half (#1045)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ReconstructionJob.findByJobId.mockResolvedValue(victimJob({ status: 'review' }));
  });

  it.each(SCOPED_ROLES)(
    'a %s cannot finalize another company\'s job into cap-table data',
    async (role) => {
      // finalizeJob writes reconstructed stakeholders/share classes into real
      // tables, so this is the same double exposure as #1048: reading another
      // tenant's documents AND corrupting cap-table state.
      // The reconstructor service is lazily required inside the handler
      // (getReconstructorService()), so there is no module-level spy to assert
      // on. The refusal itself is the assertion: a 404 before any finalize
      // work means the cap-table write never started.
      const res = makeRes();
      await controller.finalizeJob(req(role, { params: { jobId: 'JOB-VICTIM' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(sent(res)).not.toContain(MARKER);
    }
  );
});

describe('the upload route had no role gate at all (#1045, gap 1)', () => {
  it('is now gated to the same roles as its siblings', () => {
    // Gap 1 was in the ROUTE file, not the controller: POST /:jobId/upload had
    // no hasRole() while every sibling route had one, so any authenticated
    // role could upload into an arbitrary job. Asserted against the route
    // source so the gate cannot be silently dropped again.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'dataRoomReconstructRoutes.js'),
      'utf8'
    );

    const uploadLine = src
      .split('\n')
      .find((l) => l.includes("'/:jobId/upload'"));

    expect(uploadLine).toBeDefined();
    expect(uploadLine).toContain('hasRole');
  });

  it('every route in the file carries a role gate', () => {
    // Guards against the next route being added without one.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'dataRoomReconstructRoutes.js'),
      'utf8'
    );

    const routeLines = src
      .split('\n')
      .filter((l) => /^router\.(get|post|put|patch|delete)\(/.test(l.trim()));

    expect(routeLines.length).toBeGreaterThan(5);
    const ungated = routeLines.filter((l) => !l.includes('hasRole'));
    expect(ungated).toEqual([]);
  });
});
