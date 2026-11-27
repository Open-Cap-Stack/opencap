/**
 * Issue #1772 — waterfall share counts must be summed as NUMBERS.
 *
 * THE BUG. `_calculateFullyDiluted` was a bare
 * `reduce((sum, sc) => sum + sc.totalShares, 0)`, and `+` on strings
 * CONCATENATES. Four more sums and nine more numerators in the same file had
 * the identical defect.
 *
 * Measured against the real service before the fix:
 *
 *     totalShares "1000000" and "4000000"
 *       fullyDilutedShares  = "010000004000000"   (expected 5,000,000)
 *       pricePerShareAtExit = 9.9999960000016e-7  (expected 2.00)
 *       Series A proceeds   = 1000000.89999964    (expected 2,800,000)
 *
 * WHY THESE TESTS ASSERT EXACT NUMBERS, not `not.toBeNaN()`. The string case
 * neither throws nor looks wrong: the per-class proceeds still sum to the exit
 * value and the percentages still total 100%, so a `toBeNaN`/`toBeCloseTo(sum)`
 * style assertion passes against the defect. The only thing that catches it is
 * pinning the financially correct figure — so every expectation below is
 * derived by hand from the waterfall rules and the derivation is written out.
 *
 * STRING SHARE COUNTS ARE PRODUCTION DATA, not a hypothetical. #1220:
 * "ZeroDB returns these as STRINGS for real rows — the live ainative-studio
 * share classes come back as issuedShares "500000" / authorizedShares
 * "2000000"". #1220 fixed the COMPARISON in capTableHealthService; this is the
 * same data meeting ARITHMETIC, in the service that decides exit proceeds.
 *
 * NON-VACUITY: reverting the coercions turns the defect tests red.
 */

const WaterfallAnalysisService = require('../../services/waterfallAnalysisService');
const DilutionCalculationService = require('../../services/dilutionCalculationService');

/**
 * One participating-preferred class and one common class, 1M + 4M shares, on a
 * $10M exit. `shareFormat` lets the same cap table be expressed as numbers or
 * as the strings a real ZeroDB row carries, so the two runs are comparable.
 */
const capTable = (shareFormat = Number) => ({
  exitValuation: 10000000,
  shareClasses: [
    {
      shareClassId: 'pref-a',
      name: 'Series A',
      preferenceType: 'participating',
      totalShares: shareFormat(1000000),
      pricePerShare: 1,
      seniorityRank: 1,
      liquidationMultiple: 1,
    },
    {
      shareClassId: 'common',
      name: 'Common',
      preferenceType: 'common',
      totalShares: shareFormat(4000000),
      pricePerShare: 0.1,
    },
  ],
});

// Derivation, done by hand so the expectations are checkable rather than
// recorded from a run:
//   fully diluted            = 1,000,000 + 4,000,000      = 5,000,000
//   price per share at exit  = $10,000,000 / 5,000,000     = $2.00
//   Series A 1x preference   = 1,000,000 x $1 x 1          = $1,000,000
//   remaining after pref     = $10,000,000 - $1,000,000    = $9,000,000
//   Series A participation   = (1,000,000 / 5,000,000) x $9,000,000 = $1,800,000
//   Series A total           = $1,000,000 + $1,800,000     = $2,800,000  (28%)
//   Common                   = $10,000,000 - $2,800,000    = $7,200,000  (72%)
const EXPECTED = {
  fullyDiluted: 5000000,
  pricePerShare: 2,
  seriesA: 2800000,
  common: 7200000,
};

const byId = (result, id) =>
  result.shareClassResults.find((r) => r.shareClassId === id);

describe('#1772 share counts are summed as numbers, not concatenated', () => {
  // CONTROL — passes on both sides. Establishes the baseline the string case
  // must match, and proves the hand derivation above agrees with the service.
  it('CONTROL: numeric share counts produce the correct waterfall', () => {
    const result = WaterfallAnalysisService.calculateWaterfall(capTable(Number));

    expect(result.summary.fullyDilutedShares).toBe(EXPECTED.fullyDiluted);
    expect(result.summary.pricePerShareAtExit).toBeCloseTo(EXPECTED.pricePerShare, 6);
    expect(byId(result, 'pref-a').totalProceeds).toBeCloseTo(EXPECTED.seriesA, 2);
    expect(byId(result, 'common').totalProceeds).toBeCloseTo(EXPECTED.common, 2);
  });

  // DEFECT TEST — the whole point. Red before the fix:
  // fullyDilutedShares was the 15-digit string "010000004000000".
  it('STRING share counts produce the SAME result as numeric ones', () => {
    const asNumbers = WaterfallAnalysisService.calculateWaterfall(capTable(Number));
    const asStrings = WaterfallAnalysisService.calculateWaterfall(capTable(String));

    // Asserted as an equivalence rather than only against literals: the
    // representation of a share count must not change the answer, which is the
    // actual invariant and is stronger than either figure alone.
    expect(asStrings.summary.fullyDilutedShares)
      .toBe(asNumbers.summary.fullyDilutedShares);
    expect(asStrings.summary.pricePerShareAtExit)
      .toBeCloseTo(asNumbers.summary.pricePerShareAtExit, 6);
    expect(byId(asStrings, 'pref-a').totalProceeds)
      .toBeCloseTo(byId(asNumbers, 'pref-a').totalProceeds, 2);
    expect(byId(asStrings, 'common').totalProceeds)
      .toBeCloseTo(byId(asNumbers, 'common').totalProceeds, 2);
  });

  it('STRING share counts give the financially correct figures', () => {
    const result = WaterfallAnalysisService.calculateWaterfall(capTable(String));

    // A NUMBER, not the string "010000004000000".
    expect(result.summary.fullyDilutedShares).toBe(EXPECTED.fullyDiluted);
    expect(typeof result.summary.fullyDilutedShares).toBe('number');
    expect(result.summary.pricePerShareAtExit).toBeCloseTo(EXPECTED.pricePerShare, 6);
    expect(byId(result, 'pref-a').totalProceeds).toBeCloseTo(EXPECTED.seriesA, 2);
    expect(byId(result, 'common').totalProceeds).toBeCloseTo(EXPECTED.common, 2);
  });

  // This is what the pre-fix output actually looked like, pinned so nobody
  // reintroduces concatenation and reads the result as merely "imprecise".
  it('fullyDilutedShares is never a concatenated string', () => {
    const result = WaterfallAnalysisService.calculateWaterfall(capTable(String));

    expect(result.summary.fullyDilutedShares).not.toBe('010000004000000');
    expect(String(result.summary.fullyDilutedShares)).toHaveLength(7);
  });

  // DEFECT TEST — case B. A missing `totalShares` is reachable because #1189
  // records that the ZeroDB base model never enforces schema `required`.
  // Before the fix this made fullyDilutedShares `NaN`, and every preferred
  // class's proceeds `NaN`.
  it('a MISSING totalShares contributes 0 rather than poisoning the sum', () => {
    const analysis = capTable(Number);
    delete analysis.shareClasses[1].totalShares;

    const result = WaterfallAnalysisService.calculateWaterfall(analysis);

    expect(result.summary.fullyDilutedShares).toBe(1000000);
    expect(Number.isNaN(result.summary.fullyDilutedShares)).toBe(false);
    for (const r of result.shareClassResults) {
      expect(Number.isNaN(r.totalProceeds)).toBe(false);
      expect(Number.isNaN(r.percentageOfExit)).toBe(false);
    }
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['a non-numeric string', 'lots'],
    ['NaN', NaN],
    ['Infinity', Infinity],
  ])('%s as totalShares contributes 0 and yields no NaN proceeds', (_label, value) => {
    const analysis = capTable(Number);
    analysis.shareClasses[1].totalShares = value;

    const result = WaterfallAnalysisService.calculateWaterfall(analysis);

    expect(Number.isFinite(result.summary.fullyDilutedShares)).toBe(true);
    for (const r of result.shareClassResults) {
      expect(Number.isFinite(r.totalProceeds)).toBe(true);
      expect(Number.isFinite(r.percentageOfExit)).toBe(true);
    }
  });

  // DEFECT TEST — case A, and the decision I took narrowly and on purpose.
  // With zero shares outstanding there is no pro-rata basis, so 0 is the only
  // defensible pro-rata figure; reporting NaN as an investor's payout is not.
  // Before the fix: totalDistributed NaN, Series A proceeds NaN.
  it('zero fully-diluted shares yields 0 proceeds, never NaN', () => {
    const analysis = capTable(Number);
    analysis.shareClasses.forEach((sc) => { sc.totalShares = 0; });

    const result = WaterfallAnalysisService.calculateWaterfall(analysis);

    expect(result.summary.fullyDilutedShares).toBe(0);
    expect(Number.isNaN(result.summary.totalDistributed)).toBe(false);
    for (const r of result.shareClassResults) {
      expect(Number.isNaN(r.totalProceeds)).toBe(false);
      expect(Number.isNaN(r.percentageOfExit)).toBe(false);
    }
    // The pro-rata-driven class gets nothing, because there is no basis.
    expect(byId(result, 'pref-a').totalProceeds).toBe(0);
  });

  // The COMMON side had the same defect in two more sums (`convertedShares`
  // and `commonTotalShares`), five lines apart and found only while fixing the
  // function the issue named. Fixing `_calculateFullyDiluted` alone would have
  // left the common holders' numbers broken.
  it('the COMMON distribution is also correct on string share counts', () => {
    const asNumbers = WaterfallAnalysisService.calculateWaterfall(capTable(Number));
    const asStrings = WaterfallAnalysisService.calculateWaterfall(capTable(String));

    expect(byId(asStrings, 'common').totalProceeds)
      .toBeCloseTo(byId(asNumbers, 'common').totalProceeds, 2);
    expect(byId(asStrings, 'common').percentageOfExit)
      .toBeCloseTo(72, 4);
  });

  // The non-participating branch takes a DIFFERENT path through the same
  // pro-rata helper (the conversion-vs-preference comparison at :106), so it
  // needs its own case — a wrong denominator there changes a conversion
  // DECISION, not just an amount.
  it('the non-participating conversion decision is unaffected by representation', () => {
    const build = (fmt) => ({
      exitValuation: 100000000,
      shareClasses: [
        {
          shareClassId: 'pref-a',
          name: 'Series A',
          preferenceType: 'non_participating',
          totalShares: fmt(1000000),
          pricePerShare: 1,
          seniorityRank: 1,
          liquidationMultiple: 1,
        },
        {
          shareClassId: 'common',
          name: 'Common',
          preferenceType: 'common',
          totalShares: fmt(4000000),
          pricePerShare: 0.1,
        },
      ],
    });

    const asNumbers = WaterfallAnalysisService.calculateWaterfall(build(Number));
    const asStrings = WaterfallAnalysisService.calculateWaterfall(build(String));

    // On a $100M exit, converting (20% = $20M) beats a $1M preference, so the
    // class must elect conversion under BOTH representations.
    expect(byId(asNumbers, 'pref-a').conversionElected).toBe(true);
    expect(byId(asStrings, 'pref-a').conversionElected)
      .toBe(byId(asNumbers, 'pref-a').conversionElected);
    expect(byId(asStrings, 'pref-a').totalProceeds)
      .toBeCloseTo(byId(asNumbers, 'pref-a').totalProceeds, 2);
  });

  // The SECOND caller. `fundraiseModelController` -> this service passes
  // `model.proFormaCapTable` straight from a ZeroDB row with NO normalizer at
  // all, so it was exposed to every case above. Covered because #1772's own
  // argument for putting the coercion in the service rather than in a
  // controller rests on this path existing.
  describe('the dilution-service caller (no normalizer at all)', () => {
    const proForma = (fmt) => ({
      shareClasses: [
        {
          shareClassId: 'pref-a',
          name: 'Series A',
          preferenceType: 'preferred',
          shares: fmt(1000000),
          totalShares: fmt(1000000),
          pricePerShare: 1,
          seniorityRank: 1,
          liquidationMultiple: 1,
        },
        {
          shareClassId: 'common',
          name: 'Common',
          preferenceType: 'common',
          shares: fmt(4000000),
          totalShares: fmt(4000000),
          pricePerShare: 0.1,
        },
      ],
    });

    // A CORRECTION TO THIS TEST, recorded because it is the exact trap this
    // file's own docblock warns about and I walked into it anyway.
    //
    // I first asserted only that the per-class proceeds SUMMED to the same
    // total under both representations. That passed against the defect, because
    // the total is invariant under concatenation — the proceeds are always
    // fully distributed, they are just distributed to the WRONG classes.
    // Measured on pre-fix code via this very path:
    //
    //     numbers: fullyDiluted 5,000,000  -> pref-a $2,000,000  common $8,000,000
    //     strings: fullyDiluted "01000000…" -> pref-a $1,000,000  common $9,000,000
    //                                                   ^ off by $1M, total identical
    //
    // So the assertion has to be PER CLASS. A sum-level check on a waterfall is
    // structurally incapable of detecting a misallocation, which is worth
    // stating plainly: the thing being tested is who gets the money, not
    // whether it all leaves the account.
    it('allocates PER CLASS identically whether shares are numbers or strings', () => {
      const asNumbers = DilutionCalculationService
        .calculateWaterfallWithNewRound(proForma(Number), 10000000, {});
      const asStrings = DilutionCalculationService
        .calculateWaterfallWithNewRound(proForma(String), 10000000, {});

      const proceedsById = (r) => Object.fromEntries(
        (r.shareClassResults || []).map((x) => [x.shareClassId, x.totalProceeds])
      );

      const numeric = proceedsById(asNumbers);
      const stringy = proceedsById(asStrings);

      expect(Object.keys(stringy).sort()).toEqual(Object.keys(numeric).sort());
      for (const id of Object.keys(numeric)) {
        expect(Number.isFinite(stringy[id])).toBe(true);
        expect(stringy[id]).toBeCloseTo(numeric[id], 2);
      }

      // Pin the figure the defect produced, so a regression cannot pass by
      // merely keeping the total intact.
      expect(stringy['pref-a']).not.toBeCloseTo(1000000, 2);
      expect(stringy['pref-a']).toBeCloseTo(2000000, 2);
    });
  });

  // RATCHET — the defect was a FAMILY (19 sites across 5 sums and 9
  // numerators), not one line, so a grep guard is cheaper than rediscovering
  // it. Note what this does and does not prove: it pins that no raw
  // `sum + sc.totalShares` returns, NOT that the coercion is correct. That is
  // the #1761 lesson — a grep ratchet guards the spelling, not the behaviour —
  // which is why the figures above carry the weight.
  it('RATCHET: no raw `sum + sc.totalShares` reduce returns to the service', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../services/waterfallAnalysisService.js'),
      'utf8'
    );
    // Strip comments: the docblocks quote the defective expression on purpose,
    // and a ratchet that forbids explaining the bug it guards gets deleted by
    // whoever next needs to explain it.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    expect(code).not.toMatch(/sum\s*\+\s*sc\.totalShares/);
    expect(code).not.toMatch(/sc\.totalShares\s*\/\s*\w/);
  });
});
