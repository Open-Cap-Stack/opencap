'use strict';

/**
 * Issue #1336 (point 2, format correction) — the Mercury webhook verified its
 * HMAC with the WRONG header, the WRONG header format, and the WRONG signed
 * message, so it could never have authenticated a real Mercury delivery.
 *
 * The raw-body half of point 2 (hashing req.rawBody rather than
 * JSON.stringify(req.body)) was already fixed. What remained wrong, measured
 * against Mercury's actual signing spec (docs.mercury.com +
 * hookdeck.com/webhooks/mercury/verify):
 *
 *   - Header NAME. The code read `x-mercury-signature`; Mercury sends
 *     `Mercury-Signature` (Express lowercases it to `mercury-signature`).
 *   - Header FORMAT. The code treated the whole header value as the hex
 *     signature; Mercury sends `t=<unix_seconds>,v1=<hex_signature>` — a
 *     comma-separated list of two fields.
 *   - Signed MESSAGE. The code HMAC'd `rawBody` alone; Mercury signs
 *     `${t}.${rawBody}` — the timestamp, a literal dot, then the raw bytes.
 *   - Replay window. There was none; a delivery whose `t` is older than five
 *     minutes must be rejected.
 *
 * These tests construct the signature the SAME way Mercury does, so each is a
 * real round-trip rather than a tautology:
 *
 *     crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const crypto = require('crypto');

jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn(async () => ({})),
  insertRow: jest.fn(async () => ({})),
  insertRows: jest.fn(async () => ({})),
  queryRows: jest.fn(async () => ({ data: [] })),
  updateRows: jest.fn(async () => ({})),
}));

jest.mock('../../models/User', () => ({
  findByUserId: jest.fn(async () => null),
}));

const SECRET = 'mercury-whsec-format-test';

// Wire bytes whose JSON.stringify(parse(...)) does NOT reproduce them — spaces
// after colons, key order — so a test that signs the raw bytes is meaningful.
const WIRE_BYTES =
  '{"type": "transaction.created", "id": "evt_fmt_1", "data": {"amount": 50000, "direction": "credit"}}';
const PARSED = JSON.parse(WIRE_BYTES);

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Sign exactly the way Mercury does: HMAC-SHA256 hex over `${t}.${rawBody}`. */
const signMercury = (t, raw, secret = SECRET) =>
  crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');

/** Build a well-formed `Mercury-Signature` header value. */
const header = (t, raw, secret = SECRET) => `t=${t},v1=${signMercury(t, raw, secret)}`;

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

describe('#1336 Mercury webhook — signature format matches Mercury spec', () => {
  let controller;

  beforeEach(() => {
    jest.resetModules();
    process.env.MERCURY_WEBHOOK_SECRET = SECRET;
    controller = require('../../controllers/mercuryWebhookController');
  });

  afterEach(() => {
    delete process.env.MERCURY_WEBHOOK_SECRET;
  });

  test('valid signature (t=now,v1=hmac of t.body) is ACCEPTED (200)', async () => {
    const t = nowSeconds();
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(t, WIRE_BYTES) },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(200);
  });

  test('wrong signature (v1 does not match) is REJECTED (401)', async () => {
    const t = nowSeconds();
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': `t=${t},v1=${'0'.repeat(64)}` },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
  });

  test('signature from the wrong secret is REJECTED (401)', async () => {
    const t = nowSeconds();
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(t, WIRE_BYTES, 'attacker-secret') },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
  });

  test('missing Mercury-Signature header is REJECTED (401)', async () => {
    const res = mkRes();
    await controller.handleWebhook({ headers: {}, rawBody: WIRE_BYTES, body: PARSED }, res);
    expect(res.statusCode).toBe(401);
  });

  test('malformed header with no v1 is REJECTED (401)', async () => {
    const t = nowSeconds();
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': `t=${t}` },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);
    expect(res.statusCode).toBe(401);
  });

  test('malformed header with no t is REJECTED (401)', async () => {
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': `v1=${signMercury(nowSeconds(), WIRE_BYTES)}` },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);
    expect(res.statusCode).toBe(401);
  });

  test('garbage header is REJECTED (401)', async () => {
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': 'not-a-signature-at-all' },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);
    expect(res.statusCode).toBe(401);
  });

  test('stale timestamp (t = now - 600s) is REJECTED (401) with a tolerance message', async () => {
    const t = nowSeconds() - 600;
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(t, WIRE_BYTES) },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
    expect(String(res.body.error)).toMatch(/timestamp outside tolerance/i);
  });

  test('future timestamp beyond skew (t = now + 600s) is REJECTED (401)', async () => {
    const t = nowSeconds() + 600;
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(t, WIRE_BYTES) },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
    expect(String(res.body.error)).toMatch(/timestamp outside tolerance/i);
  });

  test('a timestamp just inside the 5-minute window is ACCEPTED (200)', async () => {
    const t = nowSeconds() - 290; // within 300s
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(t, WIRE_BYTES) },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(200);
  });

  test('the signed message is t.body, not body alone — a v1 over body-only is REJECTED', async () => {
    // Proves the dot-joined message is required: an HMAC of the raw body with
    // no `${t}.` prefix (the OLD broken message) must now fail.
    const t = nowSeconds();
    const bodyOnlySig = crypto.createHmac('sha256', SECRET).update(WIRE_BYTES).digest('hex');
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': `t=${t},v1=${bodyOnlySig}` },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
  });

  test('tampered body with a signature valid for the original is REJECTED (401)', async () => {
    const t = nowSeconds();
    const tampered = WIRE_BYTES.replace('50000', '99999999');
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': header(t, WIRE_BYTES) }, // signed the original
      rawBody: tampered,
      body: JSON.parse(tampered),
    }, res);

    expect(res.statusCode).toBe(401);
  });
});

describe('#1336 the OLD broken format is now correctly rejected', () => {
  let controller;

  beforeEach(() => {
    jest.resetModules();
    process.env.MERCURY_WEBHOOK_SECRET = SECRET;
    controller = require('../../controllers/mercuryWebhookController');
  });

  afterEach(() => {
    delete process.env.MERCURY_WEBHOOK_SECRET;
  });

  test('old header name x-mercury-signature carrying a whole-header hex sig is REJECTED (401)', async () => {
    // The pre-fix client would send the bare HMAC of the raw body under
    // `x-mercury-signature`. Mercury never did this; it must not authenticate.
    const bareSig = crypto.createHmac('sha256', SECRET).update(WIRE_BYTES).digest('hex');
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'x-mercury-signature': bareSig },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
  });

  test('a whole-header hex sig under the CORRECT header name (no t=,v1=) is REJECTED (401)', async () => {
    const bareSig = crypto.createHmac('sha256', SECRET).update(WIRE_BYTES).digest('hex');
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': bareSig },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(401);
  });
});

describe('#1336 the reachability path is preserved when the secret is unset', () => {
  let controller;

  beforeEach(() => {
    jest.resetModules();
    delete process.env.MERCURY_WEBHOOK_SECRET;
    controller = require('../../controllers/mercuryWebhookController');
  });

  test('secret unset — an unsigned webhook is ACCEPTED (200) so Mercury can reach it', async () => {
    const res = mkRes();
    await controller.handleWebhook({
      headers: {},
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(200);
  });

  test('secret unset — even a garbage signature header does not block the reachability test', async () => {
    const res = mkRes();
    await controller.handleWebhook({
      headers: { 'mercury-signature': 'garbage' },
      rawBody: WIRE_BYTES,
      body: PARSED,
    }, res);

    expect(res.statusCode).toBe(200);
  });
});
