'use strict';

/**
 * Issue #1949 defect 3 — the `-1` "unlimited" sentinel never matched, so every
 * uncapped plan was reported (and in one place enforced) as capped.
 *
 * Plans encode "no cap" as `-1` (`config/stripe.js`), written through
 * `databaseAdapter.create` by `scripts/seedStripePlans.js`, so the value
 * round-trips out of ZeroDB as the STRING `'-1'` (#1220; #1189 on why nothing
 * enforces the declared type). Seven call sites tested `limit === -1`, and
 * **strict equality does no coercion**, so `'-1' === -1` is `false`.
 *
 * ## A FOURTH DEFECT SHAPE
 *
 *   #1784/#1811  right field, wrong TYPE          (concatenating `+`)
 *   #1873        a field name no schema declares
 *   #1904        right name, wrong NESTING depth
 *   this         a SENTINEL compared with `===`
 *
 * This one is invisible to all three existing sweeps, and `billingService`
 * already imported `numericField` (from #1941's defects 1 and 2 in this same
 * file) — which is exactly the "looks swept" signal that let it survive two
 * coercion fixes to the same service. Coercing accumulations never reaches a
 * `===` against a literal.
 *
 * ## THE TWO CONSEQUENCES, AND THEIR HONEST SEVERITIES
 *
 * `billingService.getUsageMetrics` (5 sites) — LIVE. `GET /api/v1/billing/usage`
 * is mounted (`app.js:450/1281`). `unlimited: true` was never set, `limit`
 * shipped as the string `'-1'`, and with non-zero usage
 * `Math.round((400 / '-1') * 100)` renders **-40000%**.
 *
 * `featureGatingService.checkLimit` — LANDMINE, not live. It falls through to
 * `allowed = currentUsage <= limit`, where `<=` DOES coerce, so `400 <= '-1'`
 * is false and an enterprise customer with unlimited stakeholders is told
 * `allowed: false` — the highest-paying tier the most restricted. Its only
 * caller is `subscriptionTierController`, reachable solely through
 * `subscriptionTierRoutes`, which `app.js` does NOT mount. Stated rather than
 * inflated: fixed because it is the same root cause and cheap, not because it
 * is currently denying anyone.
 *
 * `subscriptionService.checkUsageLimit` carried the same `===` plus a second,
 * opposite defect: `plan.limits[t] || -1` FAILED OPEN, turning an absent or
 * zero limit into unlimited. `'-1'` is truthy so it survived the `||` and then
 * failed the `===`, which is why both bugs coexisted without either masking
 * the other.
 *
 * ## NON-VACUITY
 *
 * The trap is a fixture carrying a NUMERIC `-1`: that passes against the broken
 * code, because `-1 === -1`. It is the same fixture-matches-reader failure as
 * #1873 (undeclared names), #1904 (bare rows) and #1913 (invented PascalCase).
 * So every sentinel fixture here is the STRING `'-1'`, with a numeric `-1`
 * case beside it as a control proving both spellings work — and real finite
 * caps asserted as still enforcing, since a fix that reported everything
 * unlimited would be far worse than the bug.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const { isUnlimited, capOf, usageMetric, UNLIMITED } = require('../../utils/planLimit');

describe('#1949 the unlimited sentinel is recognised however it is stored', () => {
  describe('ANTI-VACUITY: the premise', () => {
    it('strict equality really does fail on the stored string', () => {
      // The exact pre-fix test. If a fixture below were "tidied" to a numeric
      // -1, every assertion in this file would pass against the bug.
      expect('-1' === -1).toBe(false);
      // While the comparison operators DO coerce, which is what made
      // featureGatingService fail closed rather than throw.
      expect(400 <= '-1').toBe(false);
      // And `*`/`/` coerce too, which is where -40000% came from.
      expect(Math.round((400 / '-1') * 100)).toBe(-40000);
    });

    it('config/stripe.js really stores -1 on the paid tiers', () => {
      // The premise the whole issue rests on, read rather than assumed. If a
      // later change moved to a different sentinel, this fails loudly.
      const stripe = require('../../config/stripe');
      const plans = stripe.PLANS || stripe.plans || stripe;
      const enterprise = plans.enterprise || {};
      expect(enterprise.limits).toBeDefined();
      expect(enterprise.limits.users).toBe(-1);
      expect(enterprise.limits.stakeholders).toBe(-1);
    });
  });

  describe('isUnlimited', () => {
    it.each([
      ['the stored string', '-1'],
      ['a numeric -1 (control)', -1],
      ['a string with whitespace', ' -1 '],
    ])('recognises %s', (_label, value) => {
      expect(isUnlimited(value)).toBe(true);
    });

    it.each([
      ['a real cap as a string', '25'],
      ['a real cap as a number', 25],
      ['a zero cap', 0],
      ['a zero cap as a string', '0'],
      ['a fractional cap', 0.5],
    ])('does NOT treat %s as unlimited', (_label, value) => {
      expect(isUnlimited(value)).toBe(false);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['empty string', ''],
      ['garbage', 'unlimited'],
    ])('does NOT treat %s as unlimited — absence is not permission', (_label, value) => {
      // The opposite error from the one being fixed, and the worse one:
      // subscriptionService's `|| -1` granted unlimited on an absent limit.
      expect(isUnlimited(value)).toBe(false);
    });
  });

  describe('capOf', () => {
    it('returns a number for a stored string cap', () => {
      expect(capOf('25')).toBe(25);
      expect(typeof capOf('25')).toBe('number');
    });

    it('returns null for unlimited, so a caller cannot do arithmetic on it', () => {
      expect(capOf('-1')).toBeNull();
      expect(capOf(-1)).toBeNull();
    });

    it('returns null — not 0 — for an unreadable limit', () => {
      // A 0 would deny everything. numericField's docblock records a $0 SAFE
      // cap caused by exactly that implicit default (#1779).
      expect(capOf(undefined)).toBeNull();
      expect(capOf('abc')).toBeNull();
      expect(capOf(null)).toBeNull();
    });

    it('preserves a genuine cap of zero as 0, not null', () => {
      // 0 is a real cap meaning "none allowed", and must stay distinguishable
      // from "could not read".
      expect(capOf(0)).toBe(0);
      expect(capOf('0')).toBe(0);
    });
  });

  describe('usageMetric — the shape billingService returns', () => {
    it('sets unlimited:true and a NUMERIC -1 for a stored string sentinel', () => {
      const m = usageMetric(400, '-1');

      expect(m.unlimited).toBe(true);
      expect(m.limit).toBe(UNLIMITED);
      // Pre-fix `limit` shipped as the string '-1', so a client doing
      // `limit > 0` compared lexicographically.
      expect(typeof m.limit).toBe('number');
      expect(m.current).toBe(400);
    });

    it('emits NO percentUsed for an unlimited plan', () => {
      // Pre-fix this was Math.round((400 / '-1') * 100) = -40000.
      const m = usageMetric(400, '-1');

      expect(m.percentUsed).toBeUndefined();
    });

    it('never produces a negative percentUsed for any sentinel spelling', () => {
      for (const sentinel of ['-1', -1, '-2', -5]) {
        const m = usageMetric(400, sentinel);
        expect(m.unlimited).toBe(true);
        expect(m.percentUsed).toBeUndefined();
      }
    });

    it('computes a real percentage against a stored string cap', () => {
      const m = usageMetric(10, '25');

      expect(m.limit).toBe(25);
      expect(m.percentUsed).toBe(40);
      expect(m.unlimited).toBeUndefined();
    });

    it('coerces the usage count too', () => {
      const m = usageMetric('10', '25');
      expect(m.current).toBe(10);
      expect(m.percentUsed).toBe(40);
    });

    it('does not divide by zero on a genuine zero cap', () => {
      // `10 / 0` is Infinity, which JSON-serialises to null and would read as
      // "not computed" rather than "over limit".
      expect(usageMetric(10, 0).percentUsed).toBe(100);
      expect(usageMetric(0, 0).percentUsed).toBe(0);
      expect(Number.isFinite(usageMetric(10, 0).percentUsed)).toBe(true);
    });

    it('reports an unreadable limit rather than inventing one', () => {
      const m = usageMetric(10, 'abc');

      expect(m.limitUnavailable).toBe(true);
      expect(m.limit).toBeNull();
      expect(m.percentUsed).toBeNull();
      // Not silently 0 (deny-all) and not silently unlimited (allow-all).
      expect(m.unlimited).toBe(false);
    });

    it('merges extra fields, so the storage block keeps its unit', () => {
      expect(usageMetric(0, '-1', { unit: 'GB' })).toEqual(
        expect.objectContaining({ unlimited: true, unit: 'GB' })
      );
      expect(usageMetric(1, '500', { unit: 'GB' })).toEqual(
        expect.objectContaining({ limit: 500, unit: 'GB' })
      );
    });
  });
});

describe('#1949 featureGatingService.checkLimit no longer denies an unlimited plan', () => {
  const zerodbService = require('../../services/zerodbService');
  const gating = require('../../services/featureGatingService');

  const seed = (limits, tier = 'enterprise') => {
    zerodbService.queryTable.mockImplementation(async (_table, opts) => {
      const filter = opts?.filter || {};
      if (filter.companyId) return [{ companyId: 'C', subscriptionTier: tier }];
      if (filter.name) return [{ name: tier, limits }];
      return [];
    });
  };

  beforeEach(() => jest.clearAllMocks());

  it('ALLOWS an enterprise customer whose limit is stored as "-1"', async () => {
    // The load-bearing case. Pre-fix: allowed:false for 400 stakeholders on a
    // plan with no cap, because `400 <= '-1'` is false.
    seed({ stakeholders: '-1' });

    const r = await gating.checkLimit('C', 'stakeholders', 400);

    expect(r.allowed).toBe(true);
    expect(r.unlimited).toBe(true);
    expect(r.limit).toBe(UNLIMITED);
  });

  it('behaves identically for a numeric -1 (control)', async () => {
    // Passes pre-fix too — included so the string case is not mistaken for a
    // general "unlimited is broken" claim.
    seed({ stakeholders: -1 });

    const r = await gating.checkLimit('C', 'stakeholders', 400);

    expect(r.allowed).toBe(true);
    expect(r.unlimited).toBe(true);
  });

  it('does not report remaining: Infinity, which serialises to null', async () => {
    seed({ stakeholders: '-1' });

    const r = await gating.checkLimit('C', 'stakeholders', 400);

    expect(r.remaining).toBeNull();
    expect(JSON.parse(JSON.stringify(r)).unlimited).toBe(true);
  });

  it('STILL ENFORCES a real cap stored as a string', async () => {
    // The regression control that matters most: a fix reporting everything
    // unlimited would be far worse than the bug.
    seed({ stakeholders: '25' }, 'free');

    await expect(gating.checkLimit('C', 'stakeholders', 30))
      .resolves.toEqual(expect.objectContaining({ allowed: false, limit: 25 }));
    await expect(gating.checkLimit('C', 'stakeholders', 10))
      .resolves.toEqual(expect.objectContaining({ allowed: true, limit: 25, remaining: 15 }));
  });

  it('returns a NUMERIC limit, so a client can compare it', async () => {
    seed({ stakeholders: '25' }, 'free');

    const r = await gating.checkLimit('C', 'stakeholders', 10);

    expect(typeof r.limit).toBe('number');
    expect(typeof r.remaining).toBe('number');
  });

  it('reports an unreadable limit instead of denying on a data problem', async () => {
    // Locking out a paying customer because a stored value is garbage is the
    // wrong failure direction; saying so lets the caller decide.
    seed({ stakeholders: 'lots' });

    const r = await gating.checkLimit('C', 'stakeholders', 10);

    expect(r.limitUnavailable).toBe(true);
    expect(r.limit).toBeNull();
  });

  it('still refuses an unknown limit name', async () => {
    seed({ stakeholders: '-1' });

    const r = await gating.checkLimit('C', 'notAThing', 1);

    expect(r.allowed).toBe(false);
    expect(r.error).toMatch(/invalid limit name/i);
  });
});
