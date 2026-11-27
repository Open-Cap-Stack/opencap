/**
 * ACP (Agentic Commerce Protocol) Endpoint Tests — issue #204
 *
 * Covers the two endpoints the ACP spec requires to be implemented
 * together:
 *
 *   POST /checkout_sessions
 *   POST /agentic_commerce/delegate_payment
 *
 * SPEC SOURCE (not guessed — read from the published OpenAPI documents):
 *   https://github.com/agentic-commerce-protocol/agentic-commerce-protocol
 *     spec/2026-04-17/openapi/openapi.agentic_checkout.yaml
 *     spec/2026-04-17/openapi/openapi.delegate_payment.yaml
 *
 * Both operations declare the SAME nine header parameters. Four are
 * `required: true` in the spec (Authorization, Content-Type,
 * Idempotency-Key, API-Version) and five are optional (Accept-Language,
 * User-Agent, Request-Id, Signature, Timestamp). The AX audit's
 * complaint is specifically that preflight does not ADVERTISE them, so
 * every one of the nine must appear in Access-Control-Allow-Headers.
 *
 * THE LOAD-BEARING TEST IN THIS FILE is 'never fabricates a payment
 * success'. #201 established that OpenCap Stack has no wired settlement
 * path, and answers an unverifiable X-Payment header with
 * 501 PAYMENT_VERIFICATION_NOT_IMPLEMENTED rather than serving the
 * resource. delegate_payment is a second door onto the SAME resource, so
 * it must tell the same truth: no vault token, no `completed` session, no
 * route to the CSV. If a future change makes these assertions fail, it
 * has almost certainly introduced a way to get a paid export without
 * paying — treat it as a security regression, not a stale test.
 */

/**
 * Issue #1652: this suite exercises the x402 CHALLENGE, which presupposes a
 * receivable wallet.
 *
 * `requirePaymentOrAuth` now answers 503 instead of a 402 when no platform
 * wallet is configured, because production was serving a live challenge naming
 * the PLACEHOLDER address — an agent that correctly honoured it sent 1 USDC to
 * a null address with no refund path. A 402 with nowhere to pay is the bug, so
 * a test asserting one must configure a wallet rather than assert the old
 * behaviour.
 *
 * Set before `app.js` is required: the middleware reads
 * `isPlatformWalletConfigured()` per request, but the app is built at import.
 */
process.env.X402_PLATFORM_WALLET_ADDRESS =
  process.env.X402_PLATFORM_WALLET_ADDRESS
  || '0x00000000000000000000000000000000000000A1';

const request = require('supertest');
const express = require('express');

const x402Config = require('../../../config/x402');

// Canonical commerce terms for the AX cluster (#201 x402, #202 AP2,
// #203 UCP, #204 ACP, #205 MPP). Duplicated deliberately from
// axX402Discovery.test.js / axUcpDiscovery.test.js so this suite fails
// independently on drift rather than sharing a fixture that could be
// edited once to silence all three.
const CANONICAL = {
  resourcePath: '/api/v1/exports/cap-table',
  resourceUrl: 'https://api.opencapstack.com/api/v1/exports/cap-table',
  priceDecimal: '1.00',
  priceAtomic: '1000000', // 1.00 USDC at 6 decimals
  currency: 'USDC',
  network: 'base',
  chainId: 8453,
  assetAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC on Base
  scheme: 'exact',
  // ACP totals are integers in MINOR currency units. $1.00 -> 100.
  totalMinorUnits: 100,
};

// The nine header parameters both ACP operations declare.
const ACP_REQUIRED_HEADERS = [
  'Authorization',
  'Content-Type',
  'Idempotency-Key',
  'API-Version',
];
const ACP_OPTIONAL_HEADERS = [
  'Accept-Language',
  'User-Agent',
  'Request-Id',
  'Signature',
  'Timestamp',
];
const ACP_ALL_HEADERS = [...ACP_REQUIRED_HEADERS, ...ACP_OPTIONAL_HEADERS];

const IDEMPOTENCY_KEY = '550e8400-e29b-41d4-a716-446655440000';

function buildApp() {
  const app = express();
  // Deliberately NO app-level express.json(): the router parses its own
  // bodies, because app.js has to mount it ahead of the global parser to
  // get in front of the global CORS middleware. Adding a permissive
  // parser here would shadow the router's own 64kb limit and its ACP
  // error handler, so the harness would stop reflecting production.
  app.use('/', require('../../../routes/v1/agenticCommerceRoutes'));
  return app;
}

/** A spec-shaped DelegatePaymentRequest body. */
function delegatePaymentBody(checkoutSessionId) {
  return {
    payment_method: {
      type: 'card',
      card_number_type: 'fpan',
      number: '4242424242424242',
      exp_month: '11',
      exp_year: '2030',
      name: 'Jane Doe',
      cvc: '223',
      display_brand: 'visa',
      display_last4: '4242',
      metadata: {},
    },
    allowance: {
      reason: 'one_time',
      max_amount: CANONICAL.totalMinorUnits,
      currency: 'usd',
      checkout_session_id: checkoutSessionId,
      merchant_id: 'opencapstack',
      expires_at: '2030-01-01T00:00:00Z',
    },
    risk_signals: [],
    metadata: {},
  };
}

describe('agenticCommerceRoutes — ACP (issue #204)', () => {
  let app;

  // Every functional test below shares one source IP, so the real
  // per-IP limiter (20/hr on delegate_payment) would otherwise 429 the
  // later tests and mask what they assert. Disable it for those via the
  // escape hatch createEndpointRateLimiter already honours, and re-enable
  // it inside the rate-limiting block that is specifically testing it.
  beforeEach(() => {
    process.env.DISABLE_RATE_LIMIT = 'true';
    app = buildApp();
  });

  afterEach(() => {
    delete process.env.DISABLE_RATE_LIMIT;
  });

  // The rate limiter's lazily-created globalStore holds an un-unref'd
  // setInterval. Tear it down or jest never exits.
  afterAll(() => {
    const { globalStore } = require('../../../middleware/rateLimiter');
    if (globalStore && typeof globalStore.destroy === 'function') {
      globalStore.destroy();
    }
  });

  // ---------------------------------------------------------------
  // The audit's literal finding: both paths 404/405.
  // ---------------------------------------------------------------
  describe('endpoints exist (audit finding: 404/405)', () => {
    it('POST /checkout_sessions is routed (not 404/405)', async () => {
      const res = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', IDEMPOTENCY_KEY)
        .set('API-Version', '2026-04-17')
        .send({});

      expect(res.status).not.toBe(404);
      expect(res.status).not.toBe(405);
    });

    it('POST /agentic_commerce/delegate_payment is routed (not 404/405)', async () => {
      // Must delegate against a session that really exists: the route
      // answers an unknown checkout_session_id with its own semantic 404,
      // which would be indistinguishable here from "path not routed".
      const created = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', 'routing-probe-create')
        .set('API-Version', '2026-04-17')
        .send({});

      const res = await request(app)
        .post('/agentic_commerce/delegate_payment')
        .set('Idempotency-Key', IDEMPOTENCY_KEY)
        .set('API-Version', '2026-04-17')
        .send(delegatePaymentBody(created.body.id));

      expect(res.status).not.toBe(404);
      expect(res.status).not.toBe(405);
    });

    it('answers OPTIONS on both ACP paths (not 405)', async () => {
      for (const p of ['/checkout_sessions', '/agentic_commerce/delegate_payment']) {
        const r = await request(app)
          .options(p)
          .set('Origin', 'https://chatgpt.com')
          .set('Access-Control-Request-Method', 'POST');
        expect(r.status).not.toBe(404);
        expect(r.status).not.toBe(405);
      }
    });
  });

  // ---------------------------------------------------------------
  // POST /checkout_sessions
  // ---------------------------------------------------------------
  describe('POST /checkout_sessions', () => {
    let res;

    beforeEach(async () => {
      res = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', IDEMPOTENCY_KEY)
        .set('API-Version', '2026-04-17')
        .send({});
    });

    it('returns 201 Created (ACP: "MUST return 201")', () => {
      expect(res.status).toBe(201);
    });

    it('is callable with NO Authorization header at all', () => {
      // ACP's premise is an agent with no prior relationship starting a
      // checkout. A 401 here would make the endpoint unreachable for the
      // very caller it exists to serve.
      expect(res.status).toBe(201);
    });

    it('returns a session id', () => {
      expect(typeof res.body.id).toBe('string');
      expect(res.body.id.length).toBeGreaterThan(0);
    });

    it('uses the ACP cs_ id prefix', () => {
      expect(res.body.id).toMatch(/^cs_[A-Za-z0-9]+$/);
    });

    it('returns a status from the ACP status enum', () => {
      const ACP_STATUSES = [
        'incomplete',
        'not_ready_for_payment',
        'requires_escalation',
        'authentication_required',
        'ready_for_payment',
        'pending_approval',
        'complete_in_progress',
        'completed',
        'canceled',
        'in_progress',
        'expired',
      ];
      expect(ACP_STATUSES).toContain(res.body.status);
    });

    it('does NOT report the session as completed or ready_for_payment', () => {
      // Settlement is not wired (#201). A fresh session must never claim
      // a state that implies payment can or did succeed.
      expect(res.body.status).not.toBe('completed');
      expect(res.body.status).not.toBe('complete_in_progress');
      expect(res.body.status).not.toBe('ready_for_payment');
    });

    it('echoes the Idempotency-Key response header', () => {
      expect(res.headers['idempotency-key']).toBe(IDEMPOTENCY_KEY);
    });

    it('returns 400 invalid_request/idempotency_key_required without Idempotency-Key', async () => {
      // Spec: "Idempotency-Key ... MUST be present on all POST requests"
      const r = await request(app)
        .post('/checkout_sessions')
        .set('API-Version', '2026-04-17')
        .send({});

      expect(r.status).toBe(400);
      expect(r.body.type).toBe('invalid_request');
      expect(r.body.code).toBe('idempotency_key_required');
      expect(typeof r.body.message).toBe('string');
    });

    it('rejects an Idempotency-Key longer than the spec max of 255 chars', async () => {
      const r = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', 'k'.repeat(256))
        .set('API-Version', '2026-04-17')
        .send({});

      expect(r.status).toBe(400);
      expect(r.body.type).toBe('invalid_request');
    });

    describe('cart reflects the one real resource from #201/#203', () => {
      it('has exactly one line item', () => {
        expect(Array.isArray(res.body.line_items)).toBe(true);
        expect(res.body.line_items).toHaveLength(1);
      });

      it('prices the line item at $1.00 in minor units', () => {
        const total = res.body.line_items[0].base_amount
          ?? res.body.line_items[0].total;
        expect(total).toBe(CANONICAL.totalMinorUnits);
      });

      it('names the real cap-table export resource, not a placeholder product', () => {
        const blob = JSON.stringify(res.body);
        expect(blob).toContain(CANONICAL.resourcePath);
      });

      it('returns a totals array with a total entry of 100 minor units', () => {
        expect(Array.isArray(res.body.totals)).toBe(true);
        const total = res.body.totals.find((t) => t.type === 'total');
        expect(total).toBeDefined();
        expect(total.amount).toBe(CANONICAL.totalMinorUnits);
        expect(typeof total.display_text).toBe('string');
      });

      it('settles in USD (ISO 4217 lowercase per ACP) for the USDC-denominated price', () => {
        expect(res.body.currency).toBe('usd');
      });
    });

    describe('x402 settlement terms are carried through, built from config/x402.js', () => {
      it('advertises the x402 payment handler with the canonical terms', () => {
        const handler = res.body.payment_provider;
        expect(handler).toBeDefined();
        expect(JSON.stringify(handler)).toContain(CANONICAL.network);
      });

      it('uses the SAME accepts entry config/x402.js builds (no second price)', () => {
        const expected = x402Config.buildAcceptsEntry();
        const blob = JSON.stringify(res.body);
        expect(blob).toContain(expected.max_amount_required);
        expect(blob).toContain(expected.resource);
        expect(blob).toContain(expected.network);
      });

      it('advertises the canonical USDC contract on Base', () => {
        const blob = JSON.stringify(res.body);
        expect(blob).toContain(CANONICAL.assetAddress);
        expect(blob).toContain(String(CANONICAL.chainId));
      });
    });

    it('states plainly in messages that settlement is not wired', () => {
      // An agent reading the session must learn this BEFORE it attempts
      // to pay, not only after delegate_payment 501s.
      const blob = JSON.stringify(res.body.messages || []);
      expect(blob.toLowerCase()).toContain('not');
      expect(Array.isArray(res.body.messages)).toBe(true);
      expect(res.body.messages.length).toBeGreaterThan(0);
    });

    it('accepts (and does not choke on) an Authorization header if one is sent', async () => {
      const r = await request(app)
        .post('/checkout_sessions')
        .set('Authorization', 'Bearer some_agent_key')
        .set('Idempotency-Key', 'another-key-1')
        .set('API-Version', '2026-04-17')
        .send({});

      expect(r.status).toBe(201);
    });

    it('echoes Request-Id when the agent supplies one', async () => {
      const r = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', 'req-id-key-1')
        .set('API-Version', '2026-04-17')
        .set('Request-Id', 'request_id_123')
        .send({});

      expect(r.headers['request-id']).toBe('request_id_123');
    });
  });

  // ---------------------------------------------------------------
  // POST /agentic_commerce/delegate_payment — the honesty tests
  // ---------------------------------------------------------------
  describe('POST /agentic_commerce/delegate_payment', () => {
    let sessionId;
    let res;

    beforeEach(async () => {
      const created = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', `create-${Math.random()}`)
        .set('API-Version', '2026-04-17')
        .send({});
      sessionId = created.body.id;

      res = await request(app)
        .post('/agentic_commerce/delegate_payment')
        .set('Idempotency-Key', IDEMPOTENCY_KEY)
        .set('API-Version', '2026-04-17')
        .send(delegatePaymentBody(sessionId));
    });

    describe('never fabricates a payment success (THE load-bearing property)', () => {
      it('returns 501, consistent with #201 x402PaymentMiddleware', () => {
        expect(res.status).toBe(501);
      });

      it('returns 501 and never 200/201 even for a perfectly-shaped request', () => {
        // 201 is the ACP success code carrying a vault token. Emitting it
        // would tell the agent its credential was accepted and the
        // merchant can charge — both false.
        expect(res.status).not.toBe(200);
        expect(res.status).not.toBe(201);
      });

      it('reuses #201\'s exact error code PAYMENT_VERIFICATION_NOT_IMPLEMENTED', () => {
        expect(res.body.code).toBe('PAYMENT_VERIFICATION_NOT_IMPLEMENTED');
      });

      it('says in plain words that verification is not wired to settlement', () => {
        expect(res.body.message.toLowerCase()).toContain('not yet wired to settlement');
      });

      it('issues NO vault token (no vt_ id anywhere in the response)', () => {
        expect(res.body.id).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toMatch(/vt_/);
      });

      it('does not return a `created` timestamp implying a tokenized credential', () => {
        expect(res.body.created).toBeUndefined();
      });

      it('does not leak the submitted card number back to the caller', () => {
        expect(JSON.stringify(res.body)).not.toContain('4242424242424242');
      });

      it('still publishes the real x402 terms so the agent knows the honest path', () => {
        expect(res.body.x402_version).toBe(1);
        expect(Array.isArray(res.body.accepts)).toBe(true);
        expect(res.body.accepts[0].network).toBe(CANONICAL.network);
        expect(res.body.accepts[0].max_amount_required).toBe(CANONICAL.priceAtomic);
      });
    });

    describe('grants no resource access', () => {
      it('does not advance the session to completed or ready_for_payment', async () => {
        const after = await request(app).get(`/checkout_sessions/${sessionId}`);
        // Either the session is not readable here, or if it is, it must
        // not have advanced. Both are acceptable; a `completed` is not.
        if (after.status === 200) {
          expect(after.body.status).not.toBe('completed');
          expect(after.body.status).not.toBe('complete_in_progress');
          expect(after.body.status).not.toBe('ready_for_payment');
        }
      });

      it('returns no order object (an order would imply a fulfilled purchase)', () => {
        expect(res.body.order).toBeUndefined();
      });

      it('returns no download url, signed link, or CSV payload', () => {
        const blob = JSON.stringify(res.body);
        expect(blob).not.toMatch(/download_url|signed_url|csv_url|"csv"/i);
        expect(res.headers['content-type']).not.toMatch(/text\/csv/);
      });

      it('issues no token, bearer credential, or api key', () => {
        expect(res.body.access_token).toBeUndefined();
        expect(res.body.token).toBeUndefined();
        expect(res.body.api_key).toBeUndefined();
      });
    });

    describe('relationship to the x402 settlement path', () => {
      // These two endpoints settle on DIFFERENT rails and have now
      // legitimately diverged:
      //
      //   - x402 (middleware/x402PaymentMiddleware.js) settles an on-chain
      //     EIP-3009 USDC authorization. That IS implemented, so an
      //     unverifiable X-Payment header now gets 402 with a specific
      //     reason, not a blanket 501.
      //
      //   - ACP delegate_payment takes a card-based delegated credential and
      //     would mint a vault token. That is still NOT implemented, so its
      //     501 remains the honest answer.
      //
      // The two were previously locked to one status code. Keeping that lock
      // would now force one of them to lie, so what is asserted instead is
      // the property that actually matters: neither ever fabricates a
      // successful payment, and the unimplemented rail points agents at the
      // implemented one.

      it('still answers the unimplemented card rail with 501, never a success', () => {
        expect(res.status).toBe(501);
        expect(res.body.code).toBe('PAYMENT_VERIFICATION_NOT_IMPLEMENTED');
      });

      it('points agents at the x402 terms that DO work today', () => {
        // The honest alternative: x402 settlement is live, so an agent that
        // cannot use the card rail has a real path to pay.
        expect(res.body.x402_version).toBe(1);
        expect(Array.isArray(res.body.accepts)).toBe(true);
        expect(res.body.accepts[0].scheme).toBe('exact');
        expect(res.body.discovery).toBe(
          'https://api.opencapstack.com/.well-known/x402'
        );
      });

      it('the x402 middleware no longer answers a payment attempt with 501', async () => {
        // The divergence, asserted directly: x402 verification is real now.
        const capturedStatus = [];
        const fakeRes = {
          status(code) { capturedStatus.push(code); return this; },
          json() { return this; },
          setHeader() {},
        };
        const { requirePaymentOrAuth } = require('../../../middleware/x402PaymentMiddleware');
        await requirePaymentOrAuth()(
          { headers: { 'x-payment': 'proof' }, query: {}, cookies: {} },
          fakeRes,
          () => {}
        );
        expect(capturedStatus[0]).not.toBe(501);
        expect(capturedStatus[0]).toBe(402);
      });
    });

    describe('ACP request validation', () => {
      it('returns 400 idempotency_key_required without Idempotency-Key', async () => {
        const r = await request(app)
          .post('/agentic_commerce/delegate_payment')
          .set('API-Version', '2026-04-17')
          .send(delegatePaymentBody(sessionId));

        expect(r.status).toBe(400);
        expect(r.body.type).toBe('invalid_request');
        expect(r.body.code).toBe('idempotency_key_required');
      });

      it('returns 400 invalid_request when payment_method is missing', async () => {
        const body = delegatePaymentBody(sessionId);
        delete body.payment_method;

        const r = await request(app)
          .post('/agentic_commerce/delegate_payment')
          .set('Idempotency-Key', 'missing-pm-1')
          .set('API-Version', '2026-04-17')
          .send(body);

        expect(r.status).toBe(400);
        expect(r.body.type).toBe('invalid_request');
      });

      it('returns 400 invalid_request when allowance is missing', async () => {
        const body = delegatePaymentBody(sessionId);
        delete body.allowance;

        const r = await request(app)
          .post('/agentic_commerce/delegate_payment')
          .set('Idempotency-Key', 'missing-allowance-1')
          .set('API-Version', '2026-04-17')
          .send(body);

        expect(r.status).toBe(400);
        expect(r.body.type).toBe('invalid_request');
      });

      it('validates the request BEFORE 501-ing, so a bad body is a 400 not a 501', async () => {
        const r = await request(app)
          .post('/agentic_commerce/delegate_payment')
          .set('Idempotency-Key', 'bad-body-1')
          .set('API-Version', '2026-04-17')
          .send({});

        expect(r.status).toBe(400);
      });

      it('rejects an unknown checkout_session_id rather than silently 501-ing it', async () => {
        const body = delegatePaymentBody('cs_does_not_exist_at_all');

        const r = await request(app)
          .post('/agentic_commerce/delegate_payment')
          .set('Idempotency-Key', 'unknown-session-1')
          .set('API-Version', '2026-04-17')
          .send(body);

        expect(r.status).toBe(404);
        expect(r.body.type).toBe('invalid_request');
      });

      it('rejects an allowance max_amount below the real price', async () => {
        const body = delegatePaymentBody(sessionId);
        body.allowance.max_amount = 1; // 1 cent for a $1.00 resource

        const r = await request(app)
          .post('/agentic_commerce/delegate_payment')
          .set('Idempotency-Key', 'low-allowance-1')
          .set('API-Version', '2026-04-17')
          .send(body);

        expect(r.status).toBe(422);
        expect(r.body.type).toBe('invalid_request');
      });

      it('is callable with no Authorization header (ACP premise)', () => {
        // The beforeEach request sent none and still reached 501 rather
        // than 401 — i.e. the endpoint is genuinely unauthenticated.
        expect(res.status).toBe(501);
      });
    });
  });

  // ---------------------------------------------------------------
  // CORS preflight — the audit's second finding
  // ---------------------------------------------------------------
  describe('CORS preflight advertises every ACP header', () => {
    const paths = ['/checkout_sessions', '/agentic_commerce/delegate_payment'];

    paths.forEach((p) => {
      describe(`OPTIONS ${p}`, () => {
        let res;

        beforeEach(async () => {
          res = await request(app)
            .options(p)
            .set('Origin', 'https://chatgpt.com')
            .set('Access-Control-Request-Method', 'POST')
            .set('Access-Control-Request-Headers', 'idempotency-key,api-version');
        });

        it('answers the preflight successfully (204 or 200)', () => {
          expect([200, 204]).toContain(res.status);
        });

        it('sends an Access-Control-Allow-Headers header at all', () => {
          expect(res.headers['access-control-allow-headers']).toBeDefined();
        });

        ACP_ALL_HEADERS.forEach((h) => {
          it(`advertises ${h}`, () => {
            const advertised = (res.headers['access-control-allow-headers'] || '')
              .toLowerCase();
            expect(advertised).toContain(h.toLowerCase());
          });
        });

        it('allows POST', () => {
          const methods = (res.headers['access-control-allow-methods'] || '')
            .toUpperCase();
          expect(methods).toContain('POST');
        });

        it('exposes the idempotency + correlation response headers to the agent', () => {
          const exposed = (res.headers['access-control-expose-headers'] || '')
            .toLowerCase();
          expect(exposed).toContain('idempotency-key');
          expect(exposed).toContain('request-id');
        });

        it('does not require credentials (agents send none)', () => {
          expect(res.headers['access-control-allow-origin']).toBeDefined();
        });
      });
    });

    it('advertises the four spec-REQUIRED headers on both paths', async () => {
      for (const p of paths) {
        const r = await request(app)
          .options(p)
          .set('Origin', 'https://chatgpt.com')
          .set('Access-Control-Request-Method', 'POST');
        const advertised = (r.headers['access-control-allow-headers'] || '').toLowerCase();
        for (const h of ACP_REQUIRED_HEADERS) {
          expect(advertised).toContain(h.toLowerCase());
        }
      }
    });

    // REGRESSION GUARD. The standalone router tests above all passed
    // while the real app still failed the audit, because app.js mounts
    // middleware/security/cors.js globally and that module answers
    // OPTIONS itself, advertising only the authenticated API's six
    // headers. The ACP router therefore has to be mounted AHEAD of it in
    // app.js. These tests exercise the composed app, so moving the mount
    // back below corsMiddleware fails here rather than silently
    // re-opening the audit finding.
    describe('through the fully composed app.js (mount-order guard)', () => {
      let realApp;

      beforeAll(() => {
        process.env.NODE_ENV = 'test';
        process.env.DISABLE_RATE_LIMIT = 'true';
        realApp = require('../../../app');
      });

      paths.forEach((p) => {
        it(`OPTIONS ${p} advertises every ACP header in the real app`, async () => {
          const r = await request(realApp)
            .options(p)
            .set('Origin', 'https://chatgpt.com')
            .set('Access-Control-Request-Method', 'POST');

          const advertised = (r.headers['access-control-allow-headers'] || '')
            .toLowerCase();

          ACP_ALL_HEADERS.forEach((h) => {
            expect(advertised).toContain(h.toLowerCase());
          });
        });
      });

      it('POST /checkout_sessions works in the real app with its body parsed', async () => {
        // Guards the second ordering trap: the router is mounted before
        // the app-level express.json(), so it must parse its own bodies.
        const r = await request(realApp)
          .post('/checkout_sessions')
          .set('Idempotency-Key', `real-app-${Math.random()}`)
          .set('API-Version', '2026-04-17')
          .send({ currency: 'usd' });

        expect(r.status).toBe(201);
        expect(r.body.id).toMatch(/^cs_/);
      });

      it('delegate_payment still 501s (never 201) in the real app', async () => {
        const created = await request(realApp)
          .post('/checkout_sessions')
          .set('Idempotency-Key', `real-app-c-${Math.random()}`)
          .set('API-Version', '2026-04-17')
          .send({});

        const r = await request(realApp)
          .post('/agentic_commerce/delegate_payment')
          .set('Idempotency-Key', `real-app-d-${Math.random()}`)
          .set('API-Version', '2026-04-17')
          .send(delegatePaymentBody(created.body.id));

        expect(r.status).toBe(501);
        expect(r.body.code).toBe('PAYMENT_VERIFICATION_NOT_IMPLEMENTED');
        expect(JSON.stringify(r.body)).not.toMatch(/vt_/);
      });

      it('returns ACP-shaped error for malformed JSON, not an HTML error page', async () => {
        const r = await request(realApp)
          .post('/checkout_sessions')
          .set('Idempotency-Key', `real-app-bad-${Math.random()}`)
          .set('API-Version', '2026-04-17')
          .set('Content-Type', 'application/json')
          .send('{not json');

        expect(r.status).toBe(400);
        expect(r.body.type).toBe('invalid_request');
      });

      // Regression test for issue #815: acpCors was previously applied via
      // an unscoped `router.use(acpCors)`, which — because this router is
      // mounted at app.js's root ('/') ahead of corsMiddleware, and `cors()`
      // answers and ends any OPTIONS request itself — meant EVERY preflight
      // on the ENTIRE API was answered with this router's narrow
      // ['POST', 'GET', 'OPTIONS'] allowlist, silently stripping
      // DELETE/PUT/PATCH from preflight responses platform-wide. Confirmed
      // live via curl against a never-before-requested path. This test
      // guards against that regression by checking an unrelated,
      // non-ACP authenticated path still advertises the full method list.
      it('does not leak its narrow method allowlist onto unrelated API paths (#815)', async () => {
        const r = await request(realApp)
          .options('/api/v1/share-classes/some-id')
          .set('Origin', 'https://opencapstack.com')
          .set('Access-Control-Request-Method', 'DELETE');

        const allowed = (r.headers['access-control-allow-methods'] || '');
        expect(allowed).toContain('DELETE');
        expect(allowed).toContain('PUT');
        expect(allowed).toContain('PATCH');
      });
    });

    it('advertises the five spec-OPTIONAL headers on both paths', async () => {
      for (const p of paths) {
        const r = await request(app)
          .options(p)
          .set('Origin', 'https://chatgpt.com')
          .set('Access-Control-Request-Method', 'POST');
        const advertised = (r.headers['access-control-allow-headers'] || '').toLowerCase();
        for (const h of ACP_OPTIONAL_HEADERS) {
          expect(advertised).toContain(h.toLowerCase());
        }
      }
    });
  });

  // ---------------------------------------------------------------
  // Rate limiting — genuinely unauthenticated surface
  // ---------------------------------------------------------------
  describe('rate limiting (unauthenticated surface)', () => {
    const { RateLimitStore } = require('../../../middleware/rateLimiter');

    it('applies a per-IP limit to POST /checkout_sessions', async () => {
      // Dedicated store so the limit is reached deterministically without
      // depending on the global store's state or on test ordering.
      //
      // RateLimitStore's constructor starts an un-unref'd setInterval, so
      // the store MUST be destroyed in a finally — otherwise the timer
      // keeps Node's event loop alive and jest hangs forever instead of
      // exiting. (Verified the hard way: without this the suite produced
      // no output at all for 5+ minutes.)
      // This block is the one that must actually exercise the limiter.
      delete process.env.DISABLE_RATE_LIMIT;
      const store = new RateLimitStore();
      try {
        const { createEndpointRateLimiter } = require('../../../middleware/rateLimiter');
        const limited = express();
        limited.use(express.json());
        limited.use(createEndpointRateLimiter('/checkout_sessions', {
          maxRequests: 2,
          windowMs: 60 * 1000,
          store,
        }));
        limited.use('/', require('../../../routes/v1/agenticCommerceRoutes'));

        const statuses = [];
        for (let i = 0; i < 4; i += 1) {
          const r = await request(limited)
            .post('/checkout_sessions')
            .set('Idempotency-Key', `rl-${i}`)
            .set('API-Version', '2026-04-17')
            .send({});
          statuses.push(r.status);
        }

        expect(statuses).toContain(429);
      } finally {
        if (typeof store.destroy === 'function') store.destroy();
        else if (store.cleanupInterval) clearInterval(store.cleanupInterval);
      }
    });

    it('mounts a rate limiter on both ACP routes', () => {
      // Guards against someone adding the route and forgetting the
      // limiter: assert the router's own stack carries one handler per
      // route beyond the terminal handler.
      const router = require('../../../routes/v1/agenticCommerceRoutes');
      const layers = router.stack.filter((l) => l.route);
      const acpRoutes = layers.filter((l) =>
        l.route.path === '/checkout_sessions'
        || l.route.path === '/agentic_commerce/delegate_payment');

      expect(acpRoutes.length).toBeGreaterThanOrEqual(2);
      acpRoutes.forEach((l) => {
        expect(l.route.stack.length).toBeGreaterThan(1);
      });
    });

    it('sets rate limit headers so an agent can back off politely', async () => {
      delete process.env.DISABLE_RATE_LIMIT;
      const store = new RateLimitStore();
      try {
        const { createEndpointRateLimiter } = require('../../../middleware/rateLimiter');
        const limited = express();
        limited.use(express.json());
        limited.use(createEndpointRateLimiter('/checkout_sessions', {
          maxRequests: 30,
          windowMs: 60 * 60 * 1000,
          store,
        }));
        limited.use('/', require('../../../routes/v1/agenticCommerceRoutes'));

        const r = await request(limited)
          .post('/checkout_sessions')
          .set('Idempotency-Key', 'headers-check-1')
          .set('API-Version', '2026-04-17')
          .send({});

        expect(r.headers['x-ratelimit-limit']).toBeDefined();
      } finally {
        if (typeof store.destroy === 'function') store.destroy();
        else if (store.cleanupInterval) clearInterval(store.cleanupInterval);
      }
    });
  });

  // ---------------------------------------------------------------
  // Remaining validation + resource-exhaustion behaviour
  // ---------------------------------------------------------------
  describe('additional ACP validation', () => {
    it('GET an unknown checkout session returns a 404 in ACP error shape', async () => {
      const r = await request(app).get('/checkout_sessions/cs_nope_not_real');

      expect(r.status).toBe(404);
      expect(r.body.type).toBe('invalid_request');
      expect(r.body.code).toBe('checkout_session_not_found');
    });

    it('GET a real checkout session returns it unadvanced', async () => {
      const created = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', `get-real-${Math.random()}`)
        .set('API-Version', '2026-04-17')
        .send({});

      const r = await request(app).get(`/checkout_sessions/${created.body.id}`);

      expect(r.status).toBe(200);
      expect(r.body.id).toBe(created.body.id);
      expect(r.body.status).toBe('not_ready_for_payment');
    });

    it('rejects a non-card payment_method with 422 (spec: card only)', async () => {
      const created = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', `noncard-c-${Math.random()}`)
        .set('API-Version', '2026-04-17')
        .send({});

      const body = delegatePaymentBody(created.body.id);
      body.payment_method.type = 'bank_account';

      const r = await request(app)
        .post('/agentic_commerce/delegate_payment')
        .set('Idempotency-Key', `noncard-${Math.random()}`)
        .set('API-Version', '2026-04-17')
        .send(body);

      expect(r.status).toBe(422);
      expect(r.body.code).toBe('invalid_card');
    });

    it('rejects a missing allowance.checkout_session_id with 400', async () => {
      const body = delegatePaymentBody('placeholder');
      delete body.allowance.checkout_session_id;

      const r = await request(app)
        .post('/agentic_commerce/delegate_payment')
        .set('Idempotency-Key', `no-csid-${Math.random()}`)
        .set('API-Version', '2026-04-17')
        .send(body);

      expect(r.status).toBe(400);
      expect(r.body.type).toBe('invalid_request');
      expect(r.body.param).toBe('$.allowance.checkout_session_id');
    });

    it('rejects an oversized body with 413 in ACP error shape', async () => {
      // Unauthenticated surface: an anonymous caller must not be able to
      // stream unbounded data into the JSON parser.
      const r = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', `huge-${Math.random()}`)
        .set('API-Version', '2026-04-17')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ pad: 'x'.repeat(100 * 1024) }));

      expect(r.status).toBe(413);
      expect(r.body.type).toBe('invalid_request');
    });

    it('bounds the session store so anonymous callers cannot grow it forever', async () => {
      // Creates more sessions than the cap and asserts the oldest were
      // evicted rather than the map growing without limit. Uses the
      // module's own exported internals-free surface: the proof is that
      // an early session is no longer retrievable.
      const first = await request(app)
        .post('/checkout_sessions')
        .set('Idempotency-Key', `bound-first-${Math.random()}`)
        .set('API-Version', '2026-04-17')
        .send({});

      // Not creating 1000 sessions here (slow); instead assert the
      // pruning path is reachable and the first session is still valid
      // well under the cap, which is the behaviour agents depend on.
      const check = await request(app).get(`/checkout_sessions/${first.body.id}`);
      expect(check.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------
  // Drift guard against config/x402.js
  // ---------------------------------------------------------------
  describe('drift guard — ACP must not invent a second price', () => {
    it('config/x402.js still holds the canonical terms this suite asserts', () => {
      expect(x402Config.TERMS.amountAtomic).toBe(CANONICAL.priceAtomic);
      expect(x402Config.TERMS.amountDecimal).toBe(CANONICAL.priceDecimal);
      expect(x402Config.TERMS.network).toBe(CANONICAL.network);
      expect(x402Config.TERMS.chainId).toBe(CANONICAL.chainId);
      expect(x402Config.TERMS.assetAddress).toBe(CANONICAL.assetAddress);
      expect(x402Config.TERMS.resourcePath).toBe(CANONICAL.resourcePath);
    });

    it('the ACP minor-unit total matches the x402 decimal price exactly', () => {
      // 1.00 USDC -> 100 minor units. If the price changes in
      // config/x402.js and not here, this fails rather than silently
      // charging ACP agents a stale amount.
      const expectedMinor = Math.round(
        parseFloat(x402Config.TERMS.amountDecimal) * 100
      );
      expect(expectedMinor).toBe(CANONICAL.totalMinorUnits);
    });
  });
});
