/**
 * Issues #910 / #1053 — `controllers/waterfallAnalysisController.js` had NO
 * company-ownership check in any of its eleven handlers.
 *
 * The router gates roles (`hasRole(['super_admin','admin','founder','manager'])`)
 * but role is not tenancy: a `founder` at company A satisfied every route guard
 * and then read, ran, edited, cloned, exported, finalized, archived or deleted
 * company B's waterfall analyses by id.
 *
 * A waterfall analysis is the model of who gets paid what at an exit —
 * liquidation preferences, participation caps, seniority, per-share-class
 * proceeds. `exportResults` returns the whole thing, `companyId` included, as
 * JSON or CSV.
 *
 * ## The three distinct shapes here, not one
 *
 * 1. BY-ID IDOR (9 handlers). `databaseAdapter.findById`/`findByIdAndUpdate`/
 *    `findByIdAndDelete` on `req.params.id` with no comparison to the caller's
 *    company.
 *
 * 2. `compareScenarios` — a clean exfiltration primitive, and the reason #910
 *    singles it out. It takes `scenarioIds` in the POST BODY and queries
 *    `{ _id: { $in: scenarioIds } }`, so one request returns many foreign
 *    analyses at once. The global `verifyCompanyAccess` gate cannot help: there
 *    is no companyId parameter anywhere in the request for it to read.
 *
 * 3. WRITE-SIDE PLANTING. `createAnalysis` took `companyId` straight from
 *    `req.body`, so a caller could create an analysis inside another company —
 *    which then legitimately belongs to that tenant and passes every later
 *    ownership check. Planting is worse than reading, and is the mirror the
 *    read-side sweeps (#897/#898/#899/#900/#904/#908/#909) kept leaving open.
 *
 * Every case below asserts BOTH that the foreign caller is refused AND that the
 * underlying data operation never ran — a 403 returned after the write already
 * landed is not a fix.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  aggregate: jest.fn()
}));

jest.mock('../../services/waterfallAnalysisService', () => ({
  calculateWaterfall: jest.fn(() => ({
    results: [], shareClassResults: [], summary: { totalDistributed: 0 }
  })),
  compareScenarios: jest.fn((analyses) => analyses.map((a) => ({
    analysisId: a.analysisId, exitValuation: a.exitValuation || 0
  }))),
  generateWaterfallChart: jest.fn(() => ({ chart: 'data' }))
}));

const controller = require('../../controllers/waterfallAnalysisController');
const databaseAdapter = require('../../services/databaseAdapter');
const waterfallService = require('../../services/waterfallAnalysisService');

const VICTIM_CO = 'victim-company';
const ATTACKER_CO = 'attacker-company';
const ANALYSIS_ID = 'row-victim-waterfall';

const mkRes = () => {
  const res = { statusCode: null, body: null, headers: {}, sent: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.sent = b; return res; });
  res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
  return res;
};

const ATTACKER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkReq = (user, extra = {}) => ({
  params: { id: ANALYSIS_ID },
  query: {},
  body: {},
  user,
  ...extra
});

const victimAnalysis = () => ({
  _id: ANALYSIS_ID,
  row_id: ANALYSIS_ID,
  analysisId: 'WF-VICTIM1',
  companyId: VICTIM_CO,
  scenarioName: 'Victim Series B exit',
  exitValuation: 50000000,
  exitType: 'acquisition',
  netProceeds: 48000000,
  status: 'calculated',
  shareClasses: [{ name: 'Series A', preferenceAmount: 5000000, totalShares: 1000000 }],
  shareClassResults: [{ shareClassName: 'Series A', totalProceeds: 12000000, percentageOfExit: 24 }],
  summary: { totalDistributed: 48000000, totalToPreferred: 12000000 }
});

/** Every mutation/read entry point the adapter exposes to this controller. */
const assertNoDataOperation = () => {
  expect(databaseAdapter.create).not.toHaveBeenCalled();
  expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
};

describe('#910/#1053 — waterfall by-id handlers refuse a foreign company', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimAnalysis());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(victimAnalysis());
    databaseAdapter.findByIdAndDelete.mockResolvedValue(victimAnalysis());
    databaseAdapter.create.mockImplementation(async (m, d) => ({ ...d, _id: 'row-new' }));
    databaseAdapter.find.mockResolvedValue([]);
  });

  const readHandlers = [
    ['getAnalysis', 'getAnalysis'],
    ['getVisualizationData', 'getVisualizationData'],
    ['exportResults', 'exportResults']
  ];

  it.each(readHandlers)('%s refuses a foreign analysis', async (_name, fn) => {
    const res = mkRes();
    await controller[fn](mkReq(ATTACKER), res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    // The exit model must not come back in any envelope.
    const leaked = JSON.stringify(res.body || '') + String(res.sent || '');
    expect(leaked).not.toContain(VICTIM_CO);
    expect(leaked).not.toContain('Victim Series B exit');
    expect(leaked).not.toContain('48000000');
  });

  const writeHandlers = [
    ['runAnalysis', 'runAnalysis'],
    ['updateAnalysis', 'updateAnalysis'],
    ['deleteAnalysis', 'deleteAnalysis'],
    ['cloneAnalysis', 'cloneAnalysis'],
    ['finalizeAnalysis', 'finalizeAnalysis'],
    ['archiveAnalysis', 'archiveAnalysis']
  ];

  it.each(writeHandlers)('%s refuses a foreign analysis AND does not write', async (_name, fn) => {
    const res = mkRes();
    await controller[fn](mkReq(ATTACKER, { body: { exitValuation: 1 } }), res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    // A 403 returned after the write landed is not a fix.
    assertNoDataOperation();
  });

  it.each([...readHandlers, ...writeHandlers])(
    '%s still works for the legitimate owner',
    async (_name, fn) => {
      const res = mkRes();
      await controller[fn](mkReq(OWNER, { body: { scenarioName: 'ok' } }), res);

      // The fix must narrow access, not break the feature.
      expect(res.statusCode).toBeLessThan(400);
    }
  );

  it.each([...readHandlers, ...writeHandlers])(
    '%s refuses a caller with no company scope',
    async (_name, fn) => {
      // #970: tenancy that cannot be established is denied, not assumed.
      const res = mkRes();
      await controller[fn](mkReq(SCOPELESS), res);

      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    }
  );

  it('lets a platform role act across companies deliberately', async () => {
    // Narrowing access is the goal; breaking platform administration is not.
    const res = mkRes();
    await controller.getAnalysis(mkReq(PLATFORM), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.companyId).toBe(VICTIM_CO);
  });

  it('still 404s a genuinely missing analysis rather than 403', async () => {
    databaseAdapter.findById.mockResolvedValue(null);
    const res = mkRes();
    await controller.getAnalysis(mkReq(OWNER), res);

    expect(res.statusCode).toBe(404);
  });
});

describe('#910 — compareScenarios cannot exfiltrate foreign analyses', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.create.mockImplementation(async (m, d) => ({ ...d, _id: 'row-new' }));
  });

  it('does not return another company analyses named in the body', async () => {
    // The clean primitive #910 singles out: ids come from the POST body and the
    // query was `{ _id: { $in: scenarioIds } }` with no company filter, so one
    // request returned MANY foreign analyses. The global verifyCompanyAccess
    // gate is blind here — there is no companyId parameter to read.
    databaseAdapter.find.mockResolvedValue([
      victimAnalysis(),
      { ...victimAnalysis(), _id: 'row-victim-2', analysisId: 'WF-VICTIM2' }
    ]);

    const res = mkRes();
    await controller.compareScenarios(
      mkReq(ATTACKER, { body: { scenarioIds: [ANALYSIS_ID, 'row-victim-2'] } }),
      res
    );

    const leaked = JSON.stringify(res.body || '');
    expect(leaked).not.toContain('WF-VICTIM1');
    expect(leaked).not.toContain('WF-VICTIM2');
    expect(leaked).not.toContain(VICTIM_CO);
  });

  it('scopes the underlying query to the caller company', async () => {
    databaseAdapter.find.mockResolvedValue([]);
    const res = mkRes();
    await controller.compareScenarios(
      mkReq(ATTACKER, { body: { scenarioIds: ['a', 'b'] } }),
      res
    );

    // Filtering after the read is acceptable only if nothing foreign is
    // returned; scoping the query itself is better and is what we assert.
    if (databaseAdapter.find.mock.calls.length > 0) {
      const [, query] = databaseAdapter.find.mock.calls[0];
      expect(query.companyId).toBe(ATTACKER_CO);
    }
  });

  it('does not let a mixed id list leak the foreign half', async () => {
    // Partial ownership must not grant the whole comparison: an attacker who
    // owns one scenario could otherwise pair it with a victim's.
    databaseAdapter.find.mockResolvedValue([
      { ...victimAnalysis(), _id: 'mine', analysisId: 'WF-MINE', companyId: ATTACKER_CO, scenarioName: 'mine' },
      victimAnalysis()
    ]);

    const res = mkRes();
    await controller.compareScenarios(
      mkReq(ATTACKER, { body: { scenarioIds: ['mine', ANALYSIS_ID] } }),
      res
    );

    const leaked = JSON.stringify(res.body || '');
    expect(leaked).not.toContain('WF-VICTIM1');
    expect(leaked).not.toContain(VICTIM_CO);
  });

  it('still compares the caller own scenarios', async () => {
    const mine = (id) => ({
      ...victimAnalysis(), _id: id, analysisId: `WF-${id}`, companyId: ATTACKER_CO
    });
    databaseAdapter.find.mockResolvedValue([mine('a'), mine('b')]);

    const res = mkRes();
    await controller.compareScenarios(
      mkReq(ATTACKER, { body: { scenarioIds: ['a', 'b'] } }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.comparison).toHaveLength(2);
  });

  it('refuses a caller with no company scope', async () => {
    databaseAdapter.find.mockResolvedValue([victimAnalysis(), victimAnalysis()]);
    const res = mkRes();
    await controller.compareScenarios(
      mkReq(SCOPELESS, { body: { scenarioIds: ['a', 'b'] } }),
      res
    );

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body || '')).not.toContain(VICTIM_CO);
  });

  it('still validates the id count before anything else', async () => {
    const res = mkRes();
    await controller.compareScenarios(mkReq(ATTACKER, { body: { scenarioIds: ['only-one'] } }), res);

    expect(res.statusCode).toBe(400);
  });
});

describe('#910/#1053 — write-side planting is blocked', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.create.mockImplementation(async (m, d) => ({ ...d, _id: 'row-new' }));
    databaseAdapter.findById.mockResolvedValue(victimAnalysis());
    databaseAdapter.find.mockResolvedValue([]);
  });

  it('createAnalysis ignores a companyId in the body and pins the caller own', async () => {
    // Planting is worse than reading: the row then legitimately belongs to the
    // victim's tenant and passes every later ownership check.
    const res = mkRes();
    await controller.createAnalysis(
      mkReq(ATTACKER, {
        body: { companyId: VICTIM_CO, exitValuation: 1000, exitType: 'acquisition' }
      }),
      res
    );

    expect(databaseAdapter.create).toHaveBeenCalled();
    const [, written] = databaseAdapter.create.mock.calls[0];
    expect(written.companyId).toBe(ATTACKER_CO);
  });

  it('createAnalysis refuses a scopeless caller rather than creating an untenanted row', async () => {
    const res = mkRes();
    await controller.createAnalysis(
      mkReq(SCOPELESS, { body: { exitValuation: 1000, exitType: 'acquisition' } }),
      res
    );

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('createAnalysis still lets a platform role target a company deliberately', async () => {
    const res = mkRes();
    await controller.createAnalysis(
      mkReq(PLATFORM, {
        body: { companyId: VICTIM_CO, exitValuation: 1000, exitType: 'acquisition' }
      }),
      res
    );

    const [, written] = databaseAdapter.create.mock.calls[0];
    expect(written.companyId).toBe(VICTIM_CO);
  });

  it('updateAnalysis cannot reassign an analysis to another company', async () => {
    // The reassignment half: the ownership check answers "may this caller edit
    // this analysis?", not "may they change which company owns it?".
    const res = mkRes();
    await controller.updateAnalysis(
      mkReq(OWNER, { body: { companyId: ATTACKER_CO, exitValuation: 2000 } }),
      res
    );

    if (databaseAdapter.findByIdAndUpdate.mock.calls.length > 0) {
      const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(update.companyId).not.toBe(ATTACKER_CO);
    }
  });

  it('cloneAnalysis keeps the clone in the caller own company', async () => {
    const res = mkRes();
    await controller.cloneAnalysis(mkReq(OWNER, { body: {} }), res);

    expect(databaseAdapter.create).toHaveBeenCalled();
    const [, written] = databaseAdapter.create.mock.calls[0];
    expect(written.companyId).toBe(VICTIM_CO);
  });
});

describe('#910/#1053 — the list endpoint is scoped', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.find.mockResolvedValue([]);
  });

  it('constrains the query to the caller company when none is given', async () => {
    // getAnalyses built its query from req.query only, so omitting companyId
    // listed EVERY company's analyses.
    const res = mkRes();
    await controller.getAnalyses(mkReq(ATTACKER, { query: {} }), res);

    expect(databaseAdapter.find).toHaveBeenCalled();
    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query.companyId).toBe(ATTACKER_CO);
  });

  it('ignores a foreign companyId in the query string', async () => {
    const res = mkRes();
    await controller.getAnalyses(mkReq(ATTACKER, { query: { companyId: VICTIM_CO } }), res);

    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query.companyId).toBe(ATTACKER_CO);
  });

  it('refuses a scopeless caller rather than listing every company', async () => {
    const res = mkRes();
    await controller.getAnalyses(mkReq(SCOPELESS, { query: {} }), res);

    if (res.statusCode && res.statusCode >= 400) {
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    } else {
      // If it answers 200 it must be an empty list, never an unscoped read.
      expect(res.body).toEqual([]);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    }
  });

  it('preserves the other filters alongside the company scope', async () => {
    const res = mkRes();
    await controller.getAnalyses(
      mkReq(OWNER, { query: { exitType: 'ipo', status: 'calculated' } }),
      res
    );

    const [, query] = databaseAdapter.find.mock.calls[0];
    expect(query.companyId).toBe(VICTIM_CO);
    expect(query.exitType).toBe('ipo');
    expect(query.status).toBe('calculated');
  });
});

describe('#910 — the CSV export path is covered too', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimAnalysis());
  });

  it('does not emit a foreign analysis as CSV', async () => {
    // exportResults has two output paths and the CSV one uses res.send, so a
    // check that only guards the JSON branch would leave this open.
    const res = mkRes();
    await controller.exportResults(
      mkReq(ATTACKER, { query: { format: 'csv' } }),
      res
    );

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(String(res.sent || '')).not.toContain('Series A');
    expect(String(res.sent || '')).not.toContain('12000000');
  });

  it('still emits the owner own analysis as CSV', async () => {
    const res = mkRes();
    await controller.exportResults(
      mkReq(OWNER, { query: { format: 'csv' } }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(String(res.sent || '')).toContain('Series A');
  });
});

describe('#910/#1053 — the guard is applied uniformly, not per-handler', () => {
  it('every by-id handler goes through the shared ownership helper', () => {
    // #984: the drift that keeps reopening these holes comes from each handler
    // re-deriving the comparison. Asserted structurally so a newly added
    // handler that forgets the check is visible.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'waterfallAnalysisController.js'),
      'utf8'
    );

    expect(src).toMatch(/require\(['"]\.\.\/middleware\/companyScope['"]\)/);

    // The single legitimate raw by-id read is the one INSIDE the shared
    // resolver — that is where the authorization is attached. Exactly one may
    // exist: a second means some handler is reading by the request id on its
    // own, which is the bug shape this suite exists for.
    const rawById = src.match(/databaseAdapter\.findById\(\s*'WaterfallAnalysis',\s*req\.params\.id/g) || [];
    expect(rawById).toHaveLength(1);
    // ...and it must be the resolver's, identified by the helper that follows
    // it rather than by line number.
    const resolver = src.slice(src.indexOf('const resolveOwnedAnalysis'));
    const resolverBody = resolver.slice(0, resolver.indexOf('\n};') + 3);
    expect(resolverBody).toMatch(/databaseAdapter\.findById\(\s*'WaterfallAnalysis',\s*req\.params\.id/);
    expect(resolverBody).toMatch(/assertCompanyOwnership\(req, res, analysis\)/);

    // Every exported handler must either resolve through the helper or resolve
    // the caller's company explicitly (the list and compare endpoints, which
    // are not by-id). None may do neither.
    const handlerNames = [...src.matchAll(/^exports\.(\w+) = async/gm)].map((m) => m[1]);
    expect(handlerNames.length).toBeGreaterThanOrEqual(11);
    for (const name of handlerNames) {
      const start = src.indexOf(`exports.${name} = async`);
      const next = src.indexOf('\nexports.', start + 1);
      const body = next === -1 ? src.slice(start) : src.slice(start, next);
      const guarded = /resolveOwnedAnalysis\(req, res\)/.test(body)
        || /resolveTargetCompanyId\(req\)/.test(body);
      expect(guarded).toBe(true);
    }
  });
});
