/**
 * Issue #1388: SPV.totalRaised / SPV.lpCount drift from the real LP rows.
 *
 * Both are declared as stored fields on models/SPV.js and appear in
 * controllers/SPV.js's `numericFields` allowlist, so their ONLY write path is
 * whatever an admin or founder types into the SPV edit form. No handler in
 * controllers/SPVInvestor.js — not `updateMyInvestorRecord`, not
 * `submitCommitment`, not the admin-side allocation update — ever recomputes
 * them when an LP's committedAmount or status changes.
 *
 * So the sponsor's Overview tab can show one number while the LPs tab shows a
 * different one, both claiming to be the same thing, with nothing keeping them
 * in sync.
 *
 * THE JUDGMENT CALL #1388 ASKS FOR, RESOLVED FROM THE CODEBASE
 *
 * The issue asks whether these are ever meant to be admin-curated independently
 * of real LP rows (e.g. an off-platform wire not yet entered as an LP record),
 * and says the fix must preserve that escape hatch if so.
 *
 * Answered by looking at how every OTHER totalRaised in this codebase works —
 * all of them are computed on read, none are stored:
 *
 *   controllers/investorPortalController.js:130   reduce over SAFE rows
 *   controllers/valuation409AExportController.js:339  reduce over rounds
 *   services/fundraisingAnalyticsService.js:86    reduce over rounds
 *
 * The stored SPV field is the outlier, not the convention. And the frontend's
 * LPs tab already sums the LP rows independently (opencap-frontend#395), so
 * "computed from LP rows" is already the de facto definition on the same page.
 *
 * So: COMPUTED ON READ, which is the issue's own second option. This removes
 * the drift by construction rather than adding a recompute to every one of the
 * several LP write paths and hoping the next one remembers — the fix that
 * cannot rot.
 *
 * The manual escape hatch is NOT silently destroyed. The stored values are
 * still writable and still returned, under their own keys, so an off-platform
 * figure a sponsor deliberately entered is never overwritten or hidden — the
 * computed numbers are what the live metric reads, and a divergence is
 * reported rather than resolved by guessing which one is right.
 */

jest.mock('../../../models/SPV', () => ({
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
  normalizeSpvType: jest.fn((t) => t || 'fund_lead'),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  VALID_SPV_TYPES: ['fund_lead', 'founder_self_raise', 'syndicate_lead'],
  REQUIRED_STEPS_FOR_REVIEW: [],
}));

jest.mock('../../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findBySPV: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: {
    isValidStatus: (s) => ['invited', 'applied', 'committed', 'wired', 'declined'].includes(s),
    isValidEmail: (e) => /.+@.+\..+/.test(e),
  },
}));

const SPV = require('../../../models/SPV');
const SPVInvestor = require('../../../models/SPVInvestor');
const controller = require('../../../controllers/SPV');

const SPV_ID = 'spv_9a097271-4df9-4cf1-8efa-889fa7411a60';
const COMPANY = 'comp_sponsor';

const SPONSOR = {
  userId: 'founder_1', id: 'founder_1', _id: 'founder_1',
  role: 'founder', email: 'f@sponsor.example', companyId: COMPANY,
};

/**
 * The stored values are DELIBERATELY WRONG in these fixtures. That is the
 * point: if a test seeded them to agree with the LP rows it could not tell a
 * computed answer from a stored one.
 */
function spvRow(overrides = {}) {
  return {
    SPVID: SPV_ID,
    Name: 'Sponsor Growth Fund I',
    ParentCompanyID: COMPANY,
    Status: 'raising',
    spvType: 'fund_lead',
    totalRaised: 999999,
    lpCount: 42,
    ...overrides,
  };
}

/** Real LPs: 50k committed + 25k wired = 75k across 2 counted LPs. */
const LP_ROWS = [
  { _id: 'lp1', spvId: SPV_ID, email: 'a@lp.example', status: 'committed', committedAmount: 50000 },
  { _id: 'lp2', spvId: SPV_ID, email: 'b@lp.example', status: 'wired', committedAmount: 25000 },
  // Not yet money: an invite and an application are not a commitment, and a
  // declined LP is explicitly not one. None of these count.
  { _id: 'lp3', spvId: SPV_ID, email: 'c@lp.example', status: 'invited', committedAmount: 0 },
  { _id: 'lp4', spvId: SPV_ID, email: 'd@lp.example', status: 'applied', committedAmount: 100000 },
  { _id: 'lp5', spvId: SPV_ID, email: 'e@lp.example', status: 'declined', committedAmount: 500000 },
];

function mockReqRes(user = SPONSOR, params = { id: SPV_ID }) {
  return {
    req: { params, body: {}, query: {}, user, originalUrl: `/api/v1/spv/${params.id}` },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0][0];

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findOne.mockImplementation(async (f) => (f && f.SPVID === SPV_ID ? spvRow() : null));
  SPV.findBySPVID.mockImplementation(async (id) => (id === SPV_ID ? spvRow() : null));
  SPV.findById.mockResolvedValue(null);
  SPVInvestor.findBySPV.mockResolvedValue(LP_ROWS.map((r) => ({ ...r })));
  SPVInvestor.find.mockResolvedValue(LP_ROWS.map((r) => ({ ...r })));
});

describe('#1388 getSPVById reports totals computed from the real LP rows', () => {
  it('reports the summed commitment, not the stale stored 999999', async () => {
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res).totalRaised).toBe(75000);
  });

  it('reports the counted LPs, not the stale stored 42', async () => {
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(bodyOf(res).lpCount).toBe(2);
  });

  it('counts only committed and wired LPs', async () => {
    // invited/applied/declined are not money in the deal. Counting `applied`
    // would overstate a raise by 100k here, and counting `declined` by 500k —
    // which is exactly the kind of wrong headline number #1388 is about.
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    const body = bodyOf(res);
    expect(body.totalRaised).toBe(75000);
    expect(body.lpCount).toBe(2);
  });

  it('reports zero for an SPV with no LPs rather than the stored value', async () => {
    SPVInvestor.findBySPV.mockResolvedValue([]);
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(bodyOf(res).totalRaised).toBe(0);
    expect(bodyOf(res).lpCount).toBe(0);
  });

  it('tolerates a missing or non-numeric committedAmount', async () => {
    SPVInvestor.findBySPV.mockResolvedValue([
      { _id: 'x', spvId: SPV_ID, status: 'committed' },
      { _id: 'y', spvId: SPV_ID, status: 'committed', committedAmount: 'not-a-number' },
      { _id: 'z', spvId: SPV_ID, status: 'wired', committedAmount: 1000 },
    ]);
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    // NaN must not propagate into a financial figure.
    expect(bodyOf(res).totalRaised).toBe(1000);
    expect(bodyOf(res).lpCount).toBe(3);
  });
});

describe('#1388 the manual escape hatch is preserved, not destroyed', () => {
  // #1388 asks that a deliberate manual value not be silently overwritten.
  // Nothing is written at all — this is a read-side computation — and the
  // stored values stay visible under their own keys so an off-platform figure
  // is never lost.
  it('still surfaces the stored values under their own keys', async () => {
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    const body = bodyOf(res);
    expect(body.storedTotalRaised).toBe(999999);
    expect(body.storedLpCount).toBe(42);
  });

  it('reports the divergence rather than resolving it silently', async () => {
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    // A sponsor who entered 999999 deliberately needs to be told the LP rows
    // say 75000, not have one number quietly win.
    expect(bodyOf(res).totalsDiverge).toBe(true);
  });

  it('reports no divergence when the stored values already agree', async () => {
    SPV.findOne.mockResolvedValue(spvRow({ totalRaised: 75000, lpCount: 2 }));
    SPV.findBySPVID.mockResolvedValue(spvRow({ totalRaised: 75000, lpCount: 2 }));

    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(bodyOf(res).totalsDiverge).toBe(false);
  });

  it('writes nothing to the SPV row on a read', async () => {
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1388 a failed LP lookup must not fabricate a total', () => {
  it('falls back to the stored value rather than reporting 0 raised', async () => {
    // Reporting 0 on a lookup failure would be the #1080 shape — a confident
    // wrong financial number. The stored value is at least a number a human
    // once entered.
    SPVInvestor.findBySPV.mockRejectedValue(new Error('zerodb down'));

    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = bodyOf(res);
    expect(body.totalRaised).toBe(999999);
    expect(body.totalsComputed).toBe(false);
  });

  it('marks the totals as computed when the lookup succeeded', async () => {
    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(bodyOf(res).totalsComputed).toBe(true);
  });
});

describe('#1388 the tenancy boundary is unchanged', () => {
  // The computation adds an extra read keyed on spvId. It must not become a
  // way to learn another company's raise size.
  it('still 403s a founder at another company before computing anything', async () => {
    const { req, res } = mockReqRes({ ...SPONSOR, companyId: 'comp_unrelated' });
    await controller.getSPVById(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SPVInvestor.findBySPV).not.toHaveBeenCalled();
  });

  it('does not leak the raise size in the refusal', async () => {
    const { req, res } = mockReqRes({ ...SPONSOR, companyId: 'comp_unrelated' });
    await controller.getSPVById(req, res);

    const payload = JSON.stringify(res.json.mock.calls);
    expect(payload).not.toContain('75000');
    expect(payload).not.toContain('999999');
  });

  it('only sums LPs of this SPV', async () => {
    await controller.getSPVById(...Object.values(mockReqRes()).slice(0, 2));

    if (SPVInvestor.findBySPV.mock.calls.length > 0) {
      const [spvId] = SPVInvestor.findBySPV.mock.calls[0];
      expect(spvId).toBe(SPV_ID);
    }
  });

  it('drops an LP row belonging to a different SPV', async () => {
    // ZeroDB substring-matches JSON string fields on reads (#979), so the
    // spvId filter is not a guarantee on its own.
    SPVInvestor.findBySPV.mockResolvedValue([
      { _id: 'mine', spvId: SPV_ID, status: 'committed', committedAmount: 10000 },
      { _id: 'other', spvId: `${SPV_ID}-extra`, status: 'committed', committedAmount: 999 },
    ]);

    const { req, res } = mockReqRes();
    await controller.getSPVById(req, res);

    expect(bodyOf(res).totalRaised).toBe(10000);
    expect(bodyOf(res).lpCount).toBe(1);
  });
});
