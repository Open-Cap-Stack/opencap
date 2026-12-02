/**
 * In-process cache of user rows for authMiddleware.
 *
 * Map<userId, { user, expiresAt }>. It exists so authenticateToken does not
 * query ZeroDB on every request (free-tier rate limits).
 *
 * Issue #2162: entries used to live for the full TTL whatever happened to the
 * row, so for up to 60s after a write the middleware evaluated requests
 * against the OLD role / companyId / status / permissions. authMiddleware
 * prefers the row's role over the token's (`user.role || decoded.role`), so a
 * fresh login did not help: a newly linked founder kept getting 403 for a
 * minute, and a deactivated or demoted user kept their old access for a
 * minute. Every writer of the users table must therefore call
 * `invalidateCachedUser` (models/User.js does it for every write that goes
 * through the model).
 *
 * This module has no dependencies so that models/User.js can require it
 * without a cycle through authMiddleware.
 *
 * PER-PROCESS: invalidation only reaches the cache of the process that made
 * the write. With more than one backend instance, other instances can still
 * serve the old row until USER_CACHE_TTL_MS expires.
 */

const USER_CACHE_TTL_MS = 60 * 1000;

const userCache = new Map();

function getCachedUser(userId) {
  const cached = userCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.user;
  return undefined;
}

function setCachedUser(userId, user, now = Date.now()) {
  if (userId === undefined || userId === null || !user) return;
  userCache.set(userId, { user, expiresAt: now + USER_CACHE_TTL_MS });
}

function clearUserCache() {
  userCache.clear();
}

const isScalar = (v) => typeof v === 'string' || typeof v === 'number';

// Fields that identify ONE user row. A value here is matched against every
// cached row, not only against the cache key: the cache is keyed by the
// token's userId, but writers address rows by _id / row_id (findByIdAndUpdate),
// by email (password reset, activation) or by clerkId (Clerk webhooks).
const IDENTITY_FIELDS = ['userId', '_id', 'id', 'row_id', 'email', 'clerkId'];

/**
 * Drop every cached entry for the user identified by `identity`.
 *
 * @param {string|Object} identity - a userId, or an object carrying any of
 *   userId / _id / id / row_id / email / clerkId (a filter or a row).
 * @returns {boolean} true if `identity` named at least one user, false if it
 *   carried no usable identifier (the caller should then clear the cache).
 */
function invalidateCachedUser(identity) {
  if (identity === undefined || identity === null) return false;
  const wanted = isScalar(identity) ? { userId: identity } : identity;
  if (typeof wanted !== 'object') return false;

  const pairs = IDENTITY_FIELDS
    .filter((f) => isScalar(wanted[f]))
    .map((f) => [f, String(wanted[f])]);
  if (pairs.length === 0) return false;

  const idValues = new Set(
    pairs.filter(([f]) => f === '_id' || f === 'id' || f === 'row_id' || f === 'userId').map(([, v]) => v)
  );
  const email = pairs.find(([f]) => f === 'email')?.[1]?.toLowerCase();
  const clerkId = pairs.find(([f]) => f === 'clerkId')?.[1];

  if (isScalar(wanted.userId)) userCache.delete(wanted.userId);

  for (const [key, entry] of userCache) {
    const u = entry.user || {};
    const rowIds = [key, u.userId, u._id, u.id, u.row_id].filter(isScalar).map(String);
    if (
      rowIds.some((v) => idValues.has(v)) ||
      (email && typeof u.email === 'string' && u.email.toLowerCase() === email) ||
      (clerkId && u.clerkId === clerkId)
    ) {
      userCache.delete(key);
    }
  }
  return true;
}

/** Purge expired entries; returns how many were dropped. */
function purgeExpired(now = Date.now()) {
  let purged = 0;
  for (const [key, entry] of userCache) {
    if (entry.expiresAt <= now) {
      userCache.delete(key);
      purged++;
    }
  }
  return purged;
}

module.exports = {
  USER_CACHE_TTL_MS,
  getCachedUser,
  setCachedUser,
  invalidateCachedUser,
  clearUserCache,
  purgeExpired,
};
