/**
 * The 409A PDF double-scales every rate it prints.
 *
 * `services/valuation409APdfService.js` renders DLOM, WACC, volatility,
 * risk-free rate, PWERM probabilities and growth rates as
 *
 *     fmtPct(Number(x) * 100)        // fmtPct: n => `${Number(n).toFixed(1)}%`
 *
 * which is only correct if `x` is a FRACTION. The fields it reads are not.
 *
 * WHICH UNIT THE DATA IS IN — the part that decides this.
 *
 * There are two DLOM stores in this repo with OPPOSITE units, and conflating
 * them is how the bug survived:
 *
 *   1. `models/ValuationAssumptions.js:84` declares `dlom` with `max: 1`, and
 *      `models/RiskFactors.js:91` BASE_DLOM_RANGES uses 0.30/0.45 — FRACTIONS.
 *      For these the `* 100` would be right.
 *   2. `Valuation409A.aiDCFResult.dlom` / `aiOPMResult.dlom` — PERCENT.
 *
 * The PDF reads only (2). It never requires or reads ValuationAssumptions
 * (grep for it in the service: no match). And (2) is percent because the
 * prompts that produce it ask for percent and nothing rescales the answer:
 *
 *   - `valuation409AAgentService.js:224`  "Apply DLOM ...: 20-35% as appropriate"
 *   - `valuation409AAgentService.js:271`  "Apply DLOM of 20-30% as appropriate."
 *   - `valuation409AAgentService.js:221`  "WACC/Discount Rate: ... 25-40%"
 *   - `valuation409AAgentService.js:269`  "volatility 60-80% ... risk-free rate 4.5%"
 *   - `valuation409AAgentService.js:269`  "IPO (20% prob), M&A (45% prob)"
 *   - `valuation409AAgentService.js:462-463` persists `aiDCFResult: dcfResult`
 *     and `aiOPMResult: opmResult` VERBATIM — no unit normalisation anywhere
 *     between the model's answer and the PDF.
 *
 * CORROBORATED BY THE FILE CONTRADICTING ITSELF. Lines 409-410 print
 * `fin.revenueGrowthRate` and `fin.grossMargin` through `fmtPct` with NO
 * `* 100` — and those are the same `financialInputs` the prompts interpolate
 * as `${financialInputs.revenueGrowthRate}%` (line 211) and
 * `${financialInputs.grossMargin}%` (line 212). So one half of this file
 * already treats percent-scale data as percent. The two halves disagree.
 *
 * CONSEQUENCE. A textbook 409A — 30% WACC, 25% DLOM, 70% volatility — renders
 * "3000.0%", "2500.0%", "7000.0%" in a signed, auditor- and IRS-facing
 * valuation report. The DLOM appears three times (overview, OPM/DCF sections,
 * DLOM Analysis page), and the "Blended DLOM (average)" row averages two
 * already-inflated values, so every one of them is wrong together.
 *
 * SCOPE. Presentational only. The stored values are correct; nothing
 * recomputes an FMV from them (the FMV comes from
 * `aiReconciliation.finalFmvPerShare`, computed in the agent service), so no
 * money changes — only what the document states its own assumptions were.
 */
process.env.SKIP_DB_SETUP = 'true';

const { fmtRatePct } = require('../../../services/valuation409APdfService');

describe('fmtRatePct renders a percent-scale rate as that percent', () => {
  it('is exported so it can be tested at all', () => {
    expect(typeof fmtRatePct).toBe('function');
  });

  it('renders a 25% DLOM as 25.0%, not 2500.0%', () => {
    // The defect, stated as the smallest reproducing case.
    expect(fmtRatePct(25)).toBe('25.0%');
  });

  it('renders a 30% WACC as 30.0%', () => {
    expect(fmtRatePct(30)).toBe('30.0%');
  });

  it('renders a 70% volatility as 70.0%', () => {
    expect(fmtRatePct(70)).toBe('70.0%');
  });

  it('renders a 4.5% risk-free rate without losing the fraction', () => {
    // 4.5 is the literal value the OPM prompt names, so it is the value a
    // real row carries. Truncating it to 4% or 5% would misstate an input.
    expect(fmtRatePct(4.5)).toBe('4.5%');
  });

  it('renders a 20% PWERM probability as 20.0%', () => {
    expect(fmtRatePct(20)).toBe('20.0%');
  });

  it('renders 0 as 0.0% rather than an em dash', () => {
    // A genuine zero rate is meaningful and must not read as "not recorded".
    expect(fmtRatePct(0)).toBe('0.0%');
  });

  it('renders an absent rate as an em dash, not 0.0%', () => {
    // The distinction the zero case depends on.
    expect(fmtRatePct(null)).toBe('—');
    expect(fmtRatePct(undefined)).toBe('—');
  });

  it('handles a string-valued rate, since ZeroDB rows carry strings', () => {
    expect(fmtRatePct('25')).toBe('25.0%');
    expect(fmtRatePct('4.5')).toBe('4.5%');
  });

  it('renders an unparseable value as an em dash rather than NaN%', () => {
    // "NaN%" in an auditor-facing assumptions table is worse than a blank.
    expect(fmtRatePct('not a number')).toBe('—');
    expect(fmtRatePct(NaN)).toBe('—');
  });

  it('never multiplies by 100', () => {
    // The whole point: the guard that would have caught the original code.
    // If someone reintroduces `* 100` inside the helper, every one of these
    // becomes 100x too large.
    for (const v of [1, 4.5, 20, 25, 30, 70, 100]) {
      expect(parseFloat(fmtRatePct(v))).toBeCloseTo(Number(v), 5);
    }
  });
});

describe('every rate the PDF prints goes through the unit-explicit helper', () => {
  /**
   * These are source assertions, not output assertions, and that is a real
   * limitation: rendering a PDF to read one table cell would couple the test
   * to pdfkit's layout. To keep them honest they are checked against a
   * POSITIVE CONTROL below — a string known to contain the old defect — so a
   * regex that silently matches nothing cannot pass as a clean result.
   */
  const fs = require('fs');
  const path = require('path');

  const SRC = fs.readFileSync(
    path.join(__dirname, '../../../services/valuation409APdfService.js'),
    'utf8'
  );

  /** Comments stripped: this fix's own comments quote the defective calls. */
  const CODE_ONLY = SRC
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');

  /**
   * The shape of the defect: a rate passed to fmtPct pre-multiplied by 100.
   *
   * NOT `fmtPct\([^)]*\* 100`. That was the first attempt and the positive
   * control below rejected it: `[^)]*` cannot cross the `)` in
   * `fmtPct(Number(dcf.discountRate) * 100)`, so it matched only 7 of the 12
   * real sites and would have reported the other 5 as clean. `[\s\S]*?` with a
   * lazy quantifier crosses nested parens; anchoring on `* 100` keeps it from
   * running away across lines.
   */
  const DOUBLE_SCALE = /fmtPct\([\s\S]*?\*\s*100/;

  it('POSITIVE CONTROL: the guard fires on the code it is meant to catch', () => {
    // Without this, "no match" could mean "fixed" OR "my regex is wrong" —
    // the exact trap that produced three bad assertions in a prior cycle.
    const KNOWN_BAD = [
      "addKVRow(doc, 'DLOM (DCF)', fmtPct(val.aiDCFResult.dlom * 100));",
      "addKVRow(doc, 'Discount Rate (WACC)', fmtPct(Number(dcf.discountRate) * 100));",
      "if (opm.volatility != null) addKVRow(doc, 'Volatility', fmtPct(opm.volatility * 100));",
      "fmtPct(s.probability != null ? s.probability * 100 : null),",
      "addKVRow(doc, 'Blended DLOM (average)', fmtPct(((dcfDlom + opmDlom) / 2) * 100));",
    ];
    for (const bad of KNOWN_BAD) {
      expect(bad).toMatch(DOUBLE_SCALE);
    }
  });

  it('NEGATIVE CONTROL: the guard does not fire on the corrected form', () => {
    // Guards against a regex so broad it can never pass.
    const KNOWN_GOOD = [
      "addKVRow(doc, 'DLOM (DCF)', fmtRatePct(val.aiDCFResult.dlom));",
      "addKVRow(doc, 'Discount Rate (WACC)', fmtRatePct(dcf.discountRate));",
      "fmtPct(fin.revenueGrowthRate)",
    ];
    for (const good of KNOWN_GOOD) {
      expect(good).not.toMatch(DOUBLE_SCALE);
    }
  });

  it('strips comments without eating the module', () => {
    expect(CODE_ONLY).toMatch(/addTable\(/);
    expect(CODE_ONLY).toMatch(/function fmtRatePct/);
  });

  it('no rate is passed to fmtPct pre-multiplied by 100', () => {
    const offenders = CODE_ONLY
      .split('\n')
      .filter((l) => DOUBLE_SCALE.test(l));
    expect(offenders).toEqual([]);
  });

  it('routes each of the nine rate fields through fmtRatePct', () => {
    // Named individually so a partial fix cannot pass: the original defect was
    // present at twelve call sites and a sweep that misses one still ships a
    // wrong number in a signed document.
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*val\.aiDCFResult\.dlom/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*dcf\.discountRate/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*dcf\.dlom/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*opm\.dlom/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*opm\.volatility/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*opm\.riskFreeRate/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*s\.probability/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*dcfDlom/);
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*opmDlom/);
  });

  it('keeps the blended DLOM average in percent space', () => {
    // ((25 + 30) / 2) is 27.5 percent. The average of two percents is a
    // percent, so this must NOT be rescaled either.
    expect(CODE_ONLY).toMatch(/fmtRatePct\(\s*\(\s*Number\(dcfDlom\)\s*\+\s*Number\(opmDlom\)\s*\)\s*\/\s*2\s*\)/);
  });

  it('leaves the already-correct financial-snapshot rates alone', () => {
    // Lines 409-410 were never defective — they read the same percent-scale
    // financialInputs and did not rescale. A sweep that "fixed" them by
    // adding a * 100 would break two working rows.
    expect(CODE_ONLY).toMatch(/fmtPct\(fin\.revenueGrowthRate\)|fmtRatePct\(fin\.revenueGrowthRate\)/);
    expect(CODE_ONLY).not.toMatch(/fin\.revenueGrowthRate\s*\*\s*100/);
    expect(CODE_ONLY).not.toMatch(/fin\.grossMargin\s*\*\s*100/);
  });
});
