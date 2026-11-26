/**
 * Regression tests for #894 (equity-plans half) and #1040.
 *
 * #894 — THE LIST-FIXED/BY-ID-MISSED ASYMMETRY FOR THE NINTH TIME TODAY. The
 * list handler was correctly scoped; all three by-ID handlers acted on
 * `req.params.id` with no company term. The valuation-partners half of this
 * issue was closed separately in #1128; this file needed its own audit rather
 * than being assumed equivalent, because whether a null companyId means
 * "global by design" or "indeterminable tenancy" is a PER-TABLE judgement.
 * For equity plans it is the latter, so #970's deny-on-null is correct here —
 * unlike valuationPartner, where null means a shared platform-wide row and
 * denying it would hide real data.
 *
 * `createEquityPlan` also read `req.user?.companyId || req.body.companyId`,
 * falling back to the CLIENT value for a caller with no company. Not in the
 * issue; found by auditing every handler.
 *
 * #1040 — AGENT MEMORY IS TENANT DATA, AND companyId SELECTS THE NAMESPACE.
 *
 * I checked whether a company check was even the right control before adding
 * one. Agent memory could plausibly be keyed per-agent or per-user, in which
 * case a company filter would be the wrong axis entirely — the mistake avoided
 * on Mercury's userId-scoped reads and on #1089's accountant marketplace queue,
 * where imposing company scope would have BROKEN legitimate access. It is not
 * the case here. `agentMemoryService.buildNamespace` reads:
 *
 *     if (companyId) namespace = DEFAULT_NAMESPACE + '_' + companyId;
 *
 * so a client-supplied companyId picks the namespace read from or written into.
 *
 * THE WRITE DIRECTION IS WORSE THAN THE READ. `storeMemory` with a foreign
 * companyId plants content inside that tenant's namespace, which an AI feature
 * then recalls as its own context. That is context injection into another
 * tenant's agent, not just a data leak.
 *
 * All 14 routes are gated hasRole(['super_admin','admin']) — which mattered
 * before #1007 and does not now. `admin` is company-scoped as of d29647d, so a
 * plain admin at any company could reach every company's store. A role gate
 * proves the caller is an admin SOMEWHERE, never HERE.
 *
 * The two corpus handlers take the company as a PATH PARAM, which the global
 * gate cannot read at all (#1050), and their `isValidObjectId` check validates
 * the SHAPE of the id and never the caller's right to it — a well-formed
 * foreign id passed cleanly.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  find: jest.fn().mockResolvedValue([]),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0)
}));

jest.mock('../../services/agentMemoryService', () => ({
  storeMemory: jest.fn().mockResolvedValue({ id: 'm1' }),
  getMemories: jest.fn().mockResolvedValue({ memories: [], totalCount: 0 }),
  searchMemories: jest.fn().mockResolvedValue({ results: [] }),
  getCorpusMemories: jest.fn().mockResolvedValue({ memories: [] }),
  getCorpusStats: jest.fn().mockResolvedValue({ count: 0 }),
  pinMemory: jest.fn().mockResolvedValue({}),
  unpinMemory: jest.fn().mockResolvedValue({}),
  getPinnedMemories: jest.fn().mockResolvedValue({ memories: [] })
}));

jest.mock('../../utils/inputSanitizer', () => ({
  isValidObjectId: jest.fn().mockReturnValue(true),
  sanitizeString: jest.fn((v) => v)
}));

const equityPlan = require('../../controllers/equityPlanController');
const agentMemory = require('../../controllers/agentMemoryController');
const databaseAdapter = require('../../services/databaseAdapter');
const agentMemoryService = require('../../services/agentMemoryService');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const PLAN_MARKER = 'victim-equity-plan-pool-and-terms';
const MEMORY_MARKER = 'victim-agent-recalled-context';

// `admin` included: #1007 (d29647d) confined it to its own company. These
// routes are admin-gated, which is exactly why that narrowing matters here.
const SCOPED_ROLES = ['admin', 'founder', 'manager'];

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

describe('equityPlan by-ID handlers are company-scoped (#894)', () => {
  const victimPlan = (o = {}) => ({
    _id: 'EP-VICTIM',
    planId: 'EP-VICTIM',
    companyId: VICTIM,
    name: PLAN_MARKER,
    totalShares: 1000000,
    ...o
  });

  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimPlan());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ matchedCount: 1 });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ deletedCount: 1 });
  });

  const handlers = ['getEquityPlanById', 'updateEquityPlan', 'deleteEquityPlan'];

  describe.each(handlers)('%s', (handler) => {
    it.each(SCOPED_ROLES)("refuses a %s on another company's plan", async (role) => {
      const res = makeRes();
      await equityPlan[handler](req(role, { params: { id: 'EP-VICTIM' }, body: { name: 'x' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(sent(res)).not.toContain(PLAN_MARKER);
    });

    it("serves the caller's own plan", async () => {
      databaseAdapter.findById.mockResolvedValue(victimPlan({ companyId: OWN }));

      const res = makeRes();
      await equityPlan[handler](req('manager', { params: { id: 'EP-OWN' }, body: { name: 'x' } }), res);

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('serves super_admin across companies', async () => {
      const res = makeRes();
      await equityPlan[handler](
        req('super_admin', { params: { id: 'EP-VICTIM' }, body: { name: 'x' }, companyId: null }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('refuses a caller with no company', async () => {
      const res = makeRes();
      await equityPlan[handler](
        req('manager', { params: { id: 'EP-VICTIM' }, body: { name: 'x' }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('denies a plan with NO companyId — #970 applies to this table', async () => {
      // The per-table judgement: for equity plans a null company means
      // indeterminable tenancy and must be denied. On valuationPartner the same
      // value means "platform-wide, visible to all", and denying it would hide
      // real rows. Asserted here so the distinction is explicit in both files.
      databaseAdapter.findById.mockResolvedValue(victimPlan({ companyId: undefined }));

      const res = makeRes();
      await equityPlan[handler](req('manager', { params: { id: 'EP-X' }, body: {} }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('enforces exact equality, not a ZeroDB prefix match', async () => {
      databaseAdapter.findById.mockResolvedValue(
        victimPlan({ companyId: 'ainative-studio-team' })
      );

      const res = makeRes();
      await equityPlan[handler](
        req('manager', { params: { id: 'EP-X' }, body: {}, companyId: 'ainative-studio' }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('a foreign plan and a missing one are indistinguishable', async () => {
      databaseAdapter.findById.mockResolvedValue(victimPlan());
      const foreign = makeRes();
      await equityPlan[handler](req('manager', { params: { id: 'EP-VICTIM' }, body: {} }), foreign);

      databaseAdapter.findById.mockResolvedValue(null);
      const missing = makeRes();
      await equityPlan[handler](req('manager', { params: { id: 'EP-NOSUCH' }, body: {} }), missing);

      expect(sent(foreign)).toBe(sent(missing));
    });
  });

  describe('the writes must not happen at all', () => {
    it('updateEquityPlan does not reach the update', async () => {
      await equityPlan.updateEquityPlan(
        req('manager', { params: { id: 'EP-VICTIM' }, body: { name: 'pwned' } }),
        makeRes()
      );

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteEquityPlan does not reach the delete', async () => {
      await equityPlan.deleteEquityPlan(req('manager', { params: { id: 'EP-VICTIM' } }), makeRes());

      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('deleting a nonexistent plan now 404s instead of reporting success', async () => {
      // The old guard was unreachable: databaseAdapter's findByIdAndDelete
      // returns a count object, always truthy, so `if (!plan)` could never
      // fire. The 404 is real for the first time.
      databaseAdapter.findById.mockResolvedValue(null);

      const res = makeRes();
      await equityPlan.deleteEquityPlan(req('manager', { params: { id: 'NOSUCH' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('updateEquityPlan strips companyId so a plan cannot be reassigned', async () => {
      databaseAdapter.findById.mockResolvedValue(victimPlan({ companyId: OWN }));

      await equityPlan.updateEquityPlan(
        req('manager', {
          params: { id: 'EP-OWN' },
          body: { name: 'ok', companyId: 'COMP-ELSEWHERE', _id: 'OTHER' }
        }),
        makeRes()
      );

      const [, , updates] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(updates).not.toHaveProperty('companyId');
      expect(updates).not.toHaveProperty('_id');
      expect(updates.name).toBe('ok');
    });
  });

  describe('createEquityPlan (not in the report)', () => {
    it('pins the company to the JWT', async () => {
      await equityPlan.createEquityPlan(
        req('manager', { body: { name: 'P', companyId: VICTIM } }),
        makeRes()
      );

      expect(databaseAdapter.create).toHaveBeenCalled();
      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
    });

    it('refuses a scopeless caller instead of taking the body value', async () => {
      // The old code read `req.user?.companyId || req.body.companyId` — pins
      // for a normal caller, falls back to the client value for one with no
      // company.
      const res = makeRes();
      await equityPlan.createEquityPlan(
        req('manager', { body: { name: 'P', companyId: VICTIM }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });
  });
});

describe('agent memory: companyId selects the namespace (#1040)', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('storeMemory — the write/plant direction', () => {
    it('ignores a client companyId and uses the JWT', async () => {
      // Worse than a read leak: a foreign companyId plants content inside that
      // tenant's namespace, which an AI feature then recalls as its own
      // context.
      await agentMemory.storeMemory(
        req('admin', { body: { agentId: 'A1', content: MEMORY_MARKER, companyId: VICTIM } }),
        makeRes()
      );

      expect(agentMemoryService.storeMemory).toHaveBeenCalled();
      expect(agentMemoryService.storeMemory.mock.calls[0][0].companyId).toBe(OWN);
    });

    it.each(SCOPED_ROLES)('pins a %s to their own company', async (role) => {
      await agentMemory.storeMemory(
        req(role, { body: { agentId: 'A1', content: 'c', companyId: VICTIM } }),
        makeRes()
      );

      expect(agentMemoryService.storeMemory.mock.calls[0][0].companyId).toBe(OWN);
    });

    it('still answers 400 for a missing agentId rather than 403', async () => {
      // Validation before scope resolution, so a malformed body reads as
      // malformed.
      const res = makeRes();
      await agentMemory.storeMemory(req('admin', { body: { content: 'c' } }), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(agentMemoryService.storeMemory).not.toHaveBeenCalled();
    });

    it('lets a platform caller target a company deliberately', async () => {
      await agentMemory.storeMemory(
        req('super_admin', {
          body: { agentId: 'A1', content: 'c', companyId: VICTIM },
          companyId: null
        }),
        makeRes()
      );

      expect(agentMemoryService.storeMemory.mock.calls[0][0].companyId).toBe(VICTIM);
    });
  });

  describe('getMemories — the read direction', () => {
    it('ignores a client companyId and uses the JWT', async () => {
      await agentMemory.getMemories(
        req('admin', { query: { agentId: 'A1', companyId: VICTIM } }),
        makeRes()
      );

      expect(agentMemoryService.getMemories).toHaveBeenCalled();
      expect(agentMemoryService.getMemories.mock.calls[0][0].companyId).toBe(OWN);
    });

    it('still forwards a client userId, which narrows WITHIN the namespace', async () => {
      // Deliberately left client-supplied: userId filters inside the resolved
      // namespace rather than selecting one, so it cannot cross a tenant
      // boundary once the company is pinned. Asserted so it is not later
      // "hardened" into uselessness.
      await agentMemory.getMemories(
        req('admin', { query: { agentId: 'A1', userId: 'other-user' } }),
        makeRes()
      );

      expect(agentMemoryService.getMemories.mock.calls[0][0].userId).toBe('other-user');
      expect(agentMemoryService.getMemories.mock.calls[0][0].companyId).toBe(OWN);
    });
  });

  describe('the corpus handlers take the company as a PATH PARAM', () => {
    const corpus = ['getCorpusMemories', 'getCorpusStats'];

    describe.each(corpus)('%s', (handler) => {
      it.each(SCOPED_ROLES)("refuses a %s naming another company", async (role) => {
        // The global gate cannot read path params at all (#1050), and
        // isValidObjectId validates the SHAPE of the id, never the caller's
        // right to it — a well-formed foreign id passed cleanly.
        const res = makeRes();
        await agentMemory[handler](req(role, { params: { companyId: VICTIM } }), res);

        expect(res.status).toHaveBeenCalledWith(404);
      });

      it("serves the caller's own corpus", async () => {
        const res = makeRes();
        await agentMemory[handler](req('admin', { params: { companyId: OWN } }), res);

        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('serves a platform caller any corpus', async () => {
        // resolveTargetCompanyId is deliberately NOT used on these path-param
        // routes: it reads body and query only, so it returns null for a
        // platform caller with no company of their own and would refuse the one
        // role meant to cross companies. That bug in my #1093 fix was caught by
        // its test.
        const res = makeRes();
        await agentMemory[handler](
          req('super_admin', { params: { companyId: VICTIM }, companyId: null }),
          res
        );

        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('refuses a caller with no company', async () => {
        const res = makeRes();
        await agentMemory[handler](
          req('admin', { params: { companyId: VICTIM }, companyId: null }),
          res
        );

        expect(res.status).toHaveBeenCalledWith(404);
      });

      it('still answers 400 for a malformed id rather than 404', async () => {
        const { isValidObjectId } = require('../../utils/inputSanitizer');
        isValidObjectId.mockReturnValueOnce(false);

        const res = makeRes();
        await agentMemory[handler](req('admin', { params: { companyId: 'nope' } }), res);

        expect(res.status).toHaveBeenCalledWith(400);
      });
    });
  });
});

describe('neither file keeps the override pattern (#894, #1040)', () => {
  it.each([
    ['equityPlanController', 'controllers/equityPlanController.js'],
    ['agentMemoryController', 'controllers/agentMemoryController.js']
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

    // Matched on the client sources specifically, and NOT on a bare
    // `companyId || req.user`, which is legitimate inside a platform-role
    // branch on a path-param route. A guard that cannot tell the bug from its
    // fix is worse than no guard — my own first version of this flagged
    // correct code.
    expect(code).not.toMatch(/req\.body\.companyId\s*\|\|/);
    expect(code).not.toMatch(/req\.query\.companyId\s*\|\|/);
    expect(code).not.toMatch(/req\.user\?\.companyId\s*\|\|\s*req\.body/);

    expect(code).toMatch(/resolveTargetCompanyId|isCompanyScopeSatisfied|isPlatformRole/);
  });

  it('both files stay greppable — no NUL bytes', () => {
    const fs = require('fs');
    const path = require('path');

    for (const rel of [
      'controllers/equityPlanController.js',
      'controllers/agentMemoryController.js'
    ]) {
      expect(fs.readFileSync(path.join(__dirname, '..', '..', rel)).includes(0)).toBe(false);
    }
  });
});
