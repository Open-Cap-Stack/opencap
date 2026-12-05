'use strict';

/**
 * Issue #1991: resolve WHICH of a company's subscription rows is the current
 * one, deterministically.
 *
 * ## THE BUG THIS EXISTS FOR
 *
 * `databaseAdapter.findOne` passes `options` through to `_findInZeroDB` with
 * `{ limit: 1, ...options }` but defaults NO sort order, so with no explicit
 * `sort` it returns whichever row the backing store happened to return first.
 * That is fine for the 96 of 118 call sites whose filter names a unique key.
 * It is not fine for a filter like
 *
 *     { companyId, status: { $in: ['active', 'trialing'] } }
 *
 * because `models/Subscription.js` declares `unique: true` on `subscriptionId`
 * ONLY. `companyId` is plain `required`, and `Subscription.findByCompany`
 * returns an ARRAY — many rows per company, by design. Rows accumulate across
 * the lifecycle (`VALID_STATUSES` spans trialing/active/past_due/canceled/
 * paused, plus a `history` array implying in-place transitions AND new rows on
 * resubscribe).
 *
 * So thirteen call sites asked for "the active subscription" and got an
 * arbitrary one. What that arbitrary row decides: the plan and daysRemaining
 * shown to the customer, the seat limits gating the dashboard, feature
 * entitlement, whether a write is allowed — and, on three sites, WHICH
 * subscription is upgraded, downgraded or CANCELLED in Stripe and locally. The
 * cancel path is a wrong-row write, not merely a wrong-row read.
 *
 * ## WHY A STATUS RANK AND NOT JUST A DATE SORT
 *
 * This is the part that cannot be left to a `sort` option, and the reason this
 * file exists rather than thirteen inline sorts.
 *
 * `subscriptionService.getSubscriptionStatus` filters across FOUR statuses:
 * `['active', 'trialing', 'past_due', 'paused']`. Order those by date alone and
 * a `paused` or `past_due` row created later outranks a genuinely `active` one
 * — the customer's live subscription loses to a dead one. That is the same bug
 * with a stable sort instead of an arbitrary one, which is worse, because it
 * looks fixed.
 *
 * "Which subscription is current" is a STATUS question first and a recency
 * question only as a tiebreak. ZeroDB cannot sort by a status RANK (sort keys
 * are field names, not expressions), so the rank is applied in-process after an
 * ordered read — the shape #2075 used for non-ISO dates and #2109 for numeric
 * ordering the storage layer could not express.
 *
 * ## WHY ONE HELPER AND NOT THIRTEEN FIXES
 *
 * `utils/planLimit.js`'s #1949 argument, in the same shape: the decision was
 * duplicated N ways and got wrong in most of them. Here the duplication is
 * LITERAL — `getCompanyPlanId` is byte-identical in `investorController`,
 * `inviteManagementController` and `userController`. Thirteen inline sorts
 * would be thirteen chances to pick a different tiebreak, and the status-rank
 * part is precisely the knowledge that does not survive copy-paste.
 *
 * ## THE RANK ORDER, each step deliberate
 *
 *   active    the customer is paying and being served — unambiguously current
 *   trialing  being served, not yet paying; behind `active` so that a company
 *             which converted mid-trial (leaving both rows present) resolves to
 *             the paid one
 *   past_due  payment failed but service continues, so it still outranks a
 *             suspended row
 *   paused    deliberately suspended; service is not being delivered
 *   canceled  terminated. Last of the declared statuses, but still RANKED
 *             rather than excluded — see below.
 *
 * An UNKNOWN status ranks behind every declared one, so a status added to
 * `VALID_STATUSES` without updating this file degrades to "least current"
 * rather than silently outranking a live subscription. A test pins that every
 * declared status is covered, so that degradation is caught at CI rather than
 * relied upon.
 *
 * ## WHAT THIS DELIBERATELY DOES NOT DO
 *
 * It does not FILTER. `pickCurrentSubscription` ranks and returns the best row
 * it was given; it never returns null for a non-empty list. The callers' own
 * `$in` clauses decide which statuses are eligible, and they disagree on
 * purpose (`reactivateSubscription` wants a cancelled row; `getCurrentPlan`
 * does not). Rejecting a low-ranked row here would change what every caller
 * means by "no subscription" — a new bug, since all of them treat null as "this
 * company has none".
 *
 * ## THE DATE TIEBREAK
 *
 * `currentPeriodStart` leads because it means "the period being billed now",
 * which is what "current" means. `createdAt` is the tiebreak for rows whose
 * period start ties or is absent — it is `default: null`, and #1189 means
 * nothing enforces that it is ever set.
 *
 * Both round-trip through JSON as ISO-8601 strings, which sort correctly as
 * text, so this holds on the wire path AND on the local-fallback comparator
 * (made total by #1676, where a missing key sorts LAST in both directions, so
 * an undated row cannot win a `-1` sort). The in-process comparator below makes
 * the same call explicitly rather than inheriting it.
 */

/**
 * Lower is more current. Exported so a test can pin the ordering and prove
 * every declared status is covered.
 */
const STATUS_RANK = Object.freeze({
  active: 0,
  trialing: 1,
  past_due: 2,
  paused: 3,
  canceled: 4,
});

/** An unrecognised status is the LEAST current thing we could pick. */
const UNKNOWN_STATUS_RANK = 99;

/**
 * The sort to hand `databaseAdapter.find`/`findOne` so the rows arrive in a
 * deterministic order before the rank is applied.
 *
 * Both keys must exist on `models/Subscription`'s schema: a sort on a field the
 * table does not carry is a silent no-op (#1676 sorts a missing key LAST in
 * both directions), so a typo here would restore the arbitrary order while
 * looking fixed. A test asserts it against the schema.
 */
const ACTIVE_SUBSCRIPTION_SORT = Object.freeze({ currentPeriodStart: -1, createdAt: -1 });

const rankOf = (row) => {
  const rank = STATUS_RANK[row && row.status];
  return rank === undefined ? UNKNOWN_STATUS_RANK : rank;
};

/**
 * An ISO-8601 date string (or Date) as a comparable number, or null when the
 * value cannot be compared.
 *
 * null rather than 0 or -Infinity: "no period start" is not "the oldest", it is
 * "unknown". A row with no date must LOSE to a dated row rather than win a
 * descending comparison by being treated as epoch zero — the #1676 call, made
 * explicitly here rather than inherited from the storage comparator, because
 * this ranking runs in-process after the read.
 */
const asTime = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(time) ? null : time;
};

/** Descending, with a missing value always losing to a present one. */
const compareDesc = (a, b) => {
  const at = asTime(a);
  const bt = asTime(b);
  if (at === null && bt === null) return 0;
  if (at === null) return 1;   // a is undated: sorts after
  if (bt === null) return -1;  // b is undated: sorts after
  return bt - at;              // later first
};

/**
 * Pick the most-current subscription from a list of candidate rows.
 *
 * Status rank first, then `currentPeriodStart` descending, then `createdAt`
 * descending. Never filters: the caller's own query decides eligibility.
 *
 * @param {Array<Object>} rows - candidate subscription rows, as returned by
 *   `databaseAdapter.find`. A non-array (e.g. an un-unwrapped `{ data }`
 *   wrapper) yields null rather than throwing.
 * @returns {Object|null} the most-current row, or null when there is none
 */
const pickCurrentSubscription = (rows) => {
  if (!Array.isArray(rows)) return null;

  const candidates = rows.filter((row) => row !== null && row !== undefined);
  if (candidates.length === 0) return null;

  // A COPY, so a caller's array is not reordered underneath it — several of
  // these call sites hold the list for other purposes.
  return [...candidates].sort((a, b) => {
    const byStatus = rankOf(a) - rankOf(b);
    if (byStatus !== 0) return byStatus;

    const byPeriod = compareDesc(a.currentPeriodStart, b.currentPeriodStart);
    if (byPeriod !== 0) return byPeriod;

    return compareDesc(a.createdAt, b.createdAt);
  })[0];
};

/** The statuses `getCurrentPlan`-style reads treat as "serving the customer". */
const SERVING_STATUSES = Object.freeze(['active', 'trialing']);

/**
 * Read a company's subscription rows and return the most-current one.
 *
 * This is `findOne` done correctly for this table: `find` with an explicit
 * sort — so the rows arrive deterministically rather than in whatever order
 * the store chose — then the status rank applied in-process, which no `sort`
 * option can express.
 *
 * `find` rather than `findOne` for the same reason `fundraisingAnalyticsService`
 * switched (#1940, via PR #1975): `findOne` caps the read at `limit: 1`, so a
 * sort cannot rescue it — the store has already discarded the other rows by the
 * time anything could rank them. The sort IS still passed, because it decides
 * which rows survive the cap below and is the tiebreak within a status.
 *
 * @param {Object} databaseAdapter - the adapter, injected so this util does not
 *   take a hard dependency on it (and so tests can drive it without ZeroDB).
 * @param {string} companyId
 * @param {Object} [options]
 * @param {string[]} [options.statuses] - eligible statuses. Omit for
 *   `SERVING_STATUSES`; pass explicitly where a caller means something else
 *   (e.g. `reactivateSubscription`, which wants a cancelled row).
 * @param {Object} [options.extraFilter] - additional filter terms, merged in.
 * @param {number} [options.limit] - how many candidates to consider.
 * @returns {Promise<Object|null>}
 */
const findCurrentSubscription = async (
  databaseAdapter,
  companyId,
  { statuses = SERVING_STATUSES, extraFilter = {}, limit = 50 } = {}
) => {
  if (!companyId) return null;

  const filter = { companyId, ...extraFilter };
  // Omitted entirely when the caller passes null/[]: a `$in: []` means "none"
  // and would match nothing, which is a different answer from "any status".
  if (Array.isArray(statuses) && statuses.length > 0) {
    filter.status = { $in: statuses };
  }

  // `limit` is a candidate cap, not a page: 50 subscription rows for one
  // company would already be an anomaly, and the ordered read means the ones
  // that matter are the ones that survive. Unbounded would be a worse default
  // on a table with no per-company bound.
  const rows = await databaseAdapter.find('Subscription', filter, {
    sort: ACTIVE_SUBSCRIPTION_SORT,
    limit,
  });

  // `find` can hand back a #1082-marked wrapper rather than a bare array, and
  // `pickCurrentSubscription` returns null for a non-array — so unwrap here
  // rather than letting a marked result read as "no subscription".
  const list = Array.isArray(rows) ? rows : (rows && rows.data) || [];

  return pickCurrentSubscription(list);
};

/**
 * Resolve the plan id a company's limits and features should be enforced
 * against, falling back to `'free'`.
 *
 * ## WHY THIS IS HERE AND NOT THREE TIMES IN THREE CONTROLLERS
 *
 * It WAS three times. `getCompanyPlanId` was byte-identical in
 * `investorController.js:182`, `inviteManagementController.js:44` and
 * `userController.js:64` — same body, same arbitrary-row bug, three copies.
 * That is the #1949/#984/#1148 drift shape this codebase keeps paying for, and
 * the reason the fix is a shared function rather than three edits: the status
 * rank is exactly the knowledge that does not survive copy-paste.
 *
 * What it decides, per the call sites: the investor-database feature gate, the
 * invite seat limit (#1203) and the user seat limit. So an arbitrary row here
 * means a customer enforced against the wrong tier — in either direction.
 *
 * ## THE `catch` IS PRESERVED DELIBERATELY
 *
 * All three copies swallowed errors and returned `'free'`. Kept, because these
 * are gate reads on request paths where a subscription-table blip must not 500
 * a create — and `'free'` is the SAFE direction (most restrictive), so a failed
 * read cannot grant a tier the company has not paid for. Changing that is a
 * separate decision from fixing the ordering, and bundling the two would make
 * this change unreviewable.
 *
 * @param {Object} databaseAdapter - injected, as above
 * @param {string} companyId
 * @returns {Promise<string>} the plan id, or 'free'
 */
const getCompanyPlanId = async (databaseAdapter, companyId) => {
  if (!companyId) return 'free';
  try {
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);
    return subscription?.planId || 'free';
  } catch {
    return 'free';
  }
};

module.exports = {
  STATUS_RANK,
  UNKNOWN_STATUS_RANK,
  ACTIVE_SUBSCRIPTION_SORT,
  SERVING_STATUSES,
  pickCurrentSubscription,
  findCurrentSubscription,
  getCompanyPlanId,
};
