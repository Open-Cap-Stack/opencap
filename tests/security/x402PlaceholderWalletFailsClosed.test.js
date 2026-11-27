'use strict';

/**
 * Issue #1652 — production advertised the PLACEHOLDER wallet as the x402
 * `pay_to`, so a correctly-behaving agent sent 1 USDC to a null address and
 * got nothing back.
 *
 * Measured live before the fix:
 *
 *     $ curl -i https://api.opencapstack.com/api/v1/exports/cap-table
 *     HTTP/2 402
 *     www-authenticate: Payment ... pay_to="0x0000000000000000000000000000000000000402"
 *     body accepts[0].pay_to = "0x0000000000000000000000000000000000000402"
 *
 *     $ curl -s https://api.opencapstack.com/.well-known/x402
 *       "pay_to": "0x0000000000000000000000000000000000000402"
 *
 * ## Why a boot-time warning was the wrong control
 *
 * #791 added one (I am not its author; #1652's reporter is, and reached this
 * conclusion about their own fix). A warning is read by whoever watches logs at
 * deploy time; the challenge is read by every agent that hits the endpoint,
 * forever. And the failure mode is **silent loss by a well-behaved client** —
 * a badly-behaved agent gets a 402 and gives up, while a correctly-implemented
 * one pays and loses the funds. The better the client, the worse the outcome.
 * Payment to a null address has no refund path.
 *
 * ## Three seams, and the control belongs at only one of them
 *
 * `getPlatformWallet()` reaches agents by three routes:
 *
 *   - `buildChallengeHeader()`   -> the `WWW-Authenticate` header
 *   - `buildAcceptsEntry()`      -> the 402 body's `accepts[]`
 *   - `buildUcpX402Capability()` -> `/.well-known/ucp`
 *
 * CORRECTED BY #1702 — THE LINE ABOVE USED TO READ "and /.well-known/x402",
 * AND THAT WAS FALSE. It is the mistake that let a fourth seam ship. That
 * builder feeds the UCP document ONLY; `routes/axDiscoveryRoutes.js` serves
 * `/.well-known/x402` from the static file with `getPlatformWallet()` stamped
 * in directly, calling no builder at all. Because the cases below exercise the
 * BUILDER rather than the route, they passed while production served the two
 * documents disagreeing on the same commit — UCP correctly flagged, x402 bare.
 * #1702 guards the route and drives it through supertest; see
 * tests/security/x402DiscoveryDocumentFailsClosed.test.js.
 *
 * The transferable part: a seam inventory written from the call graph of the
 * thing you fixed cannot see a path that reaches the same exposure without
 * passing through it. Enumerate from the OUTPUT — which public documents name
 * a wallet? — not from the function.
 *
 * My first implementation guarded all three by throwing from the builders. That
 * was wrong, and the existing suite said so: **43 failures across 4 suites**,
 * because the builders are pure and are legitimately called without a wallet —
 * `axUcpDiscovery`'s drift guard builds a challenge in order to COMPARE it
 * against the published capability, and that reporting path has nobody to
 * protect. A throwing builder converts a report into an outage: the #1007 trade
 * in the wrong direction.
 *
 * So the control sits at the **response boundary**, where the money actually
 * moves. Nobody pays a builder; they pay because a 402 told them to. The
 * middleware answers 503, so no agent is ever *instructed* to pay.
 *
 * The discovery documents keep publishing the capability — it is part of the
 * AX-audit discovery contract and `axUcpDiscovery` asserts its presence and
 * every field — but marked `available: false` with an explicit
 * `unavailable_reason`. An agent reading it can tell "advertised but not
 * currently receivable" from "ready to pay" without having to recognise a null
 * address.
 *
 * ## Why this does not cause an outage (#1007 checked, not assumed)
 *
 * `requirePaymentOrAuth` opens with `if (hasAnyCredential(req)) return next();`
 * so any credential-bearing request bypasses the middleware entirely before any
 * x402 logic runs. Exactly one route uses it
 * (`exportRoutes.js:46`, `GET /api/v1/exports/cap-table`), and its
 * authenticated path is unchanged. Only the pay-to-access route stands down —
 * loudly, to the party who would otherwise lose money.
 *
 * `PLACEHOLDER_WALLET` itself is deliberately KEPT: it is what makes
 * `isPlatformWalletConfigured()` able to detect the unset state. Removing it
 * would make an unset env var produce an empty `pay_to` — undetectable rather
 * than detectable.
 */

jest.unmock('../../config/x402');

const PLACEHOLDER = '0x0000000000000000000000000000000000000402';
const REAL_WALLET = '0x1111111111111111111111111111111111111111';
const ENV_VAR = 'X402_PLATFORM_WALLET_ADDRESS';

/**
 * Run `fn` against a freshly-loaded config/x402 with the wallet env var set or
 * unset, keeping it set FOR THE DURATION OF THE CALL.
 *
 * `getPlatformWallet()` reads `process.env` at CALL time, not module load (and
 * says so in its own doc comment), so restoring the env var before invoking the
 * returned config — which is what my first version of this helper did — made
 * every "real wallet" case read the placeholder. The failure looked exactly
 * like the bug under test, which is the trap worth recording: a harness that
 * mimics the symptom is indistinguishable from a reproduction until you read
 * the error.
 */
const withWallet = (wallet, fn) => {
  const prev = process.env[ENV_VAR];
  if (wallet === undefined) delete process.env[ENV_VAR];
  else process.env[ENV_VAR] = wallet;

  jest.resetModules();
  try {
    // eslint-disable-next-line global-require
    return fn(require('../../config/x402'));
  } finally {
    if (prev === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = prev;
  }
};

/** Run requirePaymentOrAuth against a credential-free request. */
const runMiddleware = async (wallet, reqOverrides = {}) => {
  const prev = process.env[ENV_VAR];
  if (wallet === undefined) delete process.env[ENV_VAR];
  else process.env[ENV_VAR] = wallet;

  jest.resetModules();
  // eslint-disable-next-line global-require
  const { requirePaymentOrAuth } = require('../../middleware/x402PaymentMiddleware');

  const headers = {};
  const req = { headers, get: (h) => headers[String(h).toLowerCase()], ...reqOverrides };
  const sent = { status: null, body: null, headers: {} };
  const res = {
    setHeader: (k, v) => { sent.headers[String(k).toLowerCase()] = v; },
    status: (c) => { sent.status = c; return res; },
    json: (b) => { sent.body = b; return res; }
  };
  let nextCalled = false;

  await requirePaymentOrAuth()(req, res, () => { nextCalled = true; });

  if (prev === undefined) delete process.env[ENV_VAR];
  else process.env[ENV_VAR] = prev;
  return { sent, nextCalled };
};

describe('Issue #1652 — the placeholder wallet is never advertised to an agent', () => {
  describe('the premise: the placeholder is detectable', () => {
    it('isPlatformWalletConfigured reports false when the env var is unset', () => {
      withWallet(undefined, (cfg) => {
        expect(cfg.getPlatformWallet()).toBe(PLACEHOLDER);
        expect(cfg.isPlatformWalletConfigured()).toBe(false);
      });
    });

    it('and true when a real wallet is configured', () => {
      withWallet(REAL_WALLET, (cfg) => {
        expect(cfg.getPlatformWallet()).toBe(REAL_WALLET);
        expect(cfg.isPlatformWalletConfigured()).toBe(true);
      });
    });
  });

  describe('seam 1 + 2 — the 402 challenge', () => {
    it('answers 503, not 402, when no wallet is configured', async () => {
      const { sent, nextCalled } = await runMiddleware(undefined);

      expect(sent.status).toBe(503);
      expect(nextCalled).toBe(false);
      // The agent must be able to tell "not configured" from "you underpaid".
      expect(JSON.stringify(sent.body)).toMatch(/not configured|unavailable/i);
    });

    it('never names the placeholder in the 503 body or any header', async () => {
      const { sent } = await runMiddleware(undefined);

      expect(JSON.stringify(sent.body)).not.toContain(PLACEHOLDER);
      expect(JSON.stringify(sent.headers)).not.toContain(PLACEHOLDER);
      // And it must not emit a payment challenge header at all — that header is
      // the instruction an agent acts on.
      expect(sent.headers['www-authenticate']).toBeUndefined();
    });

    it('still issues a normal 402 naming the REAL wallet when configured', async () => {
      // The availability guarantee: this fix must not disable a correctly
      // configured deployment's metered path.
      const { sent } = await runMiddleware(REAL_WALLET);

      expect(sent.status).toBe(402);
      expect(JSON.stringify(sent.body)).toContain(REAL_WALLET);
      expect(sent.headers['www-authenticate']).toContain(REAL_WALLET);
    });

    it('lets a credential-bearing request through regardless of wallet config', async () => {
      // #1007: the authenticated path must be untouched, or a money-loss fix
      // becomes an outage. Exactly one route uses this middleware, and its JWT
      // chain runs after it.
      const { nextCalled, sent } = await runMiddleware(undefined, {
        headers: { authorization: 'Bearer some.jwt.token' }
      });

      expect(nextCalled).toBe(true);
      expect(sent.status).toBeNull();
    });
  });

  // #1702: this block tests the BUILDER, which feeds /.well-known/ucp only.
// The /.well-known/x402 route reaches the same exposure without calling it,
// and is covered in tests/security/x402DiscoveryDocumentFailsClosed.test.js.
describe('seam 3 — the UCP discovery capability (builder level)', () => {
    it('marks the x402 capability UNAVAILABLE when no wallet is configured', () => {
      withWallet(undefined, (cfg) => {
        const cap = cfg.buildUcpX402Capability();

        // The capability STAYS PUBLISHED. I tried omitting it, and tried
        // throwing from the builder; both broke `axUcpDiscovery`, which asserts
        // this entry's presence and every field as part of the AX-audit
        // discovery contract. 43 tests across 4 suites said no, and they were
        // right: a builder that throws turns a reporting path into an outage —
        // the #1007 trade in the wrong direction.
        //
        // So the honest signal is an explicit flag an agent can read, rather
        // than asking it to recognise a null address.
        expect(cap.available).toBe(false);
        expect(cap.unavailable_reason).toMatch(/no platform wallet/i);
        expect(cap.unavailable_reason).toMatch(/do not send funds/i);
      });
    });

    it('marks it AVAILABLE when a real wallet is configured', () => {
      withWallet(REAL_WALLET, (cfg) => {
        const cap = cfg.buildUcpX402Capability();

        expect(cap.available).toBe(true);
        expect(cap.unavailable_reason).toBeUndefined();
        expect(cap.pay_to).toBe(REAL_WALLET);
      });
    });

    it('still publishes both capabilities either way (discovery contract)', () => {
      withWallet(undefined, (cfg) => {
        const types = cfg.buildUcpCapabilities().map((c) => c.type).sort();
        expect(types).toEqual(['ap2', 'x402']);
      });
      withWallet(REAL_WALLET, (cfg) => {
        const types = cfg.buildUcpCapabilities().map((c) => c.type).sort();
        expect(types).toEqual(['ap2', 'x402']);
      });
    });

    it('the builders stay pure — they do not throw without a wallet', () => {
      withWallet(undefined, (cfg) => {
        // Deliberate, and the opposite of what I first implemented.
        // `axUcpDiscovery`'s drift guard builds a challenge in order to COMPARE
        // it against the capability; a throwing builder breaks that reporting
        // path without protecting anyone, because nobody pays a builder.
        //
        // The control lives at the response boundary instead, where the money
        // actually moves: requirePaymentOrAuth answers 503, so no agent is ever
        // INSTRUCTED to pay. Asserted here so the next person does not
        // "harden" these builders and rediscover the 43 failures.
        expect(() => cfg.buildChallengeHeader()).not.toThrow();
        expect(() => cfg.buildAcceptsEntry()).not.toThrow();
      });
    });

    it('both builders work normally with a real wallet', () => {
      withWallet(REAL_WALLET, (cfg) => {
        expect(cfg.buildChallengeHeader()).toContain(REAL_WALLET);
        expect(cfg.buildAcceptsEntry().pay_to).toBe(REAL_WALLET);
      });
    });
  });

  describe('the placeholder constant is kept deliberately', () => {
    it('still exists, because it is what makes the unset state detectable', () => {
      withWallet(undefined, (cfg) => {
        // Removing it would make an unset env var produce an empty pay_to —
        // undetectable rather than detectable.
        expect(cfg.PLACEHOLDER_WALLET).toBe(PLACEHOLDER);
      });
    });
  });
});
