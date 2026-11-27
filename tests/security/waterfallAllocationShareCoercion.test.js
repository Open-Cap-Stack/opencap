'use strict';

/**
 * Issue #1911 item 2 — `models/WaterfallAllocation.js` share-count coercion.
 *
 * WHY THIS FILE IS COERCED DESPITE HAVING NO PRODUCTION CALLER
 *
 * I filed #1911 noting this module holds 8 of the numeric ledger's entries
 * while being referenced only by tests, and proposed #1316's
 * wire-it-up-or-delete decision. Reading both implementations to make that
 * call, the answer is KEEP: it implements `findConversionBreakpoints`, which
 * `services/waterfallAnalysisService.js` has no counterpart for, and whose
 * math is correct (verified by hand — a $5M 1x preference on 5,000,000
 * preferred against 5,000,000 common gives a $10,000,000 conversion
 * threshold; a 3x cap on $10M gives $30,000,000).
 *
 * Since the module exposes `find`/`findOne`, the first thing that wires it up
 * is reading stored rows — and ZeroDB returns schema-declared numerics as
 * STRINGS for real rows (#1220), unenforced (#1189). So every `+=` and
 * `reduce` here would concatenate share counts on its first real call.
 *
 * This corrects my own argument on #1898 that coercing this file "would buy
 * nothing" — true only while its status was unknown.
 *
 * THE TESTS ARE BEHAVIOURAL, NOT TEXTUAL. A grep ratchet verifies text, not
 * behaviour (#1835), and the ledger already covers the spelling. These call
 * the real exported functions with the string shape ZeroDB returns and assert
 * the arithmetic. Each expected value is wrong by orders of magnitude under
 * concatenation, never off-by-rounding, and the last block requires the string
 * and number paths to agree — the anti-vacuity backstop, since every
 * assertion here would also pass on numeric input.
 */

const WaterfallAllocation = require('../../models/WaterfallAllocation');

/** A share class as a stored row carries it: counts as strings. */
const sc = (overrides = {}) => ({
  shareClassId: 'sc-1',
  name: 'Series A',
  securityType: 'PREFERRED',
  shares: '5000000',
  liquidationPreference: 5000000,
  participatingPreferred: false,
  seniorityRank: 1,
  conversionRatio: 1,
  originalInvestment: 5000000,
  ...overrides,
});

const result = (overrides = {}) => ({
  shareClassId: 'sc-1',
  name: 'Series A',
  securityType: 'PREFERRED',
  shares: '5000000',
  proceedsPreLiqPref: 0,
  proceedsParticipation: 0,
  proceedsCommon: 0,
  totalProceeds: 0,
  ...overrides,
});

describe('#1911 distributeParticipation sums participating shares numerically', () => {
  it('pro-rates across two string share counts rather than concatenating them', () => {
    /**
     * The participation pool is 2,000,000 participating preferred +
     * 3,000,000 common = 5,000,000 common-equivalent shares, so a $10M
     * remainder splits 2:3.
     *
     * `distributeParticipation` pays the PARTICIPATING PREFERRED only — the
     * common's share is left in `remainingAfterPart` for
     * `distributeCommonProRata`, the next stage. I initially asserted the
     * common received its 6,000,000 here and that the remainder was 0, which
     * conflated two stages of the waterfall. Checked the implementation
     * rather than bending the expectation: 4,000,000 out, 6,000,000 carried
     * forward is correct, and the carried figure is itself the assertion that
     * the denominator was numeric.
     *
     * Concatenated, the pool was "020000003000000" — a 15-digit denominator,
     * so the preferred's pro-rata share rounded to ~0 and effectively the
     * whole remainder fell through to common.
     */
    const prefResults = [
      result({
        shareClassId: 'a', securityType: 'PREFERRED', shares: '2000000',
        participatingPreferred: true,
      }),
      result({ shareClassId: 'c', securityType: 'COMMON', shares: '3000000' }),
    ];
    const shareClasses = [
      sc({ shareClassId: 'a', shares: '2000000', participatingPreferred: true }),
      sc({ shareClassId: 'c', securityType: 'COMMON', shares: '3000000' }),
    ];

    const { results, remainingAfterPart } = WaterfallAllocation.distributeParticipation(
      prefResults, 10000000, shareClasses
    );

    const byId = Object.fromEntries(results.map((r) => [r.shareClassId, r]));
    expect(byId.a.proceedsParticipation).toBeCloseTo(4000000, 6);
    // 2/5 of $10M went out; 3/5 is carried to the common stage.
    expect(remainingAfterPart).toBeCloseTo(6000000, 6);
    // The per-share figure is the sharpest check on the denominator:
    // $4,000,000 / 2,000,000 shares = $2.00. Under concatenation this was ~0.
    expect(byId.a.pricePerShare).toBeCloseTo(2, 6);
  });

  it('distributes nothing and stays finite when every share count is unusable', () => {
    // #1189: absent is real. The guard is `totalParticipatingShares === 0`,
    // which must still be reached rather than becoming NaN.
    const prefResults = [
      result({ shareClassId: 'a', participatingPreferred: true, shares: undefined }),
    ];
    const { results, remainingAfterPart } = WaterfallAllocation.distributeParticipation(
      prefResults, 10000000, [sc({ shareClassId: 'a', participatingPreferred: true })]
    );

    expect(remainingAfterPart).toBe(10000000);
    expect(results[0].proceedsParticipation).toBe(0);
  });
});

describe('#1911 distributeCommonProRata sums common-equivalent shares numerically', () => {
  it('splits remaining proceeds across two string common counts', () => {
    const partResults = [
      result({ shareClassId: 'c1', securityType: 'COMMON', shares: '1000000' }),
      result({ shareClassId: 'c2', securityType: 'COMMON', shares: '3000000' }),
    ];
    const shareClasses = [
      sc({ shareClassId: 'c1', securityType: 'COMMON', shares: '1000000' }),
      sc({ shareClassId: 'c2', securityType: 'COMMON', shares: '3000000' }),
    ];

    const { results } = WaterfallAllocation.distributeCommonProRata(
      partResults, 8000000, shareClasses, { totalOptions: 0, vestedOptions: 0, strikePrice: 0 }
    );

    // 8,000,000 split 1:3 over 4,000,000 shares => 2,000,000 / 6,000,000.
    const byId = Object.fromEntries(results.map((r) => [r.shareClassId, r]));
    expect(byId.c1.proceedsCommon).toBeCloseTo(2000000, 6);
    expect(byId.c2.proceedsCommon).toBeCloseTo(6000000, 6);
  });
});

describe('#1911 getShareClassBreakdown and generateSummaryReport totals', () => {
  /**
   * `totalDistributed` is required, not `exitValue`: `effectivePricePerShare`
   * is `totalDistributed / totalShares` (:665-667), i.e. what was actually
   * paid out, not the headline exit. I asserted against `exitValue` first and
   * got 0 — read the source rather than adjusting the expectation until green.
   */
  const allocation = {
    allocationId: 'WA-1911',
    companyId: 'COMP-1911',
    exitValue: 20000000,
    totalDistributed: 20000000,
    results: [
      result({ shareClassId: 'p1', securityType: 'PREFERRED', shares: '2000000', totalProceeds: 8000000 }),
      result({ shareClassId: 'c1', securityType: 'COMMON', shares: '3000000', totalProceeds: 10000000 }),
      result({ shareClassId: 'o1', securityType: 'OPTIONS', shares: '1000000', totalProceeds: 2000000 }),
    ],
  };

  it('sums each security type’s shares as numbers', () => {
    const b = WaterfallAllocation.getShareClassBreakdown(allocation);
    const byType = Object.fromEntries(
      (Array.isArray(b) ? b : Object.values(b)).map((x) => [x.securityType || x.type, x])
    );

    for (const [type, expected] of [['PREFERRED', 2000000], ['COMMON', 3000000], ['OPTIONS', 1000000]]) {
      const row = byType[type];
      expect(row).toBeDefined();
      expect(row.shares).toBe(expected);
      expect(typeof row.shares).toBe('number');
    }
  });

  it('computes an effective price per share against a numeric total', () => {
    // 6,000,000 shares total. Concatenated it was "0200000030000001000000",
    // and the effective price per share collapsed to ~0.
    const s = WaterfallAllocation.generateSummaryReport(allocation);
    expect(s.totalShares).toBe(6000000);
    expect(s.effectivePricePerShare).toBeCloseTo(20000000 / 6000000, 6);
  });
});

describe('#1911 findConversionBreakpoints — the capability that justified keeping this file', () => {
  it('solves the conversion threshold against a numeric common-equivalent base', () => {
    // $5M 1x preference on 5,000,000 preferred against 5,000,000 common.
    // totalCommonEquiv = 10,000,000, so EV = 5e6 * 10e6 / 5e6 = $10,000,000.
    // Concatenated, totalCommonEquiv became "050000005000000" and the
    // threshold was off by eight orders of magnitude.
    const bps = WaterfallAllocation.findConversionBreakpoints({
      shareClasses: [
        sc({ shareClassId: 'c', name: 'Common', securityType: 'COMMON', shares: '5000000' }),
        sc({ shareClassId: 'a', name: 'Series A', shares: '5000000', liquidationPreference: 5000000 }),
      ],
    });

    const conv = bps.find((b) => b.breakpointType === 'CONVERSION_THRESHOLD');
    expect(conv).toBeDefined();
    expect(conv.enterpriseValueThreshold).toBeCloseTo(10000000, 6);
  });

  it('honours a string conversionRatio when weighting preferred as common', () => {
    // A 2x conversion ratio doubles the preferred's common-equivalent shares:
    // totalCommonEquiv = 5,000,000 + 2,000,000*2 = 9,000,000,
    // EV = 4e6 * 9e6 / (2e6*2) = $9,000,000.
    const bps = WaterfallAllocation.findConversionBreakpoints({
      shareClasses: [
        sc({ shareClassId: 'c', name: 'Common', securityType: 'COMMON', shares: '5000000' }),
        sc({
          shareClassId: 'a', name: 'Series A', shares: '2000000',
          liquidationPreference: 4000000, conversionRatio: '2',
        }),
      ],
    });

    const conv = bps.find((b) => b.breakpointType === 'CONVERSION_THRESHOLD');
    expect(conv.enterpriseValueThreshold).toBeCloseTo(9000000, 6);
  });

  it('still reports a capped participating threshold, which needs no share sum', () => {
    // Anti-regression: the CAP_THRESHOLD branch uses `*` only, so it was
    // always correct. Pinned so the coercion cannot alter it.
    const bps = WaterfallAllocation.findConversionBreakpoints({
      shareClasses: [sc({
        shareClassId: 'b', name: 'Series B', shares: '2000000',
        participatingPreferred: true, participationCap: 3, originalInvestment: 10000000,
      })],
    });

    expect(bps).toHaveLength(1);
    expect(bps[0].breakpointType).toBe('CAP_THRESHOLD');
    expect(bps[0].enterpriseValueThreshold).toBe(30000000);
  });
});

describe('#1911 the string path and the number path agree', () => {
  /**
   * The backstop. Every assertion above would also pass on numeric inputs,
   * which is how this class of bug survives. Identical figures through both
   * shapes must give the same answer, so neither can regress independently.
   */
  const classes = (shares, ratio) => [
    sc({ shareClassId: 'c', name: 'Common', securityType: 'COMMON', shares: shares[0] }),
    sc({ shareClassId: 'a', name: 'Series A', shares: shares[1], liquidationPreference: 4000000, conversionRatio: ratio }),
  ];

  it('findConversionBreakpoints agrees either way', () => {
    const s = WaterfallAllocation.findConversionBreakpoints({ shareClasses: classes(['5000000', '2000000'], '2') });
    const n = WaterfallAllocation.findConversionBreakpoints({ shareClasses: classes([5000000, 2000000], 2) });
    expect(s).toEqual(n);
  });

  it('generateSummaryReport agrees either way', () => {
    const mk = (shares) => ({
      allocationId: 'WA', companyId: 'C', exitValue: 20000000,
      results: [
        result({ shareClassId: 'p', shares: shares[0], totalProceeds: 8000000 }),
        result({ shareClassId: 'c', securityType: 'COMMON', shares: shares[1], totalProceeds: 12000000 }),
      ],
    });
    const s = WaterfallAllocation.generateSummaryReport(mk(['2000000', '4000000']));
    const n = WaterfallAllocation.generateSummaryReport(mk([2000000, 4000000]));
    expect(s.totalShares).toBe(n.totalShares);
    expect(s.effectivePricePerShare).toBe(n.effectivePricePerShare);
  });
});
