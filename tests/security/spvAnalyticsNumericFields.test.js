'use strict';

/**
 * Issue #1805 — SPV portfolio analytics concatenate string money fields.
 *
 * ZeroDB returns numeric fields as STRINGS for real rows. Measured on live
 * production data in #1220, not hypothesised. So `+` concatenates:
 *
 *     "1000000" + "4000000"  ->  "010000004000000"
 *
 * This is the FIFTH independent instance of the fact `utils/numericField.js`
 * exists to stop re-discovering (#1220 comparison, #1772 waterfall, #1779 SAFE
 * dilution, #1800 equity grants, this one SPV portfolio).
 *
 * ## averageReturn is the one that matters most
 *
 * The four `total*` fields fail LOUDLY — `"010000004000000"` is visibly
 * garbage and a dashboard showing it gets reported within minutes.
 * `averageReturn` fails QUIETLY:
 *
 *     ("10" + "20") / 2  ->  "1020" / 2  ->  510
 *
 * `510` is a plausible-looking number, wrong by 34x, and the division coerces
 * the concatenated string back to a number so the TYPE tells you nothing
 * either. A test asserting `typeof averageReturn === 'number'` passes against
 * the bug. Only the value distinguishes fixed from broken, which is why every
 * assertion here is on the value.
 *
 * ## Why the earlier sweeps for this family did not reach here
 *
 * Worth pinning, because it is the reusable part:
 *
 *  1. The field names share NO vocabulary with the already-fixed files. Those
 *     were `numberOfShares` / `issuedShares` / `authorizedShares`. These are
 *     `TotalAssets`, `CommittedCapital`, `InvestedCapital`, `CurrentValuation`,
 *     `Value`, `ReturnRate`. The family is defined by the OPERATION on a stored
 *     numeric, not by the field's name.
 *  2. PascalCase. The SPV models use `TotalAssets`, not `totalAssets`, so even
 *     a case-sensitive sweep for `total`-prefixed accumulations misses them.
 *
 * ## CORRECTION (#1913): point 2 above was FALSE, and this file is how the
 * ## falsehood got certified
 *
 * `models/SPV.js` does NOT declare `TotalAssets`, `CommittedCapital`,
 * `InvestedCapital`, `CurrentValuation`, `ReturnRate` or `SPVType`. None of the
 * six is declared anywhere, and none has a writer anywhere in the repo —
 * checked across controllers/, services/, models/, utils/, middleware/, jobs/
 * and scripts/ for both `Field:` and `.Field =` shapes. The model's PascalCase
 * group is `SPVID`, `Name`, `Status`, `ParentCompanyID`, `CreationDate`,
 * `ComplianceStatus`; everything added since is camelCase (`spvType`,
 * `totalRaised`, `lpCount`, `roundSize`, `allocation`, `gpCommitmentAmount`).
 * These six reads took PascalCase names for fields in the camelCase group.
 *
 * So every aggregate on the endpoint was structurally 0 — and the fixtures in
 * THIS FILE, written to the reader rather than to the schema, supplied all six
 * invented names and therefore certified that as correct. #1805's coercion was
 * real and is kept below for SPVasset; it simply had nothing to coerce here.
 *
 * Two lessons worth keeping beyond the code they describe:
 *
 *  - A `numericField()` wrapper makes a site LOOK swept. Four of the six reads
 *    were wrapped, which is exactly the marker a reader checking for the
 *    #1784/#1811 family looks for and accepts. That family is about a field's
 *    TYPE; this was its NAME, and no numeric, id-spelling (#1661) or scoping
 *    sweep can see it.
 *  - A fixture derived from the reader cannot falsify the reader. Same
 *    mechanism as #1904 (#916's scoping suite passed on bare rows ZeroDB never
 *    returns) and #1873 (fixtures used undeclared field names). The
 *    getSPVAnalytics fixtures are now built from declared keys and asserted
 *    against the live schema so they cannot drift back.
 *
 * `controllers/investorPortalController.js:136` in this same theme already
 * coerces correctly (`sum + (Number(s.investmentAmount) || 0)`), so the pattern
 * was known locally and these sites were simply never revisited.
 *
 * ## What is NOT changed
 *
 * The `topPerformers` sort at SPV.js:1360 — `(b.ReturnRate || 0) - (a.ReturnRate || 0)`.
 * I flagged it on the issue as unverified and then verified it: subtraction
 * coerces, so string return rates sort correctly. Asserted below rather than
 * left as an assumption, and deliberately not "fixed" — changing correct code
 * to look more correct is how a cleanup introduces a regression.
 *
 * The `|| 0` fallback semantics are also untouched. They conflate absent, null
 * and zero, so the analytics cannot distinguish "no SPVs have assets recorded"
 * from "assets are zero". That is a real product question, filed as such on the
 * issue, and bundling it into a reproduced arithmetic fix is how #1682 became a
 * double-fix.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
}));
jest.mock('../../models/SPVasset', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));
// #1913: portfolio totals now come from LP rows (committedAmount/wiredAmount),
// the same source #1388 made authoritative for a single SPV's totalRaised.
jest.mock('../../models/SPVInvestor', () => ({
  findBySPV: jest.fn(),
  find: jest.fn(),
}));

const SPV = require('../../models/SPV');
const SPVasset = require('../../models/SPVasset');
const SPVInvestor = require('../../models/SPVInvestor');
const SPVController = require('../../controllers/SPV');
const SPVAssetController = require('../../controllers/SPVasset');

const COMPANY = 'COMP-1805';

const makeRes = () => {
  const res = {};
  res.statusCode = null;
  res.body = null;
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const req = (over = {}) => ({
  body: {},
  query: {},
  params: {},
  user: { userId: 'u1', _id: 'u1', role: 'admin', companyId: COMPANY },
  ...over,
});

/**
 * Two SPVs whose numeric fields are STRINGS — the shape ZeroDB really returns
 * (#1220). Chosen so every concatenation is unmistakable: 1e6 + 4e6 = 5e6, but
 * concatenated reads "010000004000000".
 *
 * #1913: these keys are NOT declared on models/SPV.js and are not written
 * anywhere — see the CORRECTION in the file docblock. The fixture is KEPT, and
 * deliberately not repaired, because the block below is now a pure arithmetic
 * demonstration of why `+` on a ZeroDB string concatenates. That lesson is
 * real and still worth pinning; it is just no longer a statement about this
 * endpoint's fields. The live getSPVAnalytics cases use declared names and
 * assert that programmatically against the schema.
 *
 * It is no longer fed to SPV.find — doing so would re-certify the invented
 * names as a plausible row shape, which is exactly how #1913 survived #1805.
 */
const STRING_SPVS = [
  {
    SPVID: 'SPV-1', companyId: COMPANY, Status: 'raising', SPVType: 'Fund',
    TotalAssets: '1000000', CommittedCapital: '2000000',
    InvestedCapital: '1500000', CurrentValuation: '3000000', ReturnRate: '10',
  },
  {
    SPVID: 'SPV-2', companyId: COMPANY, Status: 'raising', SPVType: 'Fund',
    TotalAssets: '4000000', CommittedCapital: '5000000',
    InvestedCapital: '2500000', CurrentValuation: '7000000', ReturnRate: '20',
  },
];

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#1805 the premise: a ZeroDB string really does concatenate', () => {
  it('ANTI-VACUITY: the fixture carries strings, not numbers', () => {
    // If a later edit "tidied" these to numbers, the demonstration below would
    // pass trivially. This is the guard on the guard.
    STRING_SPVS.forEach((spv) => {
      expect(typeof spv.TotalAssets).toBe('string');
      expect(typeof spv.CommittedCapital).toBe('string');
      expect(typeof spv.InvestedCapital).toBe('string');
      expect(typeof spv.CurrentValuation).toBe('string');
      expect(typeof spv.ReturnRate).toBe('string');
    });
  });

  it('ANTI-VACUITY: the pre-#1805 expression really is wrong on this fixture', () => {
    // The exact pre-#1805 source expression, so the arithmetic bug is
    // demonstrated here rather than only described in prose. Still the reason
    // every money total in this file is asserted by VALUE and by TYPE.
    const broken = STRING_SPVS.reduce((sum, spv) => sum + (spv.TotalAssets || 0), 0);
    expect(broken).toBe('010000004000000');
    expect(broken).not.toBe(5000000);
  });
});

/**
 * #1913: the getSPVAnalytics cases, rebuilt on the field names the schema
 * actually declares. The old block asserted on `TotalAssets`,
 * `CommittedCapital`, `InvestedCapital`, `CurrentValuation`, `ReturnRate` and
 * `SPVType` — none of which exists — so it passed while the endpoint returned
 * all zeros.
 *
 * #1805's arithmetic concern is PRESERVED, not dropped: the LP amounts below
 * are strings, as ZeroDB really returns them (#1220), and the totals are
 * asserted by value AND type. Coercion still matters; it just has real fields
 * to act on now.
 */
describe('#1913 getSPVAnalytics reads fields the schema declares', () => {
  const DECLARED_SPVS = [
    {
      SPVID: 'SPV-1', ParentCompanyID: COMPANY, Status: 'raising',
      Name: 'Alpha', spvType: 'fund_lead', totalRaised: 4000000,
    },
    {
      SPVID: 'SPV-2', ParentCompanyID: COMPANY, Status: 'closed',
      Name: 'Beta', spvType: 'syndicate_lead', totalRaised: 1000000,
    },
  ];

  // LP rows are where committed/wired capital really lives (#1388). Amounts as
  // STRINGS so #1805's concatenation concern is still exercised.
  const LP_ROWS = {
    'SPV-1': [
      { spvId: 'SPV-1', status: 'committed', committedAmount: '3000000', wiredAmount: '3000000' },
      { spvId: 'SPV-1', status: 'wired', committedAmount: '1000000', wiredAmount: '1000000' },
      // Not yet committed: must NOT count toward the raise.
      { spvId: 'SPV-1', status: 'invited', committedAmount: '9999999', wiredAmount: '0' },
      // #979: ZeroDB substring-matches, so a query for SPV-1 can return SPV-12.
      { spvId: 'SPV-12', status: 'committed', committedAmount: '5000000', wiredAmount: '5000000' },
    ],
    'SPV-2': [
      { spvId: 'SPV-2', status: 'committed', committedAmount: '1000000', wiredAmount: '250000' },
    ],
  };

  beforeEach(() => {
    SPV.find.mockResolvedValue(DECLARED_SPVS);
    SPVInvestor.findBySPV.mockImplementation(async (id) => LP_ROWS[id] || []);
  });

  it('ANTI-VACUITY: every fixture key is declared on models/SPV.js', () => {
    // The guard on the guard, and the one assertion that would have caught the
    // original bug. jest.requireActual because models/SPV is mocked above.
    const declared = Object.keys(jest.requireActual('../../models/SPV').schema || {});
    expect(declared.length).toBeGreaterThan(20);

    for (const spv of DECLARED_SPVS) {
      for (const key of Object.keys(spv)) {
        expect(declared).toContain(key);
      }
    }
    // And the six invented names really are absent, so this suite cannot drift
    // back to certifying them.
    for (const fake of ['TotalAssets', 'CommittedCapital', 'InvestedCapital',
      'CurrentValuation', 'ReturnRate', 'SPVType']) {
      expect(declared).not.toContain(fake);
    }
  });

  it('ANTI-VACUITY: the LP amounts are strings, so coercion is exercised', () => {
    // If a later edit "tidied" these to numbers, the sum assertions below
    // would pass against a concatenating implementation.
    expect(typeof LP_ROWS['SPV-1'][0].committedAmount).toBe('string');
    const broken = LP_ROWS['SPV-1'].slice(0, 2)
      .reduce((sum, lp) => sum + lp.committedAmount, '');
    expect(broken).toBe('30000001000000');
  });

  it('totals committed capital from LP rows, as a number', async () => {
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    // 3M + 1M (SPV-1, committed+wired) + 1M (SPV-2) = 5M.
    // The 9,999,999 'invited' row and SPV-12's 5M are both excluded.
    expect(res.body.totalCommitted).toBe(5000000);
    expect(typeof res.body.totalCommitted).toBe('number');
  });

  it('totals invested (wired) capital separately from committed', async () => {
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    // Money actually received: 3M + 1M + 0 + 250k.
    expect(res.body.totalInvested).toBe(4250000);
    expect(res.body.totalInvested).not.toBe(res.body.totalCommitted);
  });

  it('excludes a non-committed LP from the raise', async () => {
    // Stated separately because it is the difference between a raise and a
    // pipeline, and 9,999,999 would dominate the total if counted.
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalCommitted).not.toBe(14999999);
  });

  it('does not absorb a longer SPV id\'s capital (#979 substring match)', async () => {
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    // SPV-12's 5M must not land in SPV-1's total.
    expect(res.body.totalCommitted).toBe(5000000);
    expect(res.body.topByCapitalRaised[0].committedCapital).toBe(4000000);
  });

  it('groups capital by the declared spvType, not one "Other" bucket', async () => {
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.capitalByType).toEqual({
      fund_lead: 4000000,
      syndicate_lead: 1000000,
    });
    expect(res.body.capitalByType).not.toHaveProperty('Other');
  });

  it('RANKS by capital raised — the sort is no longer a no-op', async () => {
    // The load-bearing case. Pre-fix every comparison was `0 - 0`, so the sort
    // did nothing and the output was storage order labelled as a ranking.
    // Reversing the input must NOT reverse the output.
    const forward = makeRes();
    await SPVController.getSPVAnalytics(req(), forward);

    SPV.find.mockResolvedValue([...DECLARED_SPVS].reverse());
    const reversed = makeRes();
    await SPVController.getSPVAnalytics(req(), reversed);

    expect(forward.body.topByCapitalRaised.map((s) => s.Name)).toEqual(['Alpha', 'Beta']);
    expect(reversed.body.topByCapitalRaised.map((s) => s.Name)).toEqual(['Alpha', 'Beta']);
  });

  it('reports unsupported metrics as null with a reason, never as 0', async () => {
    // #1873's rule: a structurally-zero figure is worse than an absent one,
    // because it is believed. There is no stored asset total, current mark or
    // return rate, so these must not read as "this portfolio is worth 0".
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalAssets).toBeNull();
    expect(res.body.totalValuation).toBeNull();
    expect(res.body.averageReturn).toBeNull();
    expect(res.body.unavailableMetrics).toEqual(
      expect.arrayContaining(['totalAssets', 'totalValuation', 'averageReturn'])
    );
    expect(String(res.body.unavailableReason)).toMatch(/no stored counterpart/i);
  });

  it('retires the old keys as explicit nulls rather than dropping them', async () => {
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body).toHaveProperty('topPerformers', null);
    expect(res.body).toHaveProperty('performanceByType', null);
  });

  it('names an SPV whose LP read failed instead of understating silently', async () => {
    // A confident portfolio total that quietly omits an SPV is the #1080 shape.
    SPVInvestor.findBySPV.mockImplementation(async (id) => {
      if (id === 'SPV-2') throw new Error('LP table unreachable');
      return LP_ROWS[id] || [];
    });

    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalCommitted).toBe(4000000);
    expect(res.body.totalsPartial).toBe(true);
    expect(res.body.failedSpvIds).toEqual(['SPV-2']);
  });

  it('produces no NaN for absent or non-numeric LP amounts', async () => {
    SPVInvestor.findBySPV.mockImplementation(async (id) => (id === 'SPV-1' ? [
      { spvId: 'SPV-1', status: 'committed', committedAmount: 'not-a-number' },
      { spvId: 'SPV-1', status: 'committed' },
      { spvId: 'SPV-1', status: 'committed', committedAmount: '500', wiredAmount: null },
    ] : []));

    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalCommitted).toBe(500);
    expect(Number.isNaN(res.body.totalCommitted)).toBe(false);
    expect(Number.isNaN(res.body.totalInvested)).toBe(false);
  });

  it('still reports zero for a genuinely empty portfolio', async () => {
    // The regression control: real emptiness must still read as empty.
    SPV.find.mockResolvedValue([]);
    SPVInvestor.findBySPV.mockResolvedValue([]);

    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalSPVs).toBe(0);
    expect(res.body.totalCommitted).toBe(0);
    expect(res.body.topByCapitalRaised).toEqual([]);
    expect(res.body.capitalByType).toEqual({});
  });
});

describe('#1805 SPVasset valuation-by-type must sum, not concatenate', () => {
  const STRING_ASSETS = [
    { SPVID: 'SPV-1', companyId: COMPANY, Type: 'equity', Value: '1000000' },
    { SPVID: 'SPV-1', companyId: COMPANY, Type: 'equity', Value: '4000000' },
    { SPVID: 'SPV-2', companyId: COMPANY, Type: 'equity', Value: '2500000' },
  ];

  beforeEach(() => {
    SPVasset.find.mockResolvedValue(STRING_ASSETS);
  });

  it('totals the portfolio valuation as a number', async () => {
    const res = makeRes();
    await SPVAssetController.getAssetTypeValuation(
      req({ params: { type: 'equity' } }), res
    );

    expect(res.body.totalValuation).toBe(7500000);
    expect(typeof res.body.totalValuation).toBe('number');
  });

  it('totals each SPV group as a number', async () => {
    // The per-SPV breakdown is what an LP sees for their own vehicle, so a
    // concatenated group total is the more directly visible half.
    const res = makeRes();
    await SPVAssetController.getAssetTypeValuation(
      req({ params: { type: 'equity' } }), res
    );

    const byId = Object.fromEntries(
      res.body.assetBreakdown.map((b) => [b.spvId, b.totalValue])
    );
    expect(byId['SPV-1']).toBe(5000000);
    expect(byId['SPV-2']).toBe(2500000);
  });

  it('does not produce NaN for an asset with no Value', async () => {
    SPVasset.find.mockResolvedValue([
      { SPVID: 'SPV-1', companyId: COMPANY, Type: 'equity', Value: '1000' },
      { SPVID: 'SPV-1', companyId: COMPANY, Type: 'equity' },
    ]);
    const res = makeRes();

    await SPVAssetController.getAssetTypeValuation(
      req({ params: { type: 'equity' } }), res
    );

    expect(res.body.totalValuation).toBe(1000);
  });
});
