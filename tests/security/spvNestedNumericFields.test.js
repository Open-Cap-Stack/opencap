'use strict';

/**
 * Issue #1817 — controllers/SPVNested.js concatenates string money fields.
 *
 * ZeroDB returns numeric fields as STRINGS for real rows. Measured against
 * live production data in #1220, not hypothesised. So `+` concatenates:
 *
 *     "1000000" + "4000000"  ->  "010000004000000"
 *
 * Sixth file in the family `utils/numericField.js` exists to stop
 * re-discovering (#1220 comparison, #1772 waterfall, #1779 SAFE dilution,
 * #1800 equity grants, #1805 SPV portfolio, this one SPV nested).
 *
 * ## Why every assertion here is on a VALUE, never a type
 *
 * Three of the broken outputs in this file are already of type `number`
 * because the expression that consumes the concatenated string coerces it
 * back. A test asserting `typeof roi === 'number'` passes against the bug.
 * Only the value distinguishes fixed from broken — the same trap #1805's
 * `averageReturn` (510 instead of 15) recorded.
 *
 * ## The three silent ones, and why each fails differently
 *
 * `roi` -> 50 instead of 30. The concatenation is UPSTREAM, in `nav` and
 * `totalInvestment`; the ROI arithmetic then coerces both back:
 *
 *     nav - totalInvestment       ->  5000001000000      (`-` coerces)
 *     (... / totalInvestment)*100 ->  49.999990000004004
 *     Math.round(roi*100)/100     ->  50
 *
 * 50 is a ROUNDER, MORE PLAUSIBLE number than the right answer. An LP shown
 * 50% on a 30% SPV has no reason to report it.
 *
 * `irr` / `annualReturn` -> 0 instead of ~17.69 / ~16.62. Here the NUMERATOR
 * is already correct — `*` coerces, so `totalIRR` really is 115,000,000 — and
 * only the DIVISOR is the concatenated string:
 *
 *     115000000 / "015000005000000"  ->  0.0000076666...  ->  rounds to 0
 *
 * Sub-pattern worth naming: a concatenation in a DENOMINATOR does not produce
 * a visibly-wrong large number. It produces a plausible small one, or a zero,
 * and it does so even when every other term on the line is coerced correctly.
 * A detector that looks only at the accumulation (#1811's shape) cannot see
 * these, because the damage is at a consumer several lines below it.
 *
 * ## What is deliberately NOT changed, verified rather than assumed
 *
 *  - `getSPVReport`'s tax gains (lines ~430/434):
 *        sum + ((asset.currentValue || 0) - (asset.acquisitionCost || 0))
 *    The inner `-` coerces BOTH operands, so these are genuinely correct.
 *    Asserted below as a regression guard, not left as an assumption.
 *  - `closeSPV`: does arithmetic on nothing but `.length`.
 *  - `models/SPVInvestment.js` / `models/SPVAssetModel.js`: identical defect,
 *    including a `wouldExceedEquityLimit` validation guard that INVERTS
 *    ("040" + 25 > 100 is true, rejecting a legitimate 25% allocation) — but
 *    grep finds zero callers across controllers/routes/services/models, so
 *    they are unreachable. Recorded on #1817, out of scope here.
 *
 * Changing correct code to look more correct is how a cleanup introduces a
 * regression — the same call made on #1805's `topPerformers` sort.
 */

process.env.SKIP_DB_SETUP = 'true';

// Issue #2033: keep the real enums/maps/validators. The controller derives the
// status it writes from SPV.LEGACY_STATUS_MAP and validates the asset status
// against SPVAssetModel.validators, so a mock carrying only I/O methods makes
// liquidateSPV 500 — and, before the fix, hid two undeclared status values.
jest.mock('../../models/SPV', () => {
  const actual = jest.requireActual('../../models/SPV');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    LEGACY_STATUS_MAP: actual.LEGACY_STATUS_MAP,
    TRANSITION_RULES: actual.TRANSITION_RULES,
    find: jest.fn(),
    findOne: jest.fn(),
    findById: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    // Issue #2079: liquidateSPV claims the liquidation through a
    // version-asserted transition before marking any asset, so this is part
    // of the contract the handler reads. Omitting it makes it 500.
    transitionTo: jest.fn(),
  };
});
jest.mock('../../models/SPVAssetModel', () => {
  const actual = jest.requireActual('../../models/SPVAssetModel');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    validators: actual.validators,
    find: jest.fn(),
    updateMany: jest.fn(),
  };
});
jest.mock('../../models/SPVInvestment', () => ({
  find: jest.fn(),
}));

const SPV = require('../../models/SPV');
const SPVAsset = require('../../models/SPVAssetModel');
const SPVInvestment = require('../../models/SPVInvestment');
const controller = require('../../controllers/SPVNested');

const COMPANY = 'COMP-1817';

const SPV_ROW = {
  _id: 'spv-oid-1817',
  SPVID: 'SPV-1817',
  Name: 'Numeric Fixture SPV',
  ParentCompanyID: COMPANY,
  Status: 'Active',
  ComplianceStatus: 'Compliant',
};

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
 * Rows whose numeric fields are STRINGS — the shape ZeroDB really returns.
 *
 * Chosen so that every concatenation is unmistakable AND every correct answer
 * is a round number, so a near-miss cannot be mistaken for a rounding
 * artefact:
 *
 *   acquisitionCost  1,000,000 + 4,000,000 = 5,000,000   concat "010000004000000"
 *   currentValue     1,500,000 + 5,000,000 = 6,500,000   concat "015000005000000"
 *   roi              (6.5M - 5M) / 5M * 100 = 30         concat-path gives 50
 *   equityPercentage 40 + 60 = 100                       concat "04060"
 *   investmentAmount 1,000,000 + 4,000,000 = 5,000,000   concat "010000004000000"
 */
const STRING_ASSETS = [
  {
    _id: 'asset-1', name: 'Series A Position', type: 'equity', status: 'active',
    acquisitionCost: '1000000', currentValue: '1500000', irr: '10', annualReturn: '12',
  },
  {
    _id: 'asset-2', name: 'Series B Position', type: 'equity', status: 'active',
    acquisitionCost: '4000000', currentValue: '5000000', irr: '20', annualReturn: '18',
  },
];

const STRING_INVESTMENTS = [
  {
    _id: 'inv-1', investorId: 'investor-1', investorName: 'LP One',
    investmentAmount: '1000000', equityPercentage: '40', investmentDate: '2024-01-01',
    investorType: 'individual',
  },
  {
    _id: 'inv-2', investorId: 'investor-2', investorName: 'LP Two',
    investmentAmount: '4000000', equityPercentage: '60', investmentDate: '2024-02-01',
    investorType: 'institutional',
  },
];

// Weighted IRR  = (10*1.5M + 20*5M) / 6.5M = 115,000,000 / 6,500,000 = 17.6923...
const EXPECTED_IRR = Math.round((((10 * 1500000) + (20 * 5000000)) / 6500000) * 100) / 100;
// Weighted return = (12*1.5M + 18*5M) / 6.5M = 108,000,000 / 6,500,000 = 16.6153...
const EXPECTED_ANNUAL_RETURN = Math.round((((12 * 1500000) + (18 * 5000000)) / 6500000) * 100) / 100;

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findById.mockResolvedValue(SPV_ROW);
  SPV.findOne.mockResolvedValue(SPV_ROW);
  SPV.findByIdAndUpdate.mockResolvedValue({ ...SPV_ROW, Status: 'Closed' });
  // Issue #2079: faithful stand-in — re-read, evaluate the precondition
  // against that row, then apply. An unconditional success here would stop
  // the liquidate cases exercising the terminal-state refusal.
  SPV.transitionTo.mockImplementation(async (spvId, nextStatus, precondition, fields = {}) => {
    const fresh = await SPV.findOne({ SPVID: spvId });
    if (!fresh) throw new Error('SPV not found');
    if (typeof precondition === 'function') {
      const refusal = precondition(fresh);
      if (refusal) throw new Error(refusal);
    }
    return { ...fresh, ...fields, Status: nextStatus };
  });
  SPVAsset.find.mockResolvedValue(STRING_ASSETS);
  SPVAsset.updateMany.mockResolvedValue({});
  SPVInvestment.find.mockResolvedValue(STRING_INVESTMENTS);
});

describe('#1817 the premise: the fixture really does carry strings', () => {
  it('ANTI-VACUITY: every numeric field in the fixture is a string', () => {
    // If a later edit "tidied" these to numbers, every assertion in this file
    // would pass against the bug — the existing SPV suites' blind spot in
    // reverse. This is the guard on the guard.
    STRING_ASSETS.forEach((asset) => {
      expect(typeof asset.acquisitionCost).toBe('string');
      expect(typeof asset.currentValue).toBe('string');
      expect(typeof asset.irr).toBe('string');
      expect(typeof asset.annualReturn).toBe('string');
    });
    STRING_INVESTMENTS.forEach((inv) => {
      expect(typeof inv.investmentAmount).toBe('string');
      expect(typeof inv.equityPercentage).toBe('string');
    });
  });

  it('ANTI-VACUITY: the expected IRR/return constants are not themselves 0', () => {
    // The broken code returns 0 for both. If a refactor accidentally made
    // these constants 0, the IRR assertions would pass against the bug.
    expect(EXPECTED_IRR).toBeCloseTo(17.69, 2);
    expect(EXPECTED_ANNUAL_RETURN).toBeCloseTo(16.62, 2);
  });
});

describe('#1817 getSPVInvestments sums investment amounts', () => {
  it('totalInvested is 5000000, not the concatenation "010000004000000"', async () => {
    const res = makeRes();
    await controller.getSPVInvestments(req({ params: { id: 'SPV-1817' } }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.totalInvested).toBe(5000000);
    expect(res.body.summary.totalInvested).toBe(5000000);
  });

  it('totalEquityAllocated is 100, not the concatenation "04060"', async () => {
    const res = makeRes();
    await controller.getSPVInvestments(req({ params: { id: 'SPV-1817' } }), res);

    expect(res.body.summary.totalEquityAllocated).toBe(100);
  });
});

describe('#1817 getSPVPerformance — the three silent failures', () => {
  it('nav is 6500000, not the concatenation "015000005000000"', async () => {
    const res = makeRes();
    await controller.getSPVPerformance(req({ params: { id: 'SPV-1817' } }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.nav).toBe(6500000);
  });

  it('totalInvestment is 5000000, not the concatenation', async () => {
    const res = makeRes();
    await controller.getSPVPerformance(req({ params: { id: 'SPV-1817' } }), res);

    expect(res.body.totalInvestment).toBe(5000000);
  });

  it('roi is 30, NOT the plausible-looking 50 the concatenated path produces', async () => {
    const res = makeRes();
    await controller.getSPVPerformance(req({ params: { id: 'SPV-1817' } }), res);

    // The single most important assertion in this file. 50 is already of type
    // `number` and looks more plausible than 30, so nothing but the value
    // catches it. (1.5M gain on 5M invested is 30%.)
    expect(res.body.roi).toBe(30);
    expect(res.body.roi).not.toBe(50);
  });

  it('irr is ~17.69, not 0 — a profitable SPV must not report 0% IRR', async () => {
    const res = makeRes();
    await controller.getSPVPerformance(req({ params: { id: 'SPV-1817' } }), res);

    // Broken path: numerator 115,000,000 is CORRECT (`*` coerces); the divisor
    // `nav` is the concatenated string, so the quotient rounds to 0.
    expect(res.body.irr).toBe(EXPECTED_IRR);
    expect(res.body.irr).not.toBe(0);
  });

  it('annualReturn is ~16.62, not 0', async () => {
    const res = makeRes();
    await controller.getSPVPerformance(req({ params: { id: 'SPV-1817' } }), res);

    expect(res.body.annualReturn).toBe(EXPECTED_ANNUAL_RETURN);
    expect(res.body.annualReturn).not.toBe(0);
  });
});

describe('#1817 getSPVReport', () => {
  it('summary report totals are numbers of the right magnitude', async () => {
    const res = makeRes();
    await controller.getSPVReport(req({ params: { id: 'SPV-1817', type: 'summary' } }), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.summary.nav).toBe(6500000);
    expect(res.body.summary.totalInvestment).toBe(5000000);
    expect(res.body.summary.totalInvested).toBe(5000000);
  });

  it('tax report totalInvestment and currentNAV are numbers', async () => {
    const res = makeRes();
    await controller.getSPVReport(req({ params: { id: 'SPV-1817', type: 'tax' } }), res);

    expect(res.body.taxSummary.totalInvestment).toBe(5000000);
    expect(res.body.taxSummary.currentNAV).toBe(6500000);
  });

  it('REGRESSION GUARD: the tax gains were already correct and must stay so', async () => {
    const res = makeRes();
    await controller.getSPVReport(req({ params: { id: 'SPV-1817', type: 'tax' } }), res);

    // `sum + ((currentValue || 0) - (acquisitionCost || 0))`: the inner `-`
    // coerces both operands, so these were never broken. Both assets are
    // 'active', so everything is unrealized: (1.5M-1M) + (5M-4M) = 1.5M.
    // Pinned so the fix cannot silently alter a correct number.
    expect(res.body.taxSummary.realizedGains).toBe(0);
    expect(res.body.taxSummary.unrealizedGains).toBe(1500000);
    expect(res.body.taxSummary.totalGains).toBe(1500000);
  });

  it('proportionalGain stays correct — it was already coerced by `*`', async () => {
    const res = makeRes();
    await controller.getSPVReport(req({ params: { id: 'SPV-1817', type: 'tax' } }), res);

    // 1.5M total gain, split 40/60.
    expect(res.body.investorDistributions[0].proportionalGain).toBe(600000);
    expect(res.body.investorDistributions[1].proportionalGain).toBe(900000);
  });

  it('a report row missing investmentAmount does not inject the text "undefined"', async () => {
    // Line 377 was the one accumulation with NO `|| 0` fallback at all, so an
    // absent field produced the literal string "01000000undefined". Reachable
    // because #1189 means the ZeroDB base model enforces neither declared
    // types nor `required`.
    SPVInvestment.find.mockResolvedValue([
      STRING_INVESTMENTS[0],
      { _id: 'inv-3', investorId: 'investor-3', investorName: 'LP Three', equityPercentage: '10' },
    ]);

    const res = makeRes();
    await controller.getSPVReport(req({ params: { id: 'SPV-1817', type: 'summary' } }), res);

    expect(res.body.summary.totalInvested).toBe(1000000);
    expect(String(res.body.summary.totalInvested)).not.toContain('undefined');
  });
});

describe('#1817 liquidateSPV — the site that pays out money', () => {
  it('proportional distributions are 2.6M / 3.9M, not ~6e12 / ~9e12', async () => {
    const res = makeRes();
    await controller.liquidateSPV(
      req({ params: { id: 'SPV-1817' }, body: { distributionMethod: 'proportional' } }),
      res,
    );

    expect(res.statusCode).toBe(200);
    const { liquidationSummary } = res.body;
    expect(liquidationSummary.totalValue).toBe(6500000);

    // 6.5M split 40/60.
    expect(liquidationSummary.distributions[0].distributionAmount).toBe(2600000);
    expect(liquidationSummary.distributions[1].distributionAmount).toBe(3900000);
  });

  it('equal distributions are 3.25M each, not ~7.5e12', async () => {
    const res = makeRes();
    await controller.liquidateSPV(
      req({ params: { id: 'SPV-1817' }, body: { distributionMethod: 'equal' } }),
      res,
    );

    expect(res.statusCode).toBe(200);
    res.body.liquidationSummary.distributions.forEach((d) => {
      expect(d.distributionAmount).toBe(3250000);
    });
  });

  it('an investment with no equityPercentage gives 0, not a NaN payout', async () => {
    // A DIFFERENT failure mode on the same line, found while fixing the
    // concatenation. `inv.equityPercentage / 100` already coerced a STRING
    // percentage correctly, so this was never part of the concatenation bug —
    // but an ABSENT field gave `undefined / 100` -> NaN, and
    // `totalValue * NaN` -> NaN. A distributionAmount of NaN, in a terminal
    // irreversible payout record. Reachable for the same #1189 reason.
    SPVInvestment.find.mockResolvedValue([
      STRING_INVESTMENTS[0],
      { _id: 'inv-4', investorId: 'investor-4', investorName: 'LP Four' },
    ]);

    const res = makeRes();
    await controller.liquidateSPV(
      req({ params: { id: 'SPV-1817' }, body: { distributionMethod: 'proportional' } }),
      res,
    );

    const amounts = res.body.liquidationSummary.distributions.map((d) => d.distributionAmount);
    expect(amounts[0]).toBe(2600000);
    expect(amounts[1]).toBe(0);
    amounts.forEach((a) => expect(Number.isNaN(a)).toBe(false));
  });

  it('a tax report row with no equityPercentage gives a 0 gain, not NaN', async () => {
    SPVInvestment.find.mockResolvedValue([
      { _id: 'inv-5', investorId: 'investor-5', investorName: 'LP Five' },
    ]);

    const res = makeRes();
    await controller.getSPVReport(req({ params: { id: 'SPV-1817', type: 'tax' } }), res);

    const gain = res.body.investorDistributions[0].proportionalGain;
    expect(gain).toBe(0);
    expect(Number.isNaN(gain)).toBe(false);
  });

  it('the distribution total equals the SPV value — no money invented or lost', async () => {
    const res = makeRes();
    await controller.liquidateSPV(
      req({ params: { id: 'SPV-1817' }, body: { distributionMethod: 'proportional' } }),
      res,
    );

    const total = res.body.liquidationSummary.distributions
      .reduce((sum, d) => sum + d.distributionAmount, 0);

    // The invariant that actually matters for a fund liquidation, and the one
    // the concatenated path violates by a factor of ~2.3 million.
    expect(total).toBe(6500000);
    expect(total).toBe(res.body.liquidationSummary.totalValue);
  });
});

describe('#1817 already-numeric rows keep working', () => {
  it('numbers are unchanged by the coercion — same answers', async () => {
    // The fix must not regress rows that DO come back as numbers (model-created
    // rows do). Same values, numeric type.
    SPVAsset.find.mockResolvedValue(STRING_ASSETS.map((a) => ({
      ...a,
      acquisitionCost: Number(a.acquisitionCost),
      currentValue: Number(a.currentValue),
      irr: Number(a.irr),
      annualReturn: Number(a.annualReturn),
    })));
    SPVInvestment.find.mockResolvedValue(STRING_INVESTMENTS.map((i) => ({
      ...i,
      investmentAmount: Number(i.investmentAmount),
      equityPercentage: Number(i.equityPercentage),
    })));

    const perf = makeRes();
    await controller.getSPVPerformance(req({ params: { id: 'SPV-1817' } }), perf);
    expect(perf.body.nav).toBe(6500000);
    expect(perf.body.roi).toBe(30);
    expect(perf.body.irr).toBe(EXPECTED_IRR);

    const inv = makeRes();
    await controller.getSPVInvestments(req({ params: { id: 'SPV-1817' } }), inv);
    expect(inv.body.totalInvested).toBe(5000000);
  });

  it('a zero currentValue stays 0 rather than becoming absent', async () => {
    // `numericField` must not reintroduce the falsy-zero trap `|| 0` already
    // had: a genuinely zero-valued (written-off) asset is legitimate, and
    // conflating it with absent is the shape #1234/#1809 hit on strike price.
    SPVAsset.find.mockResolvedValue([
      { _id: 'a-z', name: 'Written off', type: 'equity', status: 'active',
        acquisitionCost: '1000000', currentValue: '0', irr: '0', annualReturn: '0' },
    ]);

    const res = makeRes();
    await controller.getSPVPerformance(req({ params: { id: 'SPV-1817' } }), res);

    expect(res.body.nav).toBe(0);
    expect(res.body.totalInvestment).toBe(1000000);
    // Total loss on a 1M position.
    expect(res.body.roi).toBe(-100);
    // nav is 0, so the weighted averages have no denominator: 0, not NaN.
    expect(res.body.irr).toBe(0);
    expect(res.body.annualReturn).toBe(0);
  });
});
