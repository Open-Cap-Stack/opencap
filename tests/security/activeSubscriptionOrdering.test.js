'use strict';

/**
 * Issue #1991 — `databaseAdapter.findOne` has no default sort, so a caller that
 * means "the CURRENT subscription" gets an arbitrary one of several rows.
 *
 * ## THE AUDIT, because #1991 asks for one before a fix
 *
 * #1991 offers two options: add a default sort inside `findOne`, or audit the
 * call sites and fix the ones that implicitly assume "most recent". I audited
 * all **118** `databaseAdapter.findOne(` call sites in `services/`,
 * `controllers/` and `routes/` (`jobs/` has none) and classified every one:
 *
 *   96  unique-by-key           — the filter names a unique id/token/email, or
 *                                 a pair the writer enforces as unique, so at
 *                                 most one row can match and order is moot
 *    4  order-sensitive, SAFE   — already pass an explicit `sort`
 *   13  order-sensitive, UNSAFE — THESE, fixed here
 *    5  ambiguous               — tables with NO model file at all
 *                                 (`IndustryBenchmark`, `ExchangeRate`,
 *                                 `RiskAlert`) or a de-facto-unique pair; each
 *                                 is an existence test or dedupe where any
 *                                 matching row answers the question. Left
 *                                 alone rather than changed on a guess.
 *
 * ## WHY NOT A DEFAULT SORT INSIDE findOne — option 1, declined with a reason
 *
 * Because 96 of 118 sites are unique-by-key, a blanket default would add a sort
 * to every single-row read in the application to benefit 13 of them, and it
 * would be the WRONG sort for the worst of the 13 (see the status-rank argument
 * below). It would also change the row returned by ~96 reads that are correct
 * today, for no stated benefit — a large silent behaviour change on the
 * strength of a tidiness argument.
 *
 * The repo already demonstrates the alternative works end-to-end: `options.sort`
 * reaches `_findInZeroDB` and is honoured, which is how
 * `currencyService.js:187/:436` and `financialAnalyticsService.js:241/:286`
 * already fix this exact class for themselves. `currencyService`'s 20-line
 * comment at `:175-186` is the precedent this change follows.
 *
 * ## THE 13, AND WHAT THEY DECIDE
 *
 * `models/Subscription.js` declares `unique: true` on `subscriptionId` ONLY.
 * `companyId` is plain `required`, and `Subscription.findByCompany` returns an
 * ARRAY — many rows per company, by design. Rows accumulate across the
 * lifecycle (`VALID_STATUSES = ['trialing','active','past_due','canceled',
 * 'paused']`, plus a `history` array implying in-place transitions AND new rows
 * on resubscribe).
 *
 * So `{ companyId, status: { $in: [...] } }` matches N rows and `findOne` takes
 * whichever the store happened to return first. What that arbitrary row decides:
 *
 *   billingService.getCurrentPlan      the plan + daysRemaining shown to the customer
 *   billingService.getUsageMetrics     the seat limits gating the dashboard
 *   billingService.upgradePlan         the Stripe subscription upgraded
 *   billingService.downgradePlan       the Stripe subscription downgraded
 *   billingService.cancelSubscription  WHICH subscription gets cancelled — a
 *                                      wrong-row WRITE, in Stripe and locally
 *   billingService.reactivateSubscription  which cancelled row comes back
 *   subscriptionService.checkFeatureAccess  feature entitlement
 *   subscriptionService.checkUsageLimit     whether a write is allowed
 *   subscriptionService.getSubscriptionStatus  the status reported to the UI
 *   getCompanyPlanId x3                 the seat/feature tier enforced
 *
 * ## WHY A DATE SORT ALONE IS NOT THE FIX
 *
 * `subscriptionService.getSubscriptionStatus` spans FOUR statuses:
 * `['active','trialing','past_due','paused']`. Order those by date only and a
 * `paused` or `past_due` row created later outranks a genuinely `active` one —
 * so the customer's live subscription loses to a dead one, which is the same
 * bug with a stable sort instead of an arbitrary one.
 *
 * "Which subscription is current" is a STATUS question first and a recency
 * question only as a tiebreak. ZeroDB cannot sort by a status RANK (sort keys
 * are field names), so the rank is applied in-process after an ordered read —
 * the shape #2075 and #2109 both used for orderings the storage layer cannot
 * express.
 *
 * ## WHY ONE HELPER AND NOT 13 INLINE SORTS
 *
 * `utils/planLimit.js`'s #1949 argument, verbatim in shape: the decision was
 * duplicated N ways and got it wrong in most of them. Here the duplication is
 * literal — `getCompanyPlanId` is BYTE-IDENTICAL in three controllers. Thirteen
 * inline sorts would be thirteen chances to pick a different tiebreak, and the
 * status-rank part is exactly the knowledge that cannot survive copy-paste.
 *
 * ## THE DATE TIEBREAK, and why `currentPeriodStart` leads
 *
 * `currentPeriodStart` is "the period the customer is being billed for now",
 * which is what "current subscription" means. `createdAt` is the tiebreak for
 * rows whose period start ties or is absent (it is `default: null`, and #1189
 * means nothing enforces that it is set).
 *
 * Both round-trip through JSON as ISO-8601 strings, which sort correctly as
 * text — so this holds on the wire path AND on the local-fallback comparator
 * (made total by #1676, where a missing key sorts LAST in both directions, so
 * an undated row cannot win a `-1` sort).
 */

process.env.SKIP_DB_SETUP = 'true';

const {
  STATUS_RANK,
  ACTIVE_SUBSCRIPTION_SORT,
  SERVING_STATUSES,
  pickCurrentSubscription,
  findCurrentSubscription,
} = require('../../utils/activeSubscription');

/** A stored subscription row, with the string-typed dates ZeroDB really returns. */
const sub = (overrides = {}) => ({
  subscriptionId: 'sub_x',
  companyId: 'c1',
  planId: 'free',
  status: 'active',
  currentPeriodStart: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe('#1991 STATUS_RANK orders by liveness, not alphabetically', () => {
  it('ranks active ahead of trialing', () => {
    expect(STATUS_RANK.active).toBeLessThan(STATUS_RANK.trialing);
  });

  it('ranks trialing ahead of past_due', () => {
    expect(STATUS_RANK.trialing).toBeLessThan(STATUS_RANK.past_due);
  });

  it('ranks past_due ahead of paused', () => {
    // A past_due subscription is still serving the customer; a paused one is
    // deliberately suspended.
    expect(STATUS_RANK.past_due).toBeLessThan(STATUS_RANK.paused);
  });

  it('ranks canceled last of the declared statuses', () => {
    const declared = ['active', 'trialing', 'past_due', 'paused', 'canceled'];
    const worst = Math.max(...declared.map((s) => STATUS_RANK[s]));
    expect(STATUS_RANK.canceled).toBe(worst);
  });

  it('covers every status models/Subscription declares', () => {
    // Pinned so a new status added to VALID_STATUSES cannot silently fall into
    // the unknown bucket and outrank a live row.
    const { VALID_STATUSES } = require('../../models/Subscription');
    for (const status of VALID_STATUSES) {
      expect(STATUS_RANK[status]).toBeDefined();
    }
  });
});

describe('#1991 pickCurrentSubscription: status first', () => {
  it('prefers an active row over a NEWER paused one', () => {
    // The case a date-only sort gets wrong, and the reason the rank exists.
    const rows = [
      sub({ subscriptionId: 'paused_new', status: 'paused', currentPeriodStart: '2026-06-01T00:00:00.000Z' }),
      sub({ subscriptionId: 'active_old', status: 'active', currentPeriodStart: '2026-01-01T00:00:00.000Z' }),
    ];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('active_old');
  });

  it('prefers an active row over a NEWER past_due one', () => {
    const rows = [
      sub({ subscriptionId: 'pastdue_new', status: 'past_due', currentPeriodStart: '2026-06-01T00:00:00.000Z' }),
      sub({ subscriptionId: 'active_old', status: 'active' }),
    ];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('active_old');
  });

  it('prefers active over trialing', () => {
    const rows = [sub({ subscriptionId: 't', status: 'trialing' }), sub({ subscriptionId: 'a', status: 'active' })];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('a');
  });

  it('is independent of input order', () => {
    // The whole defect was order-dependence, so this must hold both ways round.
    const a = sub({ subscriptionId: 'a', status: 'active' });
    const p = sub({ subscriptionId: 'p', status: 'paused', currentPeriodStart: '2026-09-01T00:00:00.000Z' });

    expect(pickCurrentSubscription([a, p]).subscriptionId).toBe('a');
    expect(pickCurrentSubscription([p, a]).subscriptionId).toBe('a');
  });
});

describe('#1991 pickCurrentSubscription: recency as the tiebreak', () => {
  it('prefers the later currentPeriodStart among rows of equal status', () => {
    const rows = [
      sub({ subscriptionId: 'old', currentPeriodStart: '2026-01-01T00:00:00.000Z' }),
      sub({ subscriptionId: 'new', currentPeriodStart: '2026-06-01T00:00:00.000Z' }),
    ];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('new');
  });

  it('falls back to createdAt when currentPeriodStart ties', () => {
    const rows = [
      sub({ subscriptionId: 'old', createdAt: '2026-01-01T00:00:00.000Z' }),
      sub({ subscriptionId: 'new', createdAt: '2026-06-01T00:00:00.000Z' }),
    ];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('new');
  });

  it('falls back to createdAt when currentPeriodStart is ABSENT on both', () => {
    // `currentPeriodStart` is `default: null` and #1189 means nothing enforces
    // it, so this is a real stored shape rather than a hypothetical.
    const rows = [
      sub({ subscriptionId: 'old', currentPeriodStart: null, createdAt: '2026-01-01T00:00:00.000Z' }),
      sub({ subscriptionId: 'new', currentPeriodStart: null, createdAt: '2026-06-01T00:00:00.000Z' }),
    ];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('new');
  });

  it('prefers a row WITH a period start over one without, at equal status', () => {
    // "No period start" is not "the newest" — the #1676 call, applied here.
    const rows = [
      sub({ subscriptionId: 'undated', currentPeriodStart: null, createdAt: null }),
      sub({ subscriptionId: 'dated', currentPeriodStart: '2026-01-01T00:00:00.000Z' }),
    ];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('dated');
  });

  it('does not let an undated row win over a dated one regardless of input order', () => {
    const undated = sub({ subscriptionId: 'undated', currentPeriodStart: null, createdAt: null });
    const dated = sub({ subscriptionId: 'dated' });

    expect(pickCurrentSubscription([undated, dated]).subscriptionId).toBe('dated');
    expect(pickCurrentSubscription([dated, undated]).subscriptionId).toBe('dated');
  });
});

describe('#1991 pickCurrentSubscription: degenerate inputs', () => {
  it('returns null for an empty list', () => {
    expect(pickCurrentSubscription([])).toBeNull();
  });

  it('returns null for null/undefined', () => {
    expect(pickCurrentSubscription(null)).toBeNull();
    expect(pickCurrentSubscription(undefined)).toBeNull();
  });

  it('returns null for a non-array', () => {
    // `find` can return a #1082-marked wrapper rather than a bare array; a
    // caller that forgets to unwrap must get null, not a crash.
    expect(pickCurrentSubscription({ data: [] })).toBeNull();
  });

  it('returns the only row when there is exactly one', () => {
    const only = sub({ subscriptionId: 'only', status: 'paused' });

    // Status rank must not REJECT a row — it only orders. A company whose sole
    // subscription is paused still has that subscription, and returning null
    // here would be a new bug (every caller treats null as "no subscription").
    expect(pickCurrentSubscription([only]).subscriptionId).toBe('only');
  });

  it('skips null entries in the list', () => {
    const rows = [null, sub({ subscriptionId: 'real' }), undefined];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('real');
  });

  it('ranks an UNKNOWN status behind every declared one', () => {
    // A status this helper has never heard of must not outrank a live row.
    const rows = [
      sub({ subscriptionId: 'weird', status: 'quantum_superposition', currentPeriodStart: '2026-09-01T00:00:00.000Z' }),
      sub({ subscriptionId: 'active', status: 'active' }),
    ];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('active');
  });

  it('still returns an unknown-status row when it is the only one', () => {
    const rows = [sub({ subscriptionId: 'weird', status: 'quantum_superposition' })];

    expect(pickCurrentSubscription(rows).subscriptionId).toBe('weird');
  });
});

describe('#1991 ACTIVE_SUBSCRIPTION_SORT is a valid sort spec for the adapter', () => {
  it('orders by currentPeriodStart descending, then createdAt descending', () => {
    expect(ACTIVE_SUBSCRIPTION_SORT).toEqual({ currentPeriodStart: -1, createdAt: -1 });
  });

  it('names only fields models/Subscription declares', () => {
    // A sort on a field the table does not carry is a silent no-op (#1676: a
    // missing key sorts LAST in both directions), so a typo here would restore
    // the arbitrary order while LOOKING fixed.
    const { schema } = require('../../models/Subscription');
    for (const key of Object.keys(ACTIVE_SUBSCRIPTION_SORT)) {
      expect(schema[key]).toBeDefined();
    }
  });
});

describe('#1991 findCurrentSubscription reads with an explicit sort', () => {
  const adapterReturning = (rows) => ({ find: jest.fn().mockResolvedValue(rows) });

  it('uses find, NOT findOne', async () => {
    // Load-bearing. `findOne` caps the read at `limit: 1`, so a sort cannot
    // rescue it — the store has already discarded the other rows by the time
    // anything could rank them. This is the same switch #1940/PR #1975 made in
    // fundraisingAnalyticsService, and the reason #1991 exists at all.
    const adapter = adapterReturning([sub()]);
    adapter.findOne = jest.fn();

    await findCurrentSubscription(adapter, 'c1');

    expect(adapter.find).toHaveBeenCalled();
    expect(adapter.findOne).not.toHaveBeenCalled();
  });

  it('passes the explicit sort to the adapter', async () => {
    const adapter = adapterReturning([sub()]);

    await findCurrentSubscription(adapter, 'c1');

    const [, , options] = adapter.find.mock.calls[0];
    expect(options.sort).toEqual(ACTIVE_SUBSCRIPTION_SORT);
  });

  it('scopes the read to the company', async () => {
    const adapter = adapterReturning([sub()]);

    await findCurrentSubscription(adapter, 'c1');

    const [, filter] = adapter.find.mock.calls[0];
    expect(filter.companyId).toBe('c1');
  });

  it('defaults to the serving statuses', async () => {
    const adapter = adapterReturning([sub()]);

    await findCurrentSubscription(adapter, 'c1');

    const [, filter] = adapter.find.mock.calls[0];
    expect(filter.status).toEqual({ $in: SERVING_STATUSES });
  });

  it('honours an explicit status list', async () => {
    const adapter = adapterReturning([sub()]);

    await findCurrentSubscription(adapter, 'c1', {
      statuses: ['active', 'trialing', 'past_due', 'paused'],
    });

    const [, filter] = adapter.find.mock.calls[0];
    expect(filter.status).toEqual({ $in: ['active', 'trialing', 'past_due', 'paused'] });
  });

  it('merges extraFilter terms', async () => {
    const adapter = adapterReturning([sub()]);

    await findCurrentSubscription(adapter, 'c1', {
      statuses: null,
      extraFilter: { cancelAtPeriodEnd: true },
    });

    const [, filter] = adapter.find.mock.calls[0];
    expect(filter).toEqual({ companyId: 'c1', cancelAtPeriodEnd: true });
  });

  it('omits the status clause entirely when statuses is empty', async () => {
    // A `$in: []` means "none" and would match nothing — a different answer
    // from "any status", and a silent one.
    const adapter = adapterReturning([sub()]);

    await findCurrentSubscription(adapter, 'c1', { statuses: [] });

    const [, filter] = adapter.find.mock.calls[0];
    expect(filter.status).toBeUndefined();
  });

  it('returns the most-current row, applying the status rank', async () => {
    // The adapter can only sort by field; the rank is what this adds.
    const adapter = adapterReturning([
      sub({ subscriptionId: 'paused_new', status: 'paused', currentPeriodStart: '2026-09-01T00:00:00.000Z' }),
      sub({ subscriptionId: 'active_old', status: 'active' }),
    ]);

    const result = await findCurrentSubscription(adapter, 'c1', {
      statuses: ['active', 'trialing', 'past_due', 'paused'],
    });

    expect(result.subscriptionId).toBe('active_old');
  });

  it('unwraps a #1082-marked wrapper instead of reading it as no subscription', async () => {
    const adapter = { find: jest.fn().mockResolvedValue({ data: [sub({ subscriptionId: 'wrapped' })] }) };

    const result = await findCurrentSubscription(adapter, 'c1');

    expect(result.subscriptionId).toBe('wrapped');
  });

  it('returns null when the company has no rows', async () => {
    const adapter = adapterReturning([]);

    expect(await findCurrentSubscription(adapter, 'c1')).toBeNull();
  });

  it('returns null without querying when companyId is absent', async () => {
    const adapter = adapterReturning([sub()]);

    expect(await findCurrentSubscription(adapter, undefined)).toBeNull();
    expect(adapter.find).not.toHaveBeenCalled();
  });

  it('bounds the read rather than fetching unbounded rows', async () => {
    const adapter = adapterReturning([sub()]);

    await findCurrentSubscription(adapter, 'c1');

    const [, , options] = adapter.find.mock.calls[0];
    expect(options.limit).toBeGreaterThan(1);
    expect(Number.isFinite(options.limit)).toBe(true);
  });
});
