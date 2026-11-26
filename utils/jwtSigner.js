'use strict';

/**
 * Shared access-token signing helper (Issue #1180).
 *
 * Before this module existed, three controllers signed login JWTs inline with
 * `process.env.JWT_SECRET || 'default_secret'`. The fallback is a public literal
 * in a public repository, so any deploy that lost JWT_SECRET would silently mint
 * forgeable tokens for any userId/role/companyId — including super_admin —
 * instead of failing.
 *
 * `middleware/authMiddleware.js` already had the correct behaviour on the verify
 * side (throw when JWT_SECRET is unset). This module is the signing-side twin, so
 * the "JWT_SECRET is required" invariant lives in exactly one place and cannot
 * drift back into per-controller fallbacks.
 *
 * Deliberately resolves `process.env` at call time rather than at module load:
 * the secret must be re-read per request so a module imported before dotenv runs
 * (or a test that sets the variable after require) still behaves correctly.
 */

const jwt = require('jsonwebtoken');

const DEFAULT_EXPIRES_IN = '24h';

/**
 * Resolve the access-token signing secret, or throw.
 *
 * @returns {string} the configured JWT_SECRET
 * @throws {Error} when JWT_SECRET is unset or blank
 */
function getAccessTokenSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || String(secret).trim() === '') {
    throw new Error('JWT_SECRET environment variable is required');
  }
  return secret;
}

/**
 * Sign a user access token.
 *
 * @param {object} payload claims to sign (userId, email, role, companyId, ...)
 * @param {object} [options] jsonwebtoken sign options; expiresIn defaults to 24h
 * @returns {string} signed JWT
 * @throws {Error} when JWT_SECRET is unset, or the payload is not an object
 */
function signUserToken(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('signUserToken requires an object payload');
  }
  return jwt.sign(payload, getAccessTokenSecret(), {
    expiresIn: DEFAULT_EXPIRES_IN,
    ...options,
  });
}

module.exports = {
  signUserToken,
  getAccessTokenSecret,
  DEFAULT_EXPIRES_IN,
};
