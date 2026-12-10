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
// Issue #2283: per-entity wallet private keys are stored ENCRYPTED at rest,
// reusing the same AES-256-GCM helper Mercury/Google use (ENCRYPTION_KEY). The
// status-reporting variant is used so a plaintext fallback is findable later.
const {
  decryptStoredToken,
  encryptTokenForStorageWithStatus,
} = require('../utils/oauthTokenStorage');

const SANDBOX_HOST = 'sandbox.silamoney.com';
const DEFAULT_SANDBOX_BASE_URL = 'https://sandbox.silamoney.com/0.2';
const SILA_VERSION = '0.2';
const SILA_CRYPTO = 'ETH';
// Shared `integrations` table, mirroring Mercury's provider pattern. Each Sila
// entity (one individual LP or one business/SPV) is one row, provider:'sila'.
const INTEGRATIONS_TABLE = 'integrations';
const SILA_PROVIDER = 'sila';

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
  // Issue #2283: a Railway/.env secret is frequently pasted with surrounding
  // whitespace, a trailing newline, or wrapping quotes — none of which are part
  // of the key, all of which a strict `^[0-9a-fA-F]+$` test rejects. The live
  // sandbox /sila/status call failed for exactly this reason ("SILA_PRIVATE_KEY
  // must be a hex-encoded secp256k1 key") even though the stored value was a
  // valid key with trailing framing. Strip that framing before validating.
  let hex = privHex.trim();
  // Strip one layer of wrapping single/double quotes, then re-trim.
  if ((hex.startsWith('"') && hex.endsWith('"')) ||
      (hex.startsWith("'") && hex.endsWith("'"))) {
    hex = hex.slice(1, -1).trim();
  }
  if (hex.startsWith('0x') || hex.startsWith('0X')) {
    hex = hex.slice(2);
  }
  // Remove any internal whitespace (e.g. a key split across lines by the host).
  hex = hex.replace(/\s+/g, '');

  // Issue #2283 (live): the deployed Railway SILA_PRIVATE_KEY is NOT raw hex — a
  // failing /sila/status reported "contains non-hex chars (len 86)". 86 chars is
  // base64 of 64 bytes, i.e. base64 of the 64-char hex KEY STRING. So when the
  // value isn't hex, try base64-decoding it and accept the result if it is
  // either a valid hex string (the real case here) or exactly 32 raw key bytes.
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    const attempt = _tryBase64PrivKey(hex);
    if (attempt.key) return attempt.key;
    // Report the SHAPE only — never the key bytes — so a failing /sila/status
    // call pinpoints the cause (wrong length, non-hex chars, bad base64) without
    // leaking the secret. `attempt.reason` says how base64 decoding fell short.
    const shape = /^[0-9a-fA-F]*$/.test(hex)
      ? `hex but ${hex.length} chars (odd length)`
      : `non-hex (len ${hex.length}); base64 attempt: ${attempt.reason}`;
    throw new Error(`SILA_PRIVATE_KEY must be a hex-encoded secp256k1 key — got ${shape}`);
  }
  return _hexToBytes(hex);
}

/**
 * Convert an even-length hex string to a Uint8Array. Caller guarantees validity.
 * @param {string} hex
 * @returns {Uint8Array}
 */
function _hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return bytes;
}

/**
 * Best-effort decode of a base64-encoded private key into 32 key bytes.
 * Handles the realistic hosted-secret encodings:
 *   1. base64 (standard OR URL-safe) of the 64-char HEX STRING (the live Railway
 *      case) — decodes to an ASCII hex string, which we then hex-decode.
 *   2. base64 of the 32 RAW key bytes — decodes straight to 32 bytes.
 * Returns { key } on success, or { reason } (a shape-only explanation, never the
 * value) on failure.
 * @param {string} value - de-framed candidate (no 0x/quotes/whitespace)
 * @returns {{key?:Uint8Array, reason?:string}}
 */
function _tryBase64PrivKey(value) {
  // Accept both standard and URL-safe base64; normalize URL-safe to standard and
  // re-pad to a multiple of 4 so Buffer decodes it faithfully.
  let b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4;
  if (pad === 2) b64 += '==';
  else if (pad === 3) b64 += '=';
  else if (pad === 1) return { reason: `bad base64 length ${value.length}` };

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return { reason: 'has chars outside the base64 alphabet' };
  }
  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch (e) {
    return { reason: 'base64 decode failed' };
  }
  // Case 1: decoded bytes are the ASCII HEX key string (optionally 0x-prefixed).
  const asText = buf.toString('utf8').trim().replace(/^0x/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(asText)) {
    return { key: _hexToBytes(asText) };
  }
  // Case 2: decoded to exactly 32 raw key bytes.
  if (buf.length === 32) {
    return { key: new Uint8Array(buf) };
  }
  // Case 3: decoded to 64 raw bytes — a concatenated keypair. eth-account/web3
  // style key material is often stored as privkey(32) || pubkey-material(32).
  // Verify which 32-byte half is the real private key by deriving its public
  // key and matching the other half (so we never pick the wrong slice). The
  // match is on the pubkey's X coordinate, which is what a 64-byte uncompressed
  // public key (X||Y) or a priv||pubX layout carries.
  if (buf.length === 64) {
    const first = new Uint8Array(buf.subarray(0, 32));
    const second = new Uint8Array(buf.subarray(32, 64));
    for (const candidate of [first, second]) {
      try {
        const pub = secp256k1.getPublicKey(candidate, false); // 65B: 04||X||Y
        const pubX = pub.subarray(1, 33);
        const other = candidate === first ? second : first;
        // priv||pubX (other === pubX) or pubX||priv — match either arrangement.
        if (Buffer.compare(Buffer.from(pubX), Buffer.from(other)) === 0) {
          return { key: candidate };
        }
      } catch (e) { /* not a valid key half; try the other */ }
    }
    // No verifiable pub match — fall back to the first 32 bytes, the standard
    // layout for a concatenated secp256k1 keypair (priv first).
    try {
      secp256k1.getPublicKey(first, false);
      return { key: first };
    } catch (e) { /* first half not a valid key either */ }
    return { reason: 'decoded to 64 bytes but neither half is a valid secp256k1 key' };
  }
  return { reason: `decoded to ${buf.length} bytes (not 32/64; not a 64-hex string)` };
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
  // Issue #2283 (live): Sila verifies with eth_account, which uses the Ethereum
  // v convention v = recovery + 27 (i.e. 27 or 28 → 0x1b/0x1c), NOT the bare
  // recovery id 0/1. Signing with v=0/1 produced a 65-byte signature Sila's
  // verifier recovered to the WRONG address, returning 401 "bad signature". The
  // +27 offset is what makes the recovered app address match the app handle.
  const v = ((sig.recovery || 0) + 27).toString(16).padStart(2, '0');
  return r + s + v;
}

/**
 * Derive the 0x-prefixed Ethereum address for a secp256k1 private key.
 *
 * Sila's `crypto: "ETH"` model identifies a wallet by its Ethereum address:
 * keccak256 of the uncompressed public key (64 bytes, prefix byte dropped),
 * last 20 bytes, hex-encoded with an `0x` prefix. This is the `crypto_address`
 * sent in `/register`'s `crypto_entry` and `/register_wallet`'s `wallet` object.
 *
 * @param {string} privHex - wallet private key (hex, optional 0x prefix)
 * @returns {string} 0x-prefixed 40-hex-char address (lowercase)
 */
function _deriveWalletAddress(privHex) {
  const priv = _normalizePrivKey(privHex);
  // Uncompressed public key is 65 bytes: 0x04 || X(32) || Y(32). Drop the prefix.
  const pub = secp256k1.getPublicKey(priv, false).slice(1);
  const hash = keccak_256(pub); // 32 bytes
  const addrBytes = hash.slice(-20);
  let hex = '';
  for (let i = 0; i < addrBytes.length; i++) {
    hex += addrBytes[i].toString(16).padStart(2, '0');
  }
  return `0x${hex}`;
}

/**
 * Generate a fresh secp256k1 wallet keypair for a Sila entity.
 * SANDBOX ONLY — these are throwaway per-test-entity keys, never production
 * banking keys. The private key is returned as 64-char hex (no 0x prefix) so it
 * matches the storage/signing format the rest of the service uses.
 *
 * @returns {{privateKey:string, address:string}}
 */
function _generateWalletKey() {
  const priv = secp256k1.utils.randomPrivateKey(); // Uint8Array(32)
  let privHex = '';
  for (let i = 0; i < priv.length; i++) {
    privHex += priv[i].toString(16).padStart(2, '0');
  }
  return { privateKey: privHex, address: _deriveWalletAddress(privHex) };
}

/**
 * Sign an arbitrary message with the WALLET key and return a 0x-prefixed hex
 * signature — the shape Sila's `/register` `crypto_entry.crypto_signature` and
 * `/register_wallet` `wallet_verification_signature` expect.
 * @param {string} message
 * @param {string} walletKey
 * @returns {string} 0x + 130 hex chars
 */
function _walletSignature(message, walletKey) {
  return `0x${_sign(message, walletKey)}`;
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
      // Issue #2291: a bare "bad signature or app handle" hides WHICH of several
      // very different causes Sila actually reported (invalid signature vs an
      // unknown/unregistered app handle vs a crypto address not registered under
      // the handle). Sila's 401 body carries a specific `message` that is NOT a
      // secret (the signing keys never appear in a Sila response), so append it
      // when present. The leading phrase is preserved verbatim so callers/tests
      // that match /authentication/i keep working.
      const silaDetail = err.response?.data?.message;
      throw new Error(
        'Sila API authentication failed (bad signature or app handle)' +
        (silaDetail ? `: ${silaDetail}` : '')
      );
    }
    if (err.response?.status === 429) {
      throw new Error('Sila API rate limit exceeded');
    }
    // For any other Sila error (e.g. a 400 validation response), surface Sila's
    // own `message` so a failing diagnostic says WHAT Sila rejected. Sila's
    // error body is `{ status, message, ... }` describing the request, not a
    // secret — the signing keys never appear in a Sila response.
    const silaMsg = err.response?.data?.message;
    if (silaMsg) {
      throw new Error(`Sila API error (${err.response.status}) on ${path}: ${silaMsg}`);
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
  // /check_handle is a header-message endpoint: it wants `message: "header_msg"`
  // and the handle under test in the HEADER (user_handle), with the body echoing
  // it too. Sending only a bare body returns a 400 validation error.
  return _signAndPost(
    '/check_handle',
    { message: 'header_msg', user_handle: userHandle },
    { userHandle }
  );
}

/**
 * List valid Sila business types (name + uuid). App-signed, no user key.
 * Used to resolve `business_type`/`business_type_uuid` before a KYB /register.
 * @returns {Promise<Object>} Sila response (business_types array)
 */
async function getBusinessTypes() {
  return _signAndPost('/get_business_types', { message: 'header_msg' });
}

/**
 * List valid NAICS categories/codes. App-signed, no user key.
 * @returns {Promise<Object>} Sila response (naics_categories)
 */
async function getNaicsCategories() {
  return _signAndPost('/get_naics_categories', { message: 'header_msg' });
}

/**
 * Register an INDIVIDUAL entity in Sila (assigns the user_handle you pass) and
 * attach its wallet. App-signed only (no user key needed for /register).
 *
 * The wallet keypair is generated here if not supplied, and its private key is
 * returned to the caller so it can be persisted ENCRYPTED (see persistEntity).
 * The wallet address goes into `crypto_entry`, with a wallet signature over the
 * address string (Sila proves the registrant controls the key).
 *
 * @param {Object} p
 * @param {string} p.userHandle            - desired Sila user_handle
 * @param {string} p.firstName
 * @param {string} p.lastName
 * @param {string} p.email
 * @param {string} p.phone
 * @param {string} p.birthdate             - YYYY-MM-DD
 * @param {string} p.ssn                   - identity_value (SANDBOX test SSN)
 * @param {Object} p.address               - { street_address_1, city, state, postal_code, country }
 * @param {string} [p.walletKey]           - optional existing wallet private key (hex)
 * @returns {Promise<{response:Object, userHandle:string, wallet:{privateKey:string,address:string}}>}
 */
async function registerUser(p = {}) {
  const { userHandle, firstName, lastName, email, phone, birthdate, ssn, address } = p;
  if (!userHandle) throw new Error('userHandle is required to register an individual');
  if (!firstName || !lastName) throw new Error('firstName and lastName are required');

  const walletKey = p.walletKey || _generateWalletKey().privateKey;
  const address0x = _deriveWalletAddress(walletKey);

  const body = {
    message: 'entity_msg',
    address: {
      address_alias: 'primary',
      street_address_1: address?.street_address_1,
      street_address_2: address?.street_address_2,
      city: address?.city,
      state: address?.state,
      postal_code: address?.postal_code,
      country: address?.country || 'US',
    },
    identity: { identity_alias: 'SSN', identity_value: ssn },
    contact: { contact_alias: 'primary', phone, email },
    crypto_entry: {
      crypto_alias: 'default',
      crypto_address: address0x,
      crypto_code: SILA_CRYPTO,
    },
    entity: {
      first_name: firstName,
      last_name: lastName,
      entity_name: `${firstName} ${lastName}`,
      birthdate,
      type: 'individual',
    },
  };

  const response = await _signAndPost('/register', body, { userHandle });
  return { response, userHandle, wallet: { privateKey: walletKey, address: address0x } };
}

/**
 * Register a BUSINESS entity (the SPV) in Sila and attach its wallet. KYB flow.
 * App-signed only for the /register step; member/beneficial-owner certification
 * (businesssignature) is a later phase.
 *
 * @param {Object} p
 * @param {string} p.userHandle            - desired Sila user_handle for the business
 * @param {string} p.entityName
 * @param {string} p.ein                   - identity_value (SANDBOX test EIN)
 * @param {string} [p.businessType]        - e.g. 'corporation' (name OR uuid)
 * @param {string} [p.businessTypeUuid]
 * @param {number} [p.naicsCode]
 * @param {string} [p.doingBusinessAs]
 * @param {string} [p.registrationState]   - 2-char
 * @param {string} [p.email]
 * @param {string} [p.phone]
 * @param {Object} p.address
 * @param {string} [p.walletKey]
 * @returns {Promise<{response:Object, userHandle:string, wallet:{privateKey:string,address:string}}>}
 */
async function registerBusiness(p = {}) {
  const {
    userHandle, entityName, ein, businessType, businessTypeUuid,
    naicsCode, doingBusinessAs, registrationState, email, phone, address,
  } = p;
  if (!userHandle) throw new Error('userHandle is required to register a business');
  if (!entityName) throw new Error('entityName is required for a business entity');

  const walletKey = p.walletKey || _generateWalletKey().privateKey;
  const address0x = _deriveWalletAddress(walletKey);

  const entity = {
    type: 'business',
    entity_name: entityName,
    doing_business_as: doingBusinessAs || entityName,
  };
  if (businessType) entity.business_type = businessType;
  if (businessTypeUuid) entity.business_type_uuid = businessTypeUuid;
  if (naicsCode !== undefined && naicsCode !== null) entity.naics_code = naicsCode;
  if (registrationState) entity.registration_state = registrationState;

  const body = {
    message: 'entity_msg',
    address: {
      address_alias: 'registered',
      street_address_1: address?.street_address_1,
      street_address_2: address?.street_address_2,
      city: address?.city,
      state: address?.state,
      postal_code: address?.postal_code,
      country: address?.country || 'US',
    },
    identity: { identity_alias: 'EIN', identity_value: ein },
    contact: { contact_alias: 'primary', phone, email },
    crypto_entry: {
      crypto_alias: 'default',
      crypto_address: address0x,
      crypto_code: SILA_CRYPTO,
    },
    entity,
  };

  const response = await _signAndPost('/register', body, { userHandle });
  return { response, userHandle, wallet: { privateKey: walletKey, address: address0x } };
}

/**
 * Register an ADDITIONAL wallet for an existing user_handle. User-scoped
 * (usersignature with the provided wallet key). Generates a fresh keypair if
 * none is supplied.
 * @param {string} userHandle
 * @param {string} [walletKey] - existing wallet private key; a new one is minted if omitted
 * @returns {Promise<{response:Object, wallet:{privateKey:string,address:string}}>}
 */
async function registerWallet(userHandle, walletKey) {
  if (!userHandle) throw new Error('userHandle is required');
  const key = walletKey || _generateWalletKey().privateKey;
  const address0x = _deriveWalletAddress(key);
  // Sila wants the wallet to prove control of its key: sign the address string.
  const body = {
    message: 'register_wallet_msg',
    wallet: { blockchain_address: address0x, blockchain_network: 'ETH', nickname: 'default' },
    wallet_verification_signature: _walletSignature(address0x, key),
  };
  const response = await _signAndPost('/register_wallet', body, { userHandle, userKey: key });
  return { response, wallet: { privateKey: key, address: address0x } };
}

/**
 * Start KYC/KYB verification for a registered user_handle. User-scoped.
 * In SANDBOX, Sila auto-advances a test entity to a passed state shortly after.
 * @param {string} userHandle
 * @param {string} walletKey  - the entity's wallet private key (for usersignature)
 * @param {string} [kycLevel] - omit for KYB; default KYC-STANDARD for individuals
 * @returns {Promise<Object>} Sila response
 */
async function requestKyc(userHandle, walletKey, kycLevel) {
  if (!userHandle) throw new Error('userHandle is required');
  if (!walletKey) throw new Error('walletKey is required to sign request_kyc');
  const body = { message: 'header_msg' };
  if (kycLevel) body.kyc_level = kycLevel;
  return _signAndPost('/request_kyc', body, { userHandle, userKey: walletKey });
}

/**
 * Poll KYC/KYB status for a user_handle. User-scoped.
 * @param {string} userHandle
 * @param {string} walletKey - the entity's wallet private key (for usersignature)
 * @returns {Promise<Object>} Sila response incl. verification_status / entity_type
 */
async function checkKyc(userHandle, walletKey) {
  if (!userHandle) throw new Error('userHandle is required');
  if (!walletKey) throw new Error('walletKey is required to sign check_kyc');
  return _signAndPost('/check_kyc', { message: 'header_msg' }, { userHandle, userKey: walletKey });
}

/**
 * Persist a Sila entity (user_handle + wallet) against an OpenCap user/company,
 * mirroring Mercury's `integrations` provider rows. The wallet PRIVATE KEY is
 * ENCRYPTED at rest (AES-256-GCM via ENCRYPTION_KEY); it is never returned by
 * any read path. One row per Sila entity.
 *
 * @param {Object} p
 * @param {string} p.userId
 * @param {string} [p.companyId]
 * @param {string} p.userHandle
 * @param {string} p.walletAddress
 * @param {string} p.walletPrivateKey - plaintext hex; encrypted before storage
 * @param {string} p.entityType       - 'individual' | 'business'
 * @param {string} [p.opencapEntityId]- the OpenCap SPV/stakeholder this maps to
 * @returns {Promise<Object>} the stored row (WITHOUT any key material)
 */
async function persistEntity(p = {}) {
  const enc = encryptTokenForStorageWithStatus(p.walletPrivateKey);
  const row = {
    userId: p.userId,
    companyId: p.companyId || null,
    provider: SILA_PROVIDER,
    userHandle: p.userHandle,
    walletAddress: p.walletAddress,
    walletPrivateKey: enc.value,
    walletKeyEncrypted: enc.encrypted,
    entityType: p.entityType,
    opencapEntityId: p.opencapEntityId || null,
    connectedAt: new Date().toISOString(),
  };
  await zerodbService.insertRow(INTEGRATIONS_TABLE, row);
  // Never leak key material to callers.
  const { walletPrivateKey, walletKeyEncrypted, ...safe } = row;
  return safe;
}

/**
 * Load a persisted Sila entity by user_handle and return the DECRYPTED wallet
 * private key for signing user-scoped calls. INTERNAL — callers must not expose
 * the returned privateKey in any HTTP response.
 * @param {string} userHandle
 * @param {Object} [filter] - extra constraints, e.g. { userId } for tenancy
 * @returns {Promise<Object|null>} { userHandle, walletAddress, walletPrivateKey, entityType, ... } or null
 */
async function getEntity(userHandle, filter = {}) {
  const result = await zerodbService.queryRows(
    INTEGRATIONS_TABLE,
    { provider: SILA_PROVIDER, userHandle, ...filter },
    { limit: 1 }
  );
  const rows = result?.data || [];
  if (rows.length === 0) return null;
  const record = rows[0].row_data || {};
  return {
    userHandle: record.userHandle,
    walletAddress: record.walletAddress,
    walletPrivateKey: decryptStoredToken(record.walletPrivateKey),
    entityType: record.entityType,
    userId: record.userId,
    companyId: record.companyId,
    opencapEntityId: record.opencapEntityId || null,
    connectedAt: record.connectedAt || null,
  };
}

/**
 * The Ethereum address derived from the configured app private key. This is the
 * address Sila's verifier recovers from the authsignature and matches against
 * the app handle's registered crypto address. It is PUBLIC (derived from the
 * public key — not a secret), so a diagnostic can safely report it to confirm
 * the deployed key matches the address registered on the Sila app. Returns null
 * if no key is configured (never throws — this is for diagnostics).
 * @returns {string|null}
 */
function _appAddress() {
  const appKey = process.env.SILA_PRIVATE_KEY;
  if (!appKey) return null;
  try {
    return _deriveWalletAddress(appKey);
  } catch (e) {
    return null;
  }
}

/**
 * Make ONE real signed sandbox call to prove auth + signing work end to end.
 * Does NOT throw on a Sila error — returns a structured result so a caller
 * (e.g. a thin authed status endpoint) can report health without a 500.
 *
 * Issue #2291: also reports `appAddress` — the Ethereum address derived from the
 * configured app key. Sila recovers exactly this address from the signature and
 * matches it to the app handle; surfacing it lets a failing /sila/status prove
 * whether the deployed key's address is the one registered on the Sila app,
 * which a "bad signature" error alone cannot tell apart from a wrong signature.
 * The address is public (not a secret).
 *
 * @returns {Promise<{ok:boolean, env:string, baseUrl:string, appHandle?:string, appAddress?:string, status?:string, error?:string}>}
 */
async function ping() {
  const baseUrl = _getBaseUrl();
  const base = {
    env: process.env.SILA_ENV,
    baseUrl,
    appHandle: process.env.SILA_APP_HANDLE || null,
    appAddress: _appAddress(),
  };
  try {
    // check_handle for an arbitrary probe handle is a safe, side-effect-free
    // app-signed call that still exercises the full sign-and-POST path.
    const res = await checkHandle(`ocs-ping-${Date.now()}`);
    return { ok: true, ...base, status: res?.status };
  } catch (err) {
    return { ok: false, ...base, error: err.message };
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
  // Issue #2283: register + KYC/KYB + persistence.
  getBusinessTypes,
  getNaicsCategories,
  registerUser,
  registerBusiness,
  registerWallet,
  requestKyc,
  checkKyc,
  persistEntity,
  getEntity,
  // Internals exposed for tests / later phases.
  _sign,
  _buildHeader,
  _signAndPost,
  _getBaseUrl,
  _assertSandbox,
  _deriveWalletAddress,
  _generateWalletKey,
  _walletSignature,
  _resetRateLimiter,
  _getRateLimitRemaining,
  _getRateLimitStatus,
};
