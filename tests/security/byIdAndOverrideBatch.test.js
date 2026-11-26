/**
 * Regression tests for issues #1086, #1093, #1089, #1042 and #1041.
 *
 * Five issues, two patterns, one suite — grouped so the shared-helper property
 * is asserted once across all of them rather than in five near-identical files.
 *
 * WHAT THE AUDIT FOUND BEYOND THE REPORTS. The five issues name six handlers
 * between them. Auditing every `exports.*` in the four files found TWENTY-EIGHT
 * genuinely unscoped handlers, sixteen of them in valuationPartnerController
 * alone. That is reported on the issues rather than hidden in a diff, because a
 * PR that silently fixes five times what it claims is harder to review, not
 * easier.
 *
 * THE RECURRING SHAPE, now in its seventh and eighth file today: the list
 * endpoint was hardened and the by-ID handlers in the same file were not.
 *   #1086 listInvestors fixed by #852;        getInvestorById untouched
 *   #1042 getPartners  fixed by #857;         getPartner + 14 others untouched
 *   #1041 getModels    half-fixed by #854;    createModel, compareScenarios
 *   #1089 getQueue     scoped by role+assignment; getQueueItem not at all
 *
 * #1041 AND #1042 ARE HALF-FIXES, WHICH IS WHY THEY SURVIVED A SWEEP. #854 and
 * #857 both added the "a falsy company means nothing" guard and both KEPT the
 * `companyId || req.user?.companyId` override above it. Half a fix reads as a
 * whole one: the handler has a scoping comment, a guard, and an issue number.
 *
 * #1089 IS THE ASYMMETRY IN ITS SHARPEST FORM. getQueue 403s any role that is
 * not accountant or admin — founder included. The ROUTE admits founder to both
 * getQueue and getQueueItem. So a founder was refused the list and granted any
 * single item by id. Two endpoints over the same data disagreed about who may
 * read it, and the by-ID one lost.
 *
 * TWO DELIBERATE EXCEPTIONS TO "NULL TENANCY IS DENIED", both asserted here so
 * nobody later "corrects" them:
 *   - valuationPartner rows with companyId null are PLATFORM-WIDE partners,
 *     available to every tenant by design, which getPartners merges in on
 *     purpose. #970's deny-on-null is right for a cap-table row and wrong for a
 *     shared directory entry.
 *   - the accountant queue is a MARKETPLACE: accountants legitimately review
 *     409A valuations across tenants, so getQueueItem scopes them by assignment
 *     rather than by company. Imposing company scope on an accountant there
 *     would break legitimate access — the taxDocumentController/SPV.js trap.
 *
 * #1093's severity stands at full and I confirmed WHY rather than asserting it:
 * `/readiness` is on app.js's skip-list for BOTH global gates, so the router's
 * own authenticateToken is all that runs; and even unlisted, the global gate
 * cannot read path params at all (#1050). Two independent reasons there was no
 * mitigating control.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  query: jest.fn().mockResolvedValue({ results: [] }),
  insertRow: jest.fn().mockResolvedValue({}),
  updateRows: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  deleteRows: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  createTable: jest.fn().mockResolvedValue({})
}));

jest.mock('../../models/ValuationPartner', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findActive: jest.fn().mockResolvedValue([]),
  searchPartners: jest.fn().mockResolvedValue([]),
  create: jest.fn((d) => Promise.resolve(d)),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  addContact: jest.fn().mockResolvedValue({}),
  setPrimaryContact: jest.fn().mockResolvedValue({}),
  scheduleCall: jest.fn().mockResolvedValue({}),
  updateCallStatus: jest.fn().mockResolvedValue({}),
  addCommunication: jest.fn().mockResolvedValue({}),
  activate: jest.fn().mockResolvedValue({}),
  deactivate: jest.fn().mockResolvedValue({}),
  getPartnerSummary: jest.fn().mockResolvedValue({})
}));

jest.mock('../../models/FundraisingModel', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  create: jest.fn((d) => Promise.resolve(d)),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 })
}));

jest.mock('../../models/ModelScenario', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  create: jest.fn((d) => Promise.resolve(d))
}));

jest.mock('../../models/AccountantQueue', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 })
}));

jest.mock('../../models/Valuation409A', () => ({
  findOne: jest.fn().mockResolvedValue(null),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 })
}));

jest.mock('../../services/readinessScoreService', () => ({
  scoreDocuments: jest.fn().mockReturnValue({ score: 0 }),
  scoreFromCompanyData: jest.fn().mockReturnValue({ score: 50, criticalGaps: [], allGaps: [] })
}));

const investorDb = require('../../controllers/investorDatabaseController');
const readiness = require('../../controllers/readinessController');
const accountant = require('../../controllers/accountantController');
const partners = require('../../controllers/valuationPartnerController');
const fundraise = require('../../controllers/fundraiseModelController');

const zerodbService = require('../../services/zerodbService');
const ValuationPartner = require('../../models/ValuationPartner');
const ModelScenario = require('../../models/ModelScenario');
const AccountantQueue = require('../../models/AccountantQueue');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const INVESTOR_MARKER = 'victim-investor-contact-and-notes';
const PARTNER_MARKER = 'victim-partner-engagement-terms';
const SCENARIO_MARKER = 'victim-scenario-dilution-figures';
const QUEUE_MARKER = 'victim-409a-queue-detail';

const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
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

describe('investorDatabaseController.getInvestorById is company-scoped (#1086)', () => {
  const victimRow = { data: [{ row_id: 'r1', row_data: {
    investorId: 'INV-VICTIM',
    stakeholderId: 'INV-VICTIM',
    companyId: VICTIM,
    name: INVESTOR_MARKER,
    email: 'victim@victim-co.example',
    notes: INVESTOR_MARKER
  } }] };

  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.queryTable.mockResolvedValue(victimRow);
  });

  it.each(SCOPED_ROLES)("refuses a %s reading another company's investor", async (role) => {
    const res = makeRes();
    await investorDb.getInvestorById(req(role, { params: { id: 'INV-VICTIM' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(sent(res)).not.toContain(INVESTOR_MARKER);
    expect(sent(res)).not.toContain('victim@victim-co.example');
  });

  it('closes the stakeholderId FALLBACK path too, not just the investorId path', async () => {
    // Both lookups were unscoped. Fixing only the first would leave the hole
    // reachable by the same request, since the fallback runs when the first
    // returns nothing — which is exactly what a company filter now causes.
    zerodbService.queryTable
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce(victimRow);

    const res = makeRes();
    await investorDb.getInvestorById(req('founder', { params: { id: 'INV-VICTIM' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(sent(res)).not.toContain(INVESTOR_MARKER);
  });

  it("serves an investor in the caller's own company", async () => {
    zerodbService.queryTable.mockResolvedValue({ data: [{ row_id: 'r1', row_data: {
      investorId: 'INV-OWN', companyId: OWN, name: 'Fine', notes: 'x'
    } }] });

    const res = makeRes();
    await investorDb.getInvestorById(req('founder', { params: { id: 'INV-OWN' } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('refuses a caller with no company rather than falling back to a tenant', async () => {
    // The list handler used to fall back to a HARDCODED 'ainative-studio'
    // (#852), which is how a brand-new self-registered account read a real
    // customer's investor list. The by-ID path must not reintroduce that.
    const res = makeRes();
    await investorDb.getInvestorById(
      req('founder', { params: { id: 'INV-VICTIM' }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('enforces exact equality, not a ZeroDB prefix match', async () => {
    // 'ainative-studio' is a substring of 'ainative-studio-team' and both are
    // real neighbouring tenants, so the filter alone is not a guarantee (#875).
    zerodbService.queryTable.mockResolvedValue({ data: [{ row_id: 'r1', row_data: {
      investorId: 'INV-X', companyId: 'ainative-studio-team', notes: INVESTOR_MARKER
    } }] });

    const res = makeRes();
    await investorDb.getInvestorById(
      req('founder', { params: { id: 'INV-X' }, companyId: 'ainative-studio' }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(sent(res)).not.toContain(INVESTOR_MARKER);
  });

  it('withholds a row carrying no companyId rather than sharing it (#970)', async () => {
    zerodbService.queryTable.mockResolvedValue({ data: [{ row_id: 'r1', row_data: {
      investorId: 'INV-X', notes: INVESTOR_MARKER
    } }] });

    const res = makeRes();
    await investorDb.getInvestorById(req('founder', { params: { id: 'INV-X' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('readinessController.scoreCompany is company-scoped (#1093)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.query.mockResolvedValue({ results: [{ secret: 'victim-doc' }] });
  });

  it.each(SCOPED_ROLES)("refuses a %s scoring another company", async (role) => {
    const res = makeRes();
    await readiness.scoreCompany(req(role, { params: { companyId: VICTIM } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    // None of the four tables may be touched.
    expect(zerodbService.query).not.toHaveBeenCalled();
  });

  it("scores the caller's own company", async () => {
    const res = makeRes();
    await readiness.scoreCompany(req('founder', { params: { companyId: OWN } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(zerodbService.query).toHaveBeenCalled();
  });

  it('lets a platform caller score any company', async () => {
    const res = makeRes();
    await readiness.scoreCompany(
      req('super_admin', { params: { companyId: VICTIM }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('refuses a caller with no company scope', async () => {
    const res = makeRes();
    await readiness.scoreCompany(
      req('founder', { params: { companyId: VICTIM }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still answers 400 for a missing companyId rather than 403', async () => {
    const res = makeRes();
    await readiness.scoreCompany(req('founder', { params: {} }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('accountantController.getQueueItem mirrors its sibling (#1089)', () => {
  const victimItem = (o = {}) => ({
    queueId: 'Q-VICTIM',
    companyId: VICTIM,
    valuationId: 'VAL-1',
    status: 'queued',
    notes: QUEUE_MARKER,
    ...o
  });

  beforeEach(() => {
    jest.clearAllMocks();
    AccountantQueue.findOne.mockResolvedValue(victimItem());
  });

  it.each(['founder', 'manager', 'service_provider'])(
    "refuses a %s on another company's queue item",
    async (role) => {
      // getQueue 403s these roles outright; the route admitted them here. The
      // two endpoints now agree.
      const res = makeRes();
      await accountant.getQueueItem(req(role, { params: { queueId: 'Q-VICTIM' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(sent(res)).not.toContain(QUEUE_MARKER);
    }
  );

  it("serves a founder their OWN company's queue item", async () => {
    AccountantQueue.findOne.mockResolvedValue(victimItem({ companyId: OWN }));

    const res = makeRes();
    await accountant.getQueueItem(req('founder', { params: { queueId: 'Q-OWN' } }), res);

    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it('serves an accountant an UNASSIGNED item from any company', async () => {
    // The marketplace exception, asserted so it is not "corrected" later:
    // accountants legitimately review 409A valuations across tenants, and
    // getQueue scopes them by assignment rather than company. A company check
    // here would break legitimate access (the taxDocumentController/SPV.js
    // trap).
    AccountantQueue.findOne.mockResolvedValue(
      victimItem({ assignedAccountantId: null })
    );

    const res = makeRes();
    await accountant.getQueueItem(req('accountant', { params: { queueId: 'Q-VICTIM' } }), res);

    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it('serves an accountant an item assigned to THEM', async () => {
    AccountantQueue.findOne.mockResolvedValue(victimItem({ assignedAccountantId: 'u' }));

    const res = makeRes();
    await accountant.getQueueItem(req('accountant', { params: { queueId: 'Q-VICTIM' } }), res);

    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it("refuses an accountant an item assigned to a DIFFERENT accountant", async () => {
    AccountantQueue.findOne.mockResolvedValue(
      victimItem({ assignedAccountantId: 'someone-else' })
    );

    const res = makeRes();
    await accountant.getQueueItem(req('accountant', { params: { queueId: 'Q-VICTIM' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(sent(res)).not.toContain(QUEUE_MARKER);
  });

  it('serves super_admin anything', async () => {
    const res = makeRes();
    await accountant.getQueueItem(
      req('super_admin', { params: { queueId: 'Q-VICTIM' }, companyId: null }),
      res
    );

    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it('a foreign item and a missing one are indistinguishable', async () => {
    AccountantQueue.findOne.mockResolvedValue(victimItem());
    const foreign = makeRes();
    await accountant.getQueueItem(req('founder', { params: { queueId: 'Q-VICTIM' } }), foreign);

    AccountantQueue.findOne.mockResolvedValue(null);
    const missing = makeRes();
    await accountant.getQueueItem(req('founder', { params: { queueId: 'Q-NOSUCH' } }), missing);

    expect(sent(foreign)).toBe(sent(missing));
  });
});

describe('valuationPartner: override closed and by-ID scoped (#1042)', () => {
  const victimPartner = (o = {}) => ({
    partnerId: 'P-VICTIM',
    companyId: VICTIM,
    name: PARTNER_MARKER,
    status: 'active',
    contacts: [],
    ...o
  });

  beforeEach(() => {
    jest.clearAllMocks();
    ValuationPartner.findOne.mockResolvedValue(victimPartner());
    ValuationPartner.find.mockResolvedValue([]);
  });

  it('getPartners ignores a client companyId and uses the JWT', async () => {
    // #857 fixed the unscoped fallback and KEPT the override. Half a fix.
    await partners.getPartners(req('manager', { query: { companyId: VICTIM } }), makeRes());

    const companyScopedCall = ValuationPartner.find.mock.calls.find(
      ([f]) => f && f.companyId !== null
    );
    expect(companyScopedCall).toBeDefined();
    expect(companyScopedCall[0].companyId).toBe(OWN);
  });

  const byId = [
    'getPartner',
    'updatePartner',
    'addContact',
    'setPrimaryContact',
    'scheduleCall',
    'updateCallStatus',
    'addCommunication',
    'activatePartner',
    'deactivatePartner',
    'getPartnerSummary',
    'getUpcomingCalls'
  ];

  describe.each(byId)('%s', (handler) => {
    it.each(SCOPED_ROLES)("refuses a %s on another company's partner", async (role) => {
      const res = makeRes();
      await partners[handler](
        req(role, { params: { partnerId: 'P-VICTIM' }, body: { name: 'x', status: 'active' } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
      expect(sent(res)).not.toContain(PARTNER_MARKER);
    });

    it("serves the caller's own partner", async () => {
      ValuationPartner.findOne.mockResolvedValue(victimPartner({ companyId: OWN }));

      const res = makeRes();
      await partners[handler](
        req('manager', { params: { partnerId: 'P-OWN' }, body: { name: 'x', status: 'active' } }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('serves a PLATFORM-WIDE partner (null companyId) to any tenant', async () => {
      // The deliberate exception to #970's deny-on-null: these rows are shared
      // directory entries available to everyone, which getPartners merges in on
      // purpose. Denying them would break the feature, so the exception is
      // asserted rather than left to be rediscovered.
      ValuationPartner.findOne.mockResolvedValue(victimPartner({ companyId: null }));

      const res = makeRes();
      await partners[handler](
        req('manager', { params: { partnerId: 'P-GLOBAL' }, body: { name: 'x', status: 'active' } }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(404);
    });
  });

  it('updatePartner strips companyId so a partner cannot be reassigned', async () => {
    ValuationPartner.findOne.mockResolvedValue(victimPartner({ companyId: OWN }));

    await partners.updatePartner(
      req('manager', {
        params: { partnerId: 'P-OWN' },
        body: { name: 'ok', companyId: 'COMP-ELSEWHERE' }
      }),
      makeRes()
    );

    expect(ValuationPartner.updateOne).toHaveBeenCalled();
    const [, update] = ValuationPartner.updateOne.mock.calls[0];
    const fields = update.$set || update;
    expect(fields).not.toHaveProperty('companyId');
  });

  it('createPartner pins the company to the JWT', async () => {
    await partners.createPartner(
      req('manager', { body: { companyId: VICTIM, name: 'N', type: 'firm' } }),
      makeRes()
    );

    expect(ValuationPartner.create).toHaveBeenCalled();
    expect(ValuationPartner.create.mock.calls[0][0].companyId).toBe(OWN);
  });

  it('searchPartners excludes other tenants but keeps platform-wide rows', async () => {
    // The broadest leak in the file: no id to guess, no company term at all.
    ValuationPartner.searchPartners.mockResolvedValue([
      { partnerId: 'P-OWN', companyId: OWN },
      { partnerId: 'P-GLOBAL', companyId: null },
      { partnerId: 'P-VICTIM', companyId: VICTIM, name: PARTNER_MARKER }
    ]);

    const res = makeRes();
    await partners.searchPartners(req('manager', { query: {} }), res);

    const out = sent(res);
    expect(out).toContain('P-OWN');
    expect(out).toContain('P-GLOBAL');
    expect(out).not.toContain('P-VICTIM');
    expect(out).not.toContain(PARTNER_MARKER);
  });

  it('getActivePartners ignores the path param for a non-platform caller', async () => {
    // The company arrived as a PATH PARAM, which the global gate cannot read at
    // all (#1050) — so there was no mitigating control anywhere.
    await partners.getActivePartners(req('manager', { params: { companyId: VICTIM } }), makeRes());

    expect(ValuationPartner.findActive).toHaveBeenCalledWith(OWN);
  });
});

describe('fundraiseModel: override closed and plural ids checked (#1041)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('getModels ignores a client companyId and uses the JWT', async () => {
    const FundraisingModel = require('../../models/FundraisingModel');
    FundraisingModel.find.mockResolvedValue([]);

    await fundraise.getModels(req('manager', { query: { companyId: VICTIM } }), makeRes());

    const [filter] = FundraisingModel.find.mock.calls[0];
    expect(filter.companyId).toBe(OWN);
  });

  it('createModel pins the company to the JWT', async () => {
    const FundraisingModel = require('../../models/FundraisingModel');

    await fundraise.createModel(
      req('manager', {
        body: {
          companyId: VICTIM,
          name: 'M',
          modelType: 'priced_round',
          baseCapTable: { shares: 1 },
          financing: { amount: 1 }
        }
      }),
      makeRes()
    );

    expect(FundraisingModel.create).toHaveBeenCalled();
    expect(FundraisingModel.create.mock.calls[0][0].companyId).toBe(OWN);
  });

  it('createModel refuses a scopeless caller', async () => {
    const res = makeRes();
    await fundraise.createModel(
      req('manager', {
        body: {
          name: 'M',
          modelType: 'priced_round',
          baseCapTable: { shares: 1 },
          financing: { amount: 1 }
        },
        companyId: null
      }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('compareScenarios refuses a list containing a FOREIGN scenario', async () => {
    // The plural-key shape from #1019's batchGetMetrics: the shared gate reads
    // only a singular `companyId`, so a list of ids is invisible to it.
    ModelScenario.findOne
      .mockResolvedValueOnce({ scenarioId: 'S-OWN', companyId: OWN })
      .mockResolvedValueOnce({ scenarioId: 'S-VICTIM', companyId: VICTIM, note: SCENARIO_MARKER });

    const res = makeRes();
    await fundraise.compareScenarios(
      req('manager', { body: { scenarioIds: ['S-OWN', 'S-VICTIM'] } }),
      res
    );

    // Refuses the whole request rather than silently dropping the foreign id —
    // a comparison built from a quietly-reduced set would present a misleading
    // result as a complete one.
    expect(res.status).toHaveBeenCalledWith(403);
    expect(sent(res)).not.toContain(SCENARIO_MARKER);
  });

  it('compareScenarios allows a list entirely within the caller\'s company', async () => {
    ModelScenario.findOne
      .mockResolvedValueOnce({ scenarioId: 'S1', companyId: OWN, results: {} })
      .mockResolvedValueOnce({ scenarioId: 'S2', companyId: OWN, results: {} });

    const res = makeRes();
    await fundraise.compareScenarios(
      req('manager', { body: { scenarioIds: ['S1', 'S2'] } }),
      res
    );

    expect(res.status).not.toHaveBeenCalledWith(403);
  });

  it('compareScenarios still answers 400 for a too-short list, not 403', async () => {
    const res = makeRes();
    await fundraise.compareScenarios(req('manager', { body: { scenarioIds: ['S1'] } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('the half-fix pattern is gone from both files (#1041, #1042)', () => {
  it.each([
    ['fundraiseModelController', 'controllers/fundraiseModelController.js'],
    ['valuationPartnerController', 'controllers/valuationPartnerController.js'],
    ['investorDatabaseController', 'controllers/investorDatabaseController.js'],
    ['readinessController', 'controllers/readinessController.js']
  ])('%s no longer reads companyId straight off the request', (_name, rel) => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

    // Strip comments FIRST. Three times today a textual assertion matched my
    // own prose quoting the removed line, reporting the fix as the bug.
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // The bug shape is specifically a CLIENT-SUPPLIED companyId from the body
    // or query falling back to the JWT, which lets any caller name another
    // tenant. Matched narrowly on those two sources.
    //
    // Deliberately NOT matching a bare `companyId || req.user?.companyId`:
    // getActivePartners legitimately reads `req.params.companyId ||
    // req.user?.companyId` INSIDE an isPlatformRole branch, which is the
    // correct shape for a path-param route (resolveTargetCompanyId cannot help
    // there — it reads body and query only). My first version of this
    // assertion flagged that line, which would have pressured me to rewrite
    // correct code to satisfy a too-broad test. A guard that cannot
    // distinguish the bug from its fix is worse than no guard.
    expect(code).not.toMatch(/req\.body\.companyId\s*\|\|/);
    expect(code).not.toMatch(/req\.query\.companyId\s*\|\|/);

    // And the destructure-then-fall-back form, which is how #854 and #857 both
    // spelled it: `const { companyId } = req.query` followed by
    // `companyId || req.user`.
    const destructuresFromRequest =
      /const\s*\{[^}]*\bcompanyId\b[^}]*\}\s*=\s*req\.(body|query)/.test(code);
    if (destructuresFromRequest) {
      expect(code).not.toMatch(/(?<!params\.)\bcompanyId\s*\|\|\s*req\.user/);
    }

    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toMatch(/exports\.|module\.exports|^async function/m);
  });

  it('every touched file stays greppable — no NUL bytes', () => {
    // A NUL byte I wrote into kycController.js made git classify it as binary,
    // so it vanished from every text search including a teammate's role-literal
    // sweep. Neither matching an identifier nor matching a value survives a
    // file the tooling will not read.
    const fs = require('fs');
    const path = require('path');

    for (const rel of [
      'controllers/investorDatabaseController.js',
      'controllers/readinessController.js',
      'controllers/accountantController.js',
      'controllers/valuationPartnerController.js',
      'controllers/fundraiseModelController.js'
    ]) {
      expect(fs.readFileSync(path.join(__dirname, '..', '..', rel)).includes(0)).toBe(false);
    }
  });
});
