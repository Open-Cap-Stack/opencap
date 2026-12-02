'use strict';

/**
 * Issue #1751 — signed, time-limited OAuth `state` values.
 *
 * `GET /api/v1/auth/callback/ainative` parsed `state` ONLY to pull a PKCE
 * `code_verifier` out of it. It never signed it, never stored it, and never
 * compared it to anything — then minted a real 24h OCS access token and a 7d
 * refresh token and handed both to the browser in a redirect URL.
 *
 * That is login CSRF. Reproduced against the real handler with the AINative
 * endpoints stubbed: an entirely attacker-chosen `state` of `x:ATTACKER_VERIFIER`
 * with an attacker `code` produced
 *
 *     https://opencapstack.com/auth/ainative/callback?token=<real signed JWT>…
 *     claims: { userId: 'attacker-uid', email: 'attacker@evil.test', role: 'employee' }
 *
 * so a victim who merely loads a URL ends up holding a valid OCS session for the
 * ATTACKER's identity. For a cap-table product that is a data-exfiltration
 * primitive, not merely a nuisance: everything the victim then enters —
 * stakeholders, documents, share classes — lands in the attacker's tenant.
 *
 * ## PKCE IS NOT A SUBSTITUTE, and this is the part most likely to be waved away
 *
 * PKCE binds an authorization code to *the client that began the flow*. In this
 * attack the attacker IS that client and supplies both halves. Worse, carrying
 * the verifier inside `state` sends it through the victim's browser, which
 * defeats its purpose outright.
 *
 * ## WHY A NEW MODULE RATHER THAN REUSING quickbooksOAuthController
 *
 * `controllers/quickbooksOAuthController.js` does this correctly and is the
 * reference. I deliberately did NOT extract its `createState`/`verifyState`:
 * they are coupled to that flow's shape (`verifyState` REQUIRES a `companyId`
 * in the payload and re-checks it against the authenticated caller) and to its
 * own env vars, and they are a working, well-tested security control that
 * #1306 already hardened. Refactoring it to serve a second caller would churn
 * a live control for no behavioural gain, and the #1682 lesson from tonight is
 * that two independently-correct changes can combine into a wrong result.
 *
 * So the ALGORITHM is reproduced deliberately and identically — HMAC-SHA256
 * over a base64url payload, `timingSafeEqual` behind a length pre-check, a TTL,
 * and a hard throw when no signing secret is configured — while the payload
 * schema stays caller-defined. A future change that unifies them should start
 * here, where the generic half already lives.
 *
 * ## SIGNED-AND-STATELESS, for the same reason QuickBooks is
 *
 * This deployment runs multiple instances behind Railway with no shared session
 * store, so a server-side state table would either put the database on the auth
 * path or break whenever the callback lands on a different instance than the
 * redirect.
 */

const crypto = require('crypto');

/**
 * Ten minutes: comfortably longer than a human consent screen takes, and short
 * enough that a state leaked through browser history, a referer header or a
 * shared screenshot is not a standing primitive.
 */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * The signing secret.
 *
 * Throws when neither is set rather than falling back to an empty secret.
 * An empty-keyed HMAC still produces a stable signature, so every state would
 * verify and the control would look like it was working — #1033's lesson about
 * a constraint that silently evaporates, and #1062/#1336's about a signature
 * check that fails OPEN when its secret is missing.
 */
function stateSecret(envVar) {
  const secret = process.env[envVar] || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      `${envVar} (or JWT_SECRET) is required to sign the OAuth state`
    );
  }
  return secret;
}

function sign(payloadB64, envVar) {
  return crypto.createHmac('sha256', stateSecret(envVar)).update(payloadB64).digest('base64url');
}

/**
 * Mint a signed state.
 *
 * A random `nonce` is always included so two states minted in the same
 * millisecond for the same payload still differ — otherwise a state observed
 * once would be replayable against an identical later flow within the TTL.
 *
 * `issuedAt` is injectable so the expiry path is testable without faking the
 * clock, which is how the QuickBooks suite tests its equivalent.
 *
 * @param {Object} payload - caller-defined fields to bind into the state
 * @param {Object} [opts]
 * @param {string} [opts.envVar] - env var naming the signing secret
 * @param {number} [opts.issuedAt] - millisecond timestamp
 * @returns {string} `<payload-base64url>.<signature-base64url>`
 */
function createState(payload, { envVar = 'OAUTH_STATE_SECRET', issuedAt = Date.now() } = {}) {
  const body = {
    ...payload,
    issuedAt,
    nonce: crypto.randomBytes(8).toString('hex')
  };
  const payloadB64 = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${payloadB64}.${sign(payloadB64, envVar)}`;
}

/**
 * Verify and decode a state.
 *
 * Returns `null` for anything forged, malformed or expired — never throws on
 * attacker-controlled input, because a throw here would turn a hostile state
 * into a 500 and hand back a distinguishing oracle. The ONLY throw is the
 * missing-secret one above, which is a deployment fault rather than an input.
 *
 * @param {string} state
 * @param {Object} [opts]
 * @param {string} [opts.envVar]
 * @param {number} [opts.ttlMs]
 * @param {number} [opts.now]
 * @returns {Object|null} the payload, or null
 */
function verifyState(state, { envVar = 'OAUTH_STATE_SECRET', ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  if (typeof state !== 'string' || !state.includes('.')) return null;

  // Exactly two segments. A permissive split would let a crafted
  // `a.b.c` verify against the signature of `a` while carrying other data.
  const parts = state.split('.');
  if (parts.length !== 2) return null;

  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return null;

  let expectedSig;
  try {
    expectedSig = sign(payloadB64, envVar);
  } catch (e) {
    // A missing secret must not silently verify. Re-thrown so a misconfigured
    // deployment is loud rather than accepting every state.
    throw e;
  }

  // Length-checked first: timingSafeEqual THROWS on a length mismatch, and an
  // uncaught throw here would be a 500 on attacker input.
  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }

  // A non-object payload (a bare number, a string, an array) is refused.
  //
  // REDUNDANT TODAY, and stated rather than implied: the `issuedAt` check on
  // the next line already rejects all of them, because `(42).issuedAt` and
  // `[1,2].issuedAt` are both `undefined`. Reverting this line alone turns no
  // test red, which is how I know — the two cases that look like they cover it
  // are actually passing on the `issuedAt` check.
  //
  // Kept because it is one comparison and it is the line that stays correct if
  // a later change relaxes or reorders the `issuedAt` requirement, which is a
  // plausible edit (a caller wanting a non-expiring state). Not kept as a
  // claimed control — the real one is below.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (typeof payload.issuedAt !== 'number' || !Number.isFinite(payload.issuedAt)) return null;

  // Future-dated states are refused as well as stale ones: a payload claiming
  // to be issued far in the future would otherwise never expire. The signature
  // makes this unreachable by an attacker, but a clock-skewed instance minting
  // one is not, and an unbounded-lifetime state is exactly what the TTL exists
  // to prevent.
  const age = now - payload.issuedAt;
  if (age > ttlMs || age < -ttlMs) return null;

  return payload;
}

/**
 * Issue #1780: is an unsigned or absent `state` actually REFUSED, or merely
 * logged?
 *
 * #1751 landed the signing and verification but gated enforcement behind
 * `AINATIVE_OAUTH_REQUIRE_STATE`, deliberately and for a good reason: the live
 * frontend posts `code`/`code_verifier` with no state, so requiring one before
 * the frontend routes through `ainativeOAuthStart` would convert a CSRF hole
 * into a total SSO outage — the #1007/#1688 shape, where fail-closed is not
 * automatically safe.
 *
 * The flag is UNSET in production, so both doors still accept an unsigned
 * state. That residual needs to be visible in the deploy log rather than only
 * in a comment on a closed issue, which is what config/validateEnv.js now
 * reports.
 *
 * WHY THIS IS A SHARED FUNCTION AND NOT A THIRD COPY OF THE EXPRESSION.
 * The parse is `=== 'true'` after lowercasing, so `REQUIRE_STATE=1`, `=yes` and
 * `=on` all read as OFF. A boot warning that spelled its own check as
 * `!process.env.AINATIVE_OAUTH_REQUIRE_STATE` would go SILENT for exactly those
 * values while the gates stayed open — an operator who set `=1`, saw no
 * warning, and concluded the hole was closed. validateEnv's x402 rule records
 * this trap in its own words: "a warning that disagrees with the thing it
 * reports on is worse than none."
 *
 * So both enforcement sites in authController and the boot warning call this.
 */
function isStateEnforced() {
  return String(process.env.AINATIVE_OAUTH_REQUIRE_STATE || '').toLowerCase() === 'true';
}

/**
 * Issue #2157: bind a signed state to the browser that started the flow.
 *
 * A signed state proves only that THIS SERVER minted it, not that the browser
 * presenting it is the one it was minted for. The start endpoint is
 * unauthenticated, so an attacker can mint their own valid state, finish the
 * provider login with their own account, and plant code+state in a victim's
 * browser. That is login CSRF, and a signature check alone does not stop it.
 *
 * The standard fix is a random nonce in an HttpOnly cookie, with its SHA-256 in
 * the signed state. Only the browser holding the cookie can complete the flow.
 * The hash, not the nonce, goes in the state because the state passes through
 * URLs, logs and the provider, and the cookie value must not.
 */
function hashBindingNonce(nonce) {
  return crypto.createHash('sha256').update(String(nonce)).digest('base64url');
}

function createBrowserBinding() {
  const nonce = crypto.randomBytes(32).toString('base64url');
  return { nonce, hash: hashBindingNonce(nonce) };
}

/**
 * Classify the binding between a verified state payload and the cookie nonce.
 * Never throws on attacker input.
 *
 * @returns {'ok'|'unbound'|'missing'|'mismatch'}
 *   unbound  - the state carries no `bind` claim (minted before #2157)
 *   missing  - the state is bound but the request has no cookie
 *   mismatch - the cookie belongs to a different flow (or a different browser)
 */
function checkBrowserBinding(payload, cookieNonce) {
  const bind = payload && typeof payload.bind === 'string' ? payload.bind : null;
  if (!bind) return 'unbound';
  if (typeof cookieNonce !== 'string' || !cookieNonce) return 'missing';
  const a = Buffer.from(hashBindingNonce(cookieNonce));
  const b = Buffer.from(bind);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return 'mismatch';
  return 'ok';
}

module.exports = {
  createState,
  verifyState,
  isStateEnforced,
  createBrowserBinding,
  checkBrowserBinding,
  DEFAULT_TTL_MS
};
