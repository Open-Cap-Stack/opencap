/**
 * Waterfall conversion tests
 *
 * Checks that every preferred class makes the conversion choice that pays it most,
 * given what the other classes do, and that proceeds are split accordingly.
 */
process.env.SKIP_DB_SETUP = 'true';

const WaterfallAnalysisService = require('../../../services/waterfallAnalysisService');

const common = (totalShares, id = 'common') => ({
  shareClassId: id,
  name: id,
  preferenceType: 'common',
  totalShares
});

const preferred = (id, preferenceType, totalShares, originalInvestment, seniorityRank, extra = {}) => ({
  shareClassId: id,
  name: id,
  preferenceType,
  totalShares,
  originalInvestment,
  liquidationMultiple: 1,
  seniorityRank,
  ...extra
});

const run = (exitValuation, shareClasses) => {
  const result = WaterfallAnalysisService.calculateWaterfall({ exitValuation, shareClasses });
  const byId = {};
  result.shareClassResults.forEach(r => {
    byId[r.shareClassId] = r;
  });
  return { ...result, byId };
};

describe('Waterfall Analysis - Conversion decisions', () => {
  describe('non-participating preferred', () => {
    const stack = [
      common(6000000),
      preferred('series-b', 'non_participating', 2000000, 10000000, 1),
      preferred('series-a', 'non_participating', 2000000, 2000000, 2)
    ];

    it('should not convert when other preferences make conversion worth less', () => {
      // Series A owns 20%, and 20% of $14M is $2.8M. But Series B takes $10M first, so
      // converting pays 2M/8M of $4M = $1M, less than the $2M preference.
      const { byId } = run(14000000, stack);

      expect(byId['series-b'].totalProceeds).toBeCloseTo(10000000, 2);
      expect(byId['series-a'].conversionElected).toBe(false);
      expect(byId['series-a'].totalProceeds).toBeCloseTo(2000000, 2);
      expect(byId.common.totalProceeds).toBeCloseTo(2000000, 2);
    });

    it('should convert the class with the lower preference per share first', () => {
      // At $26M, Series A converts: 2M/8M of $16M = $4M. Series B would get 20% of $26M = $5.2M.
      const { byId } = run(26000000, stack);

      expect(byId['series-a'].conversionElected).toBe(true);
      expect(byId['series-a'].conversionAmount).toBeCloseTo(4000000, 2);
      expect(byId['series-b'].conversionElected).toBe(false);
      expect(byId['series-b'].preferenceAmount).toBeCloseTo(10000000, 2);
      expect(byId.common.totalProceeds).toBeCloseTo(12000000, 2);
    });

    it('should convert every class once the price per share passes all preferences', () => {
      const { byId } = run(100000000, stack);

      expect(byId['series-a'].totalProceeds).toBeCloseTo(20000000, 2);
      expect(byId['series-b'].totalProceeds).toBeCloseTo(20000000, 2);
      expect(byId.common.totalProceeds).toBeCloseTo(60000000, 2);
    });

    it('should keep the preference when both choices pay the same', () => {
      const { byId } = run(10000000, [
        common(8000000),
        preferred('series-a', 'non_participating', 2000000, 2000000, 1)
      ]);

      expect(byId['series-a'].conversionElected).toBe(false);
      expect(byId['series-a'].preferenceAmount).toBeCloseTo(2000000, 2);
    });
  });

  describe('participating preferred', () => {
    it('should not count shares of classes that keep their preference', () => {
      // $8M is left after $12M of preferences, shared by Series A (2M) and common (6M)
      const { byId } = run(20000000, [
        common(6000000),
        preferred('series-b', 'non_participating', 2000000, 10000000, 1),
        preferred('series-a', 'participating', 2000000, 2000000, 2)
      ]);

      expect(byId['series-b'].totalProceeds).toBeCloseTo(10000000, 2);
      expect(byId['series-a'].preferenceAmount).toBeCloseTo(2000000, 2);
      expect(byId['series-a'].participationAmount).toBeCloseTo(2000000, 2);
      expect(byId.common.totalProceeds).toBeCloseTo(6000000, 2);
    });

    it.each([
      ['senior to', 1, 2],
      ['junior to', 2, 1]
    ])('should share a converting class\'s released preference when %s it', (_, rankA, rankB) => {
      // Series B converts, so $45M is left after Series A's $5M, over 10M shares
      const { byId } = run(50000000, [
        common(6000000),
        preferred('series-a', 'participating', 2000000, 5000000, rankA),
        preferred('series-b', 'non_participating', 2000000, 5000000, rankB)
      ]);

      expect(byId['series-a'].totalProceeds).toBeCloseTo(14000000, 2);
      expect(byId['series-b'].conversionAmount).toBeCloseTo(9000000, 2);
      expect(byId.common.totalProceeds).toBeCloseTo(27000000, 2);
    });
  });

  describe('capped participating preferred', () => {
    const stack = [
      common(6000000),
      preferred('series-a', 'participating_capped', 4000000, 4000000, 1, { participationCap: 2 })
    ];

    it.each([
      // Below the cap: $4M + 40% of $6M
      [10000000, false, 6400000],
      // At the cap: 2x of $4M, common takes the rest
      [18000000, false, 8000000],
      // Past the cap: 40% of $100M beats $8M
      [100000000, true, 40000000]
    ])('should pay the better of cap and conversion at $%i', (exit, converts, expected) => {
      const { byId, summary } = run(exit, stack);

      expect(byId['series-a'].conversionElected).toBe(converts);
      expect(byId['series-a'].totalProceeds).toBeCloseTo(expected, 2);
      expect(byId.common.totalProceeds).toBeCloseTo(exit - expected, 2);
      expect(summary.remainingProceeds).toBeCloseTo(0, 2);
    });

    it('should pass what a capped class cannot take to the other participants', () => {
      // Series A stops at $2M of participation. The other $22M goes to 2M + 6M shares.
      const { byId } = run(30000000, [
        common(6000000),
        preferred('series-a', 'participating_capped', 2000000, 4000000, 1, { participationCap: 1.5 }),
        preferred('series-b', 'participating', 2000000, 2000000, 1)
      ]);

      expect(byId['series-a'].totalProceeds).toBeCloseTo(6000000, 2);
      expect(byId['series-b'].totalProceeds).toBeCloseTo(7500000, 2);
      expect(byId.common.totalProceeds).toBeCloseTo(16500000, 2);
    });
  });

  it('should fall back to an equal common split when no share counts are given', () => {
    const { byId, summary } = run(10000000, [
      common(0, 'common-a'),
      common(0, 'common-b'),
      preferred('series-a', 'participating', 0, 2000000, 1)
    ]);

    expect(byId['series-a'].totalProceeds).toBe(2000000);
    expect(byId['common-a'].totalProceeds).toBe(4000000);
    expect(byId['common-b'].totalProceeds).toBe(4000000);
    expect(summary.remainingProceeds).toBe(0);
  });

  describe('random cap tables, checked against an independent calculation', () => {
    // Small deterministic generator, so a failure can be reproduced
    const generator = seed => () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };

    // Total payout per class for fixed decisions. Preferences are paid by rank, then the
    // price per share that uses up the rest is found by bisection.
    const referencePayouts = (classes, exit, converts) => {
      const isHolder = c => c.preferenceType !== 'common' && !converts.has(c.shareClassId);
      const claim = c => c.originalInvestment * c.liquidationMultiple;
      let left = exit;
      const paid = {};

      [1, 2, 3].forEach(rank => {
        const group = classes.filter(c => isHolder(c) && c.seniorityRank === rank);
        const owed = group.reduce((sum, c) => sum + claim(c), 0);
        const ratio = owed > 0 ? Math.min(1, left / owed) : 0;
        group.forEach(c => {
          paid[c.shareClassId] = claim(c) * ratio;
        });
        left -= owed * ratio;
      });

      const extraAt = (c, price) => {
        if (!isHolder(c)) return price * c.totalShares;
        if (c.preferenceType === 'participating') return price * c.totalShares;
        if (c.preferenceType === 'participating_capped') {
          const room = c.participationCap * c.originalInvestment - paid[c.shareClassId];
          return Math.min(price * c.totalShares, Math.max(0, room));
        }
        return 0;
      };

      let low = 0;
      let high = exit;
      for (let i = 0; i < 100; i++) {
        const price = (low + high) / 2;
        const used = classes.reduce((sum, c) => sum + extraAt(c, price), 0);
        if (used > left) high = price; else low = price;
      }

      const totals = {};
      classes.forEach(c => {
        totals[c.shareClassId] = (paid[c.shareClassId] || 0) + extraAt(c, low);
      });
      return totals;
    };

    it('should match it, and leave no class better off by changing its choice', () => {
      const random = generator(20240607);
      const types = ['non_participating', 'participating', 'participating_capped'];
      const seen = { converted: 0, held: 0 };

      for (let n = 0; n < 300; n++) {
        const count = 1 + Math.floor(random() * 4);
        const classes = [common(1000 + Math.floor(random() * 9000))];
        for (let i = 0; i < count; i++) {
          classes.push(preferred(
            `pref-${i}`,
            types[Math.floor(random() * types.length)],
            100 + Math.floor(random() * 5000),
            1000 + Math.floor(random() * 50000),
            1 + Math.floor(random() * 3),
            {
              liquidationMultiple: 1 + Math.floor(random() * 3) / 2,
              participationCap: 1 + Math.floor(random() * 5) / 2
            }
          ));
        }
        const exit = Math.floor(1000 + random() * random() * 600000);
        const { byId, summary } = run(exit, classes);
        const converts = new Set(Object.keys(byId).filter(id => byId[id].conversionElected));
        const expected = referencePayouts(classes, exit, converts);

        classes.forEach(c => {
          expect(byId[c.shareClassId].totalProceeds).toBeCloseTo(expected[c.shareClassId], 3);
        });
        expect(summary.totalDistributed).toBeCloseTo(exit, 3);

        classes.filter(c => c.preferenceType !== 'common').forEach(c => {
          const switched = new Set(converts);
          if (!switched.delete(c.shareClassId)) switched.add(c.shareClassId);
          const alternative = referencePayouts(classes, exit, switched)[c.shareClassId];
          expect(alternative).toBeLessThanOrEqual(expected[c.shareClassId] + 0.001);
          seen[converts.has(c.shareClassId) ? 'converted' : 'held']++;
        });
      }

      // Both outcomes must be covered for the check to mean anything
      expect(seen.converted).toBeGreaterThan(50);
      expect(seen.held).toBeGreaterThan(50);
    });
  });
});
