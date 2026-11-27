/**
 * Issue #1786 — the fraction/percent seam, a live concatenated total, and the
 * duplicated MFN comparison rule.
 *
 * THE UNIT SITUATION, which is the part worth pinning. `discountRate` has TWO
 * legitimate units here, and that is not a defect:
 *
 *   a stored SAFE ROW            FRACTION   models/SAFE.js:29 `{ min:0, max:1 }`
 *   safeDilutionService's API    PERCENT    dilutionController.js:179 validates 0..100
 *
 * So `calculateSAFEDilution`'s `/ 100` is CORRECT for its two live callers,
 * and the defect is the single function that crosses between the units without
 * converting: `calculateMultiSAFEDilution` forwarded a row's fraction straight
 * into the percent parameter.
 *
 * This file pins BOTH units and the SEAM, because #1518's history is the
 * warning: that unit ambiguity consumed four PRs (#1610, #1524, #1620 and the
 * original) purely because the convention was never written down, so each
 * reader re-guessed it. Documentation alone decays; a guard does not.
 *
 * It also records the inverse lesson explicitly — #1518 was ONE true unit with
 * inconsistent readers; this is TWO deliberate units with a bad conversion at
 * the seam. A sweep keyed on "which readers disagree with the schema" finds
 * the first and MISDIAGNOSES the second, which is exactly what happened when
 * #1786 was filed (see its corrected body).
 *
 * NON-VACUITY: reverting each of the three fixes turns its own cases red.
 */

const SAFEDilutionService = require('../../services/safeDilutionService');

describe('#1786 the unit convention itself', () => {
  // GUARD — the authority for "a row holds a fraction". If someone widens this
  // to `max: 100`, the seam conversion below becomes wrong and this fails
  // first, which is the point.
  it('models/SAFE.js declares discountRate as a FRACTION (max: 1)', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../models/SAFE.js'),
      'utf8'
    );

    const decl = source.match(/discountRate:\s*\{[^}]*\}/);
    expect(decl).not.toBeNull();
    expect(decl[0]).toMatch(/max:\s*1\b/);
    // Not `max: 100` — that would mean a percent and invert the seam fix.
    expect(decl[0]).not.toMatch(/max:\s*100\b/);
  });

  // GUARD — the authority for "this service's API takes a percent". These two
  // guards are a matched pair: the seam conversion is only correct while BOTH
  // hold, so pinning one without the other would be worse than pinning
  // neither (it would look verified).
  it('dilutionController validates its discountRate as a PERCENT (0..100)', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../controllers/dilutionController.js'),
      'utf8'
    );

    expect(source).toMatch(/discountRate\s*<\s*0\s*\|\|\s*discountRate\s*>\s*100/);
  });

  // The `/ 100` must STAY. #1786 was originally filed proposing its removal,
  // which would have turned a correct 20% into 2000% on both live callers.
  it('calculateSAFEDilution still divides by 100, because its callers pass a percent', async () => {
    const result = await SAFEDilutionService.calculateSAFEDilution({
      safeAmount: 1000000,
      discountRate: 20,      // a PERCENT, as dilutionController sends
      pricePerShare: 10,
      existingShares: 1000000,
    });

    // 20% off $10.00 is $8.00. If the division were dropped this would be
    // 10 * (1 - 20) = -190.
    expect(result.conversionPrice).toBeCloseTo(8, 6);
  });
});

describe('#1786 the seam: calculateMultiSAFEDilution converts fraction -> percent', () => {
  // A SAFE as ZeroDB stores one: discountRate a FRACTION, amount a STRING,
  // and a valuation cap high enough that the DISCOUNT should win — which is
  // what makes the defect observable as a method change, not just a price.
  const rowSafes = () => ([{
    safeId: 'SAFE-1786',
    amount: '1000000',
    valuationCap: 50000000,
    discountRate: 0.2,
  }]);

  // DEFECT TEST — before the fix, 0.2 was read as 0.2%, giving $9.98.
  it('applies a stored 0.2 as a 20% discount, not 0.2%', async () => {
    const result = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: rowSafes(),
      pricePerShare: 10,
      existingShares: 1000000,
    });

    expect(result.safes[0].conversionPrice).toBeCloseTo(8, 6);
    // The figure the defect produced, pinned against.
    expect(result.safes[0].conversionPrice).not.toBeCloseTo(9.98, 2);
  });

  // DEFECT TEST — the consequence that matters more than the price. With the
  // discount under-applied, `Math.min(capPrice, discountedPrice)` selected the
  // CAP, so the service told a founder the investor converts on their cap when
  // they actually convert on their discount.
  it('reports the discount as the method that wins, not the cap', async () => {
    const result = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: rowSafes(),
      pricePerShare: 10,
      existingShares: 1000000,
    });

    expect(result.safes[0].conversionMethod).toBe('discount');
    expect(result.safes[0].conversionMethod).not.toBe('valuation_cap');
  });

  it('issues the share count the discount entitles the holder to', async () => {
    const result = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: rowSafes(),
      pricePerShare: 10,
      existingShares: 1000000,
    });

    // $1,000,000 / $8.00 = 125,000 shares. At the defective $9.98 price the
    // holder received 100,200 — ~20% fewer than their discount entitles them
    // to, which is the direction that favours the company.
    expect(result.safes[0].safeShares).toBe(125000);
    expect(result.safes[0].safeShares).toBeGreaterThan(100200);
  });

  // The same seam must also coerce, because a row's discountRate arrives as a
  // STRING (#1220/#1779). `"0.2" * 100` happens to work, but relying on that
  // leaves the two defect families interacting.
  it('handles a stored discountRate that arrives as a string', async () => {
    const asNumber = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: [{ ...rowSafes()[0], discountRate: 0.2 }],
      pricePerShare: 10,
      existingShares: 1000000,
    });
    const asString = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: [{ ...rowSafes()[0], discountRate: '0.2' }],
      pricePerShare: 10,
      existingShares: 1000000,
    });

    expect(asString.safes[0].conversionPrice)
      .toBeCloseTo(asNumber.safes[0].conversionPrice, 6);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty string', ''],
    ['a non-numeric string', 'tbd'],
  ])('%s as a stored discountRate yields no discount rather than NaN', async (_l, value) => {
    const result = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: [{ ...rowSafes()[0], discountRate: value }],
      pricePerShare: 10,
      existingShares: 1000000,
    });

    expect(Number.isFinite(result.safes[0].conversionPrice)).toBe(true);
    // No discount means the price is the round price, so the CAP wins here.
    expect(result.safes[0].conversionPrice).toBeLessThanOrEqual(10);
  });

  // DEFECT TEST — #1779's concatenation family, on this function's own total.
  it('totals string amounts rather than concatenating them', async () => {
    const result = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: [
        { safeId: 'S1', amount: '250000', valuationCap: 50000000, discountRate: 0.2 },
        { safeId: 'S2', amount: '500000', valuationCap: 50000000, discountRate: 0.2 },
      ],
      pricePerShare: 10,
      existingShares: 1000000,
    });

    expect(result.totalSAFEAmount).toBe(750000);
    expect(String(result.totalSAFEAmount)).not.toBe('0250000500000');
  });

  // CONTROL — an empty SAFE list must not throw or invent figures.
  it('CONTROL: no SAFEs yields zeroes, not NaN', async () => {
    const result = await SAFEDilutionService.calculateMultiSAFEDilution({
      safes: [],
      pricePerShare: 10,
      existingShares: 1000000,
    });

    expect(result.totalSAFEAmount).toBe(0);
    expect(result.totalSAFEShares).toBe(0);
    expect(Number.isNaN(result.totalDilution)).toBe(false);
  });
});

describe('#1786 safeConversionService: a live concatenated total, and one MFN rule', () => {
  let conversionService;
  let SAFE;

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../models/SAFE', () => ({ find: jest.fn() }));
    jest.doMock('../../models/SAFEConversion', () => ({
      // Real conversion math uses division/multiplication, which coerce
      // strings — only the `+=` accumulation was broken, which is precisely
      // why the file looked internally consistent.
      calculateConversion: jest.fn(() => ({
        sharesIssued: 100,
        effectivePrice: 8,
        methodUsed: 'discount',
      })),
    }));
    jest.doMock('../../services/databaseAdapter', () => ({ find: jest.fn() }));

    SAFE = require('../../models/SAFE');
    conversionService = require('../../services/safeConversionService');
  });

  // DEFECT TEST — LIVE path. `previewRoundConversions` is reached by
  // POST /api/v1/safes/company/:companyId/conversion/preview, and
  // `totalInvestment` is a figure a founder reads before signing a round.
  it('previewRoundConversions totals string investmentAmounts', async () => {
    SAFE.find.mockResolvedValue([
      { row_id: 'zr_1', safeId: 'S1', investorName: 'A', investmentAmount: '250000', safeType: 'post-money' },
      { row_id: 'zr_2', safeId: 'S2', investorName: 'B', investmentAmount: '500000', safeType: 'post-money' },
    ]);

    const preview = await conversionService.previewRoundConversions('COMP-1786', {
      pricePerShare: 10,
      fullyDilutedShares: 1000000,
    });

    expect(preview.totalInvestment).toBe(750000);
    expect(typeof preview.totalInvestment).toBe('number');
    expect(String(preview.totalInvestment)).not.toBe('0250000500000');
  });

  // CONTROL — passes on both sides. `sharesIssued` comes from division, which
  // coerces, so it was never broken. Asserted so the fix is not credited with
  // more than it did.
  it('CONTROL: the share total was already correct and still is', async () => {
    SAFE.find.mockResolvedValue([
      { row_id: 'zr_1', safeId: 'S1', investmentAmount: '250000' },
      { row_id: 'zr_2', safeId: 'S2', investmentAmount: '500000' },
    ]);

    const preview = await conversionService.previewRoundConversions('COMP-1786', {
      pricePerShare: 10,
      fullyDilutedShares: 1000000,
    });

    expect(preview.totalSharesFromConversion).toBe(200);
  });

  // DEFECT TEST — the duplicated MFN comparison. This copy was NOT fixed by
  // #1779, which fixed only its twin in safeDilutionService.
  it('calculateMFNTerms picks the investor-favourable terms on string rows', async () => {
    SAFE.find.mockResolvedValue([
      { row_id: 'zr_1', safeId: 'S1', valuationCap: '10000000', discountRate: '9' },
      { row_id: 'zr_2', safeId: 'S2', valuationCap: '9000000', discountRate: '20' },
    ]);

    const mfn = await conversionService.calculateMFNTerms('COMP-1786');

    expect(mfn.valuationCap).toBe(9000000);
    expect(mfn.discountRate).toBe(20);
    // The figures the lexicographic defect produced, pinned against.
    expect(mfn.valuationCap).not.toBe('10000000');
    expect(mfn.discountRate).not.toBe('9');
  });

  // CONTROL — the behaviour that made DELETING the duplicate wrong. This copy
  // applies `safeType: { $ne: 'mfn' }`, which its twin has no equivalent for;
  // deleting it would have silently lost that exclusion. Asserted so a future
  // "dedupe" cannot drop it unnoticed.
  it('CONTROL: still excludes mfn-type SAFEs from its own query', async () => {
    SAFE.find.mockResolvedValue([]);

    await conversionService.calculateMFNTerms('COMP-1786');

    expect(SAFE.find).toHaveBeenCalledWith(expect.objectContaining({
      companyId: 'COMP-1786',
      status: 'funded',
      safeType: { $ne: 'mfn' },
    }));
  });

  // CONTROL — the response shape is this service's own and must survive the
  // delegation. `safesAnalyzed` has no equivalent on the twin.
  it('CONTROL: still reports safesAnalyzed, which the delegate does not provide', async () => {
    SAFE.find.mockResolvedValue([
      { row_id: 'zr_1', safeId: 'S1', valuationCap: '8000000' },
      { row_id: 'zr_2', safeId: 'S2', valuationCap: '9000000' },
    ]);

    const mfn = await conversionService.calculateMFNTerms('COMP-1786');

    expect(mfn.safesAnalyzed).toBe(2);
    expect(mfn.valuationCap).toBe(8000000);
  });

  // RATCHET — one comparison rule, not two. This is what stops the exact
  // situation #1786 found: one copy fixed by #1779, its twin left broken.
  it('RATCHET: safeConversionService holds no second copy of the MFN comparison', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../services/safeConversionService.js'),
      'utf8'
    );
    // Strip comments: the docblock quotes the defective comparison on purpose.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    expect(code).not.toMatch(/safe\.valuationCap\s*<\s*bestValuationCap/);
    expect(code).not.toMatch(/safe\.discountRate\s*>\s*bestDiscountRate/);
    // And the accumulation stays coerced.
    expect(code).not.toMatch(/totalInvestment\s*\+=\s*safe\.investmentAmount/);
  });
});
