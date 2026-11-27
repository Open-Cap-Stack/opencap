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
 * WHAT A PRESENTED PAYMENT NOW DOES
 *
 * A request carrying an `X-Payment` header has its payment REALLY verified
 * (the EIP-3009 signature recovered against our exact required terms) and
 * REALLY settled (the authorization submitted to USDC on Base, confirmed by
 * a status-1 receipt). See services/x402SettlementService.js. The previous
 * unconditional 501 PAYMENT_VERIFICATION_NOT_IMPLEMENTED is gone.
 *
 * WHAT A SETTLED PAYMENT DELIBERATELY DOES NOT DO
 *
 * It does not grant access to the resource. Settlement removes the dead-end
 * — "we cannot verify this" becomes "payment confirmed, now proceed to
 * normal auth" — but the request still needs a bearer token for a company
 * member holding an allowed role, so an anonymous payer receives 401 even
 * after a successful on-chain settlement.
 *
 * That is not an unfinished edge; it is the published contract. The resource
 * block in public/.well-known/ucp states `identity_required: true`,
 * `identity_scheme: "bearer"`, and: "Payment authorizes the metered call
 * only. The caller must still present a bearer token for a company member
 * holding one of the allowed roles; payment never substitutes for
 * authorization and never grants cross-company access."
 *
 * It is also the only coherent reading. A cap table export is scoped to ONE
 * company; an anonymous paying agent carries no company identity, so there
 * is no non-arbitrary answer to "whose cap table?". Serving one anyway would
 * let anyone with $1 download any company's cap table. Changing this needs a
 * product decision about WHOSE data a payment buys — most likely a separate
 * demo/sample resource, not this endpoint.
 *
 * SECURITY INVARIANTS — do not relax these
 *
 *  1. Payment is NOT authentication. This middleware only ever REPLACES a
 *     would-be 401 with a 402 challenge or a settlement attempt. A request
 *     with any credential present falls straight through to the existing
 *     authenticateToken + hasRole chain, so a valid human or API-key session
 *     behaves exactly as it did before, and a bad credential still gets
 *     401/403 — never a 402 that might read as "just pay and you're in".
 *
 *  2. It never sets req.user, never grants a role, and never widens company
 *     scope — not even after a confirmed settlement. A paying agent must
 *     still present a bearer token for a company member holding an allowed
 *     role.
 *
 *  3. It never passes a request through for a payment that was not actually
 *     collected. Verification failure, settlement failure, an unreachable
 *     RPC and a timeout all yield 402 — never a pass-through.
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
  return async (req, res, next) => {
    // Credential present (valid or not) → existing auth chain owns this
    // request. This is the guard that keeps the human flow unchanged, and
    // the reason a token-bearing request never pays a settlement latency
    // cost or an RPC dependency.
    if (hasAnyCredential(req)) return next();

    // Issue #1652: FAIL CLOSED before building any challenge.
    //
    // Production served a live 402 naming the PLACEHOLDER wallet, so an agent
    // that correctly honoured it sent 1 USDC to a null address and got nothing
    // back — unrecoverable, with no way for the sender to tell a
    // misconfiguration from a service that took payment and failed.
    //
    // A 503 is the honest answer: the metered path genuinely IS unavailable.
    // And it stands down LOUDLY to the party who would otherwise lose money,
    // which #791's boot-time warning cannot do — that warning is read once by
    // whoever watches deploy logs, while the challenge is read by every agent
    // that hits this endpoint, forever.
    //
    // No availability cost: `hasAnyCredential` above already returned `next()`
    // for every credential-bearing request, so the authenticated
    // `authenticateToken + authorizeCapTableExport` chain is untouched. Only
    // the pay-to-access route stands down. (Checked rather than assumed —
    // #1007 is this repo's precedent for fail-closed being the wrong trade when
    // a real path depends on it.)
    if (!x402Config.isPlatformWalletConfigured()) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(503).json({
        x402_version: 1,
        error: {
          code: 'PAYMENT_NOT_CONFIGURED',
          message: 'Payment is not configured for this deployment',
          status: 503,
        },
        details:
          'No platform wallet is set, so this endpoint cannot accept payment. '
          + 'Authenticated company members holding an allowed role may call it '
          + 'with a bearer token instead.',
      });
    }

    const acceptsEntry = x402Config.buildAcceptsEntry();

    /** 402 with the full terms, so an agent can correct and retry. */
    const paymentRequired = (code, message, extra = {}) => {
      res.setHeader('WWW-Authenticate', x402Config.buildChallengeHeader());
      res.setHeader('Cache-Control', 'no-store');
      return res.status(402).json({
        x402_version: 1,
        accepts: [acceptsEntry],
        discovery: x402Config.TERMS.discoveryUrl,
        error: { code, message, status: 402 },
        ...extra,
      });
    };

    const paymentHeader = req.headers['x-payment'] || req.headers['x-payment-proof'];
    if (paymentHeader) {
      // Required lazily so the challenge path never loads the settlement
      // stack, and so tests can spy on the module.
      // eslint-disable-next-line global-require
      const settlement = require('../services/x402SettlementService');

      // Express 4 does not catch rejections from an async handler, and an
      // unhandled one would hang the request. Everything below is therefore
      // wrapped so that EVERY failure mode becomes an explicit 402 — there
      // is no path on which an uncollected payment reaches the resource.
      try {
        // 1. Verify off-chain: signature, terms, validity window, replay.
        const verified = settlement.verifyPayment(paymentHeader);
        if (!verified.valid) {
          return paymentRequired(verified.code, verified.message);
        }

        // 2. Settle on-chain. Only a confirmed receipt counts.
        const settled = await settlement.settlePayment(verified);
        if (!settled.settled) {
          // `in_flight` (#1857) distinguishes "we broadcast and do not yet
          // know" from "nothing happened". Both are a 402 — the resource is
          // not served either way — but only the second is safe to retry
          // with the SAME authorization. Without this signal an agent that
          // retries on every 402 re-signs an authorization already in the
          // mempool, pays for one transfer, and is told twice it failed.
          const extra = { transaction: settled.transactionHash };
          if (settled.inFlight === true) {
            extra.in_flight = true;
            extra.retry_guidance =
              'This authorization was broadcast on-chain and its outcome is not yet '
              + 'known. Do NOT re-send the same X-Payment header; look up the '
              + 'transaction hash, and sign a payment with a FRESH nonce only if that '
              + 'transaction is confirmed to have failed.';
          }
          return paymentRequired(settled.code, settled.message, extra);
        }

        // 3. Settled. Tell the payer what we collected — they are charged
        //    whether or not the request goes on to pass authorization.
        res.setHeader(
          'X-Payment-Response',
          settlement.buildPaymentResponseHeader(settled)
        );
      } catch (err) {
        // A throw here means we cannot prove the payment was collected.
        // Report failure (invariant 3); never fall through to the resource.
        return paymentRequired(
          'SETTLEMENT_FAILED',
          `Payment could not be verified or settled: ${err.message}`
        );
      }

      // 4. Proceed to the NORMAL auth chain. Payment does not authenticate:
      //    no req.user, no role, no company scope (invariant 2). An
      //    anonymous payer therefore gets 401 from authenticateToken, which
      //    is the published contract — see the header comment. Do not
      //    "helpfully" synthesize an identity here.
      return next();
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
