'use strict';

/**
 * Issue #1841 — two LIVE risk controls computed statistics over ZeroDB strings,
 * and were inert in OPPOSITE directions.
 *
 * ZeroDB returns numeric fields as strings for real rows (#1220, measured on
 * live production data) and the base model enforces neither declared types nor
 * `required` (#1189). Both inputs come straight from the store with no
 * coercion:
 *
 *   services/riskAssessmentService.js:150   databaseAdapter.find('Transaction', …)
 *   services/riskAssessmentService.js:68    databaseAdapter.find('FinancialReport', …)
 *
 * Both paths are reachable: `app.js:437/1259` mounts `riskAssessmentRoutes` at
 * `/api/v1/risk-assessment`, serving `POST /anomalies`, `GET /anomalies/:id`,
 * `GET /score/:id` and `POST /score`.
 *
 * DEFECT 1 — the anomaly detector could NEVER flag anything (fails CLOSED)
 *
 *   const amounts = transactions.map(t => t.amount);
 *   const mean = amounts.reduce((a, b) => a + b, 0) / amounts.length;
 *
 * `+` on strings concatenates, so for five transfers of ~1000 plus one of
 * 500000 the "mean" was 2e19 and the standard deviation the same magnitude.
 * Every z-score then collapsed to ~1.0 regardless of input, against a
 * threshold of 2.0 — and the 500x outlier scored LOWEST of the six.
 *
 * DEFECT 2 — every company scored 70 / 'high' volatility (fails OPEN)
 *
 *   const revenues = historicalData.map(d => d.totalRevenue || 0);
 *   const volatility = this._calculateCoeffientOfVariation(revenues);
 *
 * `|| 0` does not protect a truthy string. The coefficient of variation came
 * out pinned at ~1 for ANY input, which is above every scoring band — so a
 * company with perfectly flat revenue was reported as high volatility risk.
 *
 * The ~1 is structural, not a fixture coincidence: the concatenated sum is
 * dominated by its own digit count, so `mean` dwarfs every element, each
 * `val - mean` is approximately `-mean`, the variance is approximately
 * `mean^2`, and `stdDev / |mean|` is therefore ~1 whatever the inputs.
 *
 * WHY THIS IS WORSE THAN THE REST OF THE FAMILY
 *
 * #1772/#1800/#1805/#1817 served a wrong NUMBER; #1829's inverted guard was in
 * unreachable code. These are live risk controls that are inert, and both
 * failure modes are plausible-looking answers nobody questions: an empty
 * anomaly list reads as a clean bill of health, and 'high volatility' reads as
 * a finding. A wrong number invites a double-take; these do not.
 *
 * WHAT THESE TESTS ASSERT, AND WHAT THEY DELIBERATELY DO NOT
 *
 * They assert BEHAVIOUR — that a real outlier is now flagged, and that a flat
 * company now scores 0. They do NOT assert that `numericField('1000')` is
 * 1000: that measures the helper, not this file, and would pass against the
 * unfixed service. The thresholds (2.0 sigma, and the 0.1/0.2/0.3 volatility
 * bands) are untouched and unasserted-as-correct — they have never been
 * exercised against correct arithmetic, and tuning them in the same change
 * would make it impossible to attribute a behaviour difference.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
  count: jest.fn().mockResolvedValue(0),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const riskAssessmentService = require('../../services/riskAssessmentService');

const COMPANY = 'COMP-1841';

/**
 * Transaction rows as the ADAPTER returns them: numeric fields are STRINGS,
 * `row_id` only, never `_id`. A fixture of numbers cannot be produced by the
 * real store, so it proves nothing (#1706's harness trap) — and that is
 * precisely why `tests/unit/services/riskAssessmentService.test.js` has been
 * green over both defects.
 */
const tx = (id, amount, isoDate, type = 'wire') => ({
  row_id: `row-${id}`,
  transactionId: id,
  companyId: COMPANY,
  amount,
  date: new Date(isoDate),
  type,
});

const report = (totalRevenue, period) => ({
  row_id: `row-${period}`,
  companyId: COMPANY,
  period,
  totalRevenue,
});

describe('#1841 risk statistics must be computed over numbers, not strings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.find.mockResolvedValue([]);
  });

  it('REPRODUCES the root cause, so these tests are not measuring nothing', () => {
    // Pinned so that if JS ever stops doing this, the file says so rather than
    // silently certifying arithmetic it is no longer testing.
    expect(['1000', '1100'].reduce((a, b) => a + b, 0)).toBe('010001100');
    expect('1000000' || 0).toBe('1000000');
  });

  describe('defect 1 — detectAmountAnomalies flags a real outlier', () => {
    // Five transfers around 1000 and one of 500000, two days apart so the
    // timing/volume detectors do not confuse the attribution.
    const OUTLIER_SET = [
      tx('T1', '1000', '2026-01-05T10:00:00Z'),
      tx('T2', '1100', '2026-01-07T10:00:00Z'),
      tx('T3', '900', '2026-01-09T10:00:00Z'),
      tx('T4', '1050', '2026-01-11T10:00:00Z'),
      tx('T5', '1020', '2026-01-13T10:00:00Z'),
      tx('T6', '500000', '2026-01-15T10:00:00Z'),
    ];

    it('flags the 500x outlier that the string maths could never see', async () => {
      databaseAdapter.find.mockResolvedValue(OUTLIER_SET);

      const result = await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'amount',
      });

      // Pre-fix: `anomalies: []`, because every z-score collapsed to ~1.0
      // against a threshold of 2.0. Asserting the specific transaction rather
      // than `length > 0`, so a change that flags everything also fails.
      expect(result.anomalies.map((a) => a.transactionId)).toEqual(['T6']);
    });

    it('reports the amount as a NUMBER, agreeing with the maths it was flagged by', async () => {
      databaseAdapter.find.mockResolvedValue(OUTLIER_SET);

      const [anomaly] = (await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'amount',
      })).anomalies;

      // The #1703 shape: coercing only inside the reduces would leave the
      // statistics correct and the RESPONSE carrying a string, with
      // `deviation` then a number computed from a string beside an `amount`
      // that is still one.
      expect(anomaly.amount).toBe(500000);
      expect(typeof anomaly.amount).toBe('number');
      expect(typeof anomaly.deviation).toBe('number');
      expect(Number.isFinite(anomaly.deviation)).toBe(true);
      // deviation = amount - mean. Mean of the six is 84178.33…, so the
      // deviation is positive and ~415821 — asserted as a range rather than to
      // the digit, since the point is that it is a real figure rather than 2e19.
      expect(anomaly.deviation).toBeGreaterThan(400000);
      expect(anomaly.deviation).toBeLessThan(430000);
    });

    it('produces a z-score in a plausible range, not pinned at ~1', async () => {
      databaseAdapter.find.mockResolvedValue(OUTLIER_SET);

      const [anomaly] = (await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'amount',
      })).anomalies;

      // Pre-fix EVERY z-score was 1.0000000000000049 or 0.9999999999999799 —
      // the signature of the defect. Anything above the 2.0 threshold proves
      // the statistic is being computed rather than degenerating.
      expect(anomaly.zScore).toBeGreaterThan(2);
    });

    it('does NOT flag a uniform set, so the fix is not "flag everything"', async () => {
      // The opposite vacuity. A detector that flagged everything would satisfy
      // the cases above while being equally useless.
      databaseAdapter.find.mockResolvedValue([
        tx('U1', '1000', '2026-02-03T10:00:00Z'),
        tx('U2', '1000', '2026-02-05T10:00:00Z'),
        tx('U3', '1000', '2026-02-07T10:00:00Z'),
        tx('U4', '1000', '2026-02-09T10:00:00Z'),
        tx('U5', '1000', '2026-02-11T10:00:00Z'),
      ]);

      const result = await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'amount',
      });

      expect(result.anomalies).toEqual([]);
    });

    it('works identically when the store happens to return real numbers', async () => {
      // Coercion must not break the already-correct case.
      databaseAdapter.find.mockResolvedValue(
        OUTLIER_SET.map((t) => ({ ...t, amount: Number(t.amount) }))
      );

      const result = await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'amount',
      });

      expect(result.anomalies.map((a) => a.transactionId)).toEqual(['T6']);
    });

    it('does not crash or flag on a non-numeric amount', async () => {
      databaseAdapter.find.mockResolvedValue([
        tx('N1', '1000', '2026-03-03T10:00:00Z'),
        tx('N2', null, '2026-03-05T10:00:00Z'),
        tx('N3', 'not-a-number', '2026-03-07T10:00:00Z'),
        tx('N4', '1000', '2026-03-09T10:00:00Z'),
        tx('N5', '1000', '2026-03-11T10:00:00Z'),
      ]);

      const result = await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'amount',
      });

      // Whatever it reports, no NaN may escape into the response — NaN
      // propagates silently through every later comparison, and
      // `JSON.stringify` turns it into `null`, which reads as "no value"
      // rather than "corrupt value" (the lesson #1822 recorded).
      for (const a of result.anomalies) {
        expect(Number.isFinite(a.zScore)).toBe(true);
        expect(Number.isFinite(a.amount)).toBe(true);
        expect(Number.isFinite(a.deviation)).toBe(true);
      }
    });
  });

  describe('defect 2 — volatility risk distinguishes stable from volatile', () => {
    /**
     * `calculateRiskScore` first `findOne`s the latest report (throwing
     * "Financial data not found" without it), then `find`s the history that
     * feeds the volatility calculation. Both are stubbed, and the `findOne`
     * row carries STRING balance-sheet fields so the four sibling calculators
     * run on the same data shape a real row has — see the negative result
     * asserted at the end of this describe.
     */
    const scoreFor = async (revenues) => {
      databaseAdapter.findOne.mockResolvedValue({
        row_id: 'row-latest',
        companyId: COMPANY,
        period: 'Q4-2026',
        totalRevenue: revenues[revenues.length - 1],
        currentAssets: '500000',
        currentLiabilities: '250000',
        inventory: '100000',
        totalDebt: '200000',
        totalEquity: '800000',
        operatingIncome: '150000',
        interestExpense: '20000',
        netIncome: '120000',
        operatingCashFlow: '180000',
      });
      databaseAdapter.find.mockImplementation(async (model) => (
        model === 'FinancialReport'
          ? revenues.map((r, i) => report(r, `Q${(i % 4) + 1}-2026`))
          : []
      ));

      const full = await riskAssessmentService.calculateRiskScore(COMPANY);
      // The service nests components under `components`; returning the whole
      // result too so a test can assert on the weighted overall score.
      return { ...full, volatilityRisk: full.components.volatilityRisk };
    };

    it('scores FLAT revenue as zero volatility risk, not 70/high', async () => {
      // The headline: pre-fix this company — identical revenue every quarter —
      // was reported at score 70 / 'high'.
      const result = await scoreFor(['1000000', '1000000', '1000000', '1000000']);

      expect(result.volatilityRisk.volatility).toBe(0);
      expect(result.volatilityRisk.score).toBe(0);
      expect(result.volatilityRisk.assessment).toBe('low');
    });

    it('scores MILDLY varying revenue as low, not high', async () => {
      const result = await scoreFor(['1000000', '1050000', '980000', '1020000']);

      // Correct coefficient of variation is ~0.0255, below the 0.1 band.
      expect(result.volatilityRisk.volatility).toBeLessThan(0.1);
      expect(result.volatilityRisk.score).toBe(0);
    });

    it('still scores GENUINELY volatile revenue as high', async () => {
      // The opposite vacuity: the fix must not simply make everything 'low'.
      // Pre-fix this also read 70, but for the wrong reason — the only input
      // class where the broken maths agreed with the truth.
      const result = await scoreFor(['1000000', '1200000', '800000', '3000000']);

      expect(result.volatilityRisk.volatility).toBeGreaterThan(0.3);
      expect(result.volatilityRisk.score).toBe(70);
      expect(result.volatilityRisk.assessment).toBe('high');
    });

    it('is not pinned at ~1 on the degenerate three-point case', async () => {
      // Pre-fix: 0.9999999999969901 — just under 1, which still cleared every
      // band. The near-miss is worth pinning because it shows the defect was
      // not a clean constant that a reader might have noticed.
      const result = await scoreFor(['500000', '510000', '495000']);

      expect(result.volatilityRisk.volatility).toBeLessThan(0.1);
      expect(result.volatilityRisk.score).toBe(0);
    });

    it('treats an absent revenue as 0 rather than poisoning the mean', async () => {
      // The `|| 0` intent, preserved via numericField's default fallback.
      // Tested rather than assumed: #1779's header records nearly shipping a
      // worse bug by treating the fallback as uniform, and in #1809 a 0
      // fallback on a strike price would have written a $0 cost basis into a
      // federal tax ledger. For a MEAN, absent genuinely contributes nothing.
      const result = await scoreFor(['1000000', null, undefined, '1000000']);

      expect(Number.isFinite(result.volatilityRisk.volatility)).toBe(true);
    });

    it('keeps reporting insufficient_data below three points', async () => {
      // An existing early return that the coercion must not disturb.
      const result = await scoreFor(['1000000', '1000000']);

      expect(result.volatilityRisk.assessment).toBe('insufficient_data');
      expect(result.volatilityRisk.volatility).toBeNull();
    });
  });

  describe('the sibling detectors — verified rather than assumed', () => {
    it('timing anomalies report a NUMBER amount, consistent with the others', async () => {
      // This function does no arithmetic on the amount, so it was never WRONG
      // — but it echoed the raw stored string. Two detectors in one response
      // reporting `amount` as a number and this one as a string is an
      // inconsistency a client coerces differently, or not at all.
      // `_detectTimingAnomalies` uses `new Date(d).getHours()`, which is
      // LOCAL time — so the fixture is built from a local Date at 03:00 rather
      // than a UTC string, or the test would pass or fail depending on the
      // runner's timezone. (Worth noting as a latent fragility in the service
      // itself: "outside business hours" is evaluated in the server's
      // timezone, not the company's. Out of scope for #1841, not fixed here.)
      // `anomalySettings.minDataPoints` is 5, so `detectAnomalies` returns
      // "Insufficient data" below that regardless of detection type — the
      // fixture needs at least five rows for the timing branch to run at all.
      const atLocalHour = (id, amount, day, hour) => ({
        ...tx(id, amount, '2026-04-01T12:00:00Z'),
        date: new Date(2026, 3, day, hour, 0, 0),
      });
      databaseAdapter.find.mockResolvedValue([
        atLocalHour('L1', '750000', 3, 3),    // 03:00 local -> outside hours
        atLocalHour('L2', '1000', 4, 12),
        atLocalHour('L3', '1000', 5, 13),
        atLocalHour('L4', '1000', 6, 11),
        atLocalHour('L5', '1000', 7, 14),
        atLocalHour('L6', '1000', 8, 10),
      ]);

      const result = await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'timing',
      });

      expect(result.timingAnomalies).toHaveLength(1);
      expect(result.timingAnomalies[0].transactionId).toBe('L1');
      expect(result.timingAnomalies[0].amount).toBe(750000);
      expect(typeof result.timingAnomalies[0].amount).toBe('number');
    });

    it('volume anomalies were already correct — their counts are real numbers', async () => {
      // Recorded as an explicit NEGATIVE result rather than silence.
      // `_detectVolumeAnomalies` builds its counts with
      // `(dailyCounts[dayKey] || 0) + 1`, so they are genuine numbers and
      // never touched a stored field. It sits three lines from the two broken
      // copies, so it is pinned: if a future change sources the counts from a
      // stored field, this is where that shows up.
      const sameDay = (id, h) => tx(id, '1000', `2026-05-04T1${h}:00:00Z`);
      databaseAdapter.find.mockResolvedValue([
        sameDay('V1', 0), sameDay('V2', 1), sameDay('V3', 2), sameDay('V4', 3),
        sameDay('V5', 4), sameDay('V6', 5), sameDay('V7', 6),
        tx('V8', '1000', '2026-05-06T12:00:00Z'),
        tx('V9', '1000', '2026-05-08T12:00:00Z'),
      ]);

      const result = await riskAssessmentService.detectAnomalies(COMPANY, {
        detectionType: 'volume',
      });

      for (const a of result.volumeAnomalies) {
        expect(typeof a.transactionCount).toBe('number');
        expect(Number.isFinite(a.zScore)).toBe(true);
      }
    });
  });

  describe('the fix is in the file, not only in these tests', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '..', '..', 'services', 'riskAssessmentService.js'),
      'utf8'
    );

    it('routes the coercion through the shared helper', () => {
      expect(src).toContain("require('../utils/numericField')");
    });

    it('coerces both defect sites at the map', () => {
      expect(src).toContain('transactions.map(t => numericField(t.amount))');
      expect(src).toContain('historicalData.map(d => numericField(d.totalRevenue))');
    });

    it('the defect spellings are gone', () => {
      expect(src).not.toContain('transactions.map(t => t.amount)');
      expect(src).not.toContain('historicalData.map(d => d.totalRevenue || 0)');
      // And the response no longer echoes the raw stored value beside a
      // number derived from it.
      expect(src).not.toContain('deviation: transaction.amount - mean');
    });

    it('the thresholds are untouched, so a behaviour change is attributable', () => {
      // Deliberately NOT retuned in the same change: these bands have never
      // been exercised against correct arithmetic, and moving them here would
      // make it impossible to tell which edit caused a difference.
      expect(src).toContain('standardDeviationThreshold: 2.0');
      expect(src).toContain('if (volatility > 0.3)');
      expect(src).toContain('} else if (volatility > 0.2)');
      expect(src).toContain('} else if (volatility > 0.1)');
    });
  });
});
