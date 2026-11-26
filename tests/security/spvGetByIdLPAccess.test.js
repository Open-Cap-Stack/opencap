/**
 * Issue #1344: `GET /api/v1/spv/:id` still 403s a proved LP.
 *
 * This is the FOURTH endpoint of #892's class. PR #1340 fixed the other three
 * (`/:id/documents`, `/:id/timeline`, `/:id/investors`); #892's body never
 * named `/:id`, so it was not in scope and the defect survived.
 *
 * The route itself promises the behaviour it denies — routes/v1/spvRoutes.js:
 *
 *   @access Private (investors see only SPVs they are an LP in)
 *   router.get('/:id', hasRole([..., 'investor']), requireLPMembership, ..., getSPVById)
 *
 * `requireLPMembership` resolves the caller's SPVInvestor row and attaches
 * `req.lpRecord`. `getSPVById` then calls `loadOwnedSPV` -> `assertCompanyOwnership`,
 * which compares the caller's company to the SPV's `ParentCompanyID` — the
 * SPONSOR's company. An LP is by definition at a different company, and a
 * self-registered investor has had no companyId at all since #851, so every
 * genuine LP is refused.
 *
 * Net effect before this fix: an LP could read their SPV's documents, timeline
 * and co-investor list, but not the SPV itself.
 *
 * THE CONTAINMENT PROPERTY THIS FILE EXISTS TO PIN. `loadOwnedSPV` is shared
 * with updateSPV/deleteSPV/transitionStatus, whose routes have NO LP gate. The
 * carve-out therefore lives at getSPVById's own call site, never inside
 * loadOwnedSPV — pushing it down would hand an investor-role token a
 * cross-tenant WRITE, strictly worse than the over-refusal being fixed. The
 * last describe block asserts exactly that.
 */

jest.mock('../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findBySPVID: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  findByIdAndDelete: jest.fn(),
  normalizeStatus: jest.fn((s) => s),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  VALID_SPV_TYPES: ['fund_lead', 'founder_self_raise', 'syndicate_lead'],
  REQUIRED_STEPS_FOR_REVIEW: [],
}));

jest.mock('../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findBySPV: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: {
    isValidStatus: (s) => ['invited', 'applied', 'committed', 'wired', 'declined'].includes(s),
    isValidEmail: (e) => /.+@.+\..+/.test(e),
  },
}));

const SPV = require('../../models/SPV');
const controller = require('../../controllers/SPV');

const SPV_ID = 'spv_9a097271-4df9-4cf1-8efa-889fa7411a60';

// Tenancy under ParentCompanyID — the SPONSOR's company, which is exactly the
// company no LP is ever in.
const SPONSOR_SPV = {
  SPVID: SPV_ID,
  Name: 'Sponsor Growth Fund I',
  ParentCompanyID: 'comp_sponsor',
  Status: 'raising',
};

/** A self-registered LP: role investor, NO companyId at all (#851). */
const COMPANYLESS_LP = {
  userId: 'lp_1',
  id: 'lp_1',
  _id: 'lp_1',
  role: 'investor',
  email: 'lp@fundco.example',
};

/** An LP who does have a company — their own investment firm. */
const LP_WITH_OWN_COMPANY = {
  userId: 'lp_2',
  id: 'lp_2',
  _id: 'lp_2',
  role: 'investor',
  email: 'partner@lpfirm.example',
  companyId: 'comp_lp_firm',
};

function mockReqRes(user, { withLPRecord = true, params = { id: SPV_ID } } = {}) {
  const req = {
    params,
    body: {},
    query: {},
    user,
    originalUrl: `/api/v1/spv/${params.id}`,
  };
  // requireLPMembership attaches this before the handler runs. Its presence is
  // the proof-of-membership the handler must honour; its ABSENCE must mean the
  // ordinary company check still applies, even for role === 'investor'.
  if (user.role === 'investor' && withLPRecord) {
    req.lpRecord = { spvId: SPV_ID, userId: user.userId, email: user.email, status: 'committed' };
  }
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return { req, res };
}

const statuses = (res) => res.status.mock.calls.map((c) => c[0]);

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findOne.mockImplementation(async (f) => (f && f.SPVID === SPV_ID ? { ...SPONSOR_SPV } : null));
  SPV.findBySPVID.mockImplementation(async (id) => (id === SPV_ID ? { ...SPONSOR_SPV } : null));
  SPV.findById.mockResolvedValue(null);
});

describe('#1344 getSPVById — a proved LP must be able to read their own SPV', () => {
  it('serves a company-less LP rather than 403ing them', async () => {
    const { req, res } = mockReqRes(COMPANYLESS_LP);
    await controller.getSPVById(req, res);

    expect(statuses(res)).not.toContain(403);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('serves an LP who has a company of their own', async () => {
    const { req, res } = mockReqRes(LP_WITH_OWN_COMPANY);
    await controller.getSPVById(req, res);

    expect(statuses(res)).not.toContain(403);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('returns the actual SPV body, not an empty shell', async () => {
    const { req, res } = mockReqRes(COMPANYLESS_LP);
    await controller.getSPVById(req, res);

    const body = res.json.mock.calls[0][0];
    expect(body.SPVID).toBe(SPV_ID);
    expect(body.Name).toBe('Sponsor Growth Fund I');
  });

  it('404s a proved LP whose SPV row no longer exists', async () => {
    // requireLPMembership matched an SPVInvestor row by spvId, which does not
    // prove the SPV row itself survives. Absent must be 404, not 200-with-null.
    SPV.findOne.mockResolvedValue(null);
    SPV.findBySPVID.mockResolvedValue(null);
    SPV.findById.mockResolvedValue(null);

    const { req, res } = mockReqRes(COMPANYLESS_LP);
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('#1344 getSPVById — the staff boundary must be untouched', () => {
  // The whole risk of this fix is loosening the staff path while fixing the LP
  // one. #911/#919 closed read-side IDOR here; none of it may regress.
  const FOREIGN_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

  FOREIGN_ROLES.forEach((role) => {
    it(`still 403s a ${role} at another company`, async () => {
      const { req, res } = mockReqRes({
        userId: 'staff_x', id: 'staff_x', role, email: `${role}@other.example`, companyId: 'comp_unrelated',
      });
      await controller.getSPVById(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  it('does not leak the SPV body in the refusal', async () => {
    const { req, res } = mockReqRes({
      userId: 'staff_x', id: 'staff_x', role: 'founder', email: 'f@other.example', companyId: 'comp_unrelated',
    });
    await controller.getSPVById(req, res);

    const payloads = JSON.stringify(res.json.mock.calls);
    expect(payloads).not.toContain('Sponsor Growth Fund I');
    expect(payloads).not.toContain(SPV_ID);
  });

  it('still serves staff at the owning company', async () => {
    const { req, res } = mockReqRes({
      userId: 'staff_s', id: 'staff_s', role: 'founder', email: 'f@sponsor.example', companyId: 'comp_sponsor',
    });
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('still serves super_admin, the platform tier', async () => {
    const { req, res } = mockReqRes({
      userId: 'sa', id: 'sa', role: 'super_admin', email: 'sa@ocs.example', companyId: 'comp_whatever',
    });
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('still refuses a row carrying no resolvable tenancy (#970)', async () => {
    SPV.findOne.mockResolvedValue({ SPVID: SPV_ID, Name: 'Ownerless' });
    SPV.findBySPVID.mockResolvedValue({ SPVID: SPV_ID, Name: 'Ownerless' });

    const { req, res } = mockReqRes({
      userId: 'staff_s', id: 'staff_s', role: 'founder', email: 'f@sponsor.example', companyId: 'comp_sponsor',
    });
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#1344 an UNPROVED investor gets no carve-out', () => {
  // The gate is `role === 'investor' && req.lpRecord`, not the role alone. If
  // requireLPMembership did not run (a route misconfiguration, or this handler
  // reached from somewhere else), an investor-role token must fall back to the
  // ordinary company check rather than walking straight in.
  it('403s an investor with no lpRecord and no matching company', async () => {
    const { req, res } = mockReqRes(COMPANYLESS_LP, { withLPRecord: false });
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('403s an investor with no lpRecord whose own company differs', async () => {
    const { req, res } = mockReqRes(LP_WITH_OWN_COMPANY, { withLPRecord: false });
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#1344 the carve-out must not reach loadOwnedSPV\'s write callers', () => {
  // loadOwnedSPV is shared by updateSPV/deleteSPV/transitionStatus, whose
  // routes carry no requireLPMembership. A proved-LP req is constructed here
  // anyway: even with lpRecord set, these must refuse an investor, because the
  // branch lives at getSPVById's call site and not in the shared loader.
  const lpReq = () => mockReqRes(COMPANYLESS_LP);

  it('updateSPV refuses a proved LP', async () => {
    const { req, res } = lpReq();
    req.body = { Name: 'Renamed by an LP' };
    await controller.updateSPV(req, res);

    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('deleteSPV refuses a proved LP', async () => {
    const { req, res } = lpReq();
    await controller.deleteSPV(req, res);

    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(SPV.findOneAndDelete).not.toHaveBeenCalled();
    expect(SPV.findByIdAndDelete).not.toHaveBeenCalled();
  });
});

describe('#1344 route wiring', () => {
  const routesSource = require('fs').readFileSync(
    require('path').join(__dirname, '../../routes/v1/spvRoutes.js'),
    'utf8'
  );

  it("GET '/:id' is still gated by requireLPMembership", () => {
    // The handler-side carve-out is only sound BECAUSE this middleware runs
    // first and sets req.lpRecord. If it is ever removed from this route, the
    // carve-out's precondition is gone — pin it here so that shows up as a
    // test failure rather than as a silent cross-tenant read.
    expect(routesSource).toMatch(
      /router\.get\('\/:id'[\s\S]{0,400}?requireLPMembership/
    );
  });
});
