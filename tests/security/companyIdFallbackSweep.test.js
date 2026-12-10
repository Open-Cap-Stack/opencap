/**
 * Issue #1203 — `req.user?.companyId || req.body.companyId` (and the `.query`
 * variant), the expression already fixed six times under six issue numbers.
 *
 * WHY `||` IS A VULNERABILITY AND NOT A SENSIBLE DEFAULT
 *
 * It reads as "prefer the token, fall back to the body", which sounds safe. It
 * is not: `||` hands the choice to the CLIENT whenever the JWT carries no
 * companyId. And this platform really issues scopeless tokens — every mint
 * site in authController uses `companyId: user.companyId || null`, and
 * registration hard-codes null (#996/#1033). So a scopeless caller holding an
 * allowed role names the tenant it acts in.
 *
 * WHAT THIS SUITE COVERS THAT THE ISSUE DID NOT
 *
 * #1203's table lists seven CONTROLLER sites. By the time this was fixed, four
 * of those seven were already fixed on main (fundraisingRoundController,
 * inviteManagementController, SPV.js, investmentTrackerController — now
 * carrying fix-comments), and SIX sites the issue never listed were live, in
 * `routes/v1/`:
 *
 *     routes/v1/boardResolutionRoutes.js  GET /  POST /
 *     routes/v1/boardMemberRoutes.js      GET /  POST /
 *     routes/v1/boardMeetingRoutes.js     GET /  POST /
 *
 * The issue grepped `controllers/`. That is the whole reason this expression
 * keeps resurfacing under new numbers: each sweep greps where the last one
 * looked. This suite therefore ends with a REPO-WIDE grep assertion (see the
 * last describe block) rather than only testing the sites someone enumerated.
 *
 * TRUE NEGATIVES ARE ASSERTED AS SUCH
 *
 * #1203 warns that this pattern produces false positives in both directions,
 * citing #996's two already-safe sites — one of which carried a stale comment
 * claiming the dangerous behaviour. `fundraisingAnalyticsRoutes.js` was one:
 * its `||` fed a value into a downstream check that rejects it, so it was never
 * exploitable. It is covered here as a behaviour-preservation test, not as a
 * fix.
 *
 * NON-VACUITY
 *
 * Every attack case below was run against the pre-fix code and observed to
 * FAIL — the board GETs queried the victim's company, the board POSTs and the
 * two controller creates persisted the victim's company. Those observations are
 * quoted in the fix comments at each site.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn((m, d) => Promise.resolve({ row_id: 'new', ...d })),
  count: jest.fn().mockResolvedValue(0),
}));

jest.mock('../../models/SPVasset', () => ({
  create: jest.fn((d) => Promise.resolve({ row_id: 'new', ...d })),
}));

// Issue #2273: createEquityGrant now delegates required-field validation and
// the "employeeId resolves to a company stakeholder" check to the service. This
// sweep is about company pinning, not field validation, so the mocked
// validators accept the complete `validGrant` fixtures and let the tenancy
// assertions run. numberOfShares <= 0 still throws, so the "still validates
// numberOfShares" case keeps its 400 without reaching the real adapter.
jest.mock('../../services/equityGrantService', () => ({
  generateGrantId: () => 'GR-TEST-1',
  validateCreateInput: (data = {}) => {
    const n = Number(data.numberOfShares);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error('Validation error: numberOfShares must be a positive number');
    }
  },
  assertEmployeeIsCompanyStakeholder: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../services/fundraisingAnalyticsService', () => ({
  getOverview: jest.fn().mockResolvedValue({ ok: true }),
  getKeyMetrics: jest.fn().mockResolvedValue({}),
  getTimeline: jest.fn().mockResolvedValue({}),
  getInvestorBreakdown: jest.fn().mockResolvedValue({}),
}));

jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => next(),
  authenticate: (req, res, next) => next(),
}));

jest.mock('../../middleware/rbacMiddleware', () => ({
  hasRole: (roles) => {
    const mw = (req, res, next) => next();
    mw.__roles = roles;
    return mw;
  },
}));

const fs = require('fs');
const path = require('path');

const databaseAdapter = require('../../services/databaseAdapter');
const SPVAssetModel = require('../../models/SPVasset');

const resolutionRoutes = require('../../routes/v1/boardResolutionRoutes');
const memberRoutes = require('../../routes/v1/boardMemberRoutes');
const meetingRoutes = require('../../routes/v1/boardMeetingRoutes');
const fundraisingAnalyticsRoutes = require('../../routes/v1/fundraisingAnalyticsRoutes');

const spvAssetController = require('../../controllers/SPVasset');
const equityGrantController = require('../../controllers/equityGrantController');
const complianceCheckController = require('../../controllers/ComplianceCheck');

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

/**
 * `companyId: null` models the scopeless token this platform really issues —
 * the condition that makes `||` hand control to the client. It is the central
 * case in this suite, not an edge one.
 */
const makeReq = ({ role = 'manager', companyId = OWN, body = {}, query = {}, params = {} } = {}) => ({
  body,
  query,
  params,
  user: companyId
    ? { userId: 'u-1', _id: 'u-1', id: 'u-1', role, companyId }
    : { userId: 'u-1', _id: 'u-1', id: 'u-1', role },
});

// Pull the registered handler off the router stack, so these tests exercise
// exactly what app.js mounts rather than a re-import of a factory.
const handlerFor = (router, method, routePath = '/') => {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method]
  );
  if (!layer) throw new Error(`no ${method.toUpperCase()} ${routePath} on router`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
};

const BOARD_TARGETS = [
  {
    name: 'board-resolutions',
    router: resolutionRoutes,
    model: 'BoardResolution',
    validBody: { title: 'Approve the 2027 option pool increase' },
  },
  {
    name: 'board-members',
    router: memberRoutes,
    model: 'BoardMember',
    validBody: { firstName: 'Dana', lastName: 'Reyes' },
  },
  {
    name: 'board-meetings',
    router: meetingRoutes,
    model: 'BoardMeeting',
    validBody: { title: 'Q1 board meeting', date: '2027-02-01' },
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.find.mockResolvedValue([]);
  databaseAdapter.create.mockImplementation((m, d) => Promise.resolve({ row_id: 'new', ...d }));
  SPVAssetModel.create.mockImplementation((d) => Promise.resolve({ row_id: 'new', ...d }));
});

// ---------------------------------------------------------------------------
// The six route-file sites #1203's table never listed.
// ---------------------------------------------------------------------------

describe('#1203 — board route LIST handlers (GET /)', () => {
  describe.each(BOARD_TARGETS)('$name', ({ router, model }) => {
    it('a SCOPELESS token cannot name a company in the query', async () => {
      // Pre-fix: find(model, { companyId: VICTIM }).
      const req = makeReq({ companyId: null, query: { companyId: VICTIM } });
      const res = makeRes();

      await handlerFor(router, 'get')(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('a SCOPED token cannot override its own company via the query', async () => {
      const req = makeReq({ companyId: OWN, query: { companyId: VICTIM } });
      await handlerFor(router, 'get')(req, makeRes());

      expect(databaseAdapter.find).toHaveBeenCalledWith(model, { companyId: OWN });
    });

    it('still serves the caller\'s own company', async () => {
      const req = makeReq({ companyId: OWN, query: {} });
      const res = makeRes();

      await handlerFor(router, 'get')(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith(model, { companyId: OWN });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('super_admin may still name another company', async () => {
      const req = makeReq({ role: 'super_admin', companyId: OWN, query: { companyId: VICTIM } });
      await handlerFor(router, 'get')(req, makeRes());

      expect(databaseAdapter.find).toHaveBeenCalledWith(model, { companyId: VICTIM });
    });
  });
});

describe('#1203 — board route CREATE handlers (POST /)', () => {
  describe.each(BOARD_TARGETS)('$name', ({ router, model, validBody }) => {
    it('a SCOPELESS token cannot plant a record in a named company', async () => {
      // Pre-fix: create(model, { companyId: VICTIM, ... }). A planted
      // BoardMember is a fabricated director of record and a planted
      // BoardResolution a fabricated governance decision — forgery of
      // corporate records, not a data leak.
      const req = makeReq({ companyId: null, body: { companyId: VICTIM, ...validBody } });
      const res = makeRes();

      await handlerFor(router, 'post')(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('a SCOPED token cannot write into another company', async () => {
      const req = makeReq({ companyId: OWN, body: { companyId: VICTIM, ...validBody } });
      await handlerFor(router, 'post')(req, makeRes());

      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
    });

    it('still creates in the caller\'s own company', async () => {
      const req = makeReq({ companyId: OWN, body: { ...validBody } });
      const res = makeRes();

      await handlerFor(router, 'post')(req, res);

      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('super_admin may still create in a named company', async () => {
      const req = makeReq({
        role: 'super_admin',
        companyId: OWN,
        body: { companyId: VICTIM, ...validBody },
      });
      await handlerFor(router, 'post')(req, makeRes());

      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(VICTIM);
    });

    // The POSTs spread `...req.body` before the explicit companyId, so
    // `companyId` itself won by key order. The other five spellings
    // resourceCompanyId reads did not — they survived onto the row, where the
    // read side honours them. Correctness must not depend on key order.
    it.each([
      'company_id',
      'ownerCompany',
      'ownerCompanyId',
      'ParentCompanyID',
      'parentCompanyId',
    ])('strips the %s alias from the created row', async (alias) => {
      const req = makeReq({
        companyId: OWN,
        body: { [alias]: VICTIM, ...validBody },
      });
      await handlerFor(router, 'post')(req, makeRes());

      const persisted = databaseAdapter.create.mock.calls[0][1];
      expect(persisted.companyId).toBe(OWN);
      expect(persisted[alias]).toBeUndefined();
    });

    it('keeps the caller\'s non-tenancy fields intact', async () => {
      // Guards against over-stripping: the fix must remove tenancy only.
      const req = makeReq({ companyId: OWN, body: { ...validBody, notes: 'keep me' } });
      await handlerFor(router, 'post')(req, makeRes());

      expect(databaseAdapter.create.mock.calls[0][1].notes).toBe('keep me');
    });

    it('still rejects a body missing its required fields', async () => {
      // The scope check runs BEFORE validation now. A scoped caller sending an
      // invalid body must still get the 400, not a 403 — i.e. reordering the
      // guard must not swallow validation.
      const req = makeReq({ companyId: OWN, body: {} });
      const res = makeRes();

      await handlerFor(router, 'post')(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// The two live controller sites from #1203's own table.
// ---------------------------------------------------------------------------

describe('#1203 — SPVasset.createSPVAsset', () => {
  const validAsset = {
    SPVID: 'spv-1',
    Type: 'cash',
    Value: 1000000,
    Description: 'Series A proceeds',
    AcquisitionDate: '2027-01-15',
  };

  it('a SCOPELESS token cannot plant an asset in a named company', async () => {
    // Pre-fix: SPVAsset.create({ companyId: VICTIM, ... }).
    const req = makeReq({ companyId: null, body: { companyId: VICTIM, ...validAsset } });
    const res = makeRes();

    await spvAssetController.createSPVAsset(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SPVAssetModel.create).not.toHaveBeenCalled();
  });

  it('a SCOPED token cannot write into another company', async () => {
    const req = makeReq({ companyId: OWN, body: { companyId: VICTIM, ...validAsset } });
    await spvAssetController.createSPVAsset(req, makeRes());

    expect(SPVAssetModel.create.mock.calls[0][0].companyId).toBe(OWN);
  });

  it('still creates in the caller\'s own company', async () => {
    const req = makeReq({ companyId: OWN, body: { ...validAsset } });
    const res = makeRes();

    await spvAssetController.createSPVAsset(req, res);

    expect(SPVAssetModel.create.mock.calls[0][0].companyId).toBe(OWN);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('super_admin may still name a company', async () => {
    const req = makeReq({
      role: 'super_admin',
      companyId: OWN,
      body: { companyId: VICTIM, ...validAsset },
    });
    await spvAssetController.createSPVAsset(req, makeRes());

    expect(SPVAssetModel.create.mock.calls[0][0].companyId).toBe(VICTIM);
  });

  it('still 400s on a body missing required fields, before the scope check', async () => {
    const req = makeReq({ companyId: OWN, body: { SPVID: 'spv-1' } });
    const res = makeRes();

    await spvAssetController.createSPVAsset(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(SPVAssetModel.create).not.toHaveBeenCalled();
  });
});

describe('#1203 — equityGrantController.createEquityGrant', () => {
  // Issue #2273: createEquityGrant now requires grantDate and confirms
  // employeeId resolves to a company stakeholder. `grantDate` is added here and
  // the stakeholder lookup is stubbed in beforeEach so these tenancy cases reach
  // the company-pinning they assert rather than tripping the new validation.
  const validGrant = { employeeId: 'emp-1', numberOfShares: 10000, grantType: 'ISO', grantDate: '2024-01-15' };

  beforeEach(() => {
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') {
        return [
          { stakeholderId: 'emp-1', companyId: OWN },
          { stakeholderId: 'emp-1', companyId: VICTIM },
        ];
      }
      return [];
    });
  });

  it('a SCOPELESS token cannot plant a grant in a named company', async () => {
    // Pre-fix: create('EquityGrant', { companyId: VICTIM, ... }) — a real
    // equity instrument, with shares and employee attribution, inside another
    // company's cap table.
    const req = makeReq({ companyId: null, body: { companyId: VICTIM, ...validGrant } });
    const res = makeRes();

    await equityGrantController.createEquityGrant(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('a SCOPED token cannot write into another company', async () => {
    const req = makeReq({ companyId: OWN, body: { companyId: VICTIM, ...validGrant } });
    await equityGrantController.createEquityGrant(req, makeRes());

    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
  });

  it('still creates in the caller\'s own company', async () => {
    const req = makeReq({ companyId: OWN, body: { ...validGrant } });
    const res = makeRes();

    await equityGrantController.createEquityGrant(req, res);

    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('super_admin may still name a company', async () => {
    const req = makeReq({
      role: 'super_admin',
      companyId: OWN,
      body: { companyId: VICTIM, ...validGrant },
    });
    await equityGrantController.createEquityGrant(req, makeRes());

    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(VICTIM);
  });

  it.each([
    'company_id',
    'ownerCompany',
    'ownerCompanyId',
    'ParentCompanyID',
    'parentCompanyId',
  ])('strips the %s alias from the created grant', async (alias) => {
    const req = makeReq({ companyId: OWN, body: { [alias]: VICTIM, ...validGrant } });
    await equityGrantController.createEquityGrant(req, makeRes());

    const persisted = databaseAdapter.create.mock.calls[0][1];
    expect(persisted.companyId).toBe(OWN);
    expect(persisted[alias]).toBeUndefined();
  });

  /**
   * This site DOES 403 on no scope — resolved in favour of #913/#1313, which
   * landed on main independently while this sweep was in flight and chose the
   * refusal arm.
   *
   * This PR had deliberately withheld that arm, because #1321 (filed from this
   * work) shows a self-signup account currently has no way to acquire a
   * companyId at all: PUT /auth/profile used to write it and #1197 correctly
   * removed that, POST /companies does not link its creator, and
   * companyClaimController only links an email with no existing account. So a
   * 403 here is a hard failure for a real user with no self-service remedy.
   *
   * Kept #1313's behaviour anyway, for two reasons. It is already deployed, so
   * reverting it inside a sweep PR would be an undiscussed behaviour change
   * smuggled in under an unrelated issue number. And its own argument is sound
   * on its merits: #970 denies rows with no determinable tenancy to every role
   * but super_admin, so the permissive path only manufactured records nobody
   * could read. Failing closed is the better of the two bad options while #1321
   * is open — it is visible rather than silent.
   *
   * What #1313 did NOT do is strip the five non-literal alias spellings from
   * the spread, which is what this PR adds on top of it. Asserted separately
   * above.
   *
   * This test pins the refusal so #1321's eventual fix is a deliberate edit
   * here rather than a silent behaviour drift.
   */
  it('refuses a scopeless caller outright (#1313; see #1321 for the cost)', async () => {
    const req = makeReq({ companyId: null, body: { ...validGrant } });
    const res = makeRes();

    await equityGrantController.createEquityGrant(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('still validates numberOfShares', async () => {
    const req = makeReq({ companyId: OWN, body: { ...validGrant, numberOfShares: 0 } });
    const res = makeRes();

    await equityGrantController.createEquityGrant(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The true negative, asserted as behaviour-preserving rather than as a fix.
// ---------------------------------------------------------------------------

describe('#1203 — fundraisingAnalyticsRoutes alias (TRUE NEGATIVE, never exploitable)', () => {
  it('a scopeless token naming a company was refused before the fix, and still is', async () => {
    const req = makeReq({ companyId: null, query: { companyId: VICTIM } });
    const res = makeRes();

    await handlerFor(fundraisingAnalyticsRoutes, 'get')(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('a scoped caller still reaches the overview for its own company', async () => {
    const service = require('../../services/fundraisingAnalyticsService');
    const req = makeReq({ companyId: OWN, query: {} });

    await handlerFor(fundraisingAnalyticsRoutes, 'get')(req, makeRes());

    expect(service.getOverview).toHaveBeenCalledWith(OWN);
  });

  it('a scoped caller can no longer override via the query', async () => {
    const service = require('../../services/fundraisingAnalyticsService');
    const req = makeReq({ companyId: OWN, query: { companyId: VICTIM } });

    await handlerFor(fundraisingAnalyticsRoutes, 'get')(req, makeRes());

    expect(service.getOverview).toHaveBeenCalledWith(OWN);
  });
});

// ---------------------------------------------------------------------------
// The dead-code companion, asserted to be dead.
// ---------------------------------------------------------------------------

describe('#1203 — ComplianceCheck.js is DEAD CODE (inert fix)', () => {
  const validCheck = {
    CheckID: 'CHK-1',
    SPVID: 'spv-1',
    RegulationType: 'GDPR',
    Status: 'Compliant',
    Timestamp: '2027-01-15T00:00:00Z',
    LastCheckedBy: 'u-1',
  };

  it('no route file requires this controller', () => {
    // The claim that makes the fix inert, asserted rather than stated — so if
    // the file is ever wired up, this test fails and the next reader learns the
    // comment above the fix is now out of date.
    const routesDir = path.join(__dirname, '..', '..', 'routes');
    const hits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) {
          const src = fs.readFileSync(full, 'utf8');
          if (/require\([^)]*controllers\/ComplianceCheck['"]/.test(src)) hits.push(full);
        }
      }
    };
    walk(routesDir);
    expect(hits).toEqual([]);
  });

  it('is fixed anyway, so a revival does not reintroduce the override', async () => {
    const req = makeReq({ companyId: OWN, body: { companyId: VICTIM, ...validCheck } });
    await complianceCheckController.createComplianceCheck(req, makeRes());

    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
  });

  it('refuses a scopeless caller', async () => {
    const req = makeReq({ companyId: null, body: { companyId: VICTIM, ...validCheck } });
    const res = makeRes();

    await complianceCheckController.createComplianceCheck(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The regression guard that matters most: a repo-wide grep.
// ---------------------------------------------------------------------------

describe('#1203 — the expression is gone repo-wide, not just where it was named', () => {
  /**
   * This is the test #1203 actually needed, and the reason the expression
   * survived six prior fixes.
   *
   * Each prior sweep fixed the sites ITS issue enumerated. #1203's table listed
   * seven controller sites and missed six live route-file ones purely because
   * it grepped `controllers/`. A per-site test suite would have reproduced that
   * blind spot exactly: it can only assert about sites someone already thought
   * to list.
   *
   * So this scans the tree and fails on ANY live occurrence, wherever it
   * appears — including in a directory no issue has looked at yet. A future
   * reintroduction, in any file, fails here.
   */
  const SCAN_DIRS = ['controllers', 'routes', 'services', 'middleware', 'models', 'utils'];
  // `req.user?.companyId || req.<body|query|params>…`
  const PATTERN = /req\.user\?\.companyId\s*\|\|\s*req\.(body|query|params)\b/;

  const collect = () => {
    const found = [];
    const root = path.join(__dirname, '..', '..');
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules') continue;
          walk(full);
        } else if (entry.name.endsWith('.js')) {
          const lines = fs.readFileSync(full, 'utf8').split('\n');
          lines.forEach((line, i) => {
            if (!PATTERN.test(line)) return;
            // Comments quoting the old code are the documentation trail the
            // prior fixes left behind, and are not live code. Only executable
            // occurrences count.
            const trimmed = line.trim();
            if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
            found.push(`${path.relative(root, full)}:${i + 1}: ${trimmed}`);
          });
        }
      }
    };
    for (const d of SCAN_DIRS) walk(path.join(root, d));
    return found;
  };

  it('has zero live occurrences anywhere under the scanned trees', () => {
    const found = collect();
    expect(found).toEqual([]);
  });

  it('the grep itself is known to work (guards against a vacuous pass)', () => {
    // An empty result is only meaningful if the pattern can match at all. If a
    // refactor changed the expression's spelling, this suite would otherwise go
    // quietly green while the bug class remained unguarded.
    expect(PATTERN.test('const c = req.user?.companyId || req.body.companyId;')).toBe(true);
    expect(PATTERN.test('const c = req.user?.companyId || req.query.companyId;')).toBe(true);
    expect(PATTERN.test('const c = resolveTargetCompanyId(req);')).toBe(false);
  });

  it('scans the directories where the misses actually were', () => {
    // #1203 missed routes/v1 entirely. Asserting the scan list means a future
    // narrowing of it is a visible change rather than a silent one.
    expect(SCAN_DIRS).toContain('routes');
    expect(SCAN_DIRS).toContain('controllers');
    const root = path.join(__dirname, '..', '..');
    expect(fs.existsSync(path.join(root, 'routes', 'v1'))).toBe(true);
  });
});
