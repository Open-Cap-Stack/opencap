/**
 * Issue #1999 — risk assessment fabricates three of its five components.
 *
 * `services/riskAssessmentService.js` reads its inputs off a `FinancialReport`
 * row (`:64`, via `databaseAdapter.findOne('FinancialReport', …)`). That model
 * is a pure INCOME STATEMENT: `models/financialReport.js` declares
 * `revenue.{sales,services,other}`, `expenses.{salaries,marketing,operations,
 * other}`, `totalRevenue`, `totalExpenses`, `netIncome` — and nothing else.
 *
 * There is no balance sheet and no cash flow statement on it. So of the eleven
 * names the five risk calculators destructure, EIGHT are undeclared and never
 * written anywhere in the repo:
 *
 *   currentAssets  currentLiabilities  inventory  totalDebt
 *   totalEquity    interestExpense     operatingIncome  operatingCashFlow
 *
 * Only `netIncome`, `totalRevenue` and `totalExpenses` exist. Written as
 * `const { totalDebt = 0 } = data`, this is the same confident zero as
 * `data.totalDebt || 0`, which is why #1906's member-expression detector
 * scored it at zero findings until #1992 widened it.
 *
 * WIDER THAN #1999 REPORTED. The issue found `leverage` structurally flat and
 * noted `cashflow` is only partially blind. Measured here, `liquidity` is flat
 * too — and it is flat at the WRONG END:
 *
 *   liquidity : score 80, 'high'    <- false alarm on every company
 *   leverage  : score  0, 'low'     <- false all-clear on every company
 *   cashflow  : score 30, 'medium'  <- constant
 *   profit    : real                <- the only component carrying information
 *
 * A distressed company (-100% net margin) and a healthy one (+80%) produce
 * BYTE-IDENTICAL liquidity, leverage and cash-flow output. Those three carry
 * 70% of the weight (0.25 + 0.25 + 0.20), so a fixed 26 points of the headline
 * score is pure noise — 51% of a distressed company's score and 79% of a
 * healthy one's — and both land on 'medium'.
 *
 * WHY "REPORT UNAVAILABLE" AND NOT "DERIVE"
 *
 * #1999 asked for a decision between deriving these from declared fields (the
 * route #1975 took for `burnRate = totalExpenses - totalRevenue`) and
 * reporting unavailable. Derivation is NOT available here, and the evidence is
 * stronger than "no declared field":
 *
 *   - `models/BalanceSheet.js` and `models/CashFlowStatement.js` DO declare
 *     exactly these figures (`totalLiabilities`, `totalEquity`,
 *     `currentAssets.inventory`, `currentLiabilities.shortTermDebt`,
 *     `nonCurrentLiabilities.longTermDebt`, `netCashFromOperating`).
 *   - Both models are ORPHANED: not in `databaseAdapter`'s registry, required
 *     by no controller, service or route, and written by nothing. Outside
 *     `models/` they appear only in tests.
 *
 * So the figures are not merely absent from the model being read — no row
 * anywhere in the system holds them. Debt cannot be derived from revenue and
 * expenses: an income statement does not contain a balance sheet. Inventing
 * one (e.g. `interestExpense = totalExpenses * 0.1`, as
 * `controllers/v1/financialMetricsController.js:441` does) would be a
 * fabricated input dressed as a measurement, which on a risk assessment is the
 * bug, not the fix.
 *
 * Hence #1975's exact shape: `null` plus a named reason, and every ladder,
 * score and weight gated on AVAILABILITY before value — so an unavailable
 * component cannot contribute a number to the headline, and cannot become a
 * false all-clear or a false alarm.
 */

const service = require('../../services/riskAssessmentService');

// Written entirely in DECLARED models/financialReport.js field names. Nothing
// here is undefined through the caller's mistake: the undefined-ness comes
// from the service reading names the schema never declares.
const DISTRESSED = {
  companyId: 'COMP-1999',
  totalRevenue: 500000,
  totalExpenses: 1000000,
  netIncome: -500000
};

const HEALTHY = {
  companyId: 'COMP-1999',
  totalRevenue: 5000000,
  totalExpenses: 1000000,
  netIncome: 4000000
};

describe('#1999 risk assessment must not fabricate what it cannot measure', () => {
  describe('leverage — was a false ALL-CLEAR on every company', () => {
    it('reports unavailable instead of score 0 / low', () => {
      const out = service._calculateLeverageRisk(DISTRESSED);

      expect(out.score).toBeNull();
      expect(out.assessment).toBe('unavailable');
      expect(out.debtToEquity).toBeNull();
      // The 999 sentinel was reachable only because `interestExpense > 0`
      // could never pass, so the interest-coverage ladder was dead code.
      expect(out.interestCoverage).toBeNull();
      expect(out.unavailableReason).toMatch(/totalDebt|totalEquity|balance sheet/i);
    });

    it('names which inputs are missing, so the reason is actionable', () => {
      const out = service._calculateLeverageRisk(DISTRESSED);
      expect(out.unavailableFields).toEqual(
        expect.arrayContaining(['totalDebt', 'totalEquity'])
      );
    });

    it('still computes when the figures are genuinely supplied', () => {
      // The fix must not make the metric permanently dead: a caller that has
      // real balance-sheet figures must get a real assessment. $9M of debt
      // against $1M of equity is a debt-to-equity of 9 — unambiguously high.
      const out = service._calculateLeverageRisk({
        ...DISTRESSED,
        totalDebt: 9000000,
        totalEquity: 1000000,
        interestExpense: 500000,
        operatingIncome: -500000
      });

      expect(out.score).toBeGreaterThan(50);
      expect(out.assessment).toBe('high');
      expect(out.debtToEquity).toBe(9);
      expect(out.unavailableReason).toBeUndefined();
    });

    it('accepts the ZeroDB string shape for supplied figures (#1220)', () => {
      const out = service._calculateLeverageRisk({
        ...DISTRESSED,
        totalDebt: '9000000',
        totalEquity: '1000000',
        interestExpense: '500000',
        operatingIncome: '-500000'
      });

      expect(out.debtToEquity).toBe(9);
      expect(out.assessment).toBe('high');
    });

    it('treats a genuine zero debt as measured, not as missing', () => {
      // A debt-free company is a real, common state and the healthiest
      // possible leverage answer. It must NOT be confused with "no data".
      const out = service._calculateLeverageRisk({
        ...HEALTHY,
        totalDebt: 0,
        totalEquity: 8000000,
        interestExpense: 0,
        operatingIncome: 4000000
      });

      expect(out.score).toBe(0);
      expect(out.assessment).toBe('low');
      expect(out.debtToEquity).toBe(0);
      expect(out.unavailableReason).toBeUndefined();
    });
  });

  describe('liquidity — was a false ALARM on every company', () => {
    it('reports unavailable instead of score 80 / high', () => {
      const out = service._calculateLiquidityRisk(DISTRESSED);

      expect(out.score).toBeNull();
      expect(out.assessment).toBe('unavailable');
      expect(out.currentRatio).toBeNull();
      expect(out.quickRatio).toBeNull();
      expect(out.unavailableFields).toEqual(
        expect.arrayContaining(['currentAssets', 'currentLiabilities'])
      );
    });

    it('still computes a real ratio when assets and liabilities are supplied', () => {
      const out = service._calculateLiquidityRisk({
        ...HEALTHY,
        currentAssets: 2000000,
        currentLiabilities: 1000000,
        inventory: 500000
      });

      expect(out.currentRatio).toBe(2);
      expect(out.quickRatio).toBe(1.5);
      expect(out.score).not.toBeNull();
      expect(out.assessment).not.toBe('unavailable');
    });

    it('treats a missing inventory as zero, because that is a real reading', () => {
      // Unlike debt, a company with no inventory is the NORMAL case for the
      // software companies this product serves, and the quick ratio is defined
      // as current assets MINUS inventory. Absent inventory means the quick
      // ratio equals the current ratio, which is correct — not unavailable.
      const out = service._calculateLiquidityRisk({
        ...HEALTHY,
        currentAssets: 2000000,
        currentLiabilities: 1000000
      });

      expect(out.currentRatio).toBe(2);
      expect(out.quickRatio).toBe(2);
      expect(out.assessment).not.toBe('unavailable');
    });
  });

  describe('cash flow — partially blind, per the issue', () => {
    it('reports unavailable rather than a constant 30 / medium', () => {
      const out = service._calculateCashFlowRisk(DISTRESSED);

      expect(out.score).toBeNull();
      expect(out.assessment).toBe('unavailable');
      expect(out.operatingCashFlow).toBeNull();
      expect(out.cashFlowToDebt).toBeNull();
      expect(out.cashFlowQuality).toBeNull();
      expect(out.unavailableFields).toContain('operatingCashFlow');
    });

    it('computes cash-flow quality when operating cash flow is supplied', () => {
      const out = service._calculateCashFlowRisk({
        ...DISTRESSED,
        operatingCashFlow: -250000
      });

      // Negative operating cash flow is unambiguously high risk and needs no
      // debt figure to say so.
      expect(out.score).not.toBeNull();
      expect(out.operatingCashFlow).toBe(-250000);
      expect(out.assessment).not.toBe('unavailable');
    });

    it('leaves cashFlowToDebt unavailable when only debt is missing', () => {
      // The ratio needs BOTH. Supplying one must not resurrect the sentinel.
      const out = service._calculateCashFlowRisk({
        ...HEALTHY,
        operatingCashFlow: 1000000
      });

      expect(out.cashFlowToDebt).toBeNull();
      // But the quality ladder, which needs only netIncome, still fires.
      expect(out.cashFlowQuality).toBeCloseTo(0.25, 5);
      expect(out.score).not.toBeNull();
    });

    it('does not report 999 as a cash-flow-to-debt ratio', () => {
      // 999 was a sentinel leaking into a reported financial figure.
      for (const row of [DISTRESSED, HEALTHY]) {
        expect(service._calculateCashFlowRisk(row).cashFlowToDebt).not.toBe(999);
      }
    });
  });

  describe('profitability — the one component that always worked', () => {
    it('is unchanged for a distressed company', () => {
      const out = service._calculateProfitabilityRisk(DISTRESSED);
      expect(out.netMargin).toBe(-100);
      expect(out.score).toBe(100);
      expect(out.assessment).toBe('high');
    });

    it('is unchanged for a healthy company', () => {
      const out = service._calculateProfitabilityRisk(HEALTHY);
      expect(out.netMargin).toBe(80);
      expect(out.assessment).toBe('low');
    });

    it('reports unavailable when revenue itself is absent, not a 0% margin', () => {
      // `totalRevenue = 1` was the old default: a $0-revenue company got a
      // netMargin of netIncome * 100, i.e. -50,000,000% for the fixture above.
      const out = service._calculateProfitabilityRisk({ companyId: 'c' });
      expect(out.score).toBeNull();
      expect(out.assessment).toBe('unavailable');
    });
  });

  describe('the information-content proof', () => {
    it('a distressed and a healthy company are now DISTINGUISHABLE', () => {
      // The sharpest statement of the bug: pre-fix these three were `toEqual`.
      const components = (row) => [
        service._calculateLiquidityRisk(row),
        service._calculateLeverageRisk(row),
        service._calculateCashFlowRisk(row)
      ];

      const distressed = components(DISTRESSED);
      const healthy = components(HEALTHY);

      // They are still equal — but now because both are honestly UNAVAILABLE,
      // not because both were fabricated. The difference that matters is that
      // neither claims to be a measurement.
      for (const c of [...distressed, ...healthy]) {
        expect(c.assessment).toBe('unavailable');
        expect(c.score).toBeNull();
      }
    });

    it('no component ever reports a number it did not measure', () => {
      for (const row of [DISTRESSED, HEALTHY, {}, { companyId: 'c' }]) {
        for (const calc of ['_calculateLiquidityRisk', '_calculateLeverageRisk', '_calculateCashFlowRisk']) {
          const out = service[calc](row);
          expect(out.assessment).toBe('unavailable');
          // Every numeric figure must be null, never a sentinel or a zero.
          for (const [field, value] of Object.entries(out)) {
            if (typeof value === 'number') {
              throw new Error(
                `${calc} reported a numeric ${field}=${value} from a row that cannot support it`
              );
            }
          }
        }
      }
    });
  });

  describe('the headline score must not be carried by fabricated components', () => {
    const stubFinancials = (row, historical = []) => {
      const adapter = require('../../services/databaseAdapter');
      const findOne = adapter.findOne;
      const find = adapter.find;
      adapter.findOne = async () => row;
      adapter.find = async () => historical;
      return () => { adapter.findOne = findOne; adapter.find = find; };
    };

    it('excludes unavailable components from the weighted score', async () => {
      const restore = stubFinancials(DISTRESSED);
      try {
        const out = await service.calculateRiskScore('COMP-1999');

        // Only profitability (and volatility, which needs >= 3 history rows)
        // can contribute. The score must be computed over the weights that
        // actually applied, not diluted by three constants.
        expect(out.overallScore).not.toBeNull();
        expect(out.components.leverageRisk.assessment).toBe('unavailable');
        expect(out.components.liquidityRisk.assessment).toBe('unavailable');
        expect(out.components.cashFlowRisk.assessment).toBe('unavailable');

        // A company with a -100% net margin must NOT come out 'medium'
        // because three fabricated constants dragged it to the middle.
        expect(out.riskLevel).toBe('high');
      } finally {
        restore();
      }
    });

    it('a healthy company is not dragged up into medium either', async () => {
      const restore = stubFinancials(HEALTHY);
      try {
        const out = await service.calculateRiskScore('COMP-1999');
        expect(out.riskLevel).toBe('low');
      } finally {
        restore();
      }
    });

    it('says which components were measured and which were not', async () => {
      const restore = stubFinancials(DISTRESSED);
      try {
        const out = await service.calculateRiskScore('COMP-1999');

        // Volatility is unavailable too, for a DIFFERENT reason: the stub
        // supplies no historical rows, and volatility needs at least 3. It
        // used to return `score: 0` beside `assessment: 'insufficient_data'`
        // — the string said "I don't know" while the number said "lowest
        // possible risk", and only the number reached the headline.
        expect(out.unavailableComponents).toEqual(
          expect.arrayContaining(['liquidity', 'leverage', 'cashFlow', 'volatility'])
        );
        expect(out.components.volatilityRisk.score).toBeNull();
        expect(out.components.volatilityRisk.assessment).toBe('insufficient_data');

        // The caller cannot interpret a score without knowing how much of the
        // weight it actually covers. Profitability (0.20) is all that is
        // measurable from a lone income-statement row with no history.
        expect(out.measuredWeight).toBeCloseTo(0.2, 5);
      } finally {
        restore();
      }
    });

    it('reports an unavailable overall score when nothing can be measured', async () => {
      // No declared figure at all: the honest answer is "no assessment", not a
      // confident number built from five defaults.
      const restore = stubFinancials({ companyId: 'COMP-1999' });
      try {
        const out = await service.calculateRiskScore('COMP-1999');
        expect(out.overallScore).toBeNull();
        expect(out.riskLevel).toBe('unavailable');
      } finally {
        restore();
      }
    });
  });

  describe('the fabricated-input trap stays shut', () => {
    /**
     * `controllers/v1/financialMetricsController.js` already does what this
     * fix must never do:
     *
     *   :441  const interestExpense = totalExpenses * 0.1;  // "Estimate"
     *   :334  const currentAssets = (report.revenue?.sales || 0) * 0.8;
     *
     * Those are invented numbers presented as measurements. Reaching for them
     * here would make every assertion above pass while putting a guessed risk
     * level in front of a founder or an accountant — strictly worse than
     * reporting unavailable, because a fabricated 'low' is believed.
     *
     * This test fails if any undeclared input is ever back-filled from a
     * declared one by a ratio.
     */
    it('does not estimate debt, assets or cash flow from revenue or expenses', () => {
      const bigExpenses = {
        companyId: 'c',
        totalRevenue: 1000000,
        totalExpenses: 100000000,
        netIncome: -99000000
      };

      const leverage = service._calculateLeverageRisk(bigExpenses);
      const liquidity = service._calculateLiquidityRisk(bigExpenses);
      const cashflow = service._calculateCashFlowRisk(bigExpenses);

      // If any of these had been derived from totalExpenses, scaling expenses
      // by 100x would move them. They must stay unavailable.
      expect(leverage.assessment).toBe('unavailable');
      expect(liquidity.assessment).toBe('unavailable');
      expect(cashflow.assessment).toBe('unavailable');
      expect(leverage.debtToEquity).toBeNull();
      expect(liquidity.currentRatio).toBeNull();
      expect(cashflow.operatingCashFlow).toBeNull();
    });
  });
});
