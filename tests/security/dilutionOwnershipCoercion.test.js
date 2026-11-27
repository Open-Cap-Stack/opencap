/**
 * Issue #2074 — `founderOwnership`/`investorOwnership` concatenate, and
 * `recommendedScenario` then names the wrong scenario.
 *
 * A RESIDUAL OF #1859 IN THE FILE #1859 FIXED, and the file's own comment is
 * what makes this worth pinning rather than just patching.
 *
 * `compareScenarios` builds its summary at `:390-410`. #1859 coerced two of the
 * five fields:
 *
 *   postMoneyValuation: numericField(capTable.postMoneyValuation, 0)   coerced
 *   averageDilution:    numericField(dilution.averageDilution, 0)      coerced
 *   founderOwnership:   this._calculateFounderOwnership(…)             NOT
 *   investorOwnership:  this._calculateInvestorOwnership(…)            NOT
 *   optionPoolPercentage: …?.percentageOfCapitalization || 0           NOT
 *
 * Both helpers reduce with `|| 0`, which does not coerce — `'40' || 0` is the
 * string `'40'`. `ownershipPercentage` is declared `type: 'number'` in five
 * models, and `compareScenarios` reads these rows out of ZeroDB via
 * `DilutionScenario.findByScenarioId` (`:633`), which is exactly the provenance
 * #1859's own comment establishes for this function.
 *
 * WHY THE COMMENT MAKES IT WORSE. `:400-404` states:
 *
 *   "Coercing at THIS boundary rather than at each `reduce` below is
 *    deliberate … fixing it here makes the whole summary numeric by
 *    construction."
 *
 * The reasoning is right and the claim is false for three of the five fields.
 * That is harder to catch than an uncommented gap, because the next reader has
 * an explicit assurance in front of them. So this file asserts the claim rather
 * than trusting it.
 *
 * NO EXISTING GUARD CAN SEE THIS. Both reduces take a bare callback parameter
 * (`sum + (s.x || 0)` over `s`), and #1811's ledger has a *passing test*
 * asserting it does not flag accumulation of a bare identifier — the exact
 * reason #1859's comment gives for coercing at the boundary instead. So the
 * detector is working as designed and is structurally blind here.
 *
 * WHAT IT COSTS. `founderOwnership` is weighted x3 in the scenario score
 * (`:530`), so a concatenated total is inflated by orders of magnitude and
 * `recommendedScenario` names the worse scenario. Measured below.
 */

const DilutionCalculatorService = require('../../services/dilutionCalculationService');

const Service = DilutionCalculatorService.default || DilutionCalculatorService;

// Stakeholders as ZeroDB returns them: numeric fields are STRINGS (#1220), and
// the declared `type: 'number'` is never enforced (#1189).
const STRING_STAKEHOLDERS = [
  { name: 'Founder A', ownershipPercentage: '40' },
  { name: 'Co-Founder B', ownershipPercentage: '25' },
  { name: 'Acme VC Fund', ownershipPercentage: '35', investorId: 'inv-1' }
];

const NUMBER_STAKEHOLDERS = STRING_STAKEHOLDERS.map((s) => ({
  ...s,
  ownershipPercentage: Number(s.ownershipPercentage)
}));

describe('#2074 ownership totals must sum, not concatenate', () => {
  describe('the two helpers', () => {
    it('sums string founder ownership instead of concatenating', () => {
      // Pre-fix: '04025'.
      expect(Service._calculateFounderOwnership(STRING_STAKEHOLDERS)).toBe(65);
    });

    it('sums string investor ownership instead of concatenating', () => {
      // Pre-fix: '035'.
      expect(Service._calculateInvestorOwnership(STRING_STAKEHOLDERS)).toBe(35);
    });

    it('returns a number, never a string', () => {
      expect(typeof Service._calculateFounderOwnership(STRING_STAKEHOLDERS)).toBe('number');
      expect(typeof Service._calculateInvestorOwnership(STRING_STAKEHOLDERS)).toBe('number');
    });

    it('is unchanged for numeric input', () => {
      expect(Service._calculateFounderOwnership(NUMBER_STAKEHOLDERS)).toBe(65);
      expect(Service._calculateInvestorOwnership(NUMBER_STAKEHOLDERS)).toBe(35);
    });

    it('agrees on string and numeric input — the invariant', () => {
      expect(Service._calculateFounderOwnership(STRING_STAKEHOLDERS))
        .toBe(Service._calculateFounderOwnership(NUMBER_STAKEHOLDERS));
      expect(Service._calculateInvestorOwnership(STRING_STAKEHOLDERS))
        .toBe(Service._calculateInvestorOwnership(NUMBER_STAKEHOLDERS));
    });

    it('treats an absent or unparseable percentage as zero, preserving the || 0 intent', () => {
      // A missing percentage must contribute nothing rather than poison the
      // whole total with NaN. The default-0 fallback is correct HERE — unlike
      // #1809, where a 0 fallback on a strike price would have written a $0
      // cost basis into a tax ledger — because an absent share of ownership
      // genuinely is no ownership.
      const rows = [
        { name: 'Founder A', ownershipPercentage: '40' },
        { name: 'Founder B', ownershipPercentage: null },
        { name: 'Founder C' },
        { name: 'Founder D', ownershipPercentage: 'n/a' },
        { name: 'Founder E', ownershipPercentage: '' }
      ];

      const total = Service._calculateFounderOwnership(rows);
      expect(total).toBe(40);
      expect(Number.isFinite(total)).toBe(true);
    });

    it('returns 0 for an empty list rather than NaN or a string', () => {
      expect(Service._calculateFounderOwnership([])).toBe(0);
      expect(Service._calculateInvestorOwnership([])).toBe(0);
    });

    it('never returns a non-finite number for any input shape', () => {
      const hostile = ['40', 40, null, undefined, '', '   ', 'n/a', [], {}, false, true, NaN, Infinity];
      for (const value of hostile) {
        for (const fn of ['_calculateFounderOwnership', '_calculateInvestorOwnership']) {
          const total = Service[fn]([
            { name: 'Founder X', investorId: 'i', ownershipPercentage: value }
          ]);
          expect(typeof total).toBe('number');
          expect(Number.isFinite(total)).toBe(true);
        }
      }
    });

    it('keeps the existing name-based classification unchanged', () => {
      // The filters are not what this fix touches, and a coercion change must
      // not quietly alter who counts as a founder or an investor.
      expect(Service._calculateFounderOwnership([
        { name: 'CEO Jane', ownershipPercentage: '10' },
        { name: 'Acme Fund', ownershipPercentage: '90' }
      ])).toBe(10);

      expect(Service._calculateInvestorOwnership([
        { name: 'Some Angel', ownershipPercentage: '5', investorId: 'i1' },
        { name: 'Founder A', ownershipPercentage: '95' }
      ])).toBe(5);
    });
  });

  describe('the recommendation, which is what a founder actually acts on', () => {
    /**
     * The user-visible outcome, and the reason the issue asked for this rather
     * than only the two totals: a fix that coerced the sums but left the score
     * formula alone is correct, and asserting `recommendedScenario` is what
     * proves it.
     *
     * `founderOwnership` is weighted x3 at `:530`, so `'04025' * 3` coerces to
     * 12075 and the score is inflated by three orders of magnitude.
     */
    const scenario = (name, postMoney, dilution, stakeholders) => ({
      scenarioId: `sc-${name}`,
      name,
      proFormaCapTable: {
        postMoneyValuation: String(postMoney),
        stakeholders
      },
      dilutionAnalysis: { averageDilution: String(dilution) }
    });

    const compareOver = async (scenarios) => {
      jest.resetModules();
      // eslint-disable-next-line global-require
      const DilutionScenario = require('../../models/DilutionScenario');
      const original = DilutionScenario.findByScenarioId;
      DilutionScenario.findByScenarioId = async (id) =>
        scenarios.find((s) => s.scenarioId === id) || null;
      try {
        // eslint-disable-next-line global-require
        const mod = require('../../services/dilutionCalculationService');
        const svc = mod.default || mod;
        return await svc.compareScenarios(scenarios.map((s) => s.scenarioId));
      } finally {
        DilutionScenario.findByScenarioId = original;
        jest.resetModules();
      }
    };

    // Scenario B is genuinely better: higher post-money, same founder stake,
    // marginally more dilution. Pre-fix, A's concatenated founder ownership
    // inflated its score to 12055 against B's 176 and A was recommended.
    const WORSE = () => scenario('Scenario A', 20000000, 20, STRING_STAKEHOLDERS);
    const BETTER = () => scenario('Scenario B', 25000000, 22, NUMBER_STAKEHOLDERS);

    it('recommends the genuinely better scenario', async () => {
      const out = await compareOver([WORSE(), BETTER()]);
      expect(out.recommendedScenario).toBe('Scenario B');
    });

    it('reports both scenarios\' founder ownership as the same real number', async () => {
      // Same stakeholders in substance, one stored as strings and one as
      // numbers. Pre-fix these differed: '04025' vs 65.
      const out = await compareOver([WORSE(), BETTER()]);
      const [a, b] = out.scenarios;
      expect(a.founderOwnership).toBe(65);
      expect(b.founderOwnership).toBe(65);
      expect(a.founderOwnership).toBe(b.founderOwnership);
    });

    it('scores are in a plausible range, not inflated by orders of magnitude', async () => {
      const out = await compareOver([WORSE(), BETTER()]);
      // Pre-fix A scored 12055. The real maximum here is well under 1000.
      for (const s of out.scenarios) {
        const score = (s.postMoneyValuation / 1000000) - (s.averageDilution * 2) + (s.founderOwnership * 3);
        expect(score).toBeLessThan(1000);
        expect(Number.isFinite(score)).toBe(true);
      }
    });

    it('is unaffected by which scenario is listed first', async () => {
      const forward = await compareOver([WORSE(), BETTER()]);
      const reverse = await compareOver([BETTER(), WORSE()]);
      expect(reverse.recommendedScenario).toBe(forward.recommendedScenario);
    });
  });

  describe('the summary is numeric by construction — making the comment true', () => {
    /**
     * `:400-404` claims coercing at the boundary "makes the whole summary
     * numeric by construction". It was false for three of five fields. This
     * asserts the claim directly, over every field, so the comment and the code
     * cannot drift apart again — and so a future field added to this object
     * without coercion fails here rather than being covered by an assurance
     * that was never true.
     */
    // `compareScenarios` requires at least TWO scenarios (:683), a real guard
    // — my first harness passed one and got that error rather than a summary,
    // which is the test being wrong, not the code. Two rows with identical
    // shape, so whichever is inspected answers the same question.
    const summaryOver = async (stakeholders, optionPool) => {
      jest.resetModules();
      // eslint-disable-next-line global-require
      const DilutionScenario = require('../../models/DilutionScenario');
      const original = DilutionScenario.findByScenarioId;
      const rowFor = (id) => ({
        scenarioId: id,
        name: `Scenario ${id}`,
        proFormaCapTable: {
          postMoneyValuation: '20000000',
          stakeholders,
          optionPool: optionPool === undefined ? undefined : { percentageOfCapitalization: optionPool }
        },
        dilutionAnalysis: { averageDilution: '20' }
      });
      DilutionScenario.findByScenarioId = async (id) => rowFor(id);
      try {
        // eslint-disable-next-line global-require
        const mod = require('../../services/dilutionCalculationService');
        const svc = mod.default || mod;
        return await svc.compareScenarios(['sc-1', 'sc-2']);
      } finally {
        DilutionScenario.findByScenarioId = original;
        jest.resetModules();
      }
    };

    it('every numeric field of every scenario is a real number', async () => {
      const out = await summaryOver(STRING_STAKEHOLDERS, '10');

      const numericFields = [
        'postMoneyValuation', 'averageDilution', 'founderOwnership',
        'investorOwnership', 'optionPoolPercentage'
      ];

      for (const s of out.scenarios) {
        for (const field of numericFields) {
          expect(typeof s[field]).toBe('number');
          expect(Number.isFinite(s[field])).toBe(true);
        }
      }
    });

    it('coerces optionPoolPercentage too, the one field that reaches no arithmetic', async () => {
      // Lowest severity of the three — reported, never summed — but left as a
      // string it would be the one field that can still emit a non-number, and
      // the next consumer to do arithmetic on it inherits the bug.
      const out = await summaryOver(STRING_STAKEHOLDERS, '10');
      expect(out.scenarios[0].optionPoolPercentage).toBe(10);
    });

    it('reports 0 rather than undefined when there is no option pool', async () => {
      const out = await summaryOver(STRING_STAKEHOLDERS, undefined);
      expect(out.scenarios[0].optionPoolPercentage).toBe(0);
    });

    it('every summary statistic is a real number', async () => {
      const out = await summaryOver(STRING_STAKEHOLDERS, '10');
      for (const [, value] of Object.entries(out.summary)) {
        expect(typeof value).toBe('number');
        expect(Number.isFinite(value)).toBe(true);
      }
    });
  });
});
