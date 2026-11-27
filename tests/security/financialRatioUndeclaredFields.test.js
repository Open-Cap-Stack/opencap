'use strict';

/**
 * Issue #1945: `services/financialAnalyticsService.js`'s three ratio
 * calculators destructure 11 fields that `models/financialReport.js` never
 * declares and no writer ever sets. Nine ratios therefore guard to `null`, and
 * — the part the issue under-states — TWO DO NOT.
 *
 * MEASURED against the real model before changing anything:
 *
 *   FinancialReport declares: companyId reportingPeriod reportDate reportType
 *     revenue expenses totalRevenue totalExpenses netIncome notes tags userId
 *     lastModifiedBy createdAt updatedAt
 *
 *   Of the 13 destructured names, only `totalRevenue` and `netIncome` exist.
 *   Absent: currentAssets currentLiabilities inventory cash grossProfit
 *           operatingIncome totalAssets shareholdersEquity costOfGoodsSold
 *           accountsReceivable accountsPayable
 *
 *   `shareholdersEquity` and `costOfGoodsSold` have ZERO writers anywhere in
 *   the repo under any model. The other nine live on BalanceSheet /
 *   IncomeStatement, which this service never loads.
 *
 * THE FABRICATED ZERO — why this is not merely "returns null".
 *
 * Nine of the eleven ratios guard on their DENOMINATOR, which is one of the
 * undeclared fields, so they correctly collapse to `null`:
 *
 *     assetTurnover: totalAssets > 0 ? ... : null        // totalAssets absent
 *
 * But `grossMargin` and `operatingMargin` guard on `totalRevenue` — a REAL,
 * declared, always-written field — while dividing an UNDECLARED numerator that
 * defaults to `= 0`:
 *
 *     grossMargin: totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : null
 *                  ^^^^ real, passes             ^^^^ absent, defaults to 0
 *
 * So the guard passes and the division yields a hard `0`. Measured on a
 * realistic row (revenue $1.25M, net income $350K): grossMargin 0,
 * operatingMargin 0, netMargin 28. A 0% gross margin alongside a 28% net
 * margin is financially impossible — net margin cannot exceed gross margin —
 * and it is indistinguishable from a genuinely measured zero.
 *
 * WHY THAT MATTERS MORE THAN A NULL. Every downstream consumer guards on
 * `!== null`, so an honest null is skipped while a fabricated zero is
 * consumed as data. Measured against a benchmark of
 * {grossMargin:60, operatingMargin:20, netMargin:15, currentRatio:2}:
 *
 *   performanceScore      33   with the fabricated zeros
 *                        100   with those two ratios honestly null
 *   improvementAreas     two entries, both priority "high", for metrics the
 *                        company cannot act on because they were never measured
 *   comparison           grossMargin "below" benchmark, difference -60
 *
 * A company genuinely beating the only benchmark it can measure (28% vs 15%)
 * is scored 33/100 and told its gross margin needs urgent attention. That is
 * the #1873 shape — a fabricated figure is worse than an honest absence —
 * and the precedent for the fix is stakeholderReportService's own
 * `available: false` treatment of a non-computable cost basis.
 *
 * Reachable: GET /ratios/:companyId and POST /benchmark
 * (routes/v1/financialAnalyticsRoutes.js:36,43), both mounted at app.js:437,
 * gated super_admin | admin | founder | accountant.
 *
 * SCOPE. This fixes only the fabricated zero — the defect that needs no
 * product decision. It deliberately does NOT invent a data source for the 11
 * missing fields: whether they should come from BalanceSheet (whose
 * `currentAssets` is a nested object, not the flat number these formulas
 * expect), be added to FinancialReport with a real writer, or stay unmodelled
 * is a product decision, and `shareholdersEquity` has no counterpart anywhere
 * to derive from. Those nine ratios stay `null`, which is already correct;
 * what changes is that they now say WHY.
 */
process.env.SKIP_DB_SETUP = 'true';

const service = require('../../services/financialAnalyticsService');
const FinancialReport = require('../../models/financialReport');

/**
 * A realistic `financial_reports` row.
 *
 * Shaped from the WRITE PATH, not from what the formulas wish existed:
 * `controllers/v1/financialReportController.zerodb.js:66-73` derives
 * `totalRevenue`/`totalExpenses`/`netIncome` by summing the `revenue` and
 * `expenses` breakdowns, and writes nothing else numeric. So these five fields
 * plus the breakdowns are the complete numeric surface of a real row — which
 * is exactly why the other 11 reads resolve to their `= 0` defaults.
 */
const realRow = () => ({
  companyId: 'COMP-1945',
  reportingPeriod: '2026-Q3',
  reportDate: new Date().toISOString(),
  reportType: 'quarterly',
  revenue: { sales: 1000000, services: 250000, other: 0 },
  expenses: { salaries: 600000, marketing: 100000, operations: 200000, other: 0 },
  totalRevenue: 1250000,
  totalExpenses: 900000,
  netIncome: 350000
});

const INDUSTRY_BENCHMARKS = {
  grossMargin: 60,
  operatingMargin: 20,
  netMargin: 15,
  currentRatio: 2
};

describe('#1945: the model really does not declare what the ratios read', () => {
  it('declares only totalRevenue and netIncome of the 13 destructured names', () => {
    const declared = Object.keys(FinancialReport.schema || {});

    // The two real ones, which is why netMargin is the single survivor.
    expect(declared).toContain('totalRevenue');
    expect(declared).toContain('netIncome');

    // The eleven that are not there. Asserted explicitly so that if someone
    // later adds them to the model WITH a writer, this test fails and tells
    // them the ratio code can be revisited — rather than leaving the nulls
    // below enshrined as correct forever.
    for (const absent of [
      'currentAssets', 'currentLiabilities', 'inventory', 'cash',
      'grossProfit', 'operatingIncome', 'totalAssets', 'shareholdersEquity',
      'costOfGoodsSold', 'accountsReceivable', 'accountsPayable'
    ]) {
      expect(declared).not.toContain(absent);
    }
  });
});

describe('#1945: why the existing suite never caught this', () => {
  it('computes real ratios from the fixture shape the old suite used', () => {
    // `tests/unit/services/financialAnalyticsService.test.js:181-188` mocks
    // `databaseAdapter.findOne` to return a row carrying currentAssets,
    // currentLiabilities, inventory and cash — and asserts currentRatio 2.5,
    // grossMargin 40, assetTurnover 2.0. Those assertions pass, and still pass
    // after this fix.
    //
    // They pass because the FIXTURE supplies fields no real `financial_reports`
    // row carries. The write path
    // (controllers/v1/financialReportController.zerodb.js:66-73) derives only
    // totalRevenue/totalExpenses/netIncome from the revenue and expenses
    // breakdowns and writes nothing else numeric. So the suite demonstrated the
    // FORMULAS were right while production returned nulls and two fabricated
    // zeros — the same fixture-shaped blind spot as #1904's, #1920's and
    // #1922's.
    //
    // Kept as an explicit ratchet: this is the hypothetical-row contract, and
    // the describe blocks below are the real-row one. Both must hold, and only
    // the second one describes what any user actually sees.
    const hypotheticalRow = {
      currentAssets: 500000,
      currentLiabilities: 200000,
      inventory: 100000,
      cash: 150000
    };

    const liquidity = service._calculateLiquidityRatios(hypotheticalRow);

    expect(liquidity.currentRatio).toBeCloseTo(2.5, 6);
    expect(liquidity.quickRatio).toBeCloseTo(2.0, 6);
    expect(liquidity.cashRatio).toBeCloseTo(0.75, 6);
    // Nothing unavailable, because this row happens to carry everything.
    expect(liquidity.unavailable).toEqual({});
  });
});

describe('#1945: margins are never fabricated from an absent numerator', () => {
  it('does not report a 0% gross margin for a company with real revenue', () => {
    // THE BUG: `grossProfit` defaults to 0 while the guard checks the real
    // `totalRevenue`, so this was a hard 0 — not a null.
    const { grossMargin } = service._calculateProfitabilityRatios(realRow());

    expect(grossMargin).not.toBe(0);
    expect(grossMargin).toBeNull();
  });

  it('does not report a 0% operating margin either', () => {
    const { operatingMargin } = service._calculateProfitabilityRatios(realRow());

    expect(operatingMargin).not.toBe(0);
    expect(operatingMargin).toBeNull();
  });

  it('never reports a net margin above its gross margin', () => {
    // The arithmetic impossibility that makes the old output self-evidently
    // wrong once both numbers are looked at together: net margin cannot exceed
    // gross margin. Pre-fix this was 28 > 0.
    const { grossMargin, netMargin } = service._calculateProfitabilityRatios(realRow());

    expect(netMargin).toBeGreaterThan(0);
    if (grossMargin !== null) {
      expect(netMargin).toBeLessThanOrEqual(grossMargin);
    }
  });

  it('still computes net margin, the one ratio with two real inputs', () => {
    // Load-bearing in the opposite direction: the fix must not "solve" the
    // fabricated zero by nulling everything. 350000/1250000 = 28%.
    const { netMargin } = service._calculateProfitabilityRatios(realRow());

    expect(netMargin).toBeCloseTo(28, 6);
  });

  it('computes a real gross margin when grossProfit is genuinely present', () => {
    // If a caller DOES supply the field — a future writer, or a different
    // model flattened into this shape — the formula must still work. The fix
    // must distinguish "absent" from "zero", not blanket-null the ratio.
    const { grossMargin, operatingMargin } = service._calculateProfitabilityRatios({
      ...realRow(),
      grossProfit: 750000,
      operatingIncome: 400000
    });

    expect(grossMargin).toBeCloseTo(60, 6);
    expect(operatingMargin).toBeCloseTo(32, 6);
  });

  it('treats a genuine zero as a zero, not as missing', () => {
    // A company really can have a 0 gross profit (revenue exactly equal to
    // COGS). That must report 0, not null — the distinction `||` destroys and
    // the reason this is a presence check rather than a truthiness check.
    const { grossMargin } = service._calculateProfitabilityRatios({
      ...realRow(),
      grossProfit: 0
    });

    expect(grossMargin).toBe(0);
  });

  it('coerces a ZeroDB string numerator rather than discarding it', () => {
    // ZeroDB returns numeric fields as strings for real rows (#1220), so a
    // present-but-stringy grossProfit must compute, not fall into the
    // unavailable branch.
    const { grossMargin } = service._calculateProfitabilityRatios({
      ...realRow(),
      totalRevenue: '1250000',
      grossProfit: '750000'
    });

    expect(grossMargin).toBeCloseTo(60, 6);
  });
});

describe('#1945: the nine denominator-guarded ratios stay null and say why', () => {
  it('reports every liquidity ratio as null', () => {
    const liquidity = service._calculateLiquidityRatios(realRow());

    expect(liquidity.currentRatio).toBeNull();
    expect(liquidity.quickRatio).toBeNull();
    expect(liquidity.cashRatio).toBeNull();
  });

  it('reports the asset- and inventory-based ratios as null', () => {
    const efficiency = service._calculateEfficiencyRatios(realRow());

    expect(efficiency.assetTurnover).toBeNull();
    expect(efficiency.inventoryTurnover).toBeNull();
    expect(efficiency.receivablesTurnover).toBeNull();
    expect(efficiency.payablesTurnover).toBeNull();
  });

  it('reports return-on-assets and return-on-equity as null', () => {
    const p = service._calculateProfitabilityRatios(realRow());

    expect(p.returnOnAssets).toBeNull();
    expect(p.returnOnEquity).toBeNull();
  });

  it('names the fields each unavailable ratio needed', () => {
    // #1913's pattern, which #1945 explicitly asks for: a null that is
    // distinguishable from "computed and happens to be null" by carrying a
    // machine-readable reason. Without this, the nine nulls and the two
    // former-zeros are all just absence with no explanation.
    const liquidity = service._calculateLiquidityRatios(realRow());

    expect(liquidity.unavailable).toBeDefined();
    expect(liquidity.unavailable.currentRatio).toEqual(
      expect.arrayContaining(['currentLiabilities'])
    );
  });

  it('names a missing NUMERATOR, not only a missing denominator', () => {
    // Deliberately a numerator, because a denominator-only assertion is
    // satisfied by the divide-by-zero guard alone and so proves nothing about
    // the presence check. Measured: with the missing-operand check removed,
    // `undefined / 1250000` is NaN, the isFinite guard still returns null, and
    // this map degrades to `grossMargin: []` — the value stays right while the
    // REASON silently disappears. That is the only assertion that separates
    // "we know which field was absent" from "something went non-finite".
    const p = service._calculateProfitabilityRatios(realRow());

    expect(p.grossMargin).toBeNull();
    expect(p.unavailable.grossMargin).toEqual(['grossProfit']);
    expect(p.unavailable.operatingMargin).toEqual(['operatingIncome']);
  });

  it('names every missing operand, not just the first', () => {
    // quickRatio needs three operands and a real row carries none of them.
    // A fix that stopped at the first missing field would under-report what
    // the caller has to supply to make the ratio computable.
    const liquidity = service._calculateLiquidityRatios(realRow());

    expect(liquidity.unavailable.quickRatio).toEqual(
      expect.arrayContaining(['currentAssets', 'inventory', 'currentLiabilities'])
    );
    expect(liquidity.unavailable.quickRatio).toHaveLength(3);
  });

  it('abstains on a present-but-zero denominator instead of dividing by it', () => {
    // The original `denominator > 0` guard did double duty: presence check AND
    // divide-by-zero protection. The presence check moved, so the zero guard
    // has to be kept explicitly or a company with genuinely 0 current
    // liabilities — a real balance sheet, not missing data — would divide by
    // zero. Infinity is not a liquidity ratio.
    //
    // Without the explicit guard this returns Infinity, which `Number.isFinite`
    // would also catch; this test additionally pins that the REASON names the
    // denominator, which the finite check alone cannot do.
    const liquidity = service._calculateLiquidityRatios({
      currentAssets: 500000,
      currentLiabilities: 0,
      inventory: 0,
      cash: 100000
    });

    expect(liquidity.currentRatio).toBeNull();
    expect(Number.isFinite(liquidity.currentRatio)).toBe(false);
    expect(liquidity.unavailable.currentRatio).toEqual(['currentLiabilities']);
  });

  it('abstains on zero revenue rather than reporting a 0/0 margin', () => {
    // A pre-revenue company. `0 / 0` is NaN, which is neither a margin nor a
    // null — it would serialise to `null` in JSON while being `NaN` in any
    // arithmetic a caller does first.
    const p = service._calculateProfitabilityRatios({
      totalRevenue: 0,
      netIncome: 0,
      grossProfit: 0
    });

    expect(p.netMargin).toBeNull();
    expect(Number.isNaN(p.netMargin)).toBe(false);
    expect(p.unavailable.netMargin).toEqual(['totalRevenue']);
  });

  it('does not claim a ratio is unavailable when it computed', () => {
    const p = service._calculateProfitabilityRatios(realRow());

    // netMargin computed, so it must not appear in the unavailable map.
    expect(p.netMargin).not.toBeNull();
    expect(Object.keys(p.unavailable || {})).not.toContain('netMargin');
    // and the two that did not compute must appear.
    expect(Object.keys(p.unavailable || {})).toContain('grossMargin');
  });
});

describe('#1945: a benchmark verdict is not built on fabricated zeros', () => {
  it('does not flag gross or operating margin as an improvement area', () => {
    // Pre-fix BOTH were listed with priority "high" and a gap of 60 and 20 —
    // urgent advice about metrics that were never measured.
    const metrics = service._calculateCompanyMetrics(realRow());
    const areas = service._identifyImprovementAreas(metrics, INDUSTRY_BENCHMARKS);

    const flagged = areas.map((a) => a.metric);
    expect(flagged).not.toContain('grossMargin');
    expect(flagged).not.toContain('operatingMargin');
  });

  it('does not report the company as below a benchmark it never measured', () => {
    const metrics = service._calculateCompanyMetrics(realRow());
    const comparison = service._compareWithBenchmarks(metrics, INDUSTRY_BENCHMARKS);

    // Absent from the comparison entirely, rather than present and "below".
    expect(comparison.grossMargin).toBeUndefined();
    expect(comparison.operatingMargin).toBeUndefined();
    // netMargin is real and genuinely above benchmark — it must survive.
    expect(comparison.netMargin).toMatchObject({ performance: 'above' });
  });

  it('scores on measured ratios only', () => {
    // The headline number: 33 pre-fix, because two fabricated zeros were
    // averaged in against benchmarks of 60 and 20. The company's only
    // measurable ratio beats its benchmark (28 vs 15).
    const metrics = service._calculateCompanyMetrics(realRow());
    const score = service._calculatePerformanceScore(metrics, INDUSTRY_BENCHMARKS);

    expect(score).toBeGreaterThan(33);
    expect(score).toBe(100);
  });

  it('still returns null when nothing at all is measurable', () => {
    // No revenue means netMargin is null too, so there is genuinely nothing to
    // score. That must stay null rather than becoming a 0 score, which would
    // read as "measured, and terrible".
    const metrics = service._calculateCompanyMetrics({
      companyId: 'COMP-1945-EMPTY',
      reportType: 'quarterly',
      totalRevenue: 0,
      totalExpenses: 0,
      netIncome: 0
    });

    expect(service._calculatePerformanceScore(metrics, INDUSTRY_BENCHMARKS)).toBeNull();
  });
});
