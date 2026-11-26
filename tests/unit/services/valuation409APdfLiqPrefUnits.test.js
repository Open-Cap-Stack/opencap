/**
 * Issue #1518 (partial) — the 409A PDF renders a liquidation-preference
 * MULTIPLE with a dollar sign.
 *
 * `services/valuation409APdfService.js` built its cap-table row as:
 *
 *     sc.liquidationPreference != null ? fmt$(sc.liquidationPreference) : '—'
 *
 * and `fmt$` is `n => `$${Number(n).toLocaleString()}``. So a standard 1x
 * preference printed as **"$1"** under a column headed "Liq. Preference", in a
 * document that goes to an auditor.
 *
 * THE FIELD IS A MULTIPLE. Not a judgement call — `models/ShareClass.js:271`
 * is the authoritative computation and only type-checks one way:
 *
 *     const preferenceAmount = pricePerShare * liquidationPreference * totalShares;
 *
 * Multiplying by invested capital means the field is a multiplier.
 * Corroborated by `default: 1` in FundraisingModel, by
 * `PreferredTerms.liquidationPreferenceMultiple`, and by the OCF export naming
 * it `liquidation_preference_multiple`.
 *
 * SCOPE. #1518 reports three concerns. This fixes only the presentational one,
 * deliberately:
 *
 *   - `waterfallAnalysisController:186` is NOT a live miscalculation. It reads
 *     `analysis.shareClasses` — caller-supplied data on the WaterfallAnalysis
 *     row — and never reads ShareClass model rows, carrying
 *     `liquidationMultiple` separately on the next line.
 *   - `models/WaterfallAllocation.js:290` IS unambiguously wrong
 *     (`Math.min(liqPref, remaining)` compares a multiple to dollar proceeds),
 *     but it is dead code AND its input shape carries no `pricePerShare` or
 *     `originalInvestment` to multiply by — so fixing it means changing what
 *     callers must supply, an API decision left on the issue.
 *
 * This site needs no such decision: the value is already correct in the data,
 * only its rendering is wrong.
 */
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(
  path.join(__dirname, '../../../services/valuation409APdfService.js'),
  'utf8'
);

/** Comments stripped: the fix's own comment quotes the old `fmt$` call. */
const CODE_ONLY = SRC
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((l) => !l.trim().startsWith('//'))
  .join('\n');

describe('#1518 the 409A PDF must not print a multiple as a dollar amount', () => {
  it('strips comments without eating the module', () => {
    expect(CODE_ONLY).toMatch(/addTable\(/);
    expect(CODE_ONLY).not.toMatch(/Issue #1518/);
  });

  it('does not pass liquidationPreference through the currency formatter', () => {
    // The defect, asserted on the exact expression rather than on output,
    // because rendering a real PDF to inspect one table cell would couple this
    // test to pdfkit's layout.
    expect(CODE_ONLY).not.toMatch(/fmt\$\(\s*sc\.liquidationPreference/);
  });

  it('formats it as a multiple instead', () => {
    expect(CODE_ONLY).toMatch(/fmtMultiple\(\s*sc\.liquidationPreference/);
  });

  it('keeps the column header consistent with a multiple', () => {
    // "Liq. Preference" over a value like "1.0x" reads correctly; over "$1" it
    // does not. If someone later relabels the column to a dollar heading, this
    // flags that the two halves have diverged again.
    expect(CODE_ONLY).toMatch(/'Liq\. Preference'/);
  });
});

describe('#1518 fmtMultiple renders every realistic preference correctly', () => {
  /**
   * Exercised through the module's own export rather than a copy of the
   * formatter — a test that reimplements the function under test proves
   * nothing about the shipped one. (The same mock-mirrors-the-code trap #1480
   * found in this repo's data-forge mock.)
   */
  const { fmtMultiple } = require('../../../services/valuation409APdfService');

  it('is exported so it can be tested at all', () => {
    expect(typeof fmtMultiple).toBe('function');
  });

  it('renders the standard 1x preference', () => {
    expect(fmtMultiple(1)).toBe('1x');
  });

  it('renders common whole multiples', () => {
    expect(fmtMultiple(2)).toBe('2x');
    expect(fmtMultiple(3)).toBe('3x');
  });

  it('renders fractional multiples without losing precision', () => {
    // 1.5x and 2.5x are real terms; truncating them would misstate a deal.
    expect(fmtMultiple(1.5)).toBe('1.5x');
    expect(fmtMultiple(2.25)).toBe('2.25x');
  });

  it('renders a zero preference as 0x rather than an em dash', () => {
    // 0 is meaningful — it is how common stock is represented in this column —
    // and must not be confused with "not recorded".
    expect(fmtMultiple(0)).toBe('0x');
  });

  it('renders an absent preference as an em dash, not 0x', () => {
    // The distinction the zero case depends on.
    expect(fmtMultiple(null)).toBe('—');
    expect(fmtMultiple(undefined)).toBe('—');
  });

  it('handles a string-valued preference, since ZeroDB rows carry strings', () => {
    // Every numeric field read back from this platform's share_classes table
    // arrives as a string (see the live rows: issuedShares: "500000").
    expect(fmtMultiple('1')).toBe('1x');
    expect(fmtMultiple('2.5')).toBe('2.5x');
  });

  it('never emits a dollar sign', () => {
    for (const v of [0, 1, 1.5, 2, '3', 10]) {
      expect(fmtMultiple(v)).not.toContain('$');
    }
  });

  it('renders an unparseable value as an em dash rather than NaNx', () => {
    // "NaNx" in an auditor-facing table is worse than an honest blank.
    expect(fmtMultiple('not a number')).toBe('—');
    expect(fmtMultiple(NaN)).toBe('—');
  });
});
