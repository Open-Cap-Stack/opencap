'use strict';

/**
 * Issue #2130 — `_calculateEffectiveMultiple` accumulates `originalInvestment`
 * WITHOUT the `_shareCount` coercion every other numeric read in this file
 * uses, so `totalInvestment` concatenates and `effectiveExitMultiple` is wrong
 * by ~7 orders of magnitude.
 *
 * `services/waterfallAnalysisService.js:649-650`:
 *
 *     const investment = sc.originalInvestment || (this._shareCount(sc.totalShares) * this._shareCount(sc.pricePerShare));
 *     totalInvestment += investment;
 *
 * WHY THIS SURVIVED #1772's NINETEEN-SITE SWEEP OF THIS SAME FILE. Look at the
 * structure: the `||` FALLBACK branch is safe — `_shareCount` coerces both
 * operands there. Only the pre-existing-`originalInvestment` branch is raw. A
 * sweep checking that `_shareCount` appears on each line would pass this one.
 *
 * And `originalInvestment` is declared on NO ShareClass schema at all.
 * `models/ShareClass.js` has `pricePerShare`, `participationCap`,
 * `seniorityRank` — no `originalInvestment`; it exists only on
 * `models/PreferredTerms.js:113`. `models/WaterfallAnalysis.js:39` declares
 * `shareClasses: { type: 'array', default: [] }`, an untyped array, so elements
 * are unenforced. The controller normalizer at
 * `controllers/waterfallAnalysisController.js:223` does
 * `originalInvestment: sc.originalInvestment || sc.preferenceAmount || 0`,
 * which guards ABSENCE but not TYPE — precisely the hazard this file's own
 * comment at :626-632 warns about for `totalShares`.
 *
 * MEASURED — two preferred classes at $2M and $3M, total returns $5M:
 *
 *     totalInvestment        "020000003000000"      correct  5000000
 *     effectiveExitMultiple  2.499999625000056e-7   correct  1.0
 *
 * A clean 1.0x exit reported as 2.5e-7, which
 * `controllers/waterfallAnalysisController.js:507` renders into the CSV as
 * `Effective Exit Multiple,0.00x`.
 *
 * CAMOUFLAGE: the per-class proceeds and ownership percentages stay CORRECT and
 * still total 100%, because those paths use `_shareCount` and `/`. So every
 * sanity check a reader would apply passes. Same shape as #2125's
 * `averagePricePerShare` — the derived summary figure is the wrong one, sitting
 * beside detail rows that are right.
 *
 * DISTINCT FROM #1898, which fixed `avgExitValuation` in the `/compare`
 * endpoint. Different field, different endpoint, different operand.
 *
 * Reachable: POST /api/v1/waterfall-analyses/:id/run
 * (routes/v1/waterfallAnalysisRoutes.js:37, mounted app.js:440), and
 * `summary.effectiveExitMultiple` is PERSISTED onto the row
 * (controllers/waterfallAnalysisController.js:241-253), so the wrong value is
 * stored and re-served rather than merely computed per response.
 */

const WaterfallAnalysisService = require('../../services/waterfallAnalysisService');

/**
 * Two preferred classes carrying an explicit `originalInvestment`, plus the
 * allocation results the multiple is computed against. `fmt` lets the same cap
 * table be expressed as numbers or as the strings a real ZeroDB row carries.
 */
const scenario = (fmt = String) => ({
  shareClasses: [
    {
      shareClassId: 'SC-A',
      preferenceType: 'participating',
      originalInvestment: fmt(2000000),
      totalShares: fmt(1000000),
      pricePerShare: fmt(2)
    },
    {
      shareClassId: 'SC-B',
      preferenceType: 'non_participating',
      originalInvestment: fmt(3000000),
      totalShares: fmt(1500000),
      pricePerShare: fmt(2)
    }
  ],
  // Proceeds are computed in-service from already-coerced values, so these are
  // genuinely numbers on the real path — not strings.
  results: [
    { shareClassId: 'SC-A', totalProceeds: 2000000 },
    { shareClassId: 'SC-B', totalProceeds: 3000000 }
  ]
});

describe('#2130 waterfall effective exit multiple is computed numerically', () => {
  it('reports 1.0x when returns equal investment, with STRING investments', () => {
    const { shareClasses, results } = scenario(String);

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    // $5,000,000 returned on $5,000,000 invested. Was 2.5e-7, because
    // totalInvestment concatenated to "020000003000000".
    expect(multiple).toBeCloseTo(1.0, 9);
  });

  it('reports the same figure for numeric investments', () => {
    // The fix must be a no-op for already-numeric rows — which is what every
    // pre-existing fixture in this file uses, and the reason this was invisible
    // to them.
    const strings = scenario(String);
    const numbers = scenario(Number);

    expect(
      WaterfallAnalysisService._calculateEffectiveMultiple(strings.shareClasses, strings.results)
    ).toBeCloseTo(
      WaterfallAnalysisService._calculateEffectiveMultiple(numbers.shareClasses, numbers.results),
      9
    );
  });

  it('reports 2.0x for a genuine 2x exit', () => {
    // A second ratio, so the test cannot pass by accident on a formula that
    // happens to yield 1 (e.g. returning totalReturns/totalReturns).
    const { shareClasses } = scenario(String);
    const results = [
      { shareClassId: 'SC-A', totalProceeds: 4000000 },
      { shareClassId: 'SC-B', totalProceeds: 6000000 }
    ];

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    expect(multiple).toBeCloseTo(2.0, 9);
  });

  it('reports a sub-1x multiple for a down exit, rather than collapsing to ~0', () => {
    // The direction that matters most to an investor reading the export: a
    // genuine 0.5x must be distinguishable from the 2.5e-7 the bug produced,
    // both of which render as a small number.
    const { shareClasses } = scenario(String);
    const results = [
      { shareClassId: 'SC-A', totalProceeds: 1000000 },
      { shareClassId: 'SC-B', totalProceeds: 1500000 }
    ];

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    expect(multiple).toBeCloseTo(0.5, 9);
    // And it must survive the CSV's `.toFixed(2)` as something other than 0.00.
    expect(Number(multiple.toFixed(2))).toBe(0.5);
  });

  it('does not render as 0.00x after the CSV formatting', () => {
    // `controllers/waterfallAnalysisController.js:507` does
    // `(analysis.summary.effectiveExitMultiple || 0).toFixed(2)`, so the bug's
    // 2.5e-7 became the string "0.00". Pinned at the formatting boundary,
    // because that is the artefact an investor actually reads.
    const { shareClasses, results } = scenario(String);

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    expect((multiple || 0).toFixed(2)).toBe('1.00');
    expect((multiple || 0).toFixed(2)).not.toBe('0.00');
  });

  it('falls back to totalShares * pricePerShare when no investment is recorded', () => {
    // The `||` branch was always safe; pinned so the fix does not disturb it.
    const shareClasses = [{
      shareClassId: 'SC-A',
      preferenceType: 'participating',
      totalShares: '1000000',
      pricePerShare: '2'
    }];
    const results = [{ shareClassId: 'SC-A', totalProceeds: 4000000 }];

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    // $4M returned on an implied $2M investment.
    expect(multiple).toBeCloseTo(2.0, 9);
  });

  it('treats a zero recorded investment as absent and uses the fallback', () => {
    // `originalInvestment: 0` (or '0') is what the controller normalizer writes
    // when neither it nor `preferenceAmount` is present, so it means "not
    // recorded" rather than "invested nothing" — and the `||` already read it
    // that way. The coercion must not change that into a literal 0, which would
    // make totalInvestment 0 and the multiple 0.
    const shareClasses = [{
      shareClassId: 'SC-A',
      preferenceType: 'participating',
      originalInvestment: '0',
      totalShares: '1000000',
      pricePerShare: '2'
    }];
    const results = [{ shareClassId: 'SC-A', totalProceeds: 4000000 }];

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    expect(multiple).toBeCloseTo(2.0, 9);
  });

  it('ignores a non-numeric investment rather than poisoning the total with NaN', () => {
    const shareClasses = [
      {
        shareClassId: 'SC-A',
        preferenceType: 'participating',
        originalInvestment: 'two million',
        totalShares: '1000000',
        pricePerShare: '2'
      },
      {
        shareClassId: 'SC-B',
        preferenceType: 'non_participating',
        originalInvestment: '3000000',
        totalShares: '1500000',
        pricePerShare: '2'
      }
    ];
    const results = [
      { shareClassId: 'SC-A', totalProceeds: 2000000 },
      { shareClassId: 'SC-B', totalProceeds: 3000000 }
    ];

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    // Unreadable investment falls through to the implied $2M, so $5M on $5M.
    expect(Number.isFinite(multiple)).toBe(true);
    expect(multiple).toBeCloseTo(1.0, 9);
  });

  it('excludes common stock from the investment base, unchanged', () => {
    // Pinning behaviour the coercion must not disturb: only non-common classes
    // count toward invested capital.
    const shareClasses = [
      {
        shareClassId: 'SC-A',
        preferenceType: 'participating',
        originalInvestment: '2000000',
        totalShares: '1000000',
        pricePerShare: '2'
      },
      {
        shareClassId: 'SC-C',
        preferenceType: 'common',
        originalInvestment: '9999999',
        totalShares: '4000000',
        pricePerShare: '1'
      }
    ];
    const results = [
      { shareClassId: 'SC-A', totalProceeds: 4000000 },
      { shareClassId: 'SC-C', totalProceeds: 1000000 }
    ];

    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple(shareClasses, results);

    // $4M on $2M — the common class contributes to neither side.
    expect(multiple).toBeCloseTo(2.0, 9);
  });

  it('returns 0 when there is no invested capital at all', () => {
    const multiple = WaterfallAnalysisService._calculateEffectiveMultiple([], []);

    expect(multiple).toBe(0);
  });
});
