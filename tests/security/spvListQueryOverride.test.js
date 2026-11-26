/**
 * Regression tests for issue #1003
 *
 * controllers/SPV.js::getSPVs derived the company to list for with:
 *
 *   const parentCompanyId = req.user?.companyId || req.query.companyId;
 *
 * — the client-supplied-companyId-override shape of #834/#950/#988/#989. Any
 * caller whose JWT carries no companyId could list every SPV belonging to an
 * arbitrary company by passing ?companyId=<victim>. Both lookup branches
 * (ParentCompanyID and companyId) fed the attacker-controlled value straight
 * into SPV.find, so this was a full list-level IDOR rather than a field leak.
 *
 * #997 explicitly claims to have swept controllers/SPV.js for this exact
 * pattern and missed this line — it is the LIST handler, while #911's scope
 * was the by-id operations.
 *
 * THE SHAPE OF THE FIX MATTERS. A blanket "ignore req.query.companyId" would
 * break a legitimate platform-wide feature that this same file already
 * implements deliberately at createSPV (line ~172): a super_admin may name a
 * target company, and does so to act on another company's behalf. So these
 * tests assert BOTH halves — the override is refused for non-platform callers
 * and preserved for super_admin — mirroring createSPV's precedent rather than
 * inventing a second convention.
 *
 * Note `admin` is COMPANY-scoped, not platform-wide (#1007/#1008), and
 * createSPV's own comment records that conflating the two is what previously
 * left a plain admin able to act inside another company. So a plain admin is
 * asserted to be refused the override here too.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  normalizeStatus: jest.fn((s) => s),
}));

jest.mock('../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: { isValidStatus: () => true },
}));

const SPV = require('../../models/SPV');
const spvController = require('../../controllers/SPV');

const VICTIM = 'spacetime-industries';
const OWN = 'ainative-studio';
const VICTIM_MARKER = 'victim-spv-deal-marker-40117';

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

const makeReq = ({ role, companyId, query = {} }) => ({
  params: {},
  body: {},
  query,
  user: companyId
    ? { _id: 'u1', userId: 'u1', email: 'u@test.com', role, companyId }
    : { _id: 'u1', userId: 'u1', email: 'u@test.com', role },
});

const sent = (res) => JSON.stringify(res.json.mock.calls);

/** Every company name getSPVs actually queried the store for. */
const queriedCompanies = () =>
  SPV.find.mock.calls.map(([filter]) => filter?.ParentCompanyID ?? filter?.companyId);

describe('getSPVs ignores a client-supplied ?companyId for non-platform callers (#1003)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Whatever company is asked for, the store answers with the victim's SPV.
    // So any response containing the marker proves the query was not pinned.
    SPV.find.mockResolvedValue([
      {
        SPVID: 'SPV-VICTIM',
        Name: VICTIM_MARKER,
        Status: 'raising',
        companyId: VICTIM,
        ParentCompanyID: VICTIM,
      },
    ]);
  });

  // The roles this list endpoint admits that are NOT platform-wide.
  const NON_PLATFORM_ROLES = ['founder', 'manager', 'service_provider', 'admin'];

  NON_PLATFORM_ROLES.forEach((role) => {
    it(`does not let a scopeless ${role} name a target company via ?companyId`, async () => {
      const res = makeRes();
      await spvController.getSPVs(
        makeReq({ role, companyId: null, query: { companyId: VICTIM } }),
        res
      );

      // The victim's SPV must not come back...
      expect(sent(res)).not.toContain(VICTIM_MARKER);
      // ...and the store must never have been asked for the victim at all. A
      // handler that queries then filters in JS has still read the rows, and
      // the next refactor drops the JS filter.
      expect(queriedCompanies()).not.toContain(VICTIM);
    });

    it(`does not let a ${role} WITH a company override it via ?companyId`, async () => {
      // The `||` only reached the query param when the JWT company was falsy,
      // but a fix must also not introduce a precedence bug in the other
      // direction: an explicit query param must never win over the JWT.
      const res = makeRes();
      await spvController.getSPVs(
        makeReq({ role, companyId: OWN, query: { companyId: VICTIM } }),
        res
      );

      expect(queriedCompanies()).not.toContain(VICTIM);
      expect(queriedCompanies()).toContain(OWN);
    });
  });

  it('still lists the caller own company with no query param', async () => {
    const res = makeRes();
    await spvController.getSPVs(makeReq({ role: 'founder', companyId: OWN }), res);

    expect(queriedCompanies()).toContain(OWN);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('preserves the super_admin ability to name a target company', async () => {
    // The two-tier feature createSPV implements deliberately at line ~172 of
    // this same file. A blanket "ignore req.query.companyId" fix would have
    // silently removed it.
    const res = makeRes();
    await spvController.getSPVs(
      makeReq({ role: 'super_admin', companyId: null, query: { companyId: VICTIM } }),
      res
    );

    expect(queriedCompanies()).toContain(VICTIM);
    expect(sent(res)).toContain(VICTIM_MARKER);
  });

  it('is case-insensitive about the platform role (#1007)', async () => {
    // Role casing comes from a stored user record, not a validated enum.
    const res = makeRes();
    await spvController.getSPVs(
      makeReq({ role: 'Super_Admin', companyId: null, query: { companyId: VICTIM } }),
      res
    );

    expect(queriedCompanies()).toContain(VICTIM);
  });

  it('falls back to a super_admin own company when no target is named', async () => {
    const res = makeRes();
    await spvController.getSPVs(makeReq({ role: 'super_admin', companyId: OWN }), res);

    expect(queriedCompanies()).toContain(OWN);
  });

  it('returns the empty-list shape for a scopeless non-platform caller', async () => {
    // Must not 500, and must not degenerate into an unconstrained read.
    const res = makeRes();
    await spvController.getSPVs(makeReq({ role: 'founder', companyId: null }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(sent(res)).toContain('No SPVs found');
    expect(SPV.find).not.toHaveBeenCalled();
  });

  it('never queries with an undefined company (#1033)', async () => {
    // An undefined filter value serialises away and matches every tenant, so
    // "no company resolved" must short-circuit rather than reach the store.
    await spvController.getSPVs(
      makeReq({ role: 'manager', companyId: null }),
      makeRes()
    );

    SPV.find.mock.calls.forEach(([filter]) => {
      const value = filter?.ParentCompanyID ?? filter?.companyId;
      expect(value).toBeDefined();
      expect(value).not.toBeNull();
    });
  });
});

describe('getSPVs does not return raw internal error text (#1003 secondary, #993 class)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('omits the underlying error message from the response body', async () => {
    const leak = 'ZeroDB connect ECONNREFUSED 10.1.2.3:5432 token=sk_live_abc123';
    SPV.find.mockRejectedValue(new Error(leak));

    const res = makeRes();
    await spvController.getSPVs(makeReq({ role: 'founder', companyId: OWN }), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(sent(res)).not.toContain(leak);
    expect(sent(res)).not.toContain('sk_live_abc123');
    expect(sent(res)).not.toContain('10.1.2.3');
    // Still tells the client what failed, just not with internals.
    expect(sent(res)).toContain('Failed to retrieve SPVs');
  });
});
