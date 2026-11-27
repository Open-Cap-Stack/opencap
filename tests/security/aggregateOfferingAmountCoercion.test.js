/**
 * Issue #2061: calculateAggregateOfferingAmount concatenated instead of summing.
 *
 * `services/complianceTrackingService.js:493` read
 * `issuance.totalConsideration || 0` straight off a ZeroDB-sourced row and
 * `+=` it. ZeroDB returns `row_data` numerics as STRINGS (measured in #1220),
 * and `+=` on a string concatenates. Reproduced before fixing:
 *
 *     [{ totalConsideration: '500000' }, { totalConsideration: '250000' }]
 *       -> { total: "0500000250000", issued: "0500000250000" }
 *
 * The leading `0` is the initialiser being concatenated too, which is the
 * signature of this whole family.
 *
 * WHAT IT COMPUTES, which is why a latent bug here is still worth fixing. This
 * is the rolling Rule 701 / Regulation D aggregate offering amount, compared
 * against the $5M no-disclosure threshold by `validateRule701Compliance`
 * directly above it in the same file. A caller that wired this up would get a
 * 13-character string where it expected a dollar figure, and any `>` comparison
 * against a threshold would then be a string/number comparison — so the answer
 * to "is disclosure legally required?" would be arbitrary.
 *
 * SEVERITY: LATENT. Verified zero callers — `git grep` across
 * controllers/services/routes/jobs/models finds only the declaration itself.
 * Nobody can trigger it through the API today. Fixed anyway on this repo's
 * established precedent for this exact family (`calculateMultiSAFEDilution`,
 * `calculateMFNTerms`, `getCompanyConversionSummary` — all fixed with no
 * caller), on the stated reasoning that a dead function which is silently
 * wrong is worse than no function: the next person to wire it up reasonably
 * assumes it works.
 *
 * Note on `numericField`: called in its ONE-ARGUMENT form, so #1973's
 * `nonZeroFallback` hazard does not apply here. A missing or unparseable
 * consideration correctly contributes 0 to an aggregate.
 */

const ComplianceTrackingService = require('../../services/complianceTrackingService');

const agg = (issuances, options) =>
  ComplianceTrackingService.calculateAggregateOfferingAmount(issuances, options);

/** The shape ZeroDB actually returns: numerics as strings. */
const row = (totalConsideration, status = 'issued', issuanceDate = '2026-11-01') => ({
  status,
  totalConsideration,
  issuanceDate,
});

describe('#2061 aggregate offering amount is arithmetic, not concatenation', () => {
  it('sums string considerations — the reproduced case', () => {
    const result = agg([row('500000'), row('250000')]);

    expect(result.total).toBe(750000);
    expect(result.issued).toBe(750000);
  });

  it('returns NUMBERS, not numeric-looking strings', () => {
    // The type matters as much as the value: a threshold comparison against a
    // string is what turns this into a wrong compliance answer rather than a
    // wrong display figure.
    const result = agg([row('500000'), row('250000')], { rolling12Month: true });

    expect(typeof result.total).toBe('number');
    expect(typeof result.issued).toBe('number');
    expect(typeof result.pending).toBe('number');
    expect(typeof result.rolling12Month).toBe('number');
  });

  it('does not concatenate the initialiser — no leading zero', () => {
    // `"0" + "500000"` is the signature of this family. Asserted directly so a
    // partial fix that coerces the operand but not the accumulator still fails.
    const result = agg([row('500000')]);

    expect(String(result.total)).not.toMatch(/^0\d/);
    expect(result.total).toBe(500000);
  });

  it('keeps issued and pending separated while summing each', () => {
    const result = agg([
      row('500000', 'issued'),
      row('250000', 'pending'),
      row('125000', 'issued'),
    ]);

    expect(result.total).toBe(875000);
    expect(result.issued).toBe(625000);
    expect(result.pending).toBe(250000);
  });

  it('still excludes cancelled issuances', () => {
    // Pre-existing behaviour that the coercion must not disturb.
    const result = agg([row('500000', 'issued'), row('999999', 'cancelled')]);

    expect(result.total).toBe(500000);
  });

  it('sums the rolling 12-month window from strings too', () => {
    const recent = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();

    const result = agg(
      [row('500000', 'issued', recent), row('250000', 'issued', old)],
      { rolling12Month: true }
    );

    expect(result.total).toBe(750000);
    expect(result.rolling12Month).toBe(500000);
  });

  it('omits rolling12Month when not requested, as before', () => {
    expect(agg([row('500000')]).rolling12Month).toBeUndefined();
  });

  it('treats a missing consideration as zero, not as NaN', () => {
    // `numericField` is called single-argument, so an absent or unparseable
    // value contributes 0 — correct for an aggregate, and the reason #1973's
    // nonZeroFallback hazard is not in play here.
    const result = agg([
      row('500000'),
      { status: 'issued', issuanceDate: '2026-11-01' },
      row(null),
      row(''),
    ]);

    expect(result.total).toBe(500000);
    expect(Number.isNaN(result.total)).toBe(false);
  });

  it('does not let a garbage consideration poison the whole aggregate', () => {
    // Without coercion `'abc'` would make the result the string "0500000abc";
    // with it, the bad row contributes 0 and the good rows still total.
    const result = agg([row('500000'), row('abc')]);

    expect(result.total).toBe(500000);
  });

  it('handles real numbers unchanged, so the fix is not string-only', () => {
    const result = agg([row(500000), row(250000)]);

    expect(result.total).toBe(750000);
  });

  it('still returns zeros for a non-array input', () => {
    for (const bad of [null, undefined, {}, 'nope']) {
      expect(agg(bad)).toEqual({ total: 0, issued: 0, pending: 0, rolling12Month: 0 });
    }
  });

  it('returns zeros for an empty list', () => {
    expect(agg([])).toMatchObject({ total: 0, issued: 0, pending: 0 });
  });
});

describe('#2061 the coercion goes through the shared helper', () => {
  const fs = require('fs');
  const path = require('path');

  /**
   * Comments stripped so these assertions read CODE, not prose.
   *
   * Written after the `|| 0` ratchet below failed on the fix's own explanatory
   * comment, which quotes the old expression. A source-scanning guard that
   * counts its own description as a hit is the "detector matching the wrong
   * thing" shape — it failed loud here only because the fix was already in
   * place. Same mistake I made on #1994; recording it again because the next
   * person writing a grep-the-source guard in this repo will hit it too.
   */
  const src = fs
    .readFileSync(path.resolve(__dirname, '../../services/complianceTrackingService.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it('requires utils/numericField rather than hand-rolling Number()', () => {
    // #1938's lesson applied here: a second local copy of the coercion drifts
    // from the shared one. The repo has one helper and this file must use it.
    expect(src).toMatch(/require\(['"]\.\.\/utils\/numericField['"]\)/);
  });

  it('no longer reads totalConsideration with a bare `|| 0`', () => {
    // The literal defect. `|| 0` looks like a numeric default and is in fact
    // the thing that lets a string through untouched.
    expect(src).not.toMatch(/totalConsideration\s*\|\|\s*0/);
  });
});

describe('#2061 the SECOND site in this file — generateComplianceReport', () => {
  /**
   * NOT IN THE FILING. Found by the `|| 0` ratchet above, which failed after
   * the first fix was already in place and sent me looking for why — there was
   * a second `issuance.totalConsideration || 0` one function below, at
   * `generateComplianceReport`'s summary accumulator.
   *
   * That is the detector paying for itself on its first run, and it is the
   * reason the ratchet reads the whole file rather than just the line that was
   * reported. Reproduced before fixing, same shape as the first:
   *
   *     two string issuances of '500000' and '250000'
   *       -> summary.totalConsideration === "0500000250000"
   *
   * Also latent: `ComplianceTrackingService` is required in exactly one place
   * (`controllers/securityIssuanceController.js:14`) and only
   * `calculateFilingDeadline` and `getStateFilingRequirements` are called from
   * it. Verified by grep, and note the near-miss — several other modules export
   * their OWN `generateComplianceReport` (analyticsController,
   * graphAnalyticsController, complianceGraphService, financialDataService), so
   * a careless grep for the method name reads as "four live callers" when none
   * of them is this one.
   *
   * Fixed in the same change as the first site. Leaving a known twin behind is
   * how this family keeps costing a second discovery — #1917 and #1938 are both
   * that bill.
   */
  const report = (issuances) =>
    ComplianceTrackingService.generateComplianceReport({ companyId: 'co_1', issuances });

  const issuance = (totalConsideration, i = 1) => ({
    issuanceId: `i${i}`,
    totalConsideration,
    exemptionType: 'rule_701',
    complianceStatus: 'compliant',
  });

  it('sums the summary consideration from strings', () => {
    const result = report([issuance('500000', 1), issuance('250000', 2)]);

    expect(result.summary.totalConsideration).toBe(750000);
  });

  it('returns a NUMBER, not a numeric-looking string', () => {
    const result = report([issuance('500000', 1)]);

    expect(typeof result.summary.totalConsideration).toBe('number');
  });

  it('does not concatenate the initialiser', () => {
    const result = report([issuance('500000', 1)]);

    expect(String(result.summary.totalConsideration)).not.toMatch(/^0\d/);
  });

  it('treats a missing or garbage consideration as zero', () => {
    const result = report([
      issuance('500000', 1),
      { issuanceId: 'i2', exemptionType: 'rule_701', complianceStatus: 'compliant' },
      issuance('abc', 3),
      issuance(null, 4),
    ]);

    expect(result.summary.totalConsideration).toBe(500000);
    expect(Number.isNaN(result.summary.totalConsideration)).toBe(false);
  });

  it('leaves the rest of the summary intact', () => {
    // The coercion must not disturb the counters beside it.
    const result = report([issuance('500000', 1), issuance('250000', 2)]);

    expect(result.summary.totalIssuances).toBe(2);
    expect(result.summary.byExemptionType.rule_701).toBe(2);
    expect(result.summary.byComplianceStatus.compliant).toBe(2);
  });

  it('still handles an empty issuance list', () => {
    const result = report([]);

    expect(result.summary.totalConsideration).toBe(0);
    expect(result.summary.totalIssuances).toBe(0);
  });
});
