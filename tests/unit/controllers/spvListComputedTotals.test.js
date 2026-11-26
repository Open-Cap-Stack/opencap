/**
 * Issue #1388 follow-up — the LIST endpoint still serves the stale stored
 * totals that #1406 fixed on the detail endpoint.
 *
 * #1406 (`dcab0f01`) introduced `withComputedTotals` and applied it to
 * `getSPVById`. Both list paths in `getSPVs` — the investor branch and the
 * staff branch — still return `withFounderLedShape(s)` with the raw stored
 * `totalRaised`/`lpCount` straight off the row.
 *
 * That leaves the original defect live on the page most likely to surface it.
 * `app/(dashboard)/spv/page.jsx` renders a "$ Raised" cell per row as
 * `formatRaisedVsAllocation(spv.totalRaised, spv.allocation)` — literally
 * "totalRaised / allocation", e.g. "$250k / $500k". So today the SPV list and
 * the SPV detail page disagree about the same raise: open the list, see one
 * number; click through, see another. #1388's complaint was two numbers for
 * one quantity on the same screen, and fixing only the detail read moved that
 * inconsistency rather than removing it.
 *
 * This is a gap in the fix, not a disagreement with it. `withComputedTotals`
 * is the right design — in particular its escape hatch, which keeps the
 * stored values under `storedTotalRaised`/`storedLpCount` with a
 * `totalsDiverge` flag, so a deliberately-entered off-platform wire is
 * reported rather than silently overwritten. That answered the manual-curation
 * question #1388 asked better than removing the fields would have. These
 * tests reuse the helper as-is and only extend its reach to the list.
 *
 * Cost note: the list now issues one LP lookup per SPV. Accepted rather than
 * optimised, because correctness on a page whose whole job is comparing
 * raises across SPVs is worth more than the round trips, and the helper
 * already fails soft per row (`totalsComputed: false`) so a slow or failing
 * lookup degrades one row rather than the response.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findBySPVID: jest.fn(),
  findOneAndUpdate: jest.fn(),
  normalizeStatus: jest.fn((s) => s || 'draft'),
  normalizeSpvType: jest.fn((t) => t || 'fund_lead'),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
}));

jest.mock('../../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findBySPV: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: {
    isValidStatus: (s) => ['invited', 'applied', 'committed', 'wired', 'declined'].includes(s),
    isValidEmail: (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || ''),
  },
}));

jest.mock('../../../models/SPVTimeline', () => ({ create: jest.fn(), findBySPV: jest.fn() }));

const SPV = require('../../../models/SPV');
const SPVInvestor = require('../../../models/SPVInvestor');
const controller = require('../../../controllers/SPV');

const SPONSOR = 'comp_sponsor';

/** Stored totals deliberately disagree with the LP rows: 25k/1 vs 400k/2. */
const SPV_A = {
  row_id: 'row_a',
  SPVID: 'spv_a',
  Name: 'Acme SPV I',
  ParentCompanyID: SPONSOR,
  Status: 'raising',
  allocation: 1000000,
  totalRaised: 25000,
  lpCount: 1,
};

const LP_ROWS_A = [
  { row_id: 'lp_1', spvId: 'spv_a', status: 'committed', committedAmount: 250000 },
  { row_id: 'lp_2', spvId: 'spv_a', status: 'wired', committedAmount: 150000 },
  { row_id: 'lp_3', spvId: 'spv_a', status: 'invited', committedAmount: 0 },
  { row_id: 'lp_4', spvId: 'spv_a', status: 'applied', committedAmount: 500000 },
  { row_id: 'lp_5', spvId: 'spv_a', status: 'declined', committedAmount: 300000 },
];

const EXPECTED_RAISED = 400000;
const EXPECTED_LP_COUNT = 2;

const STAFF = { userId: 'u1', id: 'u1', role: 'founder', companyId: SPONSOR, email: 'f@sponsor.com' };

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
}

/**
 * Prove the handler responded before reading what it sent.
 *
 * Earned its place: an earlier version of this suite read
 * `res.json.mock.calls[0][0]` directly, and every negative assertion
 * ("not 1200000", "is finite") passed against the unfixed controller purely
 * because the body was `undefined`. A test that reads its subject out of a
 * mock's call history asserts nothing when the call never happened.
 */
function sentBody(res) {
  expect(res.json).toHaveBeenCalledTimes(1);
  return res.json.mock.calls[0][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  SPV.find.mockResolvedValue([SPV_A]);
  SPV.findBySPVID.mockResolvedValue(SPV_A);
  SPV.findOne.mockResolvedValue(SPV_A);
  SPV.findById.mockResolvedValue(SPV_A);
  SPVInvestor.findBySPV.mockResolvedValue(LP_ROWS_A);
  SPVInvestor.find.mockResolvedValue(LP_ROWS_A);
});

describe('#1388 follow-up: GET /spv (list) computes totals like the detail read does', () => {
  it('returns the LP-derived raise, not the stale stored value', async () => {
    const req = { params: {}, query: {}, body: {}, user: STAFF };
    const res = mockRes();

    await controller.getSPVs(req, res);

    const row = sentBody(res).spvs[0];
    expect(row.totalRaised).toBe(EXPECTED_RAISED);
    expect(row.lpCount).toBe(EXPECTED_LP_COUNT);
    // Non-vacuity: the stored values must genuinely differ, or the assertions
    // above would hold with no computation at all.
    expect(SPV_A.totalRaised).not.toBe(EXPECTED_RAISED);
    expect(SPV_A.lpCount).not.toBe(EXPECTED_LP_COUNT);
  });

  it('excludes invited, applied and declined LPs, as the detail read does', async () => {
    // `applied` carries 500k and `declined` 300k, so a naive sum over every
    // row would report 1,200,000. Overstating a raise is the dangerous
    // direction: a sponsor reading a filled allocation stops raising.
    const req = { params: {}, query: {}, body: {}, user: STAFF };
    const res = mockRes();

    await controller.getSPVs(req, res);

    const row = sentBody(res).spvs[0];
    expect(row.totalRaised).not.toBe(1200000);
    expect(row.totalRaised).toBe(EXPECTED_RAISED);
  });

  it('agrees with GET /spv/:id for the same SPV', async () => {
    // The actual user-visible bug: list and detail disagreeing about one
    // raise. Asserting the two handlers' outputs match is stronger than
    // asserting each against a constant, because it stays true if the
    // definition of "raised" is ever revised in one place.
    const listRes = mockRes();
    await controller.getSPVs({ params: {}, query: {}, body: {}, user: STAFF }, listRes);

    const detailRes = mockRes();
    await controller.getSPVById(
      { params: { id: 'spv_a' }, query: {}, body: {}, user: STAFF },
      detailRes
    );

    const fromList = sentBody(listRes).spvs[0];
    const fromDetail = sentBody(detailRes);

    expect(fromList.totalRaised).toBe(fromDetail.totalRaised);
    expect(fromList.lpCount).toBe(fromDetail.lpCount);
  });

  it('carries the stored values and divergence flag through the list too', async () => {
    // #1406's escape hatch is the reason that fix was right: a deliberately
    // entered off-platform wire is reported, not overwritten. The list must
    // expose the same provenance or a client cannot tell a computed total
    // from a fallback one.
    const req = { params: {}, query: {}, body: {}, user: STAFF };
    const res = mockRes();

    await controller.getSPVs(req, res);

    const row = sentBody(res).spvs[0];
    expect(row.storedTotalRaised).toBe(25000);
    expect(row.storedLpCount).toBe(1);
    expect(row.totalsDiverge).toBe(true);
  });

  it('reports a zero raise for an SPV with no LPs', async () => {
    SPVInvestor.findBySPV.mockResolvedValue([]);
    const req = { params: {}, query: {}, body: {}, user: STAFF };
    const res = mockRes();

    await controller.getSPVs(req, res);

    const row = sentBody(res).spvs[0];
    expect(row.totalRaised).toBe(0);
    expect(row.lpCount).toBe(0);
  });

  it('falls back per row and still lists when an LP lookup fails', async () => {
    // A derived metric must not be able to take down the list it decorates.
    // Degrading to the stored value is strictly no worse than today.
    SPVInvestor.findBySPV.mockRejectedValue(new Error('backend unavailable'));
    const req = { params: {}, query: {}, body: {}, user: STAFF };
    const res = mockRes();

    await controller.getSPVs(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = sentBody(res);
    expect(body.spvs).toHaveLength(1);
    expect(body.spvs[0].SPVID).toBe('spv_a');
    // #1406's own reasoning: a confident `totalRaised: 0` over a real raise is
    // the #1080 shape, so a failed lookup must not report zero.
    expect(body.spvs[0].totalRaised).not.toBe(0);
  });

  it('preserves the list projection fields the frontend relies on', async () => {
    // The list adds name/status/spvId aliases that the detail read does not.
    // Wrapping with another helper must not drop them.
    const req = { params: {}, query: {}, body: {}, user: STAFF };
    const res = mockRes();

    await controller.getSPVs(req, res);

    const row = sentBody(res).spvs[0];
    expect(row.name).toBe('Acme SPV I');
    expect(row.status).toBe('raising');
    expect(row.spvId).toBe('spv_a');
    expect(row.allocation).toBe(1000000);
    // withFounderLedShape's contribution must survive too.
    expect(row.spvType).toBeDefined();
    expect(row.hasSponsorCompany).toBeDefined();
  });

  it('computes per-SPV rather than applying one SPV\'s total to every row', async () => {
    // The bug a Promise.all over a shared variable would introduce.
    const SPV_B = { ...SPV_A, row_id: 'row_b', SPVID: 'spv_b', Name: 'Beta SPV' };
    SPV.find.mockResolvedValue([SPV_A, SPV_B]);
    SPVInvestor.findBySPV.mockImplementation((spvId) => Promise.resolve(
      spvId === 'spv_a'
        ? LP_ROWS_A
        : [{ row_id: 'lp_b1', spvId: 'spv_b', status: 'committed', committedAmount: 75000 }]
    ));

    const req = { params: {}, query: {}, body: {}, user: STAFF };
    const res = mockRes();

    await controller.getSPVs(req, res);

    const rows = sentBody(res).spvs;
    const byId = Object.fromEntries(rows.map((r) => [r.SPVID, r]));
    expect(byId.spv_a.totalRaised).toBe(EXPECTED_RAISED);
    expect(byId.spv_a.lpCount).toBe(2);
    expect(byId.spv_b.totalRaised).toBe(75000);
    expect(byId.spv_b.lpCount).toBe(1);
  });
});

describe('#1388 follow-up: the investor list branch computes totals too', () => {
  /**
   * `getSPVs` has two list paths — an investor branch that resolves SPVs via
   * the caller's LP records, and the staff branch above. Fixing one and not
   * the other would just relocate the inconsistency again, which is the whole
   * lesson of this follow-up.
   */
  const INVESTOR = { userId: 'inv_1', id: 'inv_1', role: 'investor', email: 'lp@x.com' };

  it('returns LP-derived totals for an investor listing their own SPVs', async () => {
    SPVInvestor.find.mockResolvedValue([{ row_id: 'lp_1', spvId: 'spv_a', userId: 'inv_1', status: 'committed' }]);
    SPVInvestor.findBySPV.mockResolvedValue(LP_ROWS_A);
    SPV.find.mockResolvedValue([SPV_A]);

    const req = { params: {}, query: {}, body: {}, user: INVESTOR };
    const res = mockRes();

    await controller.getSPVs(req, res);

    const body = sentBody(res);
    // The investor branch resolves SPVs through LP records; if it returned
    // none, this case would assert nothing, so prove a row came back first.
    expect(body.spvs.length).toBeGreaterThan(0);
    expect(body.spvs[0].totalRaised).toBe(EXPECTED_RAISED);
    expect(body.spvs[0].lpCount).toBe(EXPECTED_LP_COUNT);
  });
});
