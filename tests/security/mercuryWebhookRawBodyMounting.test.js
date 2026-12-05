'use strict';

/**
 * Issue #1336 (raw-body-at-the-controller half) — a MOUNTING regression that
 * the controller-level tests structurally cannot see.
 *
 * The Mercury webhook controller verifies its HMAC over `req.rawBody`, and
 * `app.js` mounts an all-types `express.raw()` + a buffer->rawBody shim on
 * `/api/v1/webhooks/mercury` BEFORE the global `express.json()`. On paper that
 * is correct, and the existing suite asserts it by reading app.js as text
 * (mount string precedes `app.use(express.json())`).
 *
 * But that text check is blind to a parser mounted on a DIFFERENT line that
 * still runs first. `agenticCommerceRoutes` is mounted at the app root
 * (`app.use('/', agenticCommerceRoutes)`) ABOVE the mercury route, and it
 * carried an UNSCOPED `router.use(express.json({ limit: '64kb' }))`. Unscoped,
 * that parser runs for EVERY request reaching the router — which, mounted at
 * `/`, is every request to the app, including the Mercury webhook. It drains
 * the request stream before the mercury route's `express.raw()` ever executes,
 * so `req.body` is not a Buffer, the shim never sets `req.rawBody`, and the
 * controller logs "No raw body available" and 401s EVERY signed delivery once
 * MERCURY_WEBHOOK_SECRET is set — a 100% webhook outage.
 *
 * This test exercises the REAL middleware stack end-to-end with supertest.
 * A controller-level test that hand-sets `req.rawBody` passes regardless,
 * because the bug is entirely in the mounting. The three live-equivalent
 * assertions: a correctly-signed request is 200 (rawBody reached the handler),
 * an unsigned request is 401, and a bad-signature request is 401.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const crypto = require('crypto');

// Keep the webhook's own ZeroDB writes inert — this test is about the HTTP
// middleware chain, not persistence.
jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn(async () => ({})),
  insertRow: jest.fn(async () => ({})),
  insertRows: jest.fn(async () => ({})),
  queryRows: jest.fn(async () => ({ data: [] })),
  updateRows: jest.fn(async () => ({})),
}));

const request = require('supertest');

const SECRET = 'mercury-mounting-secret';

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Mercury signs `${t}.${rawBody}` and sends `Mercury-Signature: t=..,v1=..`.
const signHeader = (rawBody, { t = nowSeconds(), secret = SECRET } = {}) => {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
};

// Real wire bytes whose JSON.stringify round-trip differs (spaces after colons,
// key order) — so verification can only pass if the EXACT bytes reach the
// controller as req.rawBody.
const WIRE_BYTES =
  '{"id": "evt_mount_1", "resourceType": "transaction", "operationType": "created", "mergePatch": {"amount": 50000}}';

describe('#1336 Mercury webhook rawBody survives the real middleware chain', () => {
  let app;

  beforeAll(() => {
    process.env.MERCURY_WEBHOOK_SECRET = SECRET;
    jest.resetModules();
    // Re-require after the secret is set and mocks are in place, so the real
    // app boots with the real mount order and verification enabled.
    app = require('../../app.js');
  });

  afterAll(() => {
    delete process.env.MERCURY_WEBHOOK_SECRET;
  });

  test('a correctly-signed delivery reaches the handler and returns 200', async () => {
    // This is the exact failure mode in production: with the secret set, a
    // genuinely valid signature over the raw bytes must verify. It can only
    // verify if req.rawBody === WIRE_BYTES at the controller, which requires
    // that NO earlier parser consumed the stream before express.raw() ran.
    const res = await request(app)
      .post('/api/v1/webhooks/mercury')
      .set('Content-Type', 'application/json')
      .set('Mercury-Signature', signHeader(WIRE_BYTES))
      .send(WIRE_BYTES);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
  });

  test('an unsigned delivery is rejected 401', async () => {
    const res = await request(app)
      .post('/api/v1/webhooks/mercury')
      .set('Content-Type', 'application/json')
      .send(WIRE_BYTES);

    expect(res.status).toBe(401);
  });

  test('a bad-signature delivery is rejected 401', async () => {
    const res = await request(app)
      .post('/api/v1/webhooks/mercury')
      .set('Content-Type', 'application/json')
      .set('Mercury-Signature', signHeader(WIRE_BYTES, { secret: 'attacker-secret' }))
      .send(WIRE_BYTES);

    expect(res.status).toBe(401);
  });

  test('the ACP root router does not strip raw bytes from an unrelated POST', async () => {
    // The direct proof of the root cause: a signature over the wire bytes
    // authenticates only if those bytes survived every router mounted at '/'
    // ahead of this route. If the ACP router's express.json() drains the
    // stream app-wide, rawBody is gone and this 401s with the "No raw body"
    // log — which is precisely the live symptom.
    const res = await request(app)
      .post('/api/v1/webhooks/mercury')
      .set('Content-Type', 'application/json')
      .set('Mercury-Signature', signHeader(WIRE_BYTES))
      .send(WIRE_BYTES);

    expect(res.status).not.toBe(401);
  });
});
