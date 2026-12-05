/**
 * ACP (Agentic Commerce Protocol) Routes
 *
 * Issue #204 (Open-Cap-Stack/opencap). Implements the two endpoints the
 * ACP spec requires to be present together, at the spec's exact paths:
 *
 *   POST /checkout_sessions
 *   POST /agentic_commerce/delegate_payment
 *
 * SPEC SOURCE — read, not guessed. The published OpenAPI documents at
 * https://github.com/agentic-commerce-protocol/agentic-commerce-protocol,
 * version 2026-04-17:
 *   spec/2026-04-17/openapi/openapi.agentic_checkout.yaml
 *   spec/2026-04-17/openapi/openapi.delegate_payment.yaml
 *
 * Both operations declare the SAME nine header parameters:
 *   required: Authorization, Content-Type, Idempotency-Key, API-Version
 *   optional: Accept-Language, User-Agent, Request-Id, Signature, Timestamp
 * Response headers on success: Idempotency-Key (echo), Request-Id (echo),
 * Idempotent-Replayed ("true" on a cached replay).
 *
 * ────────────────────────────────────────────────────────────────────
 * WHAT THESE ENDPOINTS SELL
 *
 * Exactly one thing: a single cap-table CSV export, $1.00 USDC, the SAME
 * resource #201 meters at GET /api/v1/exports/cap-table and #203
 * publishes in public/.well-known/ucp. Every price, network, asset and
 * resource URL below is built by calling config/x402.js — there is no
 * second, ACP-only product and no separately-maintained price. A drift
 * guard in tests/unit/routes/agenticCommerceRoutes.test.js fails the
 * build if the ACP minor-unit total and config/x402.js ever disagree.
 *
 * ────────────────────────────────────────────────────────────────────
 * WHAT delegate_payment DELIBERATELY DOES NOT DO — do not "fix" this
 *
 * It does not settle a payment, and it never pretends to. #201 established
 * that OpenCap Stack has no wired settlement integration, so its x402
 * middleware answers an unverifiable `X-Payment` header with
 * 501 PAYMENT_VERIFICATION_NOT_IMPLEMENTED rather than serving the
 * resource. delegate_payment is a second door onto the same resource and
 * tells the same truth, with the same code and the same wording:
 *
 *   - It returns 501, never ACP's 201-with-vault-token success.
 *   - It issues no `vt_...` token, so no PSP can be told a credential
 *     was vaulted.
 *   - It never advances the checkout session past its initial
 *     not_ready_for_payment state, so no session can be completed and no
 *     order created.
 *   - It returns no download URL, signed link, token or CSV.
 *
 * Returning 201 here would be worse than a bug: it would tell an agent
 * its card had been accepted and the merchant could charge it, both
 * false, and would be the one shape that could plausibly be wired to
 * resource delivery by a later change. The tests in the "never fabricates
 * a payment success" block exist to make that regression loud.
 *
 * SECURITY INVARIANTS — do not relax
 *
 *  1. Unauthenticated BUT powerless. These endpoints are callable with no
 *     credential (ACP's premise: an agent with no prior relationship
 *     starts a checkout). In exchange they touch no company data, read no
 *     cap table, write nothing to ZeroDB, and grant nothing. A session is
 *     an in-memory quote for a fixed public price.
 *
 *  2. Payment is not authentication. Even once settlement is wired, the
 *     export itself still requires a bearer token for a company member
 *     holding an allowed role — exactly as public/.well-known/ucp says.
 *     Nothing here may ever set req.user or widen company scope.
 *
 *  3. No card data is persisted or logged. The submitted payment_method
 *     is validated for shape and discarded; it is never stored, never
 *     echoed back, and never written to a log line.
 */

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const x402Config = require('../../config/x402');
const { createEndpointRateLimiter } = require('../../middleware/rateLimiter');

const router = express.Router();

/** ACP protocol version this implementation targets. */
const ACP_VERSION = '2026-04-17';

/**
 * The nine header parameters both ACP operations declare, verbatim from
 * the OpenAPI `components.parameters` block. The AX audit's finding is
 * specifically that preflight fails to ADVERTISE these, so all nine are
 * listed — optional ones included, since a browser-based agent sending
 * `Request-Id` must not have its request blocked by the preflight.
 */
const ACP_ALLOWED_HEADERS = [
  // required: true in the spec
  'Authorization',
  'Content-Type',
  'Idempotency-Key',
  'API-Version',
  // required: false in the spec
  'Accept-Language',
  'User-Agent',
  'Request-Id',
  'Signature',
  'Timestamp',
];

/**
 * Response headers the spec defines on the 201, exposed so a browser
 * agent can actually read them — without this an XHR caller sees the
 * headers stripped and cannot correlate or detect an idempotent replay.
 */
const ACP_EXPOSED_HEADERS = [
  'Idempotency-Key',
  'Idempotent-Replayed',
  'Request-Id',
  'Retry-After',
];

/** Max Idempotency-Key length, per the spec's `maxLength: 255`. */
const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

/**
 * CORS for the ACP surface.
 *
 * Deliberately NOT a widening of middleware/security/cors.js. That
 * module's allowlist exists to protect the authenticated, cookie-bearing
 * API; adding nine agent headers and a wildcard origin to it would relax
 * CORS for every authenticated endpoint in the app. Instead this router
 * runs its own `cors()`, mounted ahead of its routes, so the loosened
 * policy reaches only these two intentionally-public, data-free paths.
 *
 * `origin: '*'` with `credentials: false` is the correct pair here: any
 * agent may call these endpoints, and because credentials are never sent
 * or honoured there is no ambient-authority request to forge. Setting
 * credentials:true alongside a wildcard would both be rejected by
 * browsers and defeat the point.
 */
const acpCors = cors({
  origin: '*',
  methods: ['POST', 'GET', 'OPTIONS'],
  allowedHeaders: ACP_ALLOWED_HEADERS,
  exposedHeaders: ACP_EXPOSED_HEADERS,
  credentials: false,
  maxAge: 86400,
  optionsSuccessStatus: 204,
});

/**
 * In-memory checkout session store.
 *
 * Sessions are public, data-free quotes for one fixed public price, so
 * there is nothing here worth persisting and nothing worth leaking: a
 * restart simply makes an agent re-quote. Deliberately NOT ZeroDB —
 * writing unauthenticated caller input to the primary database would
 * hand an anonymous caller a write primitive, which is exactly the thing
 * invariant 1 above forbids.
 *
 * Bounded so an unauthenticated caller cannot grow it without limit even
 * if the rate limiter is misconfigured; oldest entries are evicted first.
 */
const MAX_SESSIONS = 1000;
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const sessions = new Map();

function pruneSessions() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.createdAtMs > SESSION_TTL_MS) sessions.delete(id);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

/**
 * Idempotency record store, keyed by endpoint + Idempotency-Key, so a
 * retried POST replays its original response instead of creating a
 * second session — the behaviour the spec's `Idempotent-Replayed` header
 * exists to signal.
 */
const MAX_IDEMPOTENCY_RECORDS = 2000;
const idempotencyRecords = new Map();

function pruneIdempotency() {
  while (idempotencyRecords.size >= MAX_IDEMPOTENCY_RECORDS) {
    const oldest = idempotencyRecords.keys().next().value;
    if (oldest === undefined) break;
    idempotencyRecords.delete(oldest);
  }
}

/**
 * Price of the one resource in ACP's units.
 *
 * ACP totals are integers in MINOR currency units ("100 cents for
 * $1.00"), while config/x402.js holds the price as a decimal string for
 * a 6-decimal USDC amount. Derive one from the other rather than writing
 * `100` anywhere, so a price change in config/x402.js propagates here in
 * the same commit instead of leaving ACP agents quoted a stale amount.
 *
 * @returns {number} price in minor units, e.g. 100 for $1.00.
 */
function priceInMinorUnits() {
  return Math.round(parseFloat(x402Config.TERMS.amountDecimal) * 100);
}

/** Opaque, unguessable session id with the ACP `cs_` prefix. */
function newSessionId() {
  return `cs_${crypto.randomBytes(16).toString('hex')}`;
}

/**
 * Build an ACP protocol-level Error body.
 *
 * Shape is the spec's `Error` schema: `type` from its enum, an
 * implementation-defined `code`, a human `message`, and an optional
 * RFC 9535 JSONPath `param`. Note this is NOT the app's usual
 * `{ error: { code, message, status } }` envelope — an ACP client parses
 * the spec shape, so these two endpoints speak ACP's error dialect.
 */
function acpError(type, code, message, param) {
  const body = { type, code, message };
  if (param) body.param = param;
  return body;
}

/**
 * Enforce `Idempotency-Key`, which the spec marks required and says
 * "MUST be present on all POST requests".
 *
 * @returns {string|null} the validated key, or null once it has already
 *   answered the request with a 400.
 */
function requireIdempotencyKey(req, res) {
  const key = req.headers['idempotency-key'];

  if (!key || String(key).trim().length === 0) {
    res.status(400).json(acpError(
      'invalid_request',
      'idempotency_key_required',
      'Idempotency-Key header is required on all POST requests.'
    ));
    return null;
  }

  if (String(key).length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    res.status(400).json(acpError(
      'invalid_request',
      'idempotency_key_required',
      `Idempotency-Key must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters.`
    ));
    return null;
  }

  return String(key);
}

/**
 * Echo the correlation headers the spec defines on the response, so an
 * agent can match a reply to its request and detect a replay.
 */
function setCorrelationHeaders(req, res, idempotencyKey, replayed = false) {
  if (idempotencyKey) res.setHeader('Idempotency-Key', idempotencyKey);
  const requestId = req.headers['request-id'];
  if (requestId) res.setHeader('Request-Id', String(requestId));
  res.setHeader('API-Version', ACP_VERSION);
  if (replayed) res.setHeader('Idempotent-Replayed', 'true');
}

/**
 * The single line item: one cap-table CSV export at the canonical price.
 * Built from config/x402.js so it cannot drift from the x402 challenge
 * an agent would otherwise meet at the resource itself.
 */
function buildLineItem() {
  const amount = priceInMinorUnits();
  return {
    id: 'li_export_cap_table_csv',
    item: {
      id: 'export_cap_table_csv',
      quantity: 1,
    },
    base_amount: amount,
    discount: 0,
    subtotal: amount,
    tax: 0,
    total: amount,
    // Named so an agent reading only the cart can see exactly which API
    // resource it is buying, matching the UCP capability id in
    // public/.well-known/ucp.
    title: 'Cap table CSV export',
    description:
      'One full cap table CSV export for the authenticated company: every '
      + 'stakeholder with share class, share count, security type and ownership '
      + `percentage of fully diluted shares. Resource: ${x402Config.TERMS.resourcePath}`,
  };
}

/**
 * Totals array in ACP's shape: integer minor units, each entry carrying
 * a `type` from the spec enum plus required `display_text`.
 */
function buildTotals() {
  const amount = priceInMinorUnits();
  const decimal = x402Config.TERMS.amountDecimal;
  return [
    {
      type: 'items_base_amount',
      display_text: 'Subtotal',
      amount,
    },
    {
      type: 'subtotal',
      display_text: 'Subtotal',
      amount,
    },
    {
      type: 'total',
      display_text: `Total ($${decimal} ${x402Config.TERMS.asset})`,
      amount,
    },
  ];
}

/**
 * The x402 settlement terms, carried into the ACP session so an agent
 * that prefers to pay natively over x402 — the path that actually
 * reaches a real 402 challenge today — can see the terms without a
 * second discovery round trip. Built by config/x402.js, not restated.
 */
function buildPaymentProvider() {
  const accepts = x402Config.buildAcceptsEntry();
  return {
    provider: 'x402',
    supported_payment_methods: ['card'],
    // The real, canonical terms. `accepts` is the exact entry
    // /.well-known/x402 and the live 402 challenge publish.
    x402: {
      x402_version: 1,
      accepts: [accepts],
      discovery: x402Config.TERMS.discoveryUrl,
    },
  };
}

/**
 * Messages telling an agent, in the session itself, that settlement is
 * not wired — BEFORE it spends a round trip submitting a credential to
 * delegate_payment. ACP's `messages` array is the right channel for
 * exactly this kind of non-fatal merchant-side condition.
 */
function buildMessages() {
  return [
    {
      type: 'info',
      code: 'payment_settlement_not_implemented',
      content_type: 'plain',
      content:
        'Payment verification is not yet wired to settlement. This session '
        + 'quotes the real resource and the real price, but submitted payment '
        + 'credentials cannot currently be verified or settled, so no payment '
        + 'will be taken and no export will be delivered through this flow. '
        + 'Contact support@opencapstack.com for metered agent access.',
    },
  ];
}

/** Serialize a session into its ACP CheckoutSession representation. */
function serializeSession(session) {
  return {
    id: session.id,
    protocol: { version: ACP_VERSION },
    // not_ready_for_payment is the honest state: the cart is correct and
    // priced, but this merchant cannot accept a payment for it yet.
    // ready_for_payment would be a lie, and `completed` would be the lie
    // that matters.
    status: session.status,
    currency: 'usd',
    line_items: [buildLineItem()],
    fulfillment_options: [
      {
        type: 'digital',
        id: 'fo_api_download',
        title: 'API download',
        subtotal: 0,
        tax: 0,
        total: 0,
      },
    ],
    totals: buildTotals(),
    messages: buildMessages(),
    links: [
      { type: 'terms_of_use', url: 'https://opencapstack.com/terms' },
      { type: 'privacy_policy', url: 'https://opencapstack.com/privacy' },
    ],
    capabilities: {},
    payment_provider: buildPaymentProvider(),
    created_at: session.createdAt,
  };
}

// Preflight + CORS headers for the ACP routes below, including the
// OPTIONS the audit checks. Mounted before the routes so the preflight
// is answered whether or not the handler ever runs.
//
// SCOPED TO THESE TWO PATHS ONLY — this router is mounted at app.js's
// root ('/'), ahead of the app's real corsMiddleware (see that mount's
// comment for why). An earlier, unscoped `router.use(acpCors)` here
// applied to every request reaching this router regardless of path;
// since `cors()` answers and ends any OPTIONS request itself
// (preflightContinue defaults to false — see node_modules/cors/lib/index.js),
// that meant EVERY preflight on the ENTIRE API was being answered with
// this router's narrow ['POST', 'GET', 'OPTIONS'] allowlist before
// Express ever reached the real corsMiddleware or any other route —
// silently stripping DELETE/PUT/PATCH from preflight responses
// platform-wide (issue #815). Restricting the path here is the fix.
router.use(['/checkout_sessions', '/agentic_commerce/delegate_payment'], acpCors);

/**
 * This router parses its own JSON bodies.
 *
 * It is mounted in app.js ahead of the global `express.json()` (it has to
 * be, to get in front of the global CORS middleware — see that mount's
 * comment), so it cannot rely on the app-level parser having run. Parsing
 * here keeps the router self-contained and mountable at any point in the
 * chain.
 *
 * SCOPED TO THE ACP PATHS ONLY — exactly like the acpCors mount above, and
 * for exactly the same reason (issue #1336). This router is mounted at app.js's
 * root ('/') ahead of the mercury webhook route and the global express.json().
 * An UNSCOPED `router.use(express.json())` here parsed — and so DRAINED the
 * request stream of — EVERY request reaching this router, which at '/' is every
 * request to the app. That included POST /api/v1/webhooks/mercury: by the time
 * Express reached the webhook's own `express.raw()`, the body was already
 * consumed, `req.body` was not a Buffer, the rawBody shim never ran, and the
 * controller 401'd every signed Mercury delivery with "No raw body available"
 * once MERCURY_WEBHOOK_SECRET was set — a 100% webhook outage. Restricting the
 * parser to the ACP paths is the fix: the webhook route (and everything else
 * mounted at '/') now keeps its raw stream.
 *
 * The 64kb cap is deliberate and much tighter than the app default: the
 * largest legitimate ACP body here is a card plus an allowance plus a few
 * risk signals. This is unauthenticated surface, so there is no reason to
 * let an anonymous caller stream megabytes into the parser.
 */
const ACP_BODY_PATHS = [
  '/checkout_sessions',
  '/checkout_sessions/:checkoutSessionId',
  '/agentic_commerce/delegate_payment',
];
router.use(ACP_BODY_PATHS, express.json({ limit: '64kb' }));

/**
 * Malformed JSON must be reported in ACP's error dialect, not Express's
 * default HTML error page — an ACP client parses the spec's Error shape.
 * Scoped to the same paths as the parser that can raise it (#1336).
 */
// eslint-disable-next-line no-unused-vars
router.use(ACP_BODY_PATHS, (err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json(acpError(
      'invalid_request',
      'invalid_request',
      'Request body is not valid JSON.'
    ));
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json(acpError(
      'invalid_request',
      'invalid_request',
      'Request body too large.'
    ));
  }
  return next(err);
});

/**
 * POST /checkout_sessions
 *
 * Creates a checkout session for the one real resource. Callable with no
 * prior auth; grants nothing.
 */
router.post(
  '/checkout_sessions',
  createEndpointRateLimiter('/checkout_sessions', {
    maxRequests: 30,
    windowMs: 60 * 60 * 1000, // 30/hr/IP — unauthenticated surface
  }),
  (req, res) => {
    const idempotencyKey = requireIdempotencyKey(req, res);
    if (!idempotencyKey) return undefined;

    // Replay a prior identical request rather than minting a second
    // session, and say so via Idempotent-Replayed.
    const recordKey = `checkout_sessions:${idempotencyKey}`;
    const existing = idempotencyRecords.get(recordKey);
    if (existing) {
      setCorrelationHeaders(req, res, idempotencyKey, true);
      return res.status(201).json(existing.body);
    }

    pruneSessions();
    const session = {
      id: newSessionId(),
      status: 'not_ready_for_payment',
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
    };
    sessions.set(session.id, session);

    const body = serializeSession(session);
    pruneIdempotency();
    idempotencyRecords.set(recordKey, { body });

    setCorrelationHeaders(req, res, idempotencyKey, false);
    return res.status(201).json(body);
  }
);

/**
 * GET /checkout_sessions/:id
 *
 * Reads back a session's authoritative state. Present so an agent (and
 * the test asserting delegate_payment never advances a session) can
 * verify the status itself rather than taking the 501 on trust.
 */
router.get(
  '/checkout_sessions/:checkoutSessionId',
  createEndpointRateLimiter('/checkout_sessions', {
    maxRequests: 60,
    windowMs: 60 * 60 * 1000,
  }),
  (req, res) => {
    const session = sessions.get(req.params.checkoutSessionId);
    if (!session) {
      return res.status(404).json(acpError(
        'invalid_request',
        'checkout_session_not_found',
        'No checkout session with that id.',
        '$.checkout_session_id'
      ));
    }
    setCorrelationHeaders(req, res, null, false);
    return res.status(200).json(serializeSession(session));
  }
);

/**
 * POST /agentic_commerce/delegate_payment
 *
 * Accepts a delegated payment credential + allowance for an existing
 * session, validates it, and then tells the truth: settlement is not
 * wired, so nothing is tokenized, charged, or delivered.
 *
 * Validation runs BEFORE the 501 on purpose. A malformed request should
 * get the 400 that tells the agent what to fix; answering every request
 * with a blanket 501 would hide real client errors behind a server-state
 * message and make the endpoint useless for conformance testing.
 */
router.post(
  '/agentic_commerce/delegate_payment',
  createEndpointRateLimiter('/agentic_commerce/delegate_payment', {
    maxRequests: 20,
    windowMs: 60 * 60 * 1000, // 20/hr/IP — tighter: accepts credentials
  }),
  (req, res) => {
    const idempotencyKey = requireIdempotencyKey(req, res);
    if (!idempotencyKey) return undefined;

    const body = req.body || {};

    // --- Spec-required fields: payment_method, allowance, risk_signals,
    // --- metadata (DelegatePaymentRequest.required).
    if (!body.payment_method || typeof body.payment_method !== 'object') {
      return res.status(400).json(acpError(
        'invalid_request',
        'invalid_card',
        'payment_method is required.',
        '$.payment_method'
      ));
    }

    if (body.payment_method.type !== 'card') {
      return res.status(422).json(acpError(
        'invalid_request',
        'invalid_card',
        'Only payment_method.type="card" is supported, per the ACP spec.',
        '$.payment_method.type'
      ));
    }

    if (!body.allowance || typeof body.allowance !== 'object') {
      return res.status(400).json(acpError(
        'invalid_request',
        'invalid_card',
        'allowance is required.',
        '$.allowance'
      ));
    }

    const { allowance } = body;

    if (!allowance.checkout_session_id) {
      return res.status(400).json(acpError(
        'invalid_request',
        'invalid_card',
        'allowance.checkout_session_id is required.',
        '$.allowance.checkout_session_id'
      ));
    }

    // Bind the credential to a session that actually exists. Without
    // this an agent could delegate against a typo'd id and get a 501
    // that reads as "the merchant is nearly ready" when in fact it never
    // saw a cart at all.
    const session = sessions.get(String(allowance.checkout_session_id));
    if (!session) {
      return res.status(404).json(acpError(
        'invalid_request',
        'checkout_session_not_found',
        'No checkout session with that id. Create one via POST /checkout_sessions first.',
        '$.allowance.checkout_session_id'
      ));
    }

    // The allowance must cover the real price. Catching this here means
    // an under-funded mandate is reported as the client error it is,
    // rather than being masked by the settlement 501.
    const required = priceInMinorUnits();
    if (typeof allowance.max_amount !== 'number' || allowance.max_amount < required) {
      return res.status(422).json(acpError(
        'invalid_request',
        'invalid_card',
        `allowance.max_amount must be at least ${required} minor units `
        + `($${x402Config.TERMS.amountDecimal}) to cover this checkout session.`,
        '$.allowance.max_amount'
      ));
    }

    // ────────────────────────────────────────────────────────────────
    // THE HONEST FAILURE. Everything above validated; this is the part
    // that must never become a 201.
    //
    // Consistent with middleware/x402PaymentMiddleware.js, which answers
    // an unverifiable X-Payment header with the same 501 and the same
    // PAYMENT_VERIFICATION_NOT_IMPLEMENTED code. Note what is NOT
    // happening here: no `vt_...` vault token is minted, the session's
    // status is left untouched at not_ready_for_payment, no order is
    // created, and no download URL or CSV is returned. The submitted
    // card is discarded unread — not stored, not logged, not echoed.
    // ────────────────────────────────────────────────────────────────
    setCorrelationHeaders(req, res, idempotencyKey, false);
    return res.status(501).json({
      type: 'processing_error',
      code: 'PAYMENT_VERIFICATION_NOT_IMPLEMENTED',
      message:
        'Payment verification is not yet wired to settlement. This endpoint '
        + 'accepts and validates a spec-conformant delegated payment credential, '
        + 'but submitted credentials cannot currently be verified or settled, so '
        + 'no payment token was created, no payment was taken, and the resource '
        + 'will not be served. Contact support@opencapstack.com for metered '
        + 'agent access.',
      // The honest alternative path: the terms an agent can act on today.
      x402_version: 1,
      accepts: [x402Config.buildAcceptsEntry()],
      discovery: x402Config.TERMS.discoveryUrl,
      checkout_session: {
        id: session.id,
        // Unchanged. Stated explicitly so an agent cannot read the 501
        // as "paid, pending".
        status: session.status,
      },
    });
  }
);

module.exports = router;
