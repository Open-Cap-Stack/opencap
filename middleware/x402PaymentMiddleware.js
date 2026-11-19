/**
 * x402 Payment Required Middleware
 *
 * Issue #201 (Open-Cap-Stack/opencap): makes OpenCap Stack's one metered
 * resource — GET /api/v1/exports/cap-table — discoverable and purchasable by
 * autonomous agents over the x402 protocol (https://x402.org/specification).
 *
 * WHAT THIS DOES
 *
 * When a request arrives carrying NO credential of any kind, this middleware
 * answers 402 Payment Required with a `WWW-Authenticate: Payment ...`
 * challenge, telling the caller the exact price, network, asset and receiving
 * wallet. That is the signal agent frameworks look for; without it an agent
 * sees a bare 401 and gives up.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 *
 * It does not verify or settle payments. Settlement requires a cross-service
 * integration with AINative core's x402 gateway, which is out of scope for
 * this pass. So a request that DOES present an `X-Payment` header gets an
 * explicit 501 Not Implemented rather than a fabricated 200 — we never serve
 * the resource for a payment we cannot verify, and we never let a caller
 * believe a payment was accepted when it was not.
 *
 * SECURITY INVARIANTS — do not relax these
 *
 *  1. Payment is NOT authentication. This middleware only ever REPLACES a
 *     would-be 401. A request with any credential present falls straight
 *     through to the existing authenticateToken + hasRole chain, so a valid
 *     human or API-key session behaves exactly as it did before, and a bad
 *     credential still gets 401/403 — never a 402 that might read as "just
 *     pay and you're in".
 *
 *  2. It never sets req.user, never grants a role, and never widens company
 *     scope. Even once settlement is wired, a paying agent must still present
 *     a bearer token for a company member holding an allowed role — the terms
 *     published in public/.well-known/ucp say exactly this.
 *
 * Header shape reference: core/sdks/python/zerodb_mcp/x402.py
 * ::parse_x402_payment_header. See config/x402.js::buildChallengeHeader.
 */

const x402Config = require('../config/x402');

/**
 * Whether the request carries any credential at all.
 *
 * Mirrors the credential sources middleware/authMiddleware.js::authenticateToken
 * recognizes, so the two can never disagree about whether a request is
 * anonymous. If authMiddleware gains a credential source, add it here too.
 *
 * @param {import('express').Request} req
 * @returns {boolean} true when a credential is present (valid or not).
 */
function hasAnyCredential(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && String(authHeader).trim().length > 0) return true;
  // authMiddleware accepts ?token= on download-ish paths; treat any
  // ?token= as a credential attempt so a malformed one still yields 401.
  if (req.query && req.query.token) return true;
  // Session cookie set by the web app. Checked via cookie-parser when it is
  // mounted, and via the raw header when it is not, so this never depends on
  // middleware ordering — a browser session must never be answered with a
  // 402 just because cookie-parser ran later in the chain.
  if (req.cookies && (req.cookies.token || req.cookies.accessToken)) return true;
  const rawCookie = req.headers && req.headers.cookie;
  if (rawCookie && /(?:^|;\s*)(token|accessToken)=/.test(rawCookie)) return true;
  return false;
}

/**
 * Express middleware issuing the x402 challenge for a metered resource.
 *
 * Mount it immediately BEFORE authenticateToken on the route being metered.
 * Anything with a credential is passed through untouched.
 *
 * @returns {import('express').RequestHandler}
 */
function requirePaymentOrAuth() {
  return (req, res, next) => {
    // Credential present (valid or not) → existing auth chain owns this
    // request. This is the guard that keeps the human flow unchanged.
    if (hasAnyCredential(req)) return next();

    const acceptsEntry = x402Config.buildAcceptsEntry();

    // A caller presenting payment proof. We cannot verify it, so say so
    // plainly rather than serving the resource or claiming settlement.
    const paymentHeader = req.headers['x-payment'] || req.headers['x-payment-proof'];
    if (paymentHeader) {
      return res.status(501).json({
        error: {
          code: 'PAYMENT_VERIFICATION_NOT_IMPLEMENTED',
          message:
            'Payment verification is not yet wired to settlement. This endpoint '
            + 'publishes a real x402 challenge, but submitted payment proofs cannot '
            + 'currently be verified or settled, so the resource will not be served. '
            + 'Contact support@opencapstack.com for metered agent access.',
          status: 501
        },
        x402_version: 1,
        accepts: [acceptsEntry],
        discovery: x402Config.TERMS.discoveryUrl
      });
    }

    // The real 402 challenge.
    res.setHeader('WWW-Authenticate', x402Config.buildChallengeHeader());
    res.setHeader('Cache-Control', 'no-store');
    return res.status(402).json({
      x402_version: 1,
      accepts: [acceptsEntry],
      discovery: x402Config.TERMS.discoveryUrl,
      error: {
        code: 'PAYMENT_REQUIRED',
        message:
          `Payment required: ${x402Config.TERMS.amountDecimal} `
          + `${x402Config.TERMS.asset} per request on `
          + `${x402Config.TERMS.network}. Authenticated company members holding an `
          + 'allowed role may call this endpoint with a bearer token instead.',
        status: 402
      }
    });
  };
}

module.exports = {
  requirePaymentOrAuth,
  hasAnyCredential
};
