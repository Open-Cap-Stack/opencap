/**
 * x402 Payment Verification and On-Chain Settlement
 *
 * Implements the resource-server half of the x402 "exact" scheme on EVM,
 * replacing the 501 stub middleware/x402PaymentMiddleware.js previously
 * returned for any request carrying an `X-Payment` header.
 *
 * HOW THE "exact" SCHEME ACTUALLY WORKS
 *
 * The client does not send funds. It sends a SIGNED AUTHORIZATION: an
 * EIP-3009 `TransferWithAuthorization` message, signed as EIP-712 typed data
 * against the token contract's own domain separator, saying "the holder of
 * `from` authorizes moving exactly `value` of this token to `to`, valid
 * between `validAfter` and `validBefore`, once, under this `nonce`".
 *
 * Nobody can move the funds except by submitting that authorization to the
 * token contract, and the contract itself enforces single use by recording
 * the nonce. So the resource server's job splits cleanly in two:
 *
 *   VERIFY  (off-chain, no network): recompute the EIP-712 digest from our
 *           OWN required terms, recover the signer, and require it to equal
 *           the claimed `from`. Because the digest is rebuilt from our terms
 *           rather than copied from the payload, a payload that misstates
 *           the recipient or the amount recovers a different address and is
 *           rejected — there is no separate "do the fields match?" step that
 *           could be forgotten or bypassed.
 *
 *   SETTLE  (on-chain): submit `transferWithAuthorization(...)` to the token
 *           contract from a funded relayer key, then wait for a receipt.
 *           Only a mined, status-1 receipt counts as settled.
 *
 * WHY WE SELF-FACILITATE RATHER THAN CALL A FACILITATOR
 *
 * x402 lets a resource server delegate verify/settle to a facilitator over
 * HTTP. The public facilitator at https://x402.org/facilitator is
 * TESTNET-ONLY — its /supported lists eip155:84532 (Base Sepolia) and it
 * answers a Base-mainnet verify with "No facilitator registered for scheme:
 * exact and network: base". Mainnet would mean Coinbase CDP (API keys, KYT/
 * OFAC) or another provider. Self-facilitation — verifying locally and
 * submitting the transaction ourselves — is a first-class documented pattern
 * and is what this module does, so the settlement path has no third-party
 * dependency and no external compliance layer deciding our payments.
 *
 * SECURITY INVARIANTS — do not relax these
 *
 *  1. NEVER fabricate settlement. settlePayment() returns settled:true only
 *     after a receipt with status 1. Every other path — bad signature, RPC
 *     failure, timeout, reverted tx — returns failure. An unreachable RPC is
 *     a failure, never a pass.
 *
 *  2. Verification compares against OUR terms, never the payload's. The
 *     payload's own to/value/asset are cross-checked only to produce a
 *     clearer error; the digest that decides validity is built from
 *     config/x402.js. See buildTransferAuthorizationDigest().
 *
 *  3. PAYMENT IS NOT AUTHENTICATION. Nothing here grants a role, sets
 *     req.user, or widens company scope. This module answers exactly one
 *     question — "was this payment really authorized and really settled?"
 *     The caller still owns authorization entirely.
 *
 *  4. Replay protection is layered. The token contract is the authority (it
 *     reverts on a spent nonce), queried via authorizationState() before we
 *     spend gas. The in-process cache is a cheap pre-filter that also stops
 *     two concurrent requests racing one authorization; it is per-process and
 *     therefore NOT a cross-replica guarantee. The chain is. Never drop the
 *     on-chain submission on the theory that the cache suffices.
 *
 *     There is one window where the cache is the ONLY layer that knows, and
 *     it is the reason #1857 mattered: authorizationState() cannot see an
 *     UNMINED transaction, so between broadcast and inclusion the chain-side
 *     check answers "unused" for an authorization that is about to be spent.
 *     Hence settlePayment() keeps a nonce claimed once broadcast, and
 *     releases it only for failures that provably moved nothing. Releasing a
 *     broadcast nonce defeats both layers at once.
 *
 * Wire format verified against x402-foundation/x402: base64(JSON) X-Payment
 * header, v1 payload {x402Version, scheme, network, payload:{signature,
 * authorization}}; EIP-712 domain name/version for Base USDC are "USD Coin"
 * and "2", confirmed by reproducing the live DOMAIN_SEPARATOR().
 */

const x402Config = require('../config/x402');
const evm = require('./evmPrimitives');

/* ------------------------------------------------------------------ *
 * EIP-712 / EIP-3009 constants
 * ------------------------------------------------------------------ */

/**
 * EIP-712 domain typehash. The domain pins a signature to one contract on
 * one chain, so an authorization for USDC on Base cannot be replayed against
 * a different token or a testnet deployment.
 */
const EIP712_DOMAIN_TYPEHASH = evm.keccak256(
  Buffer.from(
    'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
  )
);

/**
 * EIP-3009 TransferWithAuthorization typehash. Equals the published constant
 * 0x7c7c6cdb...2267, which Base USDC itself returns from
 * TRANSFER_WITH_AUTHORIZATION_TYPEHASH(). Field ORDER is part of the hash —
 * it is from,to,value,validAfter,validBefore,nonce and is NOT alphabetical.
 * Reordering silently changes every digest.
 */
const TRANSFER_WITH_AUTHORIZATION_TYPEHASH = evm.keccak256(
  Buffer.from(
    'TransferWithAuthorization(address from,address to,uint256 value,'
    + 'uint256 validAfter,uint256 validBefore,bytes32 nonce)'
  )
);

/** EIP-3009's transfer entrypoint, v/r/s form. Selector 0xe3ee160e. */
const TRANSFER_WITH_AUTHORIZATION_SIGNATURE =
  'transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)';

/** EIP-3009's nonce-state view: true == already used or cancelled. Selector 0xe94a0102. */
const AUTHORIZATION_STATE_SIGNATURE = 'authorizationState(address,bytes32)';

/**
 * EIP-712 domain `name`/`version` of the token being paid in.
 *
 * NOT free choices: they must byte-for-byte equal what the token contract
 * reports, because the contract recomputes the digest with its own values.
 * For Circle's USDC (FiatTokenV2_2) on Base mainnet these are "USD Coin"
 * and "2" — confirmed by reproducing the contract's live DOMAIN_SEPARATOR().
 *
 * Note the x402 spec's worked examples show name "USDC", but those are
 * Base SEPOLIA, whose token genuinely is named "USDC". Using "USDC" on
 * mainnet yields a wrong domain separator and every signature fails to
 * verify with no obvious clue why — hence the explicit comment and the
 * env override for other assets or testnet deployments.
 */
const TOKEN_DOMAIN_NAME = process.env.X402_ASSET_DOMAIN_NAME || 'USD Coin';
const TOKEN_DOMAIN_VERSION = process.env.X402_ASSET_DOMAIN_VERSION || '2';

/**
 * Max hex characters in an EOA signature: 65 bytes == 130 hex chars.
 *
 * Anything longer is a smart-contract-wallet signature (EIP-1271, possibly
 * EIP-6492-wrapped). Those are NOT ECDSA signatures and cannot be recovered
 * to an address off-chain — validating one requires calling the wallet
 * contract. We reject them with a specific error rather than attempting a
 * recovery that would produce a meaningless address.
 */
const MAX_EOA_SIGNATURE_HEX_LENGTH = 130;

/* ------------------------------------------------------------------ *
 * Settlement tuning
 * ------------------------------------------------------------------ */

/** Canonical public Base mainnet RPC. Verified live (eth_chainId -> 0x2105). */
const DEFAULT_BASE_RPC_URL = 'https://mainnet.base.org';

/** How long to wait for a settlement receipt before giving up. */
const RECEIPT_TIMEOUT_MS = Number(process.env.X402_SETTLEMENT_TIMEOUT_MS || 60000);
/** Gap between receipt polls. Base blocks are ~2s. */
const RECEIPT_POLL_INTERVAL_MS = Number(process.env.X402_RECEIPT_POLL_MS || 2000);
/** Gas ceiling for transferWithAuthorization (~80-120k typical). */
const SETTLEMENT_GAS_LIMIT = BigInt(process.env.X402_SETTLEMENT_GAS_LIMIT || 200000);

/** Bound on cache size, so a flood of distinct nonces cannot grow it unboundedly. */
const NONCE_CACHE_MAX_ENTRIES = 10000;

/** Reject an authorization whose validity window is implausibly long. */
const MAX_VALIDITY_WINDOW_SECONDS = Number(
  process.env.X402_MAX_VALIDITY_WINDOW_SECONDS || 86400
);

/**
 * Clock-skew tolerance on the validity window, in seconds.
 *
 * x402 clients pad expiry by a few seconds to survive network round-trips;
 * without matching slack here, a payment signed moments before its window
 * opens (or checked moments after it closes) fails for no real reason.
 */
const VALIDITY_CLOCK_SKEW_SECONDS = Number(
  process.env.X402_VALIDITY_CLOCK_SKEW_SECONDS || 10
);

/**
 * How long a seen nonce stays cached.
 *
 * Must exceed the longest authorization window we accept, so a replay cannot
 * simply wait out the cache and re-present an authorization that still
 * verifies.
 *
 * Issue #1860: that invariant was stated here as a comment and violated by
 * the defaults. The TTL was `3600000` (1 hour, in MILLIseconds) while
 * MAX_VALIDITY_WINDOW_SECONDS was `86400` (24 hours, in SECONDS) — two
 * hand-maintained constants in different units, which is how the inversion
 * read as correct. For 23 hours an authorization re-verified cleanly with
 * nothing but the on-chain check between it and a second settlement.
 *
 * So it is now DERIVED from the window it has to cover rather than set
 * alongside it. The point is not only to fix the default: an operator raising
 * X402_MAX_VALIDITY_WINDOW_SECONDS can no longer silently shrink the
 * protection relative to what verifyPayment accepts, because the floor moves
 * with it. An explicit X402_NONCE_CACHE_TTL_MS is still honored, but only to
 * LENGTHEN — a shorter value would re-open exactly this gap.
 */
const NONCE_CACHE_TTL_FLOOR_MS = (MAX_VALIDITY_WINDOW_SECONDS + VALIDITY_CLOCK_SKEW_SECONDS) * 1000;
const NONCE_CACHE_TTL_MS = Math.max(
  NONCE_CACHE_TTL_FLOOR_MS,
  Number(process.env.X402_NONCE_CACHE_TTL_MS) || 0
);

/* ------------------------------------------------------------------ *
 * Replay cache — mirrors authMiddleware.js's in-memory blacklist pattern
 * ------------------------------------------------------------------ */

/**
 * Authorizations this process has already claimed, keyed `from:nonce` (the
 * pair the token contract itself keys on) -> expiry timestamp.
 *
 * Deliberately in-process, matching the token blacklist and user cache in
 * middleware/authMiddleware.js. See invariant 4.
 */
const seenNonces = new Map();

/** Drop expired entries. Returns how many were removed. */
function purgeExpiredNonces(now = Date.now()) {
  let purged = 0;
  for (const [key, expiresAt] of seenNonces) {
    if (expiresAt <= now) {
      seenNonces.delete(key);
      purged += 1;
    }
  }
  return purged;
}

// Periodic purge so a long-idle process does not hold nonces forever.
// unref() so this timer never keeps the event loop (or a Jest run) alive.
const noncePurgeTimer = setInterval(() => purgeExpiredNonces(), 600000);
if (noncePurgeTimer && typeof noncePurgeTimer.unref === 'function') {
  noncePurgeTimer.unref();
}

/** Cache key. Lowercased so checksum casing cannot yield two entries for one authorization. */
function nonceKey(from, nonce) {
  return `${String(from).toLowerCase()}:${String(nonce).toLowerCase()}`;
}

/**
 * Whether this authorization has already been claimed in this process.
 * @returns {boolean}
 */
function isNonceSeen(from, nonce) {
  const key = nonceKey(from, nonce);
  const expiresAt = seenNonces.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= Date.now()) {
    seenNonces.delete(key);
    return false;
  }
  return true;
}

/**
 * Claim an authorization nonce.
 *
 * Atomic test-and-set: returns false when already claimed. Two concurrent
 * requests bearing the same authorization cannot both get true, so only one
 * ever reaches the chain. (Node is single-threaded, so the get-then-set
 * below cannot interleave.)
 *
 * @returns {boolean} true when this caller claimed it.
 */
function claimNonce(from, nonce) {
  if (isNonceSeen(from, nonce)) return false;
  if (seenNonces.size >= NONCE_CACHE_MAX_ENTRIES) {
    purgeExpiredNonces();
    if (seenNonces.size >= NONCE_CACHE_MAX_ENTRIES) {
      // Evict the soonest-expiring entry rather than refuse service. Safe:
      // the chain still rejects a genuine replay.
      let oldestKey;
      let oldestExpiry = Infinity;
      for (const [key, expiresAt] of seenNonces) {
        if (expiresAt < oldestExpiry) {
          oldestExpiry = expiresAt;
          oldestKey = key;
        }
      }
      if (oldestKey !== undefined) seenNonces.delete(oldestKey);
    }
  }
  seenNonces.set(nonceKey(from, nonce), Date.now() + NONCE_CACHE_TTL_MS);
  return true;
}

/**
 * Release a claimed nonce, for when settlement failed for a reason that is
 * NOT double-spend (RPC error, timeout) so a retry is legitimate.
 */
function releaseNonce(from, nonce) {
  seenNonces.delete(nonceKey(from, nonce));
}

/** Test seam: empty the replay cache. */
function resetNonceCache() {
  seenNonces.clear();
}

/* ------------------------------------------------------------------ *
 * Payload parsing
 * ------------------------------------------------------------------ */

/**
 * Decode an `X-Payment` header into a payment payload object.
 *
 * The reference x402 client sends base64(JSON) with the standard alphabet
 * and `=` padding. Raw JSON is also accepted because hand-rolled agents send
 * it, and accepting both costs nothing — a payload that decodes but lies
 * still fails signature verification.
 *
 * @param {string} headerValue
 * @returns {{ok: true, payload: Object}|{ok: false, code: string, message: string}}
 */
function decodePaymentHeader(headerValue) {
  if (typeof headerValue !== 'string' || headerValue.trim().length === 0) {
    return {
      ok: false,
      code: 'PAYMENT_PAYLOAD_MISSING',
      message: 'X-Payment header is empty.',
    };
  }
  const raw = headerValue.trim();

  const candidates = [];
  // base64 (standard or URL-safe alphabet) first — the reference encoding.
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) {
    try {
      const decoded = Buffer.from(raw, 'base64').toString('utf8');
      if (decoded.trim().startsWith('{')) candidates.push(decoded);
    } catch (err) {
      // Not base64 after all; fall through to raw JSON.
    }
  }
  if (raw.startsWith('{')) candidates.push(raw);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, payload: parsed };
      }
    } catch (err) {
      // Try the next candidate.
    }
  }

  return {
    ok: false,
    code: 'PAYMENT_PAYLOAD_MALFORMED',
    message:
      'X-Payment header could not be decoded as JSON (base64-encoded or raw). '
      + 'Expected an x402 "exact" scheme payment payload.',
  };
}

/**
 * Pull the EIP-3009 authorization and signature out of a payment payload.
 *
 * Tolerates the shapes real x402 payloads arrive in:
 *   v1:        { x402Version, scheme, network, payload: { signature, authorization } }
 *   v2:        { x402Version, accepted: {...}, payload: { signature, authorization } }
 *   flattened: { signature, authorization }
 * plus snake_case spellings (`valid_after`) alongside camelCase, since SDKs
 * in different languages disagree.
 *
 * Shape tolerance is safe: everything extracted is then checked against a
 * digest rebuilt from our own terms, so a wrong value cannot verify.
 *
 * @param {Object} payload
 * @returns {{ok: true, authorization: Object, signature: string, declared: Object}
 *          |{ok: false, code: string, message: string}}
 */
function extractAuthorization(payload) {
  const inner = payload.payload && typeof payload.payload === 'object'
    ? payload.payload
    : payload;

  const rawAuth = inner.authorization && typeof inner.authorization === 'object'
    ? inner.authorization
    : null;
  if (!rawAuth) {
    return {
      ok: false,
      code: 'PAYMENT_AUTHORIZATION_MISSING',
      message:
        'Payment payload carries no EIP-3009 authorization object. The x402 '
        + '"exact" scheme requires payload.authorization with from/to/value/'
        + 'validAfter/validBefore/nonce, plus payload.signature.',
    };
  }

  const signature = inner.signature || inner.sig;
  if (typeof signature !== 'string' || signature.length === 0) {
    return {
      ok: false,
      code: 'PAYMENT_SIGNATURE_MISSING',
      message: 'Payment payload carries no signature over the authorization.',
    };
  }

  const pick = (...names) => {
    for (const name of names) {
      if (rawAuth[name] !== undefined && rawAuth[name] !== null) return rawAuth[name];
    }
    return undefined;
  };

  const authorization = {
    from: pick('from'),
    to: pick('to'),
    value: pick('value', 'amount'),
    validAfter: pick('validAfter', 'valid_after'),
    validBefore: pick('validBefore', 'valid_before'),
    nonce: pick('nonce'),
  };

  const missing = Object.entries(authorization)
    .filter(([, value]) => value === undefined)
    .map(([key]) => key);
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'PAYMENT_AUTHORIZATION_INCOMPLETE',
      message: `Authorization is missing required field(s): ${missing.join(', ')}.`,
    };
  }

  const accepted = payload.accepted && typeof payload.accepted === 'object'
    ? payload.accepted
    : {};

  // Terms the payload CLAIMS. Used for clearer errors only — never to build
  // the digest. See invariant 2.
  const declared = {
    scheme: payload.scheme || accepted.scheme,
    network: payload.network || accepted.network,
    asset: payload.asset || accepted.asset || inner.asset,
    x402Version: payload.x402Version || payload.x402_version,
  };

  return { ok: true, authorization, signature, declared };
}

/* ------------------------------------------------------------------ *
 * Verification
 * ------------------------------------------------------------------ */

/**
 * The terms a payment MUST match, read from config/x402.js at call time.
 * This is the single source of truth; nothing from the request contributes.
 *
 * @returns {{payTo: string, assetAddress: string, amountAtomic: string, chainId: number}}
 */
function buildRequiredTerms() {
  return {
    payTo: x402Config.getPlatformWallet(),
    assetAddress: x402Config.TERMS.assetAddress,
    amountAtomic: x402Config.TERMS.amountAtomic,
    chainId: x402Config.TERMS.chainId,
  };
}

/**
 * Compute the token contract's EIP-712 domain separator.
 *
 * `name` and `version` are `string` members, which EIP-712 encodes as
 * keccak256 of their contents; chainId and verifyingContract encode as plain
 * 32-byte words.
 *
 * @returns {Buffer} 32 bytes.
 */
function buildDomainSeparator({ chainId, assetAddress }) {
  return evm.hashStruct(EIP712_DOMAIN_TYPEHASH, [
    evm.keccak256(Buffer.from(TOKEN_DOMAIN_NAME, 'utf8')),
    evm.keccak256(Buffer.from(TOKEN_DOMAIN_VERSION, 'utf8')),
    evm.encodeUint256(chainId, 'chainId'),
    evm.encodeAddress(assetAddress, 'verifyingContract'),
  ]);
}

/**
 * Compute the exact digest a wallet signs for this authorization.
 *
 * `to` and `value` come from OUR terms, not from the payload. A payload
 * naming a different recipient or amount therefore produces a digest its
 * signature cannot match — invariant 2 made structural rather than relying
 * on a comparison step someone could later remove.
 *
 * @param {Object} authorization
 * @param {Object} terms
 * @returns {Buffer} 32-byte EIP-712 digest.
 */
function buildTransferAuthorizationDigest(authorization, terms) {
  const structHash = evm.hashStruct(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, [
    evm.encodeAddress(authorization.from, 'authorization.from'),
    evm.encodeAddress(terms.payTo, 'required pay_to'),
    evm.encodeUint256(terms.amountAtomic, 'required amount'),
    evm.encodeUint256(authorization.validAfter, 'authorization.validAfter'),
    evm.encodeUint256(authorization.validBefore, 'authorization.validBefore'),
    evm.encodeBytes32(authorization.nonce, 'authorization.nonce'),
  ]);
  return evm.eip712Digest(buildDomainSeparator(terms), structHash);
}

/**
 * Whether a declared network string names the chain we settle on.
 * Accepts the bare name ("base"), CAIP-2 ("eip155:8453") and the bare chain
 * id, since x402 v1 and v2 payloads use different forms.
 */
function isAcceptableNetwork(network) {
  const value = String(network).toLowerCase().trim();
  const chainId = String(x402Config.TERMS.chainId);
  return (
    value === x402Config.TERMS.network
    || value === `eip155:${chainId}`
    || value === chainId
  );
}

/** Whether a declared asset names the token we price in (symbol or contract address). */
function isAcceptableAsset(asset) {
  const value = String(asset).trim();
  return (
    value.toLowerCase() === String(x402Config.TERMS.asset).toLowerCase()
    || evm.addressesEqual(value, x402Config.TERMS.assetAddress)
  );
}

/**
 * Verify an x402 payment authorization completely off-chain.
 *
 * Order matters for error quality: configuration, then decoding, then
 * declared-terms sanity, then the authorization's own fields, then replay,
 * then the decisive signature check. No network access, so this is cheap
 * enough to run on every request.
 *
 * @param {string} paymentHeader Raw `X-Payment` header value.
 * @param {{now?: number}} [options] `now` in ms, for deterministic tests.
 * @returns {{valid: true, authorization: Object, signature: string, payer: string,
 *            digest: Buffer, terms: Object}
 *          |{valid: false, code: string, message: string}}
 */
function verifyPayment(paymentHeader, options = {}) {
  const nowSeconds = Math.floor((options.now || Date.now()) / 1000);
  const terms = buildRequiredTerms();

  // A payment to the placeholder wallet is unspendable. Refuse rather than
  // let an agent sign funds away to an address nobody controls.
  if (!x402Config.isPlatformWalletConfigured()) {
    return {
      valid: false,
      code: 'PAYMENT_WALLET_NOT_CONFIGURED',
      message:
        'This deployment has no real x402 platform wallet configured, so payments '
        + 'cannot be accepted. Set X402_PLATFORM_WALLET_ADDRESS.',
    };
  }

  const decoded = decodePaymentHeader(paymentHeader);
  if (!decoded.ok) {
    return { valid: false, code: decoded.code, message: decoded.message };
  }

  const extracted = extractAuthorization(decoded.payload);
  if (!extracted.ok) {
    return { valid: false, code: extracted.code, message: extracted.message };
  }
  const { authorization, signature, declared } = extracted;

  // Declared scheme/network/asset. Rejected only when explicitly WRONG, not
  // when absent, since the flattened payload shape omits them.
  if (declared.scheme && declared.scheme !== x402Config.TERMS.scheme) {
    return {
      valid: false,
      code: 'PAYMENT_SCHEME_UNSUPPORTED',
      message:
        `Unsupported payment scheme "${declared.scheme}"; this resource settles under `
        + `"${x402Config.TERMS.scheme}".`,
    };
  }
  if (declared.network && !isAcceptableNetwork(declared.network)) {
    return {
      valid: false,
      code: 'PAYMENT_NETWORK_UNSUPPORTED',
      message:
        `Unsupported settlement network "${declared.network}"; this resource settles on `
        + `"${x402Config.TERMS.network}" (chain ${terms.chainId}).`,
    };
  }
  if (declared.asset && !isAcceptableAsset(declared.asset)) {
    return {
      valid: false,
      code: 'PAYMENT_ASSET_UNSUPPORTED',
      message:
        `Unsupported asset "${declared.asset}"; this resource is priced in `
        + `${x402Config.TERMS.asset} (${terms.assetAddress}).`,
    };
  }

  if (!evm.isAddress(authorization.from)) {
    return {
      valid: false,
      code: 'PAYMENT_PAYER_INVALID',
      message: 'authorization.from is not a valid EVM address.',
    };
  }
  if (!evm.addressesEqual(authorization.to, terms.payTo)) {
    return {
      valid: false,
      code: 'PAYMENT_RECIPIENT_MISMATCH',
      message:
        `authorization.to (${authorization.to}) is not this resource's payment address `
        + `(${terms.payTo}).`,
    };
  }

  let declaredValue;
  try {
    declaredValue = BigInt(authorization.value);
  } catch (err) {
    return {
      valid: false,
      code: 'PAYMENT_AMOUNT_INVALID',
      message: 'authorization.value is not an integer amount.',
    };
  }
  // "exact" scheme: precisely the price. Overpaying is also a mismatch —
  // the signed value is what actually moves, so we must not silently take
  // more than we advertised.
  if (declaredValue !== BigInt(terms.amountAtomic)) {
    return {
      valid: false,
      code: 'PAYMENT_AMOUNT_MISMATCH',
      message:
        `authorization.value (${authorization.value}) does not equal the required `
        + `${terms.amountAtomic} atomic units (${x402Config.TERMS.amountDecimal} `
        + `${x402Config.TERMS.asset}). The "exact" scheme requires the precise amount.`,
    };
  }

  let validAfter;
  let validBefore;
  try {
    validAfter = BigInt(authorization.validAfter);
    validBefore = BigInt(authorization.validBefore);
  } catch (err) {
    return {
      valid: false,
      code: 'PAYMENT_VALIDITY_INVALID',
      message: 'authorization.validAfter/validBefore are not integer timestamps.',
    };
  }
  if (validBefore <= validAfter) {
    return {
      valid: false,
      code: 'PAYMENT_VALIDITY_INVALID',
      message: 'authorization.validBefore must be after validAfter.',
    };
  }
  const skew = BigInt(VALIDITY_CLOCK_SKEW_SECONDS);
  if (BigInt(nowSeconds) + skew < validAfter) {
    return {
      valid: false,
      code: 'PAYMENT_NOT_YET_VALID',
      message: `Authorization is not valid until ${validAfter} (now ${nowSeconds}).`,
    };
  }
  if (BigInt(nowSeconds) - skew >= validBefore) {
    return {
      valid: false,
      code: 'PAYMENT_EXPIRED',
      message: `Authorization expired at ${validBefore} (now ${nowSeconds}).`,
    };
  }
  // An authorization valid for years is a standing withdrawal right that
  // would sit replayable in logs long after the request it paid for.
  if (validBefore - validAfter > BigInt(MAX_VALIDITY_WINDOW_SECONDS)) {
    return {
      valid: false,
      code: 'PAYMENT_VALIDITY_WINDOW_TOO_LONG',
      message:
        `Authorization validity window exceeds the ${MAX_VALIDITY_WINDOW_SECONDS}s maximum `
        + 'this resource accepts.',
    };
  }

  let nonceBuffer;
  try {
    nonceBuffer = evm.encodeBytes32(authorization.nonce, 'authorization.nonce');
  } catch (err) {
    return {
      valid: false,
      code: 'PAYMENT_NONCE_INVALID',
      message: 'authorization.nonce must be a 32-byte hex value.',
    };
  }
  if (nonceBuffer.equals(Buffer.alloc(32))) {
    return {
      valid: false,
      code: 'PAYMENT_NONCE_INVALID',
      message: 'authorization.nonce must not be zero.',
    };
  }

  // Smart-contract-wallet signatures (EIP-1271/6492) are not ECDSA and
  // cannot be recovered off-chain. Reject explicitly rather than recover a
  // meaningless address from the first 65 bytes.
  const signatureHexLength = signature.replace(/^0x/i, '').length;
  if (signatureHexLength > MAX_EOA_SIGNATURE_HEX_LENGTH) {
    return {
      valid: false,
      code: 'PAYMENT_SIGNATURE_UNSUPPORTED',
      message:
        'Payment signature is longer than a 65-byte EOA signature, indicating a '
        + 'smart-contract wallet (EIP-1271/EIP-6492). Those require on-chain '
        + 'validation and are not supported by this resource yet; pay from an '
        + 'externally-owned account.',
    };
  }

  if (isNonceSeen(authorization.from, authorization.nonce)) {
    return {
      valid: false,
      code: 'PAYMENT_ALREADY_USED',
      message:
        'This payment authorization has already been used. Each x402 payment requires '
        + 'a fresh EIP-3009 nonce.',
    };
  }

  // The decisive check. The digest is rebuilt from OUR terms, so this one
  // comparison proves the payer signed, AND signed for exactly the recipient
  // and amount we require.
  let digest;
  let recovered;
  try {
    digest = buildTransferAuthorizationDigest(authorization, terms);
    recovered = evm.recoverAddressFromSignature(digest, signature);
  } catch (err) {
    return {
      valid: false,
      code: 'PAYMENT_SIGNATURE_MALFORMED',
      message: `Payment signature could not be processed: ${err.message}`,
    };
  }

  if (!evm.addressesEqual(recovered, authorization.from)) {
    return {
      valid: false,
      code: 'PAYMENT_SIGNATURE_INVALID',
      message:
        'Payment signature does not recover to the declared payer for the required '
        + 'payment terms. The authorization must be signed by authorization.from over '
        + "this resource's exact recipient, amount and asset.",
    };
  }

  return {
    valid: true,
    // Normalized to our terms: these are the values that will be submitted.
    authorization: { ...authorization, to: terms.payTo, value: terms.amountAtomic },
    signature,
    payer: recovered,
    digest,
    terms,
  };
}

/* ------------------------------------------------------------------ *
 * On-chain settlement
 * ------------------------------------------------------------------ */

/** The Base RPC endpoint used for settlement. Read at call time. */
function getRpcUrl() {
  return (process.env.BASE_RPC_URL || '').trim() || DEFAULT_BASE_RPC_URL;
}

/** The relayer private key that signs settlement transactions, if configured. */
function getSettlementKey() {
  return (process.env.X402_SETTLEMENT_PRIVATE_KEY || '').trim();
}

/**
 * Whether this deployment can actually settle on-chain.
 *
 * Settlement needs BOTH a real receiving wallet and a funded relayer key for
 * gas. Without the key we can still fully VERIFY a payment but must not
 * claim it settled — health checks and the middleware use this to stay
 * honest about which half is live.
 *
 * @returns {boolean}
 */
function isSettlementConfigured() {
  return x402Config.isPlatformWalletConfigured() && getSettlementKey().length > 0;
}

/**
 * One JSON-RPC call against the Base endpoint.
 *
 * axios is already a dependency and is what the rest of this repo uses for
 * outbound HTTP. Required lazily so suites that never settle need not stub it.
 *
 * @param {string} method
 * @param {Array} params
 * @returns {Promise<*>} The `result` field.
 * @throws when unreachable or on a JSON-RPC error.
 */
async function rpcCall(method, params) {
  // eslint-disable-next-line global-require
  const axios = require('axios');
  const response = await axios.post(
    getRpcUrl(),
    { jsonrpc: '2.0', id: Date.now(), method, params },
    { timeout: 15000, headers: { 'Content-Type': 'application/json' } }
  );
  const body = response && response.data;
  if (!body) throw new Error(`RPC ${method} returned an empty response`);
  if (body.error) {
    const detail = body.error.message || JSON.stringify(body.error);
    throw new Error(`RPC ${method} failed: ${detail}`);
  }
  if (body.result === undefined) {
    throw new Error(`RPC ${method} returned no result`);
  }
  return body.result;
}

/**
 * ABI-encode the `transferWithAuthorization` call (v/r/s overload).
 *
 * All nine arguments are static types, so the encoding is the 4-byte
 * selector followed by one 32-byte word each — no dynamic tail.
 *
 * @returns {string} 0x-prefixed calldata.
 */
function encodeTransferWithAuthorization(authorization, signature, terms) {
  const sig = evm.hexToBuffer(signature, 'signature');
  if (sig.length !== 65) throw new TypeError('signature must be 65 bytes');
  const r = sig.subarray(0, 32);
  const s = sig.subarray(32, 64);
  const rawV = sig[64];
  // Normalize to the 27/28 form the contract expects (clients may send 0/1).
  const v = rawV === 0 || rawV === 1 ? rawV + 27 : rawV;

  const selector = evm.functionSelector(TRANSFER_WITH_AUTHORIZATION_SIGNATURE);
  const words = [
    evm.encodeAddress(authorization.from, 'from'),
    evm.encodeAddress(terms.payTo, 'to'),
    evm.encodeUint256(terms.amountAtomic, 'value'),
    evm.encodeUint256(authorization.validAfter, 'validAfter'),
    evm.encodeUint256(authorization.validBefore, 'validBefore'),
    evm.encodeBytes32(authorization.nonce, 'nonce'),
    evm.encodeUint256(v, 'v'),
    r,
    s,
  ];
  return `0x${Buffer.concat([selector, ...words]).toString('hex')}`;
}

/**
 * Ask the token contract whether an authorization nonce is already spent.
 *
 * The authoritative replay check (invariant 4). Returns a boolean ONLY for a
 * decodable answer; anything else THROWS rather than being read as "unused",
 * so we never settle on the strength of a lookup that did not actually
 * answer. settlePayment's catch turns that into SETTLEMENT_FAILED with the
 * nonce released — "we do not know" reported honestly, and retryable.
 *
 * Issue #1860: this previously decoded with `/[1-9a-f]/i.test(String(result))`,
 * which honored the paragraph above only for a *transport* failure (rpcCall
 * throws on those). A SUCCESSFUL eth_call carrying an undecodable body fell
 * through to `false` — "this authorization has never been used" — and
 * settlement proceeded to broadcast. Every one of these decoded to false:
 *
 *   null   a provider answering an unavailable eth_call with "result": null
 *          rather than an error (`rpcCall` only rejects `undefined`)
 *   "0x"   empty returndata — the ORDINARY success response when eth_call
 *          hits a non-contract address, or a contract without this selector.
 *          i.e. a misconfigured asset address silently reduced replay
 *          protection to the in-process cache alone, with no signal at all
 *   ""     / non-hex / short or over-long words: a proxy or gateway
 *          returning a non-JSON-RPC body with a 200
 *
 * An unknown chain state must not become an affirmative permission to move
 * USDC, which is the direction that failure took.
 *
 * @returns {Promise<boolean>}
 * @throws {Error} when the response is not a decodable ABI bool word.
 */
async function isAuthorizationUsedOnChain(from, nonce, terms) {
  const selector = evm.functionSelector(AUTHORIZATION_STATE_SIGNATURE);
  const data = `0x${Buffer.concat([
    selector,
    evm.encodeAddress(from, 'authorizer'),
    evm.encodeBytes32(nonce, 'nonce'),
  ]).toString('hex')}`;

  const result = await rpcCall('eth_call', [
    { to: terms.assetAddress, data },
    'latest',
  ]);

  // Decode strictly against the ABI layout: `bool` is one 32-byte word, and
  // its value is the word, not "some nibble somewhere in it". Validating the
  // WIDTH is what distinguishes a real `false` from an absent answer — the
  // old regex could not tell `0x00..00` from `0x` or from `null`.
  const hex = typeof result === 'string' ? result.replace(/^0x/i, '') : '';
  if (hex.length !== 64 || !/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error(
      `authorizationState() returned an undecodable response (${JSON.stringify(result)}); `
      + 'expected a single 32-byte ABI bool word. Refusing to treat an unknown '
      + 'double-spend state as "unused". Check that the configured asset address '
      + `(${terms.assetAddress}) is an EIP-3009 token contract on this chain.`
    );
  }
  return BigInt(`0x${hex}`) !== 0n;
}

/**
 * Poll for a transaction receipt until it appears or we time out.
 * A timeout is NOT success — the caller must treat it as unsettled.
 *
 * @returns {Promise<Object|null>} The receipt, or null on timeout.
 */
async function waitForReceipt(txHash, { timeoutMs = RECEIPT_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const receipt = await rpcCall('eth_getTransactionReceipt', [txHash]);
    if (receipt) return receipt;
    if (Date.now() >= deadline) return null;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_INTERVAL_MS));
  }
}

/**
 * Whether a transaction receipt's `status` field means the call SUCCEEDED.
 *
 * EIP-658's status is a uint — 1 for success, 0 for a revert — but it arrives
 * over JSON-RPC as a value we do not control the rendering of, and it was
 * previously compared by STRING FORM:
 *
 *   status !== '0x1' && status !== '1'
 *
 * which reads the non-canonical `"0x01"` (and a JSON boolean `true`) as a
 * REVERT. That is a mined, status-1, funds-already-moved settlement reported
 * to the payer as having failed (#1868). The JSON-RPC spec does require hex
 * quantities to carry no leading zeros, so no conforming node emits `"0x01"`
 * — but a form check cannot be made exhaustive by adding spellings, and the
 * value is not ours. Compare the NUMBER instead and the whole family goes.
 *
 * Fail-safe in both directions:
 *  - an unparseable, missing or null status is NOT success, so a receipt we
 *    cannot read can never fabricate a settlement (invariant 1);
 *  - only a status that numerically equals 1 passes, so a `2` or a `0` is a
 *    failure rather than a truthiness pass.
 *
 * @param {*} status The receipt's `status` field, in whatever form it arrived.
 * @returns {boolean} true only for an unambiguous success.
 */
function isReceiptSuccessful(status) {
  // Some clients render the flag as a JSON boolean rather than a quantity.
  if (typeof status === 'boolean') return status;
  // Scalars only. BigInt coerces a one-element array — BigInt(['1']) is 1n —
  // so an object or array status must be refused before it reaches BigInt
  // rather than being allowed to impersonate a success.
  if (typeof status !== 'string' && typeof status !== 'number'
    && typeof status !== 'bigint') {
    return false;
  }
  if (status === '') return false;
  try {
    return BigInt(status) === 1n;
  } catch (err) {
    // Not an integer quantity at all — treat as a failure, never a pass.
    return false;
  }
}

/**
 * Build, sign and broadcast the settlement transaction.
 *
 * @returns {Promise<string>} The transaction hash.
 */
async function sendSettlementTransaction(calldata, terms) {
  // eslint-disable-next-line global-require
  const evmTx = require('./evmTransaction');

  const privateKey = getSettlementKey();
  if (!privateKey) throw new Error('X402_SETTLEMENT_PRIVATE_KEY is not configured');
  const relayer = evmTx.addressFromPrivateKey(privateKey);

  const chainIdHex = await rpcCall('eth_chainId', []);
  const onChainId = BigInt(chainIdHex);
  if (onChainId !== BigInt(terms.chainId)) {
    throw new Error(
      `RPC endpoint reports chain ${onChainId} but settlement requires chain `
      + `${terms.chainId}. Check BASE_RPC_URL.`
    );
  }

  const [nonceHex, block] = await Promise.all([
    rpcCall('eth_getTransactionCount', [relayer, 'pending']),
    rpcCall('eth_getBlockByNumber', ['latest', false]),
  ]);
  // Priority fee is advisory; fall back to 1 gwei when the node omits it.
  const priorityFeeHex = await rpcCall('eth_maxPriorityFeePerGas', []).catch(
    () => '0x3b9aca00'
  );

  const baseFee = BigInt(block && block.baseFeePerGas ? block.baseFeePerGas : '0x0');
  const priorityFee = BigInt(priorityFeeHex);
  // Headroom for a base-fee rise between estimation and inclusion.
  const maxFeePerGas = baseFee * 2n + priorityFee;

  const raw = evmTx.signEip1559Transaction(
    {
      chainId: BigInt(terms.chainId),
      nonce: BigInt(nonceHex),
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas,
      gasLimit: SETTLEMENT_GAS_LIMIT,
      to: terms.assetAddress,
      value: 0n,
      data: calldata,
    },
    privateKey
  );

  return rpcCall('eth_sendRawTransaction', [raw]);
}

/**
 * Settle a verified payment on-chain.
 *
 * MUST be called only with a successful verifyPayment() result. Returns
 * settled:true exclusively for a mined receipt with status 1 (invariant 1).
 *
 * NONCE RELEASE IS CONDITIONAL ON NOTHING BEING IN FLIGHT (#1857).
 *
 * A released nonce is an invitation to re-sign: the payer retries, and
 * because `isAuthorizationUsedOnChain` cannot see an unmined transaction,
 * the authoritative check answers "unused" for an authorization that is
 * seconds from being spent. So release depends on which side of
 * `eth_sendRawTransaction` the failure happened:
 *
 *   BEFORE broadcast (chain-id mismatch, nonce/fee lookup failure, a
 *   rejected sendRawTransaction) -> RELEASE. Nothing is in flight and the
 *   payer should be free to retry with the same authorization.
 *
 *   AFTER broadcast (receipt timeout, a transport failure while polling)
 *   -> KEEP CLAIMED. The transaction may mine and move the funds. Re-signing
 *   would hand the relayer a second identical transaction to pay gas on,
 *   while the token contract lets only one of them succeed. The honest
 *   answer is "broadcast, outcome unknown" plus the hash to reconcile with.
 *
 *   A REVERT -> RELEASE. status 0 proves no transfer occurred.
 *
 * Every post-broadcast result carries `transactionHash`, so a payer told
 * their settlement is unresolved can always look it up. Before #1857 the
 * catch path omitted it, which made the worse failure the less diagnosable
 * one.
 *
 * @param {Object} verified The verifyPayment() success result.
 * @returns {Promise<{settled: boolean, transactionHash?: string, code?: string,
 *                    message?: string, payer?: string, network?: string}>}
 */
async function settlePayment(verified) {
  if (!verified || verified.valid !== true) {
    throw new TypeError('settlePayment requires a successful verifyPayment result');
  }
  const { authorization, signature, terms, payer } = verified;

  if (!isSettlementConfigured()) {
    return {
      settled: false,
      code: 'SETTLEMENT_NOT_CONFIGURED',
      message:
        'On-chain settlement is not configured for this deployment '
        + '(X402_PLATFORM_WALLET_ADDRESS and X402_SETTLEMENT_PRIVATE_KEY are both '
        + 'required). The payment was verified but NOT settled.',
    };
  }

  // Claim the nonce before any network call so two concurrent requests
  // bearing the same authorization cannot both reach the chain.
  if (!claimNonce(authorization.from, authorization.nonce)) {
    return {
      settled: false,
      code: 'PAYMENT_ALREADY_USED',
      message: 'This payment authorization has already been used.',
    };
  }

  // Set the moment eth_sendRawTransaction returns a hash. From here on the
  // authorization may be spent by a transaction we no longer control, so the
  // nonce must stay claimed. See the release policy in the doc comment.
  let broadcastTxHash;

  try {
    // Authoritative double-spend check before spending gas.
    if (await isAuthorizationUsedOnChain(authorization.from, authorization.nonce, terms)) {
      // Keep the nonce claimed: it is genuinely spent.
      return {
        settled: false,
        code: 'PAYMENT_ALREADY_USED',
        message:
          'This payment authorization has already been settled on-chain. Each x402 '
          + 'payment requires a fresh EIP-3009 nonce.',
      };
    }

    const calldata = encodeTransferWithAuthorization(authorization, signature, terms);
    const txHash = await sendSettlementTransaction(calldata, terms);
    broadcastTxHash = txHash;
    const receipt = await waitForReceipt(txHash);

    if (!receipt) {
      // Deliberately NOT released: the transaction is in the mempool and may
      // still mine. Re-signing this authorization would only buy a second
      // transaction the token contract will revert.
      //
      // Code kept as SETTLEMENT_TIMEOUT rather than renamed — it is accurate
      // (the receipt genuinely timed out) and it is what an agent reads out
      // of the 402 body. `inFlight` carries the new information instead, so
      // the fix adds a signal rather than breaking one.
      return {
        settled: false,
        code: 'SETTLEMENT_TIMEOUT',
        inFlight: true,
        message:
          `Settlement transaction ${txHash} was broadcast but not confirmed within `
          + `${RECEIPT_TIMEOUT_MS}ms. The payment is NOT confirmed settled, and it is `
          + 'NOT known to have failed either — the transaction may still mine. Do not '
          + 're-sign this authorization; check the transaction hash instead.',
        transactionHash: txHash,
      };
    }

    // status 0x0 means reverted — commonly a spent nonce, insufficient
    // balance, or an expired window.
    if (!isReceiptSuccessful(receipt.status)) {
      releaseNonce(authorization.from, authorization.nonce);
      return {
        settled: false,
        code: 'SETTLEMENT_REVERTED',
        message:
          `Settlement transaction ${txHash} reverted on-chain. The authorization may `
          + 'already be used, or the payer may hold insufficient balance.',
        transactionHash: txHash,
      };
    }

    return {
      settled: true,
      transactionHash: txHash,
      blockNumber: receipt.blockNumber,
      payer,
      network: x402Config.TERMS.network,
      asset: terms.assetAddress,
      amountAtomic: terms.amountAtomic,
    };
  } catch (err) {
    // A transport/RPC failure leaves settlement unknown — never success.
    //
    // Whether a retry is safe depends on which side of the broadcast we
    // failed on, and `broadcastTxHash` is the only thing that knows. The
    // pre-#1857 code released unconditionally, which meant a transport
    // failure while POLLING FOR THE RECEIPT — i.e. strictly after the funds
    // were already authorized to move — looked identical to one before the
    // transaction existed.
    if (broadcastTxHash) {
      // Keep the nonce claimed, and hand back the hash. This used to be the
      // one failure mode that dropped it, leaving the payer unable to look
      // up the transaction that may be taking their money.
      return {
        settled: false,
        code: 'SETTLEMENT_TIMEOUT',
        inFlight: true,
        message:
          `Settlement transaction ${broadcastTxHash} was broadcast, but confirming it `
          + `failed: ${err.message}. The payment is NOT confirmed settled, and it is `
          + 'NOT known to have failed either. Do not re-sign this authorization; check '
          + 'the transaction hash instead.',
        transactionHash: broadcastTxHash,
      };
    }

    // Nothing reached the chain, so a retry with the same authorization is
    // legitimate and the nonce must not stay claimed against it.
    releaseNonce(authorization.from, authorization.nonce);
    return {
      settled: false,
      code: 'SETTLEMENT_FAILED',
      message: `On-chain settlement failed: ${err.message}`,
    };
  }
}

/**
 * Build the `X-Payment-Response` header value.
 *
 * base64(JSON) of x402's SettleResponse shape: success, transaction,
 * network, payer — with `transaction` an empty string on failure, matching
 * the reference implementation rather than omitting the field.
 *
 * @param {Object} settlement A settlePayment() result.
 * @returns {string}
 */
function buildPaymentResponseHeader(settlement) {
  const body = {
    success: settlement.settled === true,
    transaction: settlement.transactionHash || '',
    network: settlement.network || x402Config.TERMS.network,
    payer: settlement.payer,
  };
  if (settlement.settled !== true && settlement.code) {
    body.errorReason = settlement.code;
  }
  return Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
}

module.exports = {
  // Constants
  EIP712_DOMAIN_TYPEHASH,
  TRANSFER_WITH_AUTHORIZATION_TYPEHASH,
  TRANSFER_WITH_AUTHORIZATION_SIGNATURE,
  AUTHORIZATION_STATE_SIGNATURE,
  TOKEN_DOMAIN_NAME,
  TOKEN_DOMAIN_VERSION,
  DEFAULT_BASE_RPC_URL,
  MAX_VALIDITY_WINDOW_SECONDS,
  VALIDITY_CLOCK_SKEW_SECONDS,
  // Exported so the replay-cache invariant (#1860) can be asserted as a
  // relationship against the window, not against a hard-coded number.
  NONCE_CACHE_TTL_MS,
  MAX_EOA_SIGNATURE_HEX_LENGTH,
  // Parsing
  decodePaymentHeader,
  extractAuthorization,
  // Verification
  buildRequiredTerms,
  buildDomainSeparator,
  buildTransferAuthorizationDigest,
  verifyPayment,
  isAcceptableNetwork,
  isAcceptableAsset,
  // Settlement
  getRpcUrl,
  isSettlementConfigured,
  encodeTransferWithAuthorization,
  isAuthorizationUsedOnChain,
  waitForReceipt,
  isReceiptSuccessful,
  settlePayment,
  buildPaymentResponseHeader,
  // Replay cache
  isNonceSeen,
  claimNonce,
  releaseNonce,
  resetNonceCache,
  purgeExpiredNonces,
};
