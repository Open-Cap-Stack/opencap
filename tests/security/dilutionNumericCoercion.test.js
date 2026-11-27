'use strict';

/**
 * Issue #1859 — the dilution calculator's string-concatenation family.
 *
 * WHY A BEHAVIOURAL TEST AND NOT A LEDGER ENTRY
 *
 * This family is the one #1811's AST ledger says, in its own words, that it
 * cannot see:
 *
 *   "- Arithmetic that is not accumulation (a bare `a + b` in a return)."
 *   "- A stored value reaching an accumulator through a local variable
 *      (`const n = row.numberOfShares; total += n;`). Needs dataflow, not
 *      shape."
 *
 * Both exclusions apply here at once, which is why the ledger is green at
 * EXPECTED=137 with every valuation in this family wrong. Measured, not
 * assumed — the ledger's own detector run over these three files finds four
 * sites, all accumulations, and none of the valuation additions:
 *
 *   models/DilutionCalculation.js:156           reduce(total) += stakeholder.dilutionPercentage
 *   services/dilutionCalculationService.js:429  reduce(sum)   += s.ownershipPercentage
 *   services/dilutionCalculationService.js:442  reduce(sum)   += s.ownershipPercentage
 *   services/optionPoolCalculatorService.js:257 totalGranted  += grant.quantity
 *
 * The operands at the sites that actually hold the money are bare
 * Identifiers, confirmed against the AST:
 *
 *   :96   calculatedPreMoneyValuation + amount     L: Identifier  R: Identifier
 *   :489  preMoney + newInvestment                 L: Identifier  R: Identifier
 *   :63   existingShares + newSharesFromFinancing  L: Identifier  R: Identifier
 *
 * A shape detector keys on `row.field`. These are locals destructured out of a
 * stored row or a request body one or two frames earlier, so no amount of
 * widening the ledger's matcher reaches them — it needs dataflow. #1811 said
 * so and was right.
 *
 * Hence this file tests BEHAVIOUR: it calls the real services with the data
 * shape ZeroDB really returns (#1220: numeric fields come back as strings) and
 * asserts the arithmetic is right. That is the only check that cannot be
 * satisfied by text being present somewhere — the #1835 lesson that a grep
 * ratchet verifies text exists, not that code behaves.
 *
 * WHAT WOULD MAKE THESE TESTS VACUOUS, and the guard against it
 *
 * Every assertion below would also pass if the inputs were numbers, which is
 * how this bug survived its own unit tests. So each case asserts on a value
 * that is WRONG BY ORDERS OF MAGNITUDE under concatenation, never merely
 * off-by-rounding, and the final describe block re-runs the same inputs as
 * real numbers to prove the string path and the number path now AGREE. If a
 * future change makes the services reject strings outright instead of
 * coercing, the agreement test fails and says so.
 */

const DilutionCalculatorService = require('../../services/dilutionCalculationService');
const OptionPoolCalculatorService = require('../../services/optionPoolCalculatorService');
const { numericField } = require('../../utils/numericField');

describe('#1859 utils/numericField is the shared rule, not a local copy', () => {
  // #1772 -> #1779 is the recorded lesson: a private helper per service did
  // not survive one hop. Asserting the import rather than the behaviour of a
  // local function is what makes a fourth copy fail review.
  it('both dilution services import the shared helper', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.resolve(__dirname, '../..');
    for (const f of [
      'services/dilutionCalculationService.js',
      'services/optionPoolCalculatorService.js',
    ]) {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      expect(src).toContain("require('../utils/numericField')");
    }
  });

  it('the helper collapses the whole range of what ZeroDB can return', () => {
    // Anti-vacuity for the helper itself: if numericField were the identity
    // function every test below would still pass on numbers and fail on
    // strings, so pin its contract here.
    expect(numericField('12000000')).toBe(12000000);
    expect(numericField(12000000)).toBe(12000000);
    expect(numericField(undefined)).toBe(0);
    expect(numericField(null)).toBe(0);
    expect(numericField('')).toBe(0);
    expect(numericField('not-a-number')).toBe(0);
    expect(numericField(Infinity)).toBe(0);
    // The explicit-undefined contract #1779 nearly got wrong.
    expect(numericField('nope', undefined)).toBeUndefined();
  });
});

describe('#1859 calculateFundingRound — postMoney', () => {
  const round = (overrides = {}) =>
    DilutionCalculatorService.calculateFundingRound({
      companyId: 'COMP-1859',
      preMoney: '10000000',
      newInvestment: '2000000',
      existingShares: '8000000',
      sharePrice: '1.25',
      ...overrides,
    });

  it('adds a $10M pre-money and a $2M raise to $12M, not $100 trillion', () => {
    // Pre-fix this returned the STRING "100000002000000" — the exact failure
    // the issue reproduces. $12,000,000 vs $100,000,002,000,000.
    const r = round();
    expect(r.postMoney).toBe(12000000);
    expect(typeof r.postMoney).toBe('number');
  });

  it('reports preMoney and newInvestment themselves as numbers', () => {
    // These are echoed straight back into the response and persisted onto a
    // DilutionScenario whose schema declares them `type: 'number'`, so a
    // string here is also a storage defect, not only a display one.
    const r = round();
    expect(r.preMoney).toBe(10000000);
    expect(r.newInvestment).toBe(2000000);
    expect(r.existingShares).toBe(8000000);
  });

  it('keeps postMoney finite when a figure is missing entirely', () => {
    // #1189: the base model enforces neither type nor `required`, so absent is
    // a real case. NaN is worse than 0 here because it propagates silently
    // through every downstream figure.
    const r = round({ newInvestment: undefined });
    expect(Number.isFinite(r.postMoney)).toBe(true);
    expect(r.postMoney).toBe(10000000);
  });

  it('does not let a non-numeric string become a confident wrong number', () => {
    // parseFloat('1e5abc') is 100000 — numericField uses Number() precisely so
    // corrupted input collapses to the fallback instead.
    const r = round({ newInvestment: '2000000abc' });
    expect(r.postMoney).toBe(10000000);
  });

  it('computes newShares against a numeric share count', () => {
    // $2M at $1.25 = 1,600,000 new shares on top of 8,000,000.
    const r = round();
    expect(r.newShares).toBe(1600000);
    expect(r.totalShares).toBe(9600000);
  });
});

describe('#1859 generateComparisonReport — the stored-row read path', () => {
  // This is the confirmed-live path: POST /api/v1/dilution/compare ->
  // compareScenarios -> DilutionScenario.findByScenarioId (:538) ->
  // generateComparisonReport. The rows come from ZeroDB, so per #1220 their
  // schema-declared numeric fields are strings.
  const scenario = (name, postMoneyValuation, averageDilution) => ({
    name,
    proFormaCapTable: { postMoneyValuation, stakeholders: [] },
    dilutionAnalysis: { averageDilution },
  });

  const storedRows = [
    scenario('Series A — conservative', '12000000', '20'),
    scenario('Series A — low', '9000000', '15'),
    scenario('Series A — aggressive', '25000000', '30'),
  ];

  it('averages three stored valuations to $15.33M, not $4 sextillion', () => {
    // Pre-fix: 4.000000300000008e+21. A `number`, so nothing downstream could
    // tell it was wrong, and min/max beside it were CORRECT because Math.*
    // coerces — the same "some of the figures are right" camouflage as #1820.
    const report = DilutionCalculatorService.generateComparisonReport(storedRows);
    expect(report.summary.avgValuation).toBeCloseTo(15333333.333, 2);
    expect(report.summary.avgValuation).toBeLessThan(26000000);
  });

  it('averages the dilutions to 21.67%, a percentage that is actually possible', () => {
    const report = DilutionCalculatorService.generateComparisonReport(storedRows);
    expect(report.summary.avgDilution).toBeCloseTo(21.6667, 3);
    // A percentage average can never exceed its own maximum. Pre-fix this was
    // ~6.7e+18, and nothing in the response said so.
    expect(report.summary.avgDilution).toBeLessThanOrEqual(30);
  });

  it('keeps min/max numeric and consistent with the average', () => {
    const report = DilutionCalculatorService.generateComparisonReport(storedRows);
    expect(report.summary.minValuation).toBe(9000000);
    expect(report.summary.maxValuation).toBe(25000000);
    // The invariant that pre-fix was violated by 14 orders of magnitude.
    expect(report.summary.avgValuation).toBeGreaterThanOrEqual(report.summary.minValuation);
    expect(report.summary.avgValuation).toBeLessThanOrEqual(report.summary.maxValuation);
    expect(report.summary.avgDilution).toBeGreaterThanOrEqual(report.summary.minDilution);
    expect(report.summary.avgDilution).toBeLessThanOrEqual(report.summary.maxDilution);
  });

  it('ranks the best scenario on numeric scores', () => {
    const report = DilutionCalculatorService.generateComparisonReport(storedRows);
    /**
     * `score = postMoneyValuation/1e6 - averageDilution*2 + founderOwnership*3`
     * uses `/`, `*` and `-`, which all coerce — `+` is the only operator that
     * concatenates — so the ranking was already correct pre-fix.
     *
     * I ASSERTED THE WRONG WINNER HERE FIRST, and the record is worth keeping:
     * I expected 'aggressive' because it has the highest valuation, and when
     * the test failed my first instinct was that my own fix had broken the
     * ranking. Hand-computing the scores showed otherwise — these fixtures
     * have empty `stakeholders`, so `founderOwnership` is 0 for all three and
     * the dilution penalty decides it:
     *
     *   conservative  12 - 40 + 0  = -28
     *   low            9 - 30 + 0  = -21   <- highest
     *   aggressive    25 - 60 + 0  = -35
     *
     * 'low' is correct, and matches what the code returned both before and
     * after the fix. Asserted anyway: the value of this case is that it pins
     * the ranking against a coercion change, which is a regression this fix
     * could plausibly have caused and did not.
     */
    expect(report.recommendedScenario).toBe('Series A — low');
  });

  it('survives a scenario whose figures are absent rather than string', () => {
    const report = DilutionCalculatorService.generateComparisonReport([
      scenario('has figures', '12000000', '20'),
      scenario('no figures', undefined, undefined),
    ]);
    expect(Number.isFinite(report.summary.avgValuation)).toBe(true);
    expect(report.summary.avgValuation).toBe(6000000);
  });
});

describe('#1859 calculateProFormaCapTable — postMoneyValuation and the pool solve', () => {
  const baseCapTable = (overrides = {}) => ({
    totalShares: '8000000',
    shareClasses: [],
    stakeholders: [],
    optionPool: { total: '0', allocated: '0', available: '0' },
    ...overrides,
  });

  it('adds the raise to the pre-money valuation numerically', () => {
    const r = DilutionCalculatorService.calculateProFormaCapTable(baseCapTable(), {
      amount: '2000000',
      pricePerShare: '1.25',
      preMoneyValuation: '10000000',
    });
    expect(r.postMoneyValuation).toBe(12000000);
  });

  it('derives pre-money from price x shares when not supplied', () => {
    // `pricePerShare * baseShares` already coerced via `*`; the `+ amount`
    // after it did not. Covers the branch the explicit case above skips.
    const r = DilutionCalculatorService.calculateProFormaCapTable(baseCapTable(), {
      amount: '2000000',
      pricePerShare: '1.25',
    });
    expect(r.postMoneyValuation).toBe(12000000);
  });

  it('solves a pre-money option pool against a numeric share base', () => {
    // :63 `existingShares + newSharesFromFinancing` feeds the numerator of the
    // pool solve. Concatenated, the target pool total is astronomically wrong
    // while still being a plausible-looking integer.
    const r = DilutionCalculatorService.calculateProFormaCapTable(baseCapTable(), {
      amount: '2000000',
      pricePerShare: '1.25',
      optionPoolExpansion: true,
      optionPoolTargetPercentage: 10,
      optionPoolPreOrPost: 'pre',
    });
    // 8,000,000 + 1,600,000 = 9,600,000 excluding pool; 10% post => pool =
    // 9,600,000 * 10 / 90 = 1,066,667 (ceil).
    expect(r.optionPool.total).toBe(1066667);
    expect(r.totalShares).toBe(10666667);
  });
});

describe('#1859 option pool calculator', () => {
  it('expands a pool against numeric share counts', async () => {
    const r = await OptionPoolCalculatorService.calculateOptionPoolDilution({
      companyId: 'COMP-1859',
      targetPoolPercentage: 10,
      currentPoolShares: '0',
      currentTotalShares: '9000000',
      calculationMethod: 'post_money',
    });
    expect(Number.isFinite(r.totalSharesAfterExpansion)).toBe(true);
    expect(r.totalSharesAfterExpansion).toBe(10000000);
    expect(r.totalPoolShares).toBe(1000000);
    // :51 — concatenation inside a PERCENTAGE numerator, which is the nastiest
    // of the family because the output stays in a plausible range.
    expect(r.actualPoolPercentage).toBeCloseTo(10, 6);
    expect(r.actualPoolPercentage).toBeLessThanOrEqual(100);
  });

  it('adds an existing pool to the expansion rather than concatenating it', async () => {
    const r = await OptionPoolCalculatorService.calculateOptionPoolDilution({
      companyId: 'COMP-1859',
      targetPoolPercentage: 20,
      currentPoolShares: '500000',
      currentTotalShares: '9000000',
      calculationMethod: 'post_money',
    });
    /**
     * Pre-fix `'500000' + newPoolShares` concatenated into a ~12-digit string.
     *
     * The expected percentage is 20.93%, NOT the 20% target, and that is the
     * existing formula behaving correctly rather than a defect of this fix.
     * Hand-computed:
     *
     *   newPoolShares = round(9,000,000 * 20 / 80 - 500,000) = 1,750,000
     *   totalSharesAfterExpansion = 9,000,000 + 1,750,000   = 10,750,000
     *   totalPoolShares = 500,000 + 1,750,000               =  2,250,000
     *   actualPoolPercentage = 2,250,000 / 10,750,000        = 20.93%
     *
     * The post-money formula sizes the NEW pool at 20% and then counts the
     * pre-existing 500,000 in `actualPoolPercentage`'s numerator without
     * resizing for it — 1,750,000 / 10,750,000 is exactly 16.28%, and
     * 2,250,000 is 20.93%. Whether `actualPoolPercentage` should instead solve
     * for the TOTAL pool landing on 20% is a real modelling question, but it
     * is a question about the formula, not about types, so it is deliberately
     * out of scope here — changing financial semantics under a coercion fix is
     * how a bug fix becomes an unreviewed behaviour change. Filed separately
     * rather than silently adjusted.
     *
     * Asserted exactly, so the arithmetic is pinned and a future change to
     * that formula has to come here and say so.
     */
    expect(Number.isFinite(r.totalPoolShares)).toBe(true);
    expect(r.totalPoolShares).toBeLessThan(r.totalSharesAfterExpansion);
    expect(r.newPoolShares).toBe(1750000);
    expect(r.totalSharesAfterExpansion).toBe(10750000);
    expect(r.totalPoolShares).toBe(2250000);
    expect(r.actualPoolPercentage).toBeCloseTo(20.9302325581, 8);
  });
});

describe('#1859 the string path and the number path agree', () => {
  /**
   * The anti-vacuity backstop for this whole file. Every assertion above would
   * also pass on numeric inputs, which is exactly how the bug survived the
   * existing unit tests. These cases run identical figures through both the
   * string shape ZeroDB returns and the number shape a fresh request body
   * carries, and require the SAME answer — so neither path can regress
   * independently, and a future "reject strings outright" change fails here
   * loudly instead of passing quietly.
   */
  const asStrings = {
    companyId: 'COMP-1859',
    preMoney: '10000000',
    newInvestment: '2000000',
    existingShares: '8000000',
    sharePrice: '1.25',
  };
  const asNumbers = {
    companyId: 'COMP-1859',
    preMoney: 10000000,
    newInvestment: 2000000,
    existingShares: 8000000,
    sharePrice: 1.25,
  };

  it('calculateFundingRound returns identical figures either way', () => {
    const s = DilutionCalculatorService.calculateFundingRound(asStrings);
    const n = DilutionCalculatorService.calculateFundingRound(asNumbers);
    for (const k of ['postMoney', 'preMoney', 'newInvestment', 'existingShares',
      'newShares', 'totalShares', 'sharePrice']) {
      expect(s[k]).toBe(n[k]);
    }
  });

  it('generateComparisonReport returns identical summaries either way', () => {
    const mk = (pm, ad) => ({
      name: `s-${pm}`,
      proFormaCapTable: { postMoneyValuation: pm, stakeholders: [] },
      dilutionAnalysis: { averageDilution: ad },
    });
    const s = DilutionCalculatorService.generateComparisonReport(
      [mk('12000000', '20'), mk('9000000', '15'), mk('25000000', '30')]
    );
    const n = DilutionCalculatorService.generateComparisonReport(
      [mk(12000000, 20), mk(9000000, 15), mk(25000000, 30)]
    );
    expect(s.summary).toEqual(n.summary);
    expect(s.recommendedScenario).toBe(n.recommendedScenario);
  });

  it('the option pool expansion agrees either way', async () => {
    const call = (pool, total) => OptionPoolCalculatorService.calculateOptionPoolDilution({
      companyId: 'COMP-1859',
      targetPoolPercentage: 15,
      currentPoolShares: pool,
      currentTotalShares: total,
      calculationMethod: 'post_money',
    });
    const s = await call('500000', '9000000');
    const n = await call(500000, 9000000);
    expect(s.totalSharesAfterExpansion).toBe(n.totalSharesAfterExpansion);
    expect(s.totalPoolShares).toBe(n.totalPoolShares);
    expect(s.actualPoolPercentage).toBe(n.actualPoolPercentage);
  });
});
