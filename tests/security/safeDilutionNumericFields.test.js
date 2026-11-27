/**
 * Issue #1779 — SAFE dilution must treat stored numeric fields as numbers.
 *
 * THE DATA REALITY. ZeroDB returns numeric fields as STRINGS for real rows —
 * #1220 measured it on live `ainative-studio` data. #1189 adds that the base
 * model never enforces declared types, so a field can also be absent, null,
 * or non-numeric.
 *
 * TWO FAILURE MODES, both present in this one service:
 *
 *   ARITHMETIC   `+` concatenates:  "250000" + "500000" -> "0250000500000"
 *   COMPARISON   `<`/`>` are lexicographic:
 *                  '9000000' < '10000000'  -> false   (9M < 10M is true)
 *                  '20' > '9'              -> false   (20 > 9  is true)
 *
 * The MFN case is the serious one and is why this file leads with it: an MFN
 * ("Most Favored Nation") clause is a contractual promise that an early
 * investor gets the best terms granted to any later investor. On string rows
 * it returned the HIGHER cap and the LOWER discount — the worse term on both
 * axes — while still reporting `mfnTriggered: true`, so the answer looked
 * authoritative.
 *
 * WHY THESE ASSERT WHICH TERM WINS, not merely that a number came back. A
 * `typeof === 'number'` or `not.toBeNaN()` check passes against the
 * comparison defect, because the wrong answer IS one of the real candidate
 * values. Only pinning the financially correct choice catches it — and the
 * defective choice is pinned against explicitly, so a regression cannot pass
 * by returning something merely numeric.
 *
 * NON-VACUITY: reverting the service turns the defect tests red.
 */

const SAFEDilutionService = require('../../services/safeDilutionService');
const { numericField } = require('../../utils/numericField');

// Two SAFEs chosen so that EVERY lexicographic comparison disagrees with the
// numeric one — 10000000 vs 9000000 (more digits, larger) and 9 vs 20 (fewer
// digits, smaller). Both axes flip, so neither can pass by luck.
const mfnSafes = (fmt) => [
  { safeId: 's1', valuationCap: fmt(10000000), discountRate: fmt(9) },
  { safeId: 's2', valuationCap: fmt(9000000), discountRate: fmt(20) },
];

describe('#1779 calculateMFNTerms picks the BEST term, not the lexicographic one', () => {
  // CONTROL — passes on both sides. Establishes what "best" means, and proves
  // the expectations below are the service's own numeric behaviour rather than
  // something invented for the test.
  it('CONTROL: with numbers, MFN picks the LOWER cap and the HIGHER discount', () => {
    const mfn = SAFEDilutionService.calculateMFNTerms(mfnSafes(Number));

    expect(mfn.valuationCap).toBe(9000000);
    expect(mfn.discountRate).toBe(20);
    expect(mfn.mfnTriggered).toBe(true);
  });

  // DEFECT TEST — red before the fix, which returned the $10M cap and 9%.
  it('with STRINGS, MFN picks the same terms as with numbers', () => {
    const asNumbers = SAFEDilutionService.calculateMFNTerms(mfnSafes(Number));
    const asStrings = SAFEDilutionService.calculateMFNTerms(mfnSafes(String));

    expect(asStrings.valuationCap).toBe(asNumbers.valuationCap);
    expect(asStrings.discountRate).toBe(asNumbers.discountRate);
    expect(asStrings.mfnTriggered).toBe(asNumbers.mfnTriggered);
  });

  it('with STRINGS, MFN returns the investor-favourable cap, not the worse one', () => {
    const mfn = SAFEDilutionService.calculateMFNTerms(mfnSafes(String));

    expect(mfn.valuationCap).toBe(9000000);
    // The figure the defect produced, pinned against: a regression cannot
    // pass by merely returning something numeric.
    expect(mfn.valuationCap).not.toBe(10000000);
    expect(mfn.valuationCap).not.toBe('10000000');
  });

  it('with STRINGS, MFN returns the investor-favourable discount, not the worse one', () => {
    const mfn = SAFEDilutionService.calculateMFNTerms(mfnSafes(String));

    expect(mfn.discountRate).toBe(20);
    expect(mfn.discountRate).not.toBe(9);
    expect(mfn.discountRate).not.toBe('9');
  });

  // DEFECT TEST — the value is RETURNED, not only compared. Fixing the
  // comparison alone would still leak the raw string into the response, which
  // is what the original repro showed (`"10000000"` came back as a string).
  it('the returned terms are NUMBERS, not the raw stored strings', () => {
    const mfn = SAFEDilutionService.calculateMFNTerms(mfnSafes(String));

    expect(typeof mfn.valuationCap).toBe('number');
    expect(typeof mfn.discountRate).toBe('number');
  });

  // CONTROL — passes on both sides, and guards the bug my own fix nearly
  // introduced. A SAFE with no cap must NOT be read as a cap of 0: zero wins
  // every `<` comparison, so it would report a $0 MFN cap for a company whose
  // SAFEs simply have no caps — a worse answer than the one being fixed.
  it('CONTROL: SAFEs with no cap or discount report null, not 0', () => {
    const mfn = SAFEDilutionService.calculateMFNTerms([
      { safeId: 's3' },
      { safeId: 's4' },
    ]);

    expect(mfn.valuationCap).toBeNull();
    expect(mfn.discountRate).toBeNull();
    expect(mfn.mfnTriggered).toBe(false);
  });

  it('a SAFE with no cap does not out-compete one that has a real cap', () => {
    const mfn = SAFEDilutionService.calculateMFNTerms([
      { safeId: 's1', valuationCap: '8000000', discountRate: '15' },
      { safeId: 's2' },
      { safeId: 's3', valuationCap: null, discountRate: '' },
    ]);

    expect(mfn.valuationCap).toBe(8000000);
    expect(mfn.discountRate).toBe(15);
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['a non-numeric string', 'tbd'],
    ['NaN', NaN],
  ])('%s as a cap is ignored rather than winning the comparison', (_label, value) => {
    const mfn = SAFEDilutionService.calculateMFNTerms([
      { safeId: 's1', valuationCap: '12000000', discountRate: '10' },
      { safeId: 's2', valuationCap: value, discountRate: value },
    ]);

    expect(mfn.valuationCap).toBe(12000000);
    expect(mfn.discountRate).toBe(10);
  });

  // CONTROL — an empty list must not throw or invent terms.
  it('CONTROL: no SAFEs at all reports no MFN terms', () => {
    const mfn = SAFEDilutionService.calculateMFNTerms([]);

    expect(mfn.valuationCap).toBeNull();
    expect(mfn.discountRate).toBeNull();
    expect(mfn.mfnTriggered).toBe(false);
  });
});

describe('#1779 SAFE investment totals are summed, not concatenated', () => {
  // The sum itself is asserted through the shared util at the exact shape the
  // service uses, because `getCompanySAFEDilution` reads through
  // `databaseAdapter` and mocking that whole path would test the mock. The
  // service-level behaviour is covered by the adapter-backed case below.
  it('string amounts sum to the right total', () => {
    const rows = [
      { investmentAmount: '250000' },
      { investmentAmount: '500000' },
      { investmentAmount: '100000' },
    ];

    const total = rows.reduce((sum, r) => sum + numericField(r.investmentAmount), 0);

    expect(total).toBe(850000);
    // What the defect produced, pinned against.
    expect(String(total)).not.toBe('0250000500000100000');
  });
});

describe('#1779 getCompanySAFEDilution over real adapter row shapes', () => {
  let service;
  let adapter;

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn(),
      create: jest.fn(),
      findOne: jest.fn(),
    }));
    jest.doMock('../../models/DilutionCalculation', () => ({ create: jest.fn() }));

    adapter = require('../../services/databaseAdapter');
    service = require('../../services/safeDilutionService');
  });

  // Rows as ZeroDB actually returns them: row_id, no _id, numerics as STRINGS.
  const rows = (fmt) => ([
    { row_id: 'zr_1', safeId: 'SAFE-1', investorName: 'A', investmentAmount: fmt(250000), valuationCap: fmt(10000000), discountRate: fmt(10), safeType: 'post-money' },
    { row_id: 'zr_2', safeId: 'SAFE-2', investorName: 'B', investmentAmount: fmt(500000), valuationCap: fmt(9000000), discountRate: fmt(20), safeType: 'post-money' },
    { row_id: 'zr_3', safeId: 'SAFE-3', investorName: 'C', investmentAmount: fmt(100000), valuationCap: fmt(8000000), discountRate: fmt(15), safeType: 'post-money' },
  ]);

  // DEFECT TEST — red before the fix. This is the live-route path
  // (GET /api/v1/dilution/safe-summary/:companyId) and the only one that reads
  // adapter rows with no normalizer anywhere in between.
  it('totals string investment amounts correctly', async () => {
    adapter.find.mockResolvedValue(rows(String));

    const summary = await service.getCompanySAFEDilution('COMP-1779');

    expect(summary.totalSAFEAmount).toBe(850000);
    expect(typeof summary.totalSAFEAmount).toBe('number');
    expect(String(summary.totalSAFEAmount)).not.toBe('0250000500000100000');
  });

  it('gives the same total for string and numeric rows', async () => {
    adapter.find.mockResolvedValue(rows(Number));
    const numeric = await service.getCompanySAFEDilution('COMP-1779');

    adapter.find.mockResolvedValue(rows(String));
    const stringy = await service.getCompanySAFEDilution('COMP-1779');

    expect(stringy.totalSAFEAmount).toBe(numeric.totalSAFEAmount);
  });

  // CONTROL — passes on both sides. The counts are `filter(...).length` on
  // truthiness, which strings satisfy, so these were never broken. Asserted so
  // the fix is not credited with more than it did.
  it('CONTROL: the cap/discount COUNTS were already correct and still are', async () => {
    adapter.find.mockResolvedValue(rows(String));

    const summary = await service.getCompanySAFEDilution('COMP-1779');

    expect(summary.totalSAFEs).toBe(3);
    expect(summary.safesWithCap).toBe(3);
    expect(summary.safesWithDiscount).toBe(3);
  });

  it('a missing investmentAmount contributes 0 rather than NaN', async () => {
    adapter.find.mockResolvedValue([
      { row_id: 'zr_1', safeId: 'SAFE-1', investmentAmount: '250000' },
      { row_id: 'zr_2', safeId: 'SAFE-2' },
    ]);

    const summary = await service.getCompanySAFEDilution('COMP-1779');

    expect(summary.totalSAFEAmount).toBe(250000);
    expect(Number.isNaN(summary.totalSAFEAmount)).toBe(false);
  });
});

describe('#1779 utils/numericField', () => {
  it('coerces numeric strings', () => {
    expect(numericField('500000')).toBe(500000);
    expect(numericField('0.15')).toBe(0.15);
    expect(numericField(42)).toBe(42);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty string', ''],
    ['a non-numeric string', 'lots'],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
  ])('%s becomes 0 by default', (_label, value) => {
    expect(numericField(value)).toBe(0);
  });

  // Rejects `parseFloat` semantics deliberately: `parseFloat('1e5abc')` is
  // 100000, which turns a corrupted field into a confident wrong number.
  it('refuses trailing garbage rather than silently parsing a prefix', () => {
    expect(numericField('1e5abc')).toBe(0);
    expect(numericField('100abc')).toBe(0);
    expect(numericField('12 34')).toBe(0);
  });

  it('preserves a legitimate zero rather than treating it as absent', () => {
    expect(numericField(0)).toBe(0);
    expect(numericField('0')).toBe(0);
  });

  // THE BUG MY OWN FIX NEARLY SHIPPED, pinned so the signature cannot be
  // "simplified" back to a default parameter.
  //
  // Written as `(value, fallback = 0)`, an explicit `numericField(x, undefined)`
  // — the natural way to ask for "absent stays absent" — silently became 0,
  // because ES default parameters fire on `undefined`. In
  // `calculateMFNTerms` that would have read a SAFE with no cap as a cap of
  // **0**, which wins every `<` comparison, reporting a $0 MFN cap for a
  // company whose SAFEs merely have no caps. A worse bug than the one being
  // fixed, introduced by the fix.
  it('distinguishes an explicit undefined fallback from no fallback at all', () => {
    expect(numericField('junk')).toBe(0);
    expect(numericField('junk', undefined)).toBeUndefined();
    expect(numericField(undefined, undefined)).toBeUndefined();
    expect(numericField('junk', null)).toBeNull();
    // A valid value still wins over any fallback.
    expect(numericField('9000000', undefined)).toBe(9000000);
  });
});
