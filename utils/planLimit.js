'use strict';

/**
 * Issue #1949: read a subscription plan's usage limit, including its
 * "unlimited" sentinel.
 *
 * ## THE BUG THIS EXISTS FOR
 *
 * Plans encode "no cap" as `-1` (`config/stripe.js`: `users: -1`,
 * `stakeholders: -1` on starter/professional/enterprise, plus `documents`,
 * `storageGB` and `apiCallsPerMonth` on enterprise). Those values are written
 * through `databaseAdapter.create` by `scripts/seedStripePlans.js`, so they
 * round-trip out of ZeroDB as the STRING `'-1'` (#1220, measured on live data;
 * #1189 on why nothing enforces the declared type — `ZeroDBModel.typeMatches`
 * is a validator that deliberately accepts `'7'` for a number, not a coercer).
 *
 * Seven call sites then tested `limit === -1`. **Strict equality does no
 * coercion**, so `'-1' === -1` is `false` and the unlimited branch was
 * unreachable for every stored plan. Two measured consequences:
 *
 *   services/billingService.js (5 sites)
 *     `unlimited: true` never set; `limit` shipped as the string '-1'; and
 *     where usage is non-zero, `Math.round((400 / '-1') * 100)` renders
 *     **-40000%** on the billing dashboard.
 *
 *   services/featureGatingService.js::checkLimit
 *     falls through to `allowed = currentUsage <= limit`, where `<=` DOES
 *     coerce — so `400 <= '-1'` is false and an enterprise customer with
 *     unlimited stakeholders is told **allowed: false**. The highest-paying
 *     tier is the most restricted. (Reachable only through
 *     `subscriptionTierRoutes`, which `app.js` does not mount, so this half is
 *     a landmine rather than a live denial — stated rather than inflated.)
 *
 * ## WHY A SHARED HELPER AND NOT SEVEN `numericField` CALLS
 *
 * `numericField` alone is not sufficient here and that is the whole point.
 * Coercing `'-1'` to `-1` fixes the `===` test, but every one of these sites
 * then has to *also* know that -1 means unlimited, and that is the knowledge
 * that was duplicated seven ways and got the arithmetic wrong in five of them
 * (`percentUsed` dividing by a negative). The decision "is this capped?" is
 * what wants one definition — #1784/#1799's argument for `numericField`,
 * applied one level up.
 *
 * ## A FOURTH DEFECT SHAPE, worth naming alongside the others
 *
 *   #1784/#1811  right field, wrong TYPE          (concatenating `+`)
 *   #1873        a field name no schema declares
 *   #1904        right name, wrong NESTING depth
 *   this         a SENTINEL compared with `===`
 *
 * A `===` against a literal is invisible to all three existing sweeps, and
 * `billingService` already imports `numericField` (line 20, from #1941), which
 * is exactly the "looks swept" signal that let this survive two coercion fixes
 * to the same file.
 */

const { numericField } = require('./numericField');

/** The value plans use to mean "no cap". */
const UNLIMITED = -1;

/**
 * Is a stored limit present at all?
 *
 * Needed because `numericField` cannot distinguish these for us: `Number(null)`
 * and `Number('')` are both **0**, so `numericField(null, null)` returns 0, not
 * the fallback. Verified rather than assumed:
 *
 *     numericField(undefined, null) -> null
 *     numericField(null,      null) -> 0      <-- reads as a genuine zero cap
 *     numericField('',        null) -> 0      <-- same
 *     numericField('abc',     null) -> null
 *
 * A cap of 0 is meaningful here ("none allowed"), so letting `null` or `''`
 * collapse into it would deny all usage on a row that simply does not carry the
 * field. That is the same class of error as subscriptionService's `|| -1`,
 * pointing the other way: one grants everything on absence, the other denies
 * everything. Absence is neither, and is reported as such.
 */
const isAbsent = (limit) =>
  limit === undefined || limit === null || (typeof limit === 'string' && limit.trim() === '');

/**
 * Is this stored limit the unlimited sentinel?
 *
 * Coerces first, so the string `'-1'` and the number `-1` are both recognised.
 * Any negative value counts: a cap below zero is not a real cap under any
 * reading, and treating only exactly -1 as unlimited would leave a `'-2'` to
 * produce the same negative-percentage nonsense this fixes.
 *
 * @param {*} limit - a `plan.limits[...]` value straight off a stored row
 * @returns {boolean}
 */
const isUnlimited = (limit) => {
  if (isAbsent(limit)) return false;
  const n = numericField(limit, null);
  return n !== null && n <= UNLIMITED;
};

/**
 * The numeric cap, or `null` when the plan is unlimited or the value is
 * unusable.
 *
 * `null` rather than `Infinity`: `Infinity` serialises to `null` in JSON
 * anyway, so returning it invites a caller to ship a field that silently
 * changes type on the wire. And `null` rather than a `0` fallback — a limit
 * that cannot be read is NOT a cap of zero, which would deny everything.
 * `numericField`'s own docblock records a $0 SAFE cap caused by exactly that
 * implicit default (#1779).
 *
 * @param {*} limit
 * @returns {number|null} a finite non-negative cap, or null
 */
const capOf = (limit) => {
  if (isAbsent(limit) || isUnlimited(limit)) return null;
  const n = numericField(limit, null);
  if (n === null || n < 0) return null;
  return n;
};

/**
 * Build the usage-metric shape these services return, from one definition.
 *
 * Guarantees three things the seven hand-rolled copies did not:
 *  - `unlimited: true` and `limit: -1` (the NUMBER) for an uncapped plan;
 *  - no `percentUsed` computed against a negative or zero divisor — a cap of 0
 *    is a real cap, and `current / 0` is `Infinity`, which JSON-serialises to
 *    `null` and would read as "not computed";
 *  - `limit` always a number or null on the wire, never the string `'-1'`.
 *
 * @param {number} current - usage count (coerced defensively)
 * @param {*} limit - stored plan limit
 * @param {Object} [extra] - merged into the result (e.g. `{ unit: 'GB' }`)
 * @returns {Object}
 */
const usageMetric = (current, limit, extra = {}) => {
  const used = numericField(current);

  if (isUnlimited(limit)) {
    return { current: used, limit: UNLIMITED, unlimited: true, ...extra };
  }

  const cap = capOf(limit);
  if (cap === null) {
    // The plan names a limit this code cannot read. Report the absence rather
    // than inventing a cap: a 0 would deny, and a huge number would allow.
    return {
      current: used,
      limit: null,
      unlimited: false,
      percentUsed: null,
      limitUnavailable: true,
      ...extra
    };
  }

  return {
    current: used,
    limit: cap,
    // A cap of 0 means nothing is allowed; 100% used is the honest reading,
    // and it avoids `used / 0` becoming Infinity.
    percentUsed: cap === 0 ? (used > 0 ? 100 : 0) : Math.round((used / cap) * 100),
    ...extra
  };
};

module.exports = { UNLIMITED, isAbsent, isUnlimited, capOf, usageMetric };
