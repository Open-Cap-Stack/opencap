'use strict';

/**
 * Issue #1336 (point 2) — the Mercury webhook verified its HMAC against a
 * RE-SERIALISED body, not the bytes that arrived.
 *
 *     const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
 *     const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
 *
 * `mercuryWebhookRoutes` was mounted with the versioned routers, which happens
 * AFTER `express.json()`. So `req.body` was always a parsed object by then, the
 * original bytes were gone, and the `JSON.stringify` branch was the one that
 * always ran. An HMAC over `JSON.stringify(parsed)` is not an HMAC over what
 * the sender signed: key order, whitespace, unicode escaping and number
 * formatting are all free to differ from the wire format.
 *
 * Two consequences, and the second is the one that matters:
 *
 *   1. A genuinely valid signature can fail to verify, so real webhooks get
 *      rejected once the secret is finally set — a latent outage.
 *   2. The bytes being authenticated are not the bytes being acted on. The
 *      handler acts on `req.body`; the signature attests to
 *      `JSON.stringify(req.body)`. Any payload whose re-serialisation collides
 *      while its original bytes differ is a signature-confusion gap. That is
 *      the whole reason Stripe, Clerk and Clerky are all mounted on
 *      `express.raw()` in this same file — Mercury was the outlier.
 *
 * WHAT THIS DOES NOT FIX, DELIBERATELY
 *
 * Point 1 of #1336 — the `if (webhookSecret)` skip, i.e. no secret means no
 * verification at all — is untouched. `MERCURY_WEBHOOK_SECRET` is unset in
 * production, so inverting that guard would start rejecting every real Mercury
 * webhook the moment it deployed. That ordering (operator sets the secret, THEN
 * the fallback is removed) needs a human, and setting production secrets is
 * outside what this change is permitted to do. This fix makes verification
 * correct FOR WHEN the secret is set, which is the half that can land safely.
 *
 * A THIRD BUG FOUND WHILE READING IT
 *
 * `crypto.timingSafeEqual` THROWS on unequal buffer lengths. A short or
 * malformed `X-Mercury-Signature` therefore produced a 500 from the catch
 * block, not a 401 — an unauthenticated caller could reliably trigger an error
 * path, and a genuine signature mismatch was indistinguishable from a server
 * fault in the logs. Lengths are now compared first.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn(async () => ({})),
  insertRows: jest.fn(async () => ({})),
  queryRows: jest.fn(async () => ({ data: [] })),
  updateRows: jest.fn(async () => ({})),
}));

const SECRET = 'mercury-test-secret';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Mercury signs `${t}.${rawBody}` and sends `Mercury-Signature: t=..,v1=..`.
// `header()` builds that whole value so these tests stay a real round-trip;
// the raw-bytes-vs-re-serialised premise below is unchanged — only the signing
// envelope was corrected to match Mercury's spec (#1336 point 2, format fix).
const v1 = (raw, t, secret = SECRET) =>
  crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
const header = (raw, { t = nowSeconds(), secret = SECRET } = {}) =>
  `t=${t},v1=${v1(raw, t, secret)}`;

/**
 * The payload that makes this testable. `JSON.stringify` of the parsed object
 * does NOT reproduce these bytes — the wire format has spaces after colons and
 * a different key order — which is exactly the divergence the old code ignored.
 */
const WIRE_BYTES = '{"type": "transaction.created", "id": "evt_1", "data": {"amount": 50000, "direction": "credit"}}';
const PARSED = JSON.parse(WIRE_BYTES);

describe('#1336 Mercury webhook verifies the raw request bytes', () => {
  let controller;

  beforeEach(() => {
    jest.resetModules();
    process.env.MERCURY_WEBHOOK_SECRET = SECRET;
    controller = require('../../controllers/mercuryWebhookController');
  });

  afterEach(() => {
    delete process.env.MERCURY_WEBHOOK_SECRET;
  });

  test('a signature over the real wire bytes is ACCEPTED', async () => {
    // Under the old code this was rejected: the handler hashed
    // JSON.stringify(PARSED), which differs from WIRE_BYTES, so a correctly
    // signed webhook failed. This is the latent-outage half.
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(WIRE_BYTES) },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).not.toBe(401);
  });

  test('a signature over the RE-SERIALISED body is REJECTED', async () => {
    // The inverse, and the security half: a signature computed over
    // JSON.stringify(parsed) must no longer authenticate, because that is not
    // what arrived on the wire.
    const reSerialised = JSON.stringify(PARSED);
    expect(reSerialised).not.toBe(WIRE_BYTES); // guard: the premise holds

    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(reSerialised) },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/Invalid webhook signature/);
  });

  test('a signature from the wrong secret is rejected', async () => {
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(WIRE_BYTES, { secret: 'attacker-secret' }) },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
  });

  test('a tampered body with a valid signature for the original is rejected', async () => {
    const tampered = WIRE_BYTES.replace('50000', '99999999');
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(WIRE_BYTES) }, // signed the original
      rawBody: tampered,
      body: JSON.parse(tampered),
    }, res);

    expect(res.statusCode).toBe(401);
  });

  test('a missing signature header is still a 401', async () => {
    const res = mkRes();
    await controller.handleWebhook({ headers: {}, rawBody: WIRE_BYTES, body: PARSED }, res);
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/Missing Mercury-Signature/);
  });

  test('an absent rawBody refuses rather than falling back to JSON.stringify', async () => {
    // If the route is ever re-mounted after express.json(), rawBody goes away.
    // Silently hashing the re-serialised object again would reinstate the bug
    // invisibly, so the handler refuses instead. A current, well-formed header
    // is supplied so the request reaches the rawBody guard rather than being
    // rejected earlier for a bad signature envelope.
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(JSON.stringify(PARSED)) },
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
  });

  test('a string body is still accepted as its own raw bytes', async () => {
    // The pre-existing `typeof req.body === 'string'` path stays valid.
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(WIRE_BYTES) },
      body: WIRE_BYTES,
    }, res);

    expect(res.statusCode).not.toBe(401);
  });
});

// ---------------------------------------------------------------------------
// The timingSafeEqual length crash
// ---------------------------------------------------------------------------

describe('#1336 a malformed signature yields 401, not a 500', () => {
  let controller;

  beforeEach(() => {
    jest.resetModules();
    process.env.MERCURY_WEBHOOK_SECRET = SECRET;
    controller = require('../../controllers/mercuryWebhookController');
  });

  afterEach(() => { delete process.env.MERCURY_WEBHOOK_SECRET; });

  test.each([
    ['too short', 'abc'],
    ['empty-ish', ' '],
    ['way too long', 'a'.repeat(200)],
    ['non-hex', '!!!!'],
  ])('%s v1 signature is refused cleanly', async (_label, signature) => {
    // crypto.timingSafeEqual throws RangeError on a length mismatch, so these
    // previously fell through to the catch block as 500s. An unauthenticated
    // caller could trigger that error path at will. The malformed value is
    // carried as the `v1=` field of a well-formed, current-timestamp header so
    // it reaches the length guard rather than the parse/timestamp guards.
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': `t=${nowSeconds()},v1=${signature}` },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
    expect(res.statusCode).not.toBe(500);
  });
});

// ---------------------------------------------------------------------------
// The mount, which is what makes rawBody exist at all
// ---------------------------------------------------------------------------

describe('#1336 the route is mounted before the JSON body parser', () => {
  const APP_SRC = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');

  test('the mercury webhook mount precedes express.json()', () => {
    const mountIdx = APP_SRC.indexOf("'/api/v1/webhooks/mercury'");
    const jsonIdx = APP_SRC.indexOf('app.use(express.json())');

    expect(mountIdx).toBeGreaterThan(-1);
    expect(jsonIdx).toBeGreaterThan(-1);
    // This ordering IS the fix. Everything above only works because of it.
    expect(mountIdx).toBeLessThan(jsonIdx);
  });

  test('the route is registered exactly once', () => {
    // The old post-JSON registration had to go, not merely be shadowed: Express
    // matching the first registration made the duplicate harmless by accident,
    // and a reorder of that list would have silently restored the bug.
    const app = require('../../app.js');
    const routes = [];
    const walk = (stack) => stack.forEach((l) => {
      if (l.route) routes.push(l.route.path);
      else if (l.name === 'router' && l.handle?.stack) walk(l.handle.stack);
    });
    walk(app._router.stack);

    expect(routes.filter((r) => r === '/api/v1/webhooks/mercury')).toHaveLength(1);
  });

  test('it uses express.raw, like the sibling webhooks that got this right', () => {
    const block = APP_SRC.slice(
      APP_SRC.indexOf("'/api/v1/webhooks/mercury'"),
      APP_SRC.indexOf('app.use(express.json())')
    );
    expect(block).toMatch(/express\.raw/);
    expect(block).toMatch(/req\.rawBody/);
  });
});
