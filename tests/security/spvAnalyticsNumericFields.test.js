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

const SPV = require('../../models/SPV');
const SPVasset = require('../../models/SPVasset');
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
  SPV.find.mockResolvedValue(STRING_SPVS);
});

describe('#1805 the premise: these rows really do concatenate', () => {
  it('ANTI-VACUITY: the fixture carries strings, not numbers', () => {
    // If a later edit "tidied" these to numbers, every assertion below would
    // pass against the bug. This is the guard on the guard.
    STRING_SPVS.forEach((spv) => {
      expect(typeof spv.TotalAssets).toBe('string');
      expect(typeof spv.CommittedCapital).toBe('string');
      expect(typeof spv.InvestedCapital).toBe('string');
      expect(typeof spv.CurrentValuation).toBe('string');
      expect(typeof spv.ReturnRate).toBe('string');
    });
  });

  it('ANTI-VACUITY: the pre-fix expression really is wrong on this fixture', () => {
    // The exact pre-fix source expression, so the bug is demonstrated here
    // rather than only described in prose.
    const broken = STRING_SPVS.reduce((sum, spv) => sum + (spv.TotalAssets || 0), 0);
    expect(broken).toBe('010000004000000');
    expect(broken).not.toBe(5000000);
  });
});

describe('#1805 getSPVAnalytics must sum, not concatenate', () => {
  it('totals the four money fields as numbers', async () => {
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.totalAssets).toBe(5000000);
    expect(res.body.totalCommitted).toBe(7000000);
    expect(res.body.totalInvested).toBe(4000000);
    expect(res.body.totalValuation).toBe(10000000);
  });

  it('returns NUMBERS, not numeric-looking strings', async () => {
    // A caller doing further arithmetic on these propagates the bug outward,
    // so the type is part of the contract and not merely cosmetic.
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    ['totalAssets', 'totalCommitted', 'totalInvested', 'totalValuation']
      .forEach((k) => expect(typeof res.body[k]).toBe('number'));
  });

  it('computes averageReturn correctly — the QUIET failure', async () => {
    // THE ONE THAT MATTERS. Pre-fix this is 510: ("10"+"20")/2 = "1020"/2.
    // A plausible number, wrong by 34x, and already of type `number` because
    // the division coerced — so only the value can tell.
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.averageReturn).toBe(15);
    expect(res.body.averageReturn).not.toBe(510);
  });

  it('accumulates performanceByType as a number', async () => {
    const res = makeRes();
    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.performanceByType).toEqual({ Fund: 30 });
  });

  it('keeps topPerformers sorted correctly (verified, not assumed)', async () => {
    // Flagged on the issue as needing a look rather than an assumption.
    // Subtraction coerces, so this was already right — asserted so a later
    // "cleanup" of the sort cannot silently break it.
    SPV.find.mockResolvedValue([
      { ...STRING_SPVS[0], SPVID: 'SPV-A', ReturnRate: '9' },
      { ...STRING_SPVS[1], SPVID: 'SPV-B', ReturnRate: '10' },
      { ...STRING_SPVS[0], SPVID: 'SPV-C', ReturnRate: '20' },
    ]);
    const res = makeRes();

    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.topPerformers.map((s) => s.SPVID)).toEqual(['SPV-C', 'SPV-B', 'SPV-A']);
  });

  it('handles absent and non-numeric fields without producing NaN', async () => {
    // #1189: the base model enforces neither declared types nor `required`, so
    // a field can arrive absent, null, or as a non-numeric string. Coercing
    // must not turn a missing value into NaN, which would poison the whole sum
    // and is a worse answer than 0.
    SPV.find.mockResolvedValue([
      { SPVID: 'SPV-1', companyId: COMPANY, SPVType: 'Fund', TotalAssets: '1000' },
      { SPVID: 'SPV-2', companyId: COMPANY, SPVType: 'Fund' },
      { SPVID: 'SPV-3', companyId: COMPANY, SPVType: 'Fund', TotalAssets: null },
      { SPVID: 'SPV-4', companyId: COMPANY, SPVType: 'Fund', TotalAssets: 'not-a-number' },
    ]);
    const res = makeRes();

    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalAssets).toBe(1000);
    expect(Number.isNaN(res.body.totalAssets)).toBe(false);
    expect(Number.isNaN(res.body.averageReturn)).toBe(false);
  });

  it('still reports zero for an empty portfolio', async () => {
    SPV.find.mockResolvedValue([]);
    const res = makeRes();

    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalAssets).toBe(0);
    expect(res.body.averageReturn).toBe(0);
  });

  it('is unchanged for rows that already carry real numbers', async () => {
    // Back-compat: model-created rows do carry numbers, and the coercion must
    // be a no-op on them rather than a behaviour change.
    SPV.find.mockResolvedValue([
      { SPVID: 'SPV-1', companyId: COMPANY, SPVType: 'Fund', TotalAssets: 1000000, ReturnRate: 10 },
      { SPVID: 'SPV-2', companyId: COMPANY, SPVType: 'Fund', TotalAssets: 4000000, ReturnRate: 20 },
    ]);
    const res = makeRes();

    await SPVController.getSPVAnalytics(req(), res);

    expect(res.body.totalAssets).toBe(5000000);
    expect(res.body.averageReturn).toBe(15);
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
