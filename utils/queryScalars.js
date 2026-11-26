'use strict';

/**
 * Issue #1442: query parameters are strings by contract — enforce that before
 * they reach a database filter.
 *
 * THE PROBLEM
 *
 * Express parses `?role[$ne]=user` into `req.query.role === { $ne: 'user' }`,
 * an OBJECT. Controllers that forward `req.query.x` into a filter therefore
 * accept operator objects on any field a caller can name:
 *
 *     if (req.query.role) { filter.role = req.query.role; }   // -> { $ne: 'user' }
 *
 * Tenancy is not bypassable this way — `companyId` is pinned server-side by
 * `resolveTargetCompanyId` and every attempt to tamper with it is refused
 * before any query runs. But two real problems remain inside the caller's own
 * tenant:
 *
 *   1. An operator query surface the API never offered, so the effective
 *      contract silently depends on whatever the data layer does with an
 *      unexpected operator.
 *   2. `$regex` is a ReDoS primitive. `.*` is harmless; a catastrophic pattern
 *      is not, and it is accepted on the same path.
 *
 * WHY REJECT RATHER THAN STRIP
 *
 * The codebase already has `sanitizeMongoQuery`, which strips operator keys.
 * Measured, it turns `{ role: { $ne: 'user' } }` into `{ role: {} }` — an
 * EMPTY OBJECT that constrains nothing. Forwarded into a filter that widens
 * the query to every row in the tenant: the caller asked for a narrower set
 * and would be handed a broader one. That is #1033's evaporating-filter shape
 * arrived at from a different direction, so stripping would trade an unintended
 * result set for an unintended larger one.
 *
 * WHY REJECT RATHER THAN ALLOWLIST OPERATORS
 *
 * An allowlist has to enumerate what is dangerous, and stays correct only while
 * nobody adds an operator. "A query parameter is a string" enumerates what is
 * legitimate instead — a smaller, fixed set that does not need maintaining.
 *
 * A THIRD BENEFIT, worth noting because it is not a security one: several call
 * sites do `req.query.role.toLowerCase()`, which THROWS on an object and
 * surfaces as a 500. Rejecting early turns those into a clean 400.
 */

/**
 * Find the first named query parameter that is present but not a string.
 *
 * Arrays count as non-scalar: `?role=a&role=b` yields `['a','b']`, which these
 * filters never meant to accept either.
 *
 * @param {Object} query - `req.query`
 * @param {string[]} keys - parameter names this handler forwards into a filter
 * @returns {string|null} the offending key, or null when all are fine
 */
function firstNonScalarQueryParam(query, keys) {
  if (!query || typeof query !== 'object') return null;

  for (const key of keys) {
    const value = query[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return key;
  }
  return null;
}

/**
 * Express guard: refuse with 400 when any named parameter is not a string.
 *
 * Returns true when the request was refused and the caller must return.
 *
 * @param {Object} req
 * @param {Object} res
 * @param {string[]} keys
 * @returns {boolean}
 */
function refuseNonScalarQueryParams(req, res, keys) {
  const offending = firstNonScalarQueryParam(req.query, keys);
  if (!offending) return false;

  res.status(400).json({
    error: `Invalid ${offending} filter: expected a single string value`,
  });
  return true;
}

module.exports = { firstNonScalarQueryParam, refuseNonScalarQueryParams };
