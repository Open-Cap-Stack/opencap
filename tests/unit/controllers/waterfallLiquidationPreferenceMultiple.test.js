/**
 * Issue #1518 — `ShareClass.liquidationPreference` is a MULTIPLE, and
 * `runAnalysis`'s normalizer fed it in as a DOLLAR AMOUNT.
 *
 * `controllers/waterfallAnalysisController.js::runAnalysis` normalized each
 * entry of `analysis.shareClasses` as:
 *
 *     originalInvestment: sc.originalInvestment || sc.preferenceAmount || sc.liquidationPreference || 0,
 *     liquidationMultiple: sc.liquidationMultiple || 1,
 *
 * Both halves of that are wrong for a ShareClass-shaped entry:
 *
 *   1. `liquidationPreference` lands in `originalInvestment`, which
 *      `waterfallAnalysisService` spends as dollars
 *      (`investment * (sc.liquidationMultiple || 1)`). A 2x preference becomes
 *      a **$2** investment.
 *   2. The real multiple is then DISCARDED, because `liquidationMultiple`
 *      falls back to 1 and nothing else carries it.
 *
 * THE FIELD IS A MULTIPLE — not a judgement call. `models/ShareClass.js:271`
 * is the authoritative computation and only type-checks one way:
 *
 *     const preferenceAmount = pricePerShare * liquidationPreference * totalShares;
 *
 * Multiplying by invested capital means the field is a multiplier. Corroborated
 * by `models/ShareClass.js:43`'s own doc comment ("Multiple (e.g., 1x, 2x)"),
 * `FundraisingModel`'s `default: 1`, `PreferredTerms.liquidationPreferenceMultiple`,
 * `ocfExportService` emitting it as `liquidation_preference_multiple`,
 * `dilutionCalculationService.js:111` assigning it to `liquidationMultiple`,
 * and `packages/opencap-mcp/src/tools/shareClasses.ts:61` describing it to the
 * model as "Liquidation preference multiplier (e.g. 1 for 1x)".
 *
 * WHY THESE NUMBERS. $2M raised at $2.00/share on 1,000,000 shares, 2x
 * non-participating, senior; 4,000,000 common. Exit $3,000,000.
 *
 *   - Preference claim = $2,000,000 x 2 = $4,000,000, which exceeds the exit.
 *   - Conversion would yield 1M/5M x $3M = $600,000.
 *   - A non-participating holder takes the greater, so takes the preference:
 *     the preferred absorbs the whole $3,000,000 and common gets $0.
 *
 * Under the old normalizer the preference was $2 x 1 = $2, conversion won, and
 * common was paid **$2,400,000 that is not theirs** — the single largest class
 * of error a waterfall can make, and the figure a founder reads when deciding
 * whether to accept an offer.
 *
 * These cases drive the REAL exported handler and the REAL
 * `waterfallAnalysisService`, and assert on the dollar figures written to the
 * row — not on the normalizer's shape. A test that asserted the shape would
 * pass against a normalizer that produced the right fields and still the wrong
 * money.
 *
 * NOT IN SCOPE, deliberately: `models/WaterfallAllocation.js:290`
 * (`Math.min(liqPref, remaining)`) compares a preference to dollar proceeds and
 * is wrong in isolation, but that module has NO production caller
 * (`grep -rn WaterfallAllocation controllers services routes` is empty) and its
 * `shareClasses` entries are a self-documented input shape
 * (`models/WaterfallAllocation.js:48`) whose `liquidationPreference` is its own
 * dollar-amount convention, carrying no field to multiply against. Changing it
 * is an API decision about an unused module, not this bug.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  findOne: jest.fn()
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const waterfallAnalysisController = require('../../../controllers/waterfallAnalysisController');

/** The ShareClass-shaped payload described in the header. */
const shareClassShapedAnalysis = (overrides = {}) => ({
  _id: 'analysis-1518',
  companyId: 'comp-123',
  analysisId: 'WF-1518',
  exitValuation: 3000000,
  exitType: 'acquisition',
  shareClasses: [
    {
      name: 'Series A Preferred',
      liquidationPreference: 2,
      totalShares: 1000000,
      pricePerShare: 2.0,
      seniorityRank: 1
    },
    {
      name: 'Common',
      liquidationPreference: 0,
      totalShares: 4000000,
      pricePerShare: 0.001,
      seniorityRank: 2
    }
  ],
  ...overrides
});

describe('Issue #1518 — runAnalysis treats liquidationPreference as a multiple', () => {
  let mockReq;
  let mockRes;

  beforeEach(() => {
    jest.clearAllMocks();
    mockReq = {
      params: { id: 'analysis-1518' },
      query: {},
      body: {},
      user: { _id: 'user-1', userId: 'user-1', role: 'founder', companyId: 'comp-123' }
    };
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      setHeader: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis()
    };
    databaseAdapter.findByIdAndUpdate.mockImplementation(
      async (_model, _id, data) => ({ ...data })
    );
  });

  /** Run the handler and return the per-share-class results it computed. */
  const run = async (analysis) => {
    databaseAdapter.findById.mockResolvedValue(analysis);
    await waterfallAnalysisController.runAnalysis(mockReq, mockRes);
    expect(mockRes.status).toHaveBeenCalledWith(200);
    const written = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    const byName = {};
    for (const r of written.shareClassResults || []) {
      byName[r.shareClassName] = r;
    }
    return { written, byName };
  };

  it('pays a 2x preference its full claim, not $2, when the claim exceeds the exit', async () => {
    const { byName } = await run(shareClassShapedAnalysis());

    // $2M x 2x = $4M claim against a $3M exit, so the preferred absorbs it all.
    expect(byName['Series A Preferred'].totalProceeds).toBe(3000000);
    // The old code paid conversion pro-rata instead, which is $600,000.
    expect(byName['Series A Preferred'].totalProceeds).not.toBe(600000);
    expect(byName['Series A Preferred'].conversionElected).toBe(false);
  });

  it('pays common nothing when a senior preference consumes the whole exit', async () => {
    const { byName } = await run(shareClassShapedAnalysis());

    // The misallocation this bug actually caused: $2.4M to common.
    expect(byName.Common.totalProceeds).toBe(0);
    expect(byName.Common.totalProceeds).not.toBe(2400000);
  });

  it('does not report an exit multiple inflated by a $2 cost basis', async () => {
    const { written } = await run(shareClassShapedAnalysis());

    // $3M returned on $2M invested. The old code divided by a $2 basis and
    // reported 300000 — visibly absurd, and shown to the user.
    expect(written.summary.effectiveExitMultiple).toBeCloseTo(1.5, 6);
    expect(written.summary.effectiveExitMultiple).toBeLessThan(100);
  });

  it('still honours an explicit liquidationMultiple over liquidationPreference', async () => {
    // Both fields present and disagreeing: the explicit one wins, so a caller
    // already sending the service's own vocabulary is unaffected by this fix.
    const { byName } = await run(
      shareClassShapedAnalysis({
        exitValuation: 10000000,
        shareClasses: [
          {
            name: 'Series A Preferred',
            liquidationPreference: 2,
            liquidationMultiple: 1,
            originalInvestment: 2000000,
            totalShares: 1000000,
            pricePerShare: 2.0,
            preferenceType: 'participating',
            participatingPreferred: true,
            seniorityRank: 1
          },
          { name: 'Common', totalShares: 4000000, pricePerShare: 0.001, seniorityRank: 2 }
        ]
      })
    );

    // Participating, so preference is paid in cash and is not the max-of choice:
    // 1x of $2M, not 2x.
    expect(byName['Series A Preferred'].preferenceAmount).toBe(2000000);
  });

  it('does not invent an investment from a preference multiple alone', async () => {
    // No pricePerShare and no originalInvestment: there is genuinely no dollar
    // figure available. The honest answer is $0 of preference, NOT $2 of it.
    const { byName } = await run(
      shareClassShapedAnalysis({
        shareClasses: [
          {
            name: 'Series A Preferred',
            liquidationPreference: 2,
            totalShares: 1000000,
            seniorityRank: 1
          },
          { name: 'Common', totalShares: 4000000, seniorityRank: 2 }
        ]
      })
    );

    expect(byName['Series A Preferred'].preferenceAmount).toBe(0);
  });

  it('leaves a 1x preference with its conversion choice intact', async () => {
    // Regression guard on the ordinary case: $2M at 1x against a $10M exit.
    // Conversion (1M/5M x $10M = $2M) ties the preference, and either way the
    // preferred must not be paid out of a $1 basis.
    const { byName } = await run(
      shareClassShapedAnalysis({
        exitValuation: 10000000,
        shareClasses: [
          {
            name: 'Series A Preferred',
            liquidationPreference: 1,
            totalShares: 1000000,
            pricePerShare: 2.0,
            seniorityRank: 1
          },
          { name: 'Common', totalShares: 4000000, pricePerShare: 0.001, seniorityRank: 2 }
        ]
      })
    );

    expect(byName['Series A Preferred'].totalProceeds).toBe(2000000);
    expect(byName.Common.totalProceeds).toBe(8000000);
  });

  it('treats a 0 preference as common, not as a 0-dollar preferred class', async () => {
    const { byName } = await run(shareClassShapedAnalysis());

    // `liquidationPreference: 0` must not be read as "preferred with no money";
    // it is how common stock appears in this field.
    expect(byName.Common.preferenceAmount).toBe(0);
    expect(byName.Common.conversionElected).toBe(false);
  });
});
