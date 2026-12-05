'use strict';

/**
 * Issue #1336 (payload-shape half) — the Mercury webhook parsed a payload shape
 * Mercury NEVER sends, so it rejected every real delivery and, worse, blocked
 * webhook creation: Mercury's setup/verification probe got a 400 and Mercury
 * abandons webhook creation on any non-2xx.
 *
 * Measured against Mercury's official docs + hookdeck.com/webhooks/mercury
 * (2026-12): a Mercury webhook DELIVERY body carries top-level envelope fields
 *
 *     id, resourceType, resourceId, operationType, resourceVersion,
 *     occurredAt, changedPaths, mergePatch, previousValues
 *
 * and does NOT carry a single `type` string or a `data` object. The event type
 * to route on is the COMBINATION `${resourceType}.${operationType}`.
 *
 * The old handler did `if (!event || !event.type) return 400`, read `event.data`,
 * and switched on `transaction.created` / `payment.completed` — none of which
 * appears in a real body. So real events 400'd (missing `type`) or fell through
 * to "unhandled", and a bare verification probe `{}` 400'd — the bug that blocks
 * Mercury from ever creating the webhook.
 *
 * These tests use Mercury's ACTUAL envelope. TDD red-first against the handler
 * as it stood after the signature work (#2211), with the secret UNSET so the
 * signature gate is a no-op and only payload handling is under test.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn(async () => ({})),
  insertRow: jest.fn(async () => ({ row_id: 'evt-row-1' })),
  insertRows: jest.fn(async () => ({})),
  queryRows: jest.fn(async () => ({ data: [] })),
  updateRows: jest.fn(async () => ({})),
}));

jest.mock('../../models/User', () => ({
  findByUserId: jest.fn(async () => ({ userId: 'owner', companyId: 'owner-co' })),
}));

const OWNER_USER_ID = 'owner';
const OWNER_COMPANY = 'owner-co';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

/** Build a req the way app.js hands it to the controller: parsed body + rawBody. */
const mkReq = (envelope) => ({
  headers: {},
  body: envelope,
  rawBody: JSON.stringify(envelope),
});

describe('#1336 Mercury webhook — real delivery envelope (resourceType/operationType/mergePatch)', () => {
  let controller;
  let zerodbService;
  let User;

  beforeEach(() => {
    jest.resetModules();
    delete process.env.MERCURY_WEBHOOK_SECRET; // secret unset: isolate payload handling
    process.env.MERCURY_OWNER_USER_ID = OWNER_USER_ID;
    // Re-require AFTER resetModules so these are the SAME mock instances the
    // freshly-required controller binds to (resetModules gives each require a
    // new module registry; a reference captured before it asserts the wrong
    // object).
    zerodbService = require('../../services/zerodbService');
    User = require('../../models/User');
    zerodbService.insertRow.mockResolvedValue({ row_id: 'evt-row-1' });
    zerodbService.queryRows.mockResolvedValue({ data: [] });
    User.findByUserId.mockResolvedValue({ userId: OWNER_USER_ID, companyId: OWNER_COMPANY });
    controller = require('../../controllers/mercuryWebhookController');
  });

  afterEach(() => {
    delete process.env.MERCURY_OWNER_USER_ID;
  });

  test('a real transaction.created envelope → 200, routed and persisted on the real fields', async () => {
    const envelope = {
      id: 'evt_real_1',
      resourceType: 'transaction',
      resourceId: 'txn_abc',
      operationType: 'created',
      resourceVersion: 1,
      occurredAt: '2026-12-05T00:00:00Z',
      changedPaths: ['amount', 'status'],
      mergePatch: { amount: 50000, status: 'sent' },
      previousValues: {},
    };
    const res = mkRes();
    await controller.handleWebhook(mkReq(envelope), res);

    expect(res.statusCode).toBe(200);
    // Canonical eventType is the resourceType.operationType combination.
    expect(res.body.received).toBe('transaction.created');

    // Persisted using the REAL envelope fields, not type/data.
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'mercury_events',
      expect.objectContaining({
        eventId: 'evt_real_1',
        eventType: 'transaction.created',
        resourceType: 'transaction',
        resourceId: 'txn_abc',
        operationType: 'created',
        occurredAt: '2026-12-05T00:00:00Z',
        amount: 50000,
      })
    );
  });

  test('a real transaction credit matches a pending SAFE using mergePatch.amount', async () => {
    zerodbService.queryRows.mockResolvedValue({
      data: [{
        row_data: {
          safeId: 'safe_match',
          companyId: OWNER_COMPANY,
          investmentAmount: 250000,
          status: 'fully_signed',
        },
      }],
    });
    const envelope = {
      id: 'evt_real_2',
      resourceType: 'transaction',
      resourceId: 'txn_fund',
      operationType: 'created',
      occurredAt: '2026-12-05T01:00:00Z',
      mergePatch: { amount: 250000, status: 'sent' },
    };
    const res = mkRes();
    await controller.handleWebhook(mkReq(envelope), res);

    expect(res.statusCode).toBe(200);
    expect(zerodbService.queryRows).toHaveBeenCalledWith(
      'safes',
      { companyId: OWNER_COMPANY },
      expect.any(Object)
    );
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'mercury_events',
      expect.objectContaining({ matchedSafeId: 'safe_match' })
    );
  });

  test('a status-only transaction.updated (mergePatch has NO amount) → 200, no crash', async () => {
    const envelope = {
      id: 'evt_real_3',
      resourceType: 'transaction',
      resourceId: 'txn_abc',
      operationType: 'updated',
      occurredAt: '2026-12-05T02:00:00Z',
      changedPaths: ['status'],
      mergePatch: { status: 'posted' }, // amount absent — must be guarded
      previousValues: { status: 'sent' },
    };
    const res = mkRes();
    await controller.handleWebhook(mkReq(envelope), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.received).toBe('transaction.updated');
    // amount is absent, so the persisted amount is null (not NaN, not a throw).
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'mercury_events',
      expect.objectContaining({ eventType: 'transaction.updated', amount: null })
    );
  });

  test('a bare verification probe body {} → 200 (NOT 400) so Mercury can create the webhook', async () => {
    const res = mkRes();
    await controller.handleWebhook(mkReq({}), res);
    expect(res.statusCode).toBe(200);
  });

  test('a body with no resourceType/operationType → 200, never 400', async () => {
    const res = mkRes();
    await controller.handleWebhook(mkReq({ ping: true, nonce: 'abc' }), res);
    expect(res.statusCode).toBe(200);
  });

  test('an unknown resourceType → 200, logged as unhandled, still persisted', async () => {
    const envelope = {
      id: 'evt_real_4',
      resourceType: 'cardTransaction',
      resourceId: 'card_1',
      operationType: 'created',
      occurredAt: '2026-12-05T03:00:00Z',
      mergePatch: { amount: 1200 },
    };
    const res = mkRes();
    await controller.handleWebhook(mkReq(envelope), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.received).toBe('cardTransaction.created');
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'mercury_events',
      expect.objectContaining({ eventType: 'cardTransaction.created' })
    );
  });

  test('the OLD {type,data} shape must NOT 400 a body (no longer required/relied on)', async () => {
    // A legacy-shaped body carries no resourceType/operationType, so it is
    // treated like any typeless body: accepted (200), never 400. The handler
    // must not depend on `event.type` any more.
    const legacy = { id: 'evt_legacy', type: 'transaction.created', data: { amount: 50000, direction: 'credit' } };
    const res = mkRes();
    await controller.handleWebhook(mkReq(legacy), res);
    expect(res.statusCode).toBe(200);
  });

  test('a non-object body (JSON.parse failed, body left as a Buffer/string) → 200, no crash', async () => {
    // app.js leaves req.body as a Buffer when JSON.parse throws. The handler
    // must not 500 on that — Mercury would retry a non-2xx forever.
    const res = mkRes();
    await controller.handleWebhook(
      { headers: {}, body: Buffer.from('not json'), rawBody: 'not json' },
      res
    );
    expect(res.statusCode).toBe(200);
  });

  test('event id is preserved for dedup/idempotency (persisted as eventId)', async () => {
    const envelope = {
      id: 'evt_dedup_key',
      resourceType: 'account',
      operationType: 'updated',
      occurredAt: '2026-12-05T04:00:00Z',
      mergePatch: {},
    };
    const res = mkRes();
    await controller.handleWebhook(mkReq(envelope), res);
    expect(res.statusCode).toBe(200);
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'mercury_events',
      expect.objectContaining({ eventId: 'evt_dedup_key' })
    );
  });
});
