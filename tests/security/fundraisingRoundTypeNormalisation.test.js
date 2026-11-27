/**
 * Issue #2014 — fundraising projections key on the LEGACY RoundType spellings
 * only, so every modern-spelling company is told to raise a $1.5M Seed.
 *
 * `models/FundraisingRoundModel.js:21-38` declares both spellings as valid and
 * `RoundType` is client-supplied and validated against the combined list, so
 * both exist in the table:
 *
 *   modern : SEED  SERIES_A  SERIES_B  SERIES_C  SERIES_D_PLUS
 *   legacy : Seed  'Series A'  'Series B'  'Series C'  'Series D+'
 *
 * Four lookups in `services/fundraisingAnalyticsService.js` match only the
 * legacy set. The modern one is what every other model treats as current —
 * `models/ComparableCompany.js:24,72` and `models/RiskFactors.js:15-17,123-124`
 * enumerate ONLY the upper-case forms, and `FundraisingRoundModel.js:33` labels
 * the title-cased set "Legacy types for backwards compatibility". So this
 * service matches only the spelling its own schema calls legacy.
 *
 * WHY IT IS NOT A BLANK. `_predictNextRoundType` ends `|| 'Seed'`, which turns
 * a lookup miss into a confident, specific, WRONG answer. The two maps
 * downstream then price that misclassification, and the endpoint renders it as
 * a priority-tagged instruction. Measured, same data, only the spelling
 * differing:
 *
 *                            SERIES_B (modern)   'Series B' (legacy)
 *   nextRoundType            "Seed"              "Series C"
 *   nextRoundEstimate.mid    1500000             75000000
 *   projectedValuation       200000000           160000000
 *   stepUpMultiple           2.5                 2
 *
 * This is #1940's shape one map over, in the same file: a fabricated figure
 * that looks measured is worse than an admitted gap. #1940 fixed exactly that
 * for `runwayMonths` here.
 *
 * TWO THINGS BEYOND WHAT #2014 REPORTED, both found by enumerating the enum
 * against the maps rather than trusting the issue's list:
 *
 *   1. `'Series D+'` is a LEGACY spelling — supposedly the supported one — and
 *      it misses too, because the progression map keys on `'Series D'`, which
 *      appears in NO enum. Same for `'Pre-Seed'`: it is a map key but not a
 *      declared RoundType.
 *   2. `'SEED'` -> `'Seed'` looks correct and is not a lookup at all: it is the
 *      `|| 'Seed'` fallback firing. A seed-stage company therefore got the
 *      right answer for the wrong reason, which is what let this survive —
 *      the bug is invisible in exactly the case someone would spot-check.
 */

const service = require('../../services/fundraisingAnalyticsService');
const { ROUND_TYPES } = require('../../models/FundraisingRoundModel');

// Two rounds, the fixture from #2014's measurement: $3M for 18%, then $12M for
// 15%. $15M raised, latest round a Series B. Amounts as STRINGS, which is how
// ZeroDB returns numerics for real rows (#1220).
const roundsFor = (roundType) => [
  {
    row_id: 'r1',
    RoundType: roundType,
    amountRaised: '3000000',
    equityGiven: '18',
    preMoneyValuation: '14000000',
    postMoneyValuation: '17000000',
    date: '2024-01-15'
  },
  {
    row_id: 'r2',
    RoundType: roundType,
    amountRaised: '12000000',
    equityGiven: '15',
    preMoneyValuation: '68000000',
    postMoneyValuation: '80000000',
    date: '2025-06-01'
  }
];

describe('#2014 RoundType spelling must not change a projection', () => {
  describe('the equality invariant — the issue\'s primary ask', () => {
    /**
     * The sharpest statement of the bug: identical data under the two declared
     * spellings must produce identical projections. A key-doubling fix gets
     * this right; a normalisation bug does not, which is why it is asserted
     * rather than described.
     */
    it.each([
      ['Seed', 'SEED'],
      ['Series A', 'SERIES_A'],
      ['Series B', 'SERIES_B'],
      ['Series C', 'SERIES_C'],
      ['Series D+', 'SERIES_D_PLUS']
    ])('predicts the same next round from %s and %s', (legacy, modern) => {
      expect(service._predictNextRoundType(modern))
        .toBe(service._predictNextRoundType(legacy));
    });

    it.each([
      ['Seed', 'SEED'],
      ['Series A', 'SERIES_A'],
      ['Series B', 'SERIES_B'],
      ['Series C', 'SERIES_C']
    ])('estimates the same next round size from %s and %s', (legacy, modern) => {
      const fromLegacy = service._estimateNextRoundSize(
        roundsFor(legacy), service._predictNextRoundType(legacy));
      const fromModern = service._estimateNextRoundSize(
        roundsFor(modern), service._predictNextRoundType(modern));

      expect(fromModern).toEqual(fromLegacy);
    });

    it.each([
      ['Seed', 'SEED'],
      ['Series A', 'SERIES_A'],
      ['Series B', 'SERIES_B'],
      ['Series C', 'SERIES_C']
    ])('projects the same valuation from %s and %s', (legacy, modern) => {
      const fromLegacy = service._projectValuation(
        roundsFor(legacy), service._predictNextRoundType(legacy));
      const fromModern = service._projectValuation(
        roundsFor(modern), service._predictNextRoundType(modern));

      expect(fromModern).toEqual(fromLegacy);
    });

    it('buckets stage benchmarks the same under either spelling', async () => {
      const bucket = (roundType) =>
        service._computeStageMetrics(roundsFor(roundType));

      expect(bucket('SERIES_B')).toEqual(bucket('Series B'));
      expect(bucket('SEED')).toEqual(bucket('Seed'));
      expect(bucket('SERIES_A')).toEqual(bucket('Series A'));
    });
  });

  describe('the measured defect is gone', () => {
    it('a SERIES_B company is no longer told to raise a $1.5M Seed', () => {
      const next = service._predictNextRoundType('SERIES_B');

      expect(next).not.toBe('Seed');
      // The real answer, matching the legacy column of the issue's table.
      expect(next).toBe('SERIES_C');

      const estimate = service._estimateNextRoundSize(roundsFor('SERIES_B'), next);
      expect(estimate.mid).not.toBe(1500000);
      expect(estimate.mid).toBe(75000000);
    });

    it('stage benchmark figures are no longer permanently null for modern spellings', () => {
      const metrics = service._computeStageMetrics(roundsFor('SERIES_B'));

      // Pre-fix: {seedRoundSize: null, seriesARoundSize: null,
      //           seriesBRoundSize: null} for every modern-spelling company,
      // so the stage half of the benchmark comparison never fired.
      expect(metrics.seriesBRoundSize).toBe(7500000);
      expect(metrics.seedRoundSize).toBeNull();
      expect(metrics.seriesARoundSize).toBeNull();
    });

    it('projects the valuation step-up from the real stage', () => {
      const next = service._predictNextRoundType('SERIES_B');
      const projection = service._projectValuation(roundsFor('SERIES_B'), next);

      // Series C step-up is 2, not Seed's 2.5. Current valuation is derived
      // from the latest round: $12M for 15% implies an $80M post-money.
      expect(projection.current).toBe(80000000);
      expect(projection.stepUpMultiple).toBe(2);
      expect(projection.projected).toBe(160000000);
    });
  });

  describe('an unrecognised type reports unavailable, never a fabricated Seed', () => {
    /**
     * #2014's point 1, and the #1940 lesson from this same file. The
     * `|| 'Seed'` fallback is what made a lookup miss into a wrong claim, so
     * removing the miss is not enough — the fallback itself has to go, or the
     * next unmapped type reintroduces the bug silently.
     */
    it.each([
      ['an unknown string', 'SERIES_Z'],
      ['an instrument type, not a stage', 'SAFE'],
      ['a convertible note', 'CONVERTIBLE_NOTE'],
      ['a bridge', 'BRIDGE'],
      ['a secondary', 'SECONDARY'],
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
      ['whitespace', '   ']
    ])('returns null rather than Seed for %s', (_label, type) => {
      expect(service._predictNextRoundType(type)).toBeNull();
    });

    it('reports the estimate as unavailable when the next type is unknown', () => {
      const estimate = service._estimateNextRoundSize(roundsFor('SAFE'), null);

      expect(estimate.mid).toBeNull();
      expect(estimate.low).toBeNull();
      expect(estimate.high).toBeNull();
      expect(estimate.unavailableReason).toMatch(/round type|stage/i);
    });

    it('reports the valuation projection as unavailable when the next type is unknown', () => {
      const projection = service._projectValuation(roundsFor('SAFE'), null);

      expect(projection.projected).toBeNull();
      expect(projection.stepUpMultiple).toBeNull();
      // The figure that IS known stays reported: it is derived from the latest
      // round's own amount and equity, not from the stage map.
      expect(projection.current).toBe(80000000);
      expect(projection.unavailableReason).toMatch(/round type|stage/i);
    });

    it('does not emit a Seed-round recommendation for an unknown stage', () => {
      // The response rendered the fabrication as a priority-tagged
      // instruction: "Typical Seed round preparation takes 3-6 months."
      const estimate = service._estimateNextRoundSize(roundsFor('SAFE'), null);
      expect(JSON.stringify(estimate)).not.toMatch(/Seed/);
    });

    it('still reports the growth-derived estimate, which does not need the type', () => {
      // #2014 noted `basedOnGrowth` was 48000000 in BOTH columns because it is
      // derived from the actual amounts. That figure is genuinely measured, so
      // an unknown stage must not suppress it — the response should carry the
      // real number and a null for the one it cannot derive, rather than
      // reporting both or neither.
      const estimate = service._estimateNextRoundSize(roundsFor('SAFE'), null);
      expect(estimate.basedOnGrowth).toBe(48000000);
    });
  });

  describe('stage buckets must not silently widen', () => {
    /**
     * #2014's point 2, asserted rather than left as a comment because it is
     * the specific bug a sloppy normalisation introduces. `SERIES_D_PLUS` and
     * `'Series D+'` are declared RoundTypes with no stage bucket; collapsing
     * separators must not fold them into a Series D.
     */
    it('does not fold SERIES_D_PLUS into Series D for stage bucketing', () => {
      const metrics = service._computeStageMetrics(roundsFor('SERIES_D_PLUS'));

      expect(metrics.seedRoundSize).toBeNull();
      expect(metrics.seriesARoundSize).toBeNull();
      expect(metrics.seriesBRoundSize).toBeNull();
    });

    it('does not fold Series D+ into Series D either', () => {
      const metrics = service._computeStageMetrics(roundsFor('Series D+'));
      expect(metrics.seriesBRoundSize).toBeNull();
    });

    it('distinguishes SERIES_D_PLUS from a hypothetical SERIES_D', () => {
      expect(service._canonicalRoundType('SERIES_D_PLUS'))
        .not.toBe(service._canonicalRoundType('SERIES_D'));
      expect(service._canonicalRoundType('Series D+'))
        .toBe(service._canonicalRoundType('SERIES_D_PLUS'));
    });

    it('does not bucket an instrument type as a stage', () => {
      // SAFE, CONVERTIBLE_NOTE, BRIDGE, EXTENSION, SECONDARY and PRICED_EQUITY
      // are financing instruments, not stages. A round recorded as a SAFE has
      // no stage bucket, and inventing one would overstate a stage average.
      for (const t of ['SAFE', 'CONVERTIBLE_NOTE', 'BRIDGE', 'EXTENSION', 'SECONDARY', 'PRICED_EQUITY']) {
        const metrics = service._computeStageMetrics(roundsFor(t));
        expect(metrics.seedRoundSize).toBeNull();
        expect(metrics.seriesARoundSize).toBeNull();
        expect(metrics.seriesBRoundSize).toBeNull();
      }
    });
  });

  describe('the normaliser itself', () => {
    it('collapses separators and case to one value', () => {
      const canon = service._canonicalRoundType;
      expect(canon('Series A')).toBe(canon('SERIES_A'));
      expect(canon('series-a')).toBe(canon('SERIES_A'));
      expect(canon('  series a  ')).toBe(canon('SERIES_A'));
      expect(canon('Seed')).toBe(canon('SEED'));
    });

    it('returns null for a value that is not a round type at all', () => {
      for (const v of [undefined, null, '', '   ', 42, [], {}, true]) {
        expect(service._canonicalRoundType(v)).toBeNull();
      }
    });

    it('maps every declared ROUND_TYPE to a non-null canonical form', () => {
      // The guarantee that matters: no declared type falls off the end of the
      // normaliser. A new entry in ROUND_TYPES that this cannot canonicalise
      // fails here rather than silently becoming an unrecognised stage.
      for (const t of ROUND_TYPES) {
        expect(service._canonicalRoundType(t)).not.toBeNull();
      }
    });

    it('agrees on the canonical form of each legacy/modern pair', () => {
      const pairs = [
        ['Seed', 'SEED'],
        ['Series A', 'SERIES_A'],
        ['Series B', 'SERIES_B'],
        ['Series C', 'SERIES_C'],
        ['Series D+', 'SERIES_D_PLUS']
      ];
      for (const [legacy, modern] of pairs) {
        expect(service._canonicalRoundType(legacy))
          .toBe(service._canonicalRoundType(modern));
      }
    });
  });

  describe('the recommendation consumers, which had the same miss', () => {
    /**
     * Two consumers read `nextRoundType` directly, and fixing only the four
     * maps would have left both wrong — one silently, one visibly:
     *
     *   :990  `nextRoundType === 'Series A'`   the legacy spelling again
     *   :1016 `Typical ${nextRoundType} round` interpolated into founder-facing
     *                                          prose, so null would render
     */
    const recommend = (nextRoundType) => service._generateRecommendations({
      runwayMonths: null,
      burnRate: 0,
      currentCash: 0,
      rounds: roundsFor('SERIES_A'),
      nextRoundType
    });

    it('fires the Series A metrics advice for the canonical form', () => {
      const messages = recommend(service._predictNextRoundType('SEED')).map((r) => r.message);
      expect(messages.join(' ')).toMatch(/Preparing for Series A/);
    });

    it('fires it identically from either spelling of the current round', () => {
      const fromModern = recommend(service._predictNextRoundType('SEED'));
      const fromLegacy = recommend(service._predictNextRoundType('Seed'));
      expect(fromModern).toEqual(fromLegacy);
    });

    it('renders a display label, not the canonical form, in founder-facing prose', () => {
      const messages = recommend('SERIES_D_PLUS').map((r) => r.message).join(' ');
      // "Typical SERIES_D_PLUS round preparation" is worse copy than the
      // legacy spelling it replaced.
      expect(messages).toMatch(/Typical Series D\+ round preparation/);
      expect(messages).not.toMatch(/SERIES_D_PLUS/);
    });

    it('never interpolates null into the general recommendation', () => {
      const messages = recommend(null).map((r) => r.message).join(' ');
      expect(messages).not.toMatch(/null/);
      expect(messages).not.toMatch(/undefined/);
      // Stage-free advice rather than an invented stage.
      expect(messages).toMatch(/Typical round preparation takes 3-6 months/);
    });

    it('does not tell a modern-spelling company to prepare a Seed round', () => {
      const messages = recommend(service._predictNextRoundType('SERIES_B'))
        .map((r) => r.message).join(' ');
      expect(messages).not.toMatch(/Typical Seed round/);
      expect(messages).toMatch(/Typical Series C round/);
    });
  });

  describe('the "right answer for the wrong reason" case', () => {
    it('SEED predicts SERIES_A by lookup, not by the removed fallback', () => {
      // Pre-fix `SEED` -> `Seed` looked correct but was the `|| 'Seed'`
      // fallback firing, which is what let the bug survive a spot-check: the
      // one stage someone would test by hand was the one that appeared to
      // work. With the fallback gone, a genuine lookup must still answer.
      expect(service._predictNextRoundType('SEED')).toBe('SERIES_A');
      expect(service._predictNextRoundType('Seed')).toBe('SERIES_A');
    });
  });
});
