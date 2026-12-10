'use strict';

/**
 * Sila Money Service — SANDBOX ONLY (Issue #2281)
 *
 * Foundation for the Sila Money ACH integration (ACH integration phase 1).
 * Authenticates to Sila's SANDBOX and ECDSA-signs every request so later phases
 * (register entity / KYC-KYB, link bank, issue/redeem ACH, webhooks) can call
 * Sila safely. Mirrors services/mercuryService.js conventions (axios client,
 * config strictly from env, module-level rate limiter, 401/429 mapping, a
 * getConnectionStatus reading the shared `integrations` table).
 *
 * ============================= SAFETY ===================================
 * SANDBOX ONLY. This service must NEVER touch Sila production and NEVER move
 * real money. It HARD-REFUSES to run unless BOTH:
 *   - SILA_ENV === 'sandbox', AND
 *   - the resolved base URL contains 'sandbox.silamoney.com'.
 * A production env/URL throws — at module load AND again per request (defence
 * in depth, since env can be mutated at runtime). This guard is
 * non-negotiable: later phases that move money inherit it from this file.
 * ========================================================================
 *
 * Sila request signing (docs.silamoney.com):
 *   - Every call is an HTTP POST carrying a JSON body with a `header` object
 *     (`created` epoch secs, `app_handle`, `user_handle`, `reference`,
 *     `version:"0.2"`, `crypto:"ETH"`).
 *   - Serialize the body to a JSON string (WHITESPACE-SENSITIVE — the signature
 *     is over the exact bytes sent on the wire), hash with Keccak-256, and sign
 *     the hash with ECDSA secp256k1.
 *   - `authsignature` header = signed by the app private key (SILA_PRIVATE_KEY),
 *     required on every request. `usersignature` = signed by the end-user's
 *     wallet key, for user-scoped calls.
 *
 * Crypto is delegated to maintained, audited libraries — NOT hand-rolled —
 * and both are ALREADY dependencies of this repo (no new dep added):
 *   - @noble/hashes/sha3 `keccak_256` for Keccak-256 (Node's built-in crypto
 *     only offers SHA3-256, which uses different padding and would produce the
 *     wrong hash).
 *   - @noble/curves/secp256k1 for ECDSA (RFC6979 deterministic, low-s canonical).
 */

const axios = require('axios');
const { keccak_256 } = require('@noble/hashes/sha3');
const { secp256k1 } = require('@noble/curves/secp256k1');
const zerodbService = require('./zerodbService');

const SANDBOX_HOST = 'sandbox.silamoney.com';
const DEFAULT_SANDBOX_BASE_URL = 'https://sandbox.silamoney.com/0.2';
const SILA_VERSION = '0.2';
const SILA_CRYPTO = 'ETH';

// Rate limiter state — mirrors mercuryService's module-level limiter.
let _rateLimitState = {
  count: 0,
  windowStart: Date.now(),
  limit: 100,
  windowMs: 60000,
};

/**
 * Resolve the Sila base URL from env. Defaults to the sandbox base URL when
 * SILA_BASE_URL is unset so a bare sandbox config "just works".
 * @returns {string}
 */
function _getBaseUrl() {
  return process.env.SILA_BASE_URL || DEFAULT_SANDBOX_BASE_URL;
}

/**
 * THE SAFETY GUARD. Throws unless we are unambiguously pointed at the Sila
 * SANDBOX. Called at module load and again at the top of every request so a
 * runtime env mutation cannot sneak a production target past us.
 *
 * Both conditions are required on purpose: SILA_ENV guards the operator's
 * stated intent, and the base-URL substring guards where bytes actually go.
 * Either one alone could be wrong (env says sandbox but URL is prod, or vice
 * versa), so we demand agreement.
 */
function _assertSandbox() {
  const env = process.env.SILA_ENV;
  if (env !== 'sandbox') {
    throw new Error(
      `Sila service refuses to run: SILA_ENV must be exactly 'sandbox' (got ` +
      `${env === undefined ? 'unset' : `'${env}'`}). This service is sandbox-only ` +
      'and will never touch Sila production or move real money (#2281).'
    );
  }
  const baseUrl = _getBaseUrl();
  if (!baseUrl.includes(SANDBOX_HOST)) {
    throw new Error(
      `Sila service refuses to run: SILA_BASE_URL must contain '${SANDBOX_HOST}' ` +
      `(got '${baseUrl}'). This service is sandbox-only and will never touch Sila ` +
      'production or move real money (#2281).'
    );
  }
}

// Enforce the guard at load time: importing this module in a prod-pointed
// process is itself a programming error we want to surface immediately.
_assertSandbox();

/**
 * Normalize a hex private key: strip an optional 0x prefix, to a Uint8Array.
 * @param {string} privHex
 * @returns {Uint8Array}
 */
function _normalizePrivKey(privHex) {
  if (!privHex || typeof privHex !== 'string') {
    throw new Error('A hex private key is required for signing');
  }
  const hex = (privHex.startsWith('0x') || privHex.startsWith('0X'))
    ? privHex.slice(2)
    : privHex;
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error('SILA_PRIVATE_KEY must be a hex-encoded secp256k1 key');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return bytes;
}

/**
 * Sign a message string with ECDSA secp256k1 over its Keccak-256 hash.
 *
 * Returns a 65-byte signature as a 130-char lowercase hex string:
 *   r (32 bytes) || s (32 bytes) || v (1 byte recovery param).
 * This is the Ethereum-style packing Sila expects (`crypto: "ETH"`).
 *
 * @noble/curves signs deterministically (RFC6979) with low-s by default, which
 * is what lets the unit test assert an exact known vector.
 *
 * @param {string} message - the EXACT body string to sign (whitespace-sensitive)
 * @param {string} privHex - the signing private key (hex, optional 0x prefix)
 * @returns {string} 130-char hex signature
 */
function _sign(message, privHex) {
  const priv = _normalizePrivKey(privHex);
  const msgHash = keccak_256(new TextEncoder().encode(message)); // Uint8Array(32)
  const sig = secp256k1.sign(msgHash, priv);
  const r = sig.r.toString(16).padStart(64, '0');
  const s = sig.s.toString(16).padStart(64, '0');
  const v = (sig.recovery || 0).toString(16).padStart(2, '0');
  return r + s + v;
}

/**
 * Build the Sila `header` object required on every request body.
 * @param {Object} opts
 * @param {string} [opts.userHandle] - user_handle for user-scoped calls
 * @param {string} [opts.reference]  - idempotency/trace reference
 * @returns {Object}
 */
function _buildHeader({ userHandle, reference } = {}) {
  const appHandle = process.env.SILA_APP_HANDLE;
  if (!appHandle) {
    throw new Error(
      'SILA_APP_HANDLE is not set — cannot build a Sila request header (#2281)'
    );
  }
  return {
    created: Math.floor(Date.now() / 1000),
    app_handle: appHandle,
    // Sila tolerates an empty user_handle on app-scoped calls (e.g.
    // /check_handle checks availability of a handle passed in the body).
    user_handle: userHandle || '',
    reference: reference || `ocs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    version: SILA_VERSION,
    crypto: SILA_CRYPTO,
  };
}

function _bumpRateLimit() {
  const now = Date.now();
  if (now - _rateLimitState.windowStart > _rateLimitState.windowMs) {
    _rateLimitState.count = 0;
    _rateLimitState.windowStart = now;
  }
  _rateLimitState.count++;
}

/**
 * Serialize the body deterministically, Keccak-256 + ECDSA sign it with the app
 * private key (→ authsignature), optionally sign with a user wallet key
 * (→ usersignature), and POST to the sandbox base URL + path.
 *
 * The signature is computed over the EXACT serialized string that is sent as
 * the request body, so the two can never diverge.
 *
 * @param {string} path - Sila endpoint path, e.g. '/check_handle'
 * @param {Object} body - request body WITHOUT the header (the header is injected here)
 * @param {Object} [opts]
 * @param {string} [opts.userKey]    - user wallet private key for usersignature
 * @param {string} [opts.userHandle] - user_handle for the header
 * @param {string} [opts.reference]  - header reference
 * @returns {Promise<Object>} the Sila response body
 */
async function _signAndPost(path, body, opts = {}) {
  _assertSandbox(); // per-call defence in depth

  const appKey = process.env.SILA_PRIVATE_KEY;
  if (!appKey) {
    throw new Error(
      'SILA_PRIVATE_KEY is not set — cannot sign the authsignature header (#2281)'
    );
  }

  const header = _buildHeader({ userHandle: opts.userHandle, reference: opts.reference });
  const fullBody = { header, ...body };

  // Serialize ONCE; sign and send the very same string so the signature is
  // guaranteed to cover the bytes on the wire.
  const serialized = JSON.stringify(fullBody);

  const headers = {
    'Content-Type': 'application/json',
    authsignature: _sign(serialized, appKey),
  };
  if (opts.userKey) {
    headers.usersignature = _sign(serialized, opts.userKey);
  }

  _bumpRateLimit();

  try {
    const { data } = await axios.post(`${_getBaseUrl()}${path}`, serialized, { headers });
    return data;
  } catch (err) {
    if (err.response?.status === 401) {
      throw new Error('Sila API authentication failed (bad signature or app handle)');
    }
    if (err.response?.status === 429) {
      throw new Error('Sila API rate limit exceeded');
    }
    throw err;
  }
}

// --- Public methods ---

/**
 * Check whether a user_handle is available in Sila.
 * App-signed call (no user key). Useful as a connectivity/auth check.
 * @param {string} userHandle
 * @returns {Promise<Object>} Sila response
 */
async function checkHandle(userHandle) {
  if (!userHandle) throw new Error('userHandle is required');
  return _signAndPost('/check_handle', { user_handle: userHandle });
}

/**
 * Make ONE real signed sandbox call to prove auth + signing work end to end.
 * Does NOT throw on a Sila error — returns a structured result so a caller
 * (e.g. a thin authed status endpoint) can report health without a 500.
 * @returns {Promise<{ok:boolean, env:string, baseUrl:string, status?:string, error?:string}>}
 */
async function ping() {
  const baseUrl = _getBaseUrl();
  try {
    // check_handle for an arbitrary probe handle is a safe, side-effect-free
    // app-signed call that still exercises the full sign-and-POST path.
    const res = await checkHandle(`ocs-ping-${Date.now()}`);
    return {
      ok: true,
      env: process.env.SILA_ENV,
      baseUrl,
      status: res?.status,
    };
  } catch (err) {
    return {
      ok: false,
      env: process.env.SILA_ENV,
      baseUrl,
      error: err.message,
    };
  }
}

/**
 * Whether Sila is connected for a user — mirrors mercuryService.getConnectionStatus.
 * @param {string} userId
 * @returns {Promise<Object>} { connected } | { connected, provider, connectedAt }
 */
async function getConnectionStatus(userId) {
  const result = await zerodbService.queryRows(
    'integrations',
    { userId, provider: 'sila' },
    { limit: 1 }
  );

  const rows = result?.data || [];
  if (rows.length === 0) {
    return { connected: false };
  }

  const record = rows[0].row_data;
  return {
    connected: true,
    provider: 'sila',
    connectedAt: record.connectedAt || null,
  };
}

// --- Rate limiter helpers for tests (mirror mercuryService) ---

function _resetRateLimiter() {
  _rateLimitState = {
    count: 0,
    windowStart: Date.now(),
    limit: 100,
    windowMs: 60000,
  };
}

function _getRateLimitRemaining() {
  return Math.max(0, _rateLimitState.limit - _rateLimitState.count);
}

function _getRateLimitStatus() {
  return {
    remaining: _getRateLimitRemaining(),
    limit: _rateLimitState.limit,
    windowMs: _rateLimitState.windowMs,
  };
}

module.exports = {
  checkHandle,
  ping,
  getConnectionStatus,
  // Internals exposed for tests / later phases.
  _sign,
  _buildHeader,
  _signAndPost,
  _getBaseUrl,
  _assertSandbox,
  _resetRateLimiter,
  _getRateLimitRemaining,
  _getRateLimitStatus,
};
