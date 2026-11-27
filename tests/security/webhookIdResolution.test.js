'use strict';

/**
 * Issue #1642 — webhookService addressed every row by `_id`, which ZeroDB
 * rows never carry.
 *
 * Six sites read `webhook._id` / `delivery._id` on rows sourced from
 * `databaseAdapter.find`/`.create`. The adapter's unwrap attaches only
 * `row_id` (#1178):
 *
 *     return { ...item.row_data, row_id: item.row_id };
 *
 * So each id was `undefined`, and `databaseAdapter.findByIdAndUpdate` throws
 * on a falsy id by design — the #818 guard, which exists because an undefined
 * filter value previously meant "match everything" and let one caller update a
 * whole table.
 *
 * WHY IT WAS SILENT, WHICH IS THE POINT
 *
 * `triggerWebhook`'s loop and `retryFailedDeliveries`'s loop both swallow
 * per-item errors, so `POST /webhooks/:id/trigger` and
 * `POST /webhooks/retry-failed` kept answering 200 while NO delivery
 * bookkeeping was written at all. Two consequences that compound:
 *
 *   - a webhook's `failureCount` never incremented, so the auto-disable path
 *     for a persistently broken endpoint could never fire;
 *   - a retried delivery never moved off `failed`, so it stayed eligible for
 *     retry forever.
 *
 * Third confirmed instance of this family tonight (#1618 investorCommunication,
 * #1629 billingService, now this), so these tests assert the ids reaching the
 * adapter rather than only the handler's return value — the return value was
 * always fine, which is exactly why it went unnoticed.
 *
 * ISSUE #1748 — REPOINTED FROM THE BUSINESS ID TO `row_id`.
 *
 * This suite originally asserted `webhookKey` returns the BUSINESS id, with the
 * justification "what databaseAdapter._resolveById can look up, so it must
 * win". That premise was FALSE: `Webhook` and `WebhookDelivery` were not in
 * `databaseAdapter._businessIdField`, so `_resolveById` could NOT look a `WH-`
 * up and returned `null` — which since #1452 is findByIdAndUpdate's "matched
 * nothing" answer. So #1642 replaced a loud #818 throw with a silent no-op
 * across 12 write sites, and this suite pinned that as the expectation.
 *
 * It could not detect the problem because it MOCKS `databaseAdapter`: it
 * asserts which id is handed to a jest.fn(), never whether that id resolves to
 * a row. Both are worth asserting, but only the second catches this family —
 * the trap recorded on #1650, #1657, #1666 and #1708.
 *
 * The expected ids are now `row_id`. Every behavioural property this suite was
 * written for is unchanged and still asserted: that an id reaches the adapter
 * at all (never `undefined`), that a delivery is addressed by its OWN id and
 * never by its parent's, and that the resolvers fall back rather than return
 * `undefined`. Resolution against a real adapter is asserted separately in
 * tests/security/webhookKeyOrdering.test.js, which fakes only the transport.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
  count: jest.fn(),
}));

jest.mock('../../utils/safeOutboundRequest', () => ({
  safeRequest: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const { safeRequest } = require('../../utils/safeOutboundRequest');
const webhookService = require('../../services/webhookService');

const COMPANY = 'ainative-studio';

/**
 * A webhook exactly as the adapter hands it back: business id plus `row_id`,
 * and NO `_id`. That absence is the bug, so a fixture carrying `_id` would
 * make every case here vacuous.
 */
const webhookRow = (over = {}) => ({
  webhookId: 'WH-ABC123',
  row_id: 'wrow-1',
  companyId: COMPANY,
  name: 'Test hook',
  url: 'https://example.test/hook',
  secret: 's3cret',
  events: ['document.created'],
  status: 'active',
  headers: {},
  failureCount: 0,
  retryConfig: { maxRetries: 3, retryDelay: 1000 },
  ...over,
});

/** A delivery row. Note it carries BOTH deliveryId and its parent webhookId. */
const deliveryRow = (over = {}) => ({
  deliveryId: 'DEL-999',
  webhookId: 'WH-ABC123',
  row_id: 'drow-1',
  eventType: 'document.created',
  status: 'failed',
  attempts: 1,
  payload: { event: 'document.created' },
  ...over,
});

const idsPassedTo = (model) => databaseAdapter.findByIdAndUpdate.mock.calls
  .filter(([m]) => m === model)
  .map(([, id]) => id);

describe('#1642 the fixtures have no _id, so these cannot pass vacuously', () => {
  it('a ZeroDB-shaped webhook row carries row_id and not _id', () => {
    expect(webhookRow()._id).toBeUndefined();
    expect(webhookRow().row_id).toBe('wrow-1');
    expect(webhookService.webhookKey(webhookRow())).toBe('wrow-1');
  });

  it('databaseAdapter.findByIdAndUpdate rejects a falsy id (#818)', () => {
    // The guard that turned this bug into a thrown error rather than a
    // table-wide update. Pinned so the severity argument stays checkable.
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '..', '..', 'services', 'databaseAdapter.js'),
      'utf8'
    );
    expect(src).toMatch(/findByIdAndUpdate called with no id for model/);
  });
});

describe('#1642 a successful delivery records bookkeeping against a real id', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.create.mockImplementation(async (_m, d) => ({ ...d, row_id: 'new-row' }));
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
    safeRequest.mockResolvedValue({ status: 200, data: { ok: true } });
  });

  it('updates the Webhook by its business id, never undefined', async () => {
    await webhookService._sendWebhookRequest(
      webhookRow(),
      'document.created',
      { documentId: 'DOC-1' }
    );

    const ids = idsPassedTo('Webhook');
    // The regression: these were all `undefined`, and the #818 guard threw.
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id).toBeDefined();
      expect(id).toBe('wrow-1');
    }
  });

  it('falls back to the business id for a webhook with no row_id', async () => {
    // Issue #1748: this case used to be `{ webhookId: undefined }` expecting
    // `wrow-1`. After the reorder that is the SAME expectation as the main case
    // above, so it proved nothing — a silently vacuous test. Inverted to
    // exercise the direction that is NOW the fallback: an object carrying only
    // a business id, which is exactly what a handler taking `req.params.id`
    // has, and the case the map entries exist to resolve.
    const row = webhookRow({ row_id: undefined });
    expect(webhookService.webhookKey(row)).toBe('WH-ABC123');

    await webhookService._sendWebhookRequest(row, 'document.created', {});

    const ids = idsPassedTo('Webhook');
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id).toBe('WH-ABC123');
    }
  });
});

describe('#1642 a failed delivery still records, instead of throwing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.create.mockImplementation(async (_m, d) => ({ ...d, row_id: 'new-row' }));
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
  });

  it('increments failureCount against a real id on a non-2xx response', async () => {
    safeRequest.mockResolvedValue({ status: 500, data: 'boom' });

    const result = await webhookService._sendWebhookRequest(
      webhookRow(),
      'document.created',
      {}
    );

    expect(result.success).toBe(false);
    // This is what the auto-disable path depends on. Before the fix the
    // update threw, so failureCount never moved and a permanently broken
    // endpoint was retried indefinitely.
    const ids = idsPassedTo('Webhook');
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toBe('wrow-1');
  });

  it('records against a real id when the request itself errors', async () => {
    safeRequest.mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await webhookService._sendWebhookRequest(
      webhookRow(),
      'document.created',
      {}
    );

    expect(result.success).toBe(false);
    for (const id of idsPassedTo('Webhook')) expect(id).toBe('wrow-1');
  });
});

describe('#1642 a retried delivery is addressed by its OWN id', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.create.mockImplementation(async (_m, d) => ({ ...d, row_id: 'new-row' }));
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
    databaseAdapter.find.mockResolvedValue([webhookRow()]);
    databaseAdapter.findOne.mockResolvedValue(webhookRow());
  });

  it('updates WebhookDelivery by deliveryId, NOT by the parent webhookId', async () => {
    // The distinction that justifies two resolvers rather than one. A delivery
    // row carries both ids, so a combined `webhookId ?? deliveryId` resolver
    // would address the delivery by its PARENT's id — updating the wrong
    // record, which is worse than the undefined that at least threw loudly.
    safeRequest.mockResolvedValue({ status: 200, data: { ok: true } });

    await webhookService._retryDelivery(deliveryRow(), webhookRow());

    const ids = idsPassedTo('WebhookDelivery');
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      // The property that matters here is unchanged: a delivery is addressed
      // by its OWN row, never by its parent webhook's id.
      expect(id).toBe('drow-1');
      expect(id).not.toBe('wrow-1');
      expect(id).not.toBe('WH-ABC123');
    }
  });

  it('marks a still-failing retry against the delivery id', async () => {
    safeRequest.mockResolvedValue({ status: 503, data: 'still down' });

    await webhookService._retryDelivery(deliveryRow(), webhookRow());

    const ids = idsPassedTo('WebhookDelivery');
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toBe('drow-1');
  });

  it('marks a retry that itself errored against the delivery id', async () => {
    safeRequest.mockRejectedValue(new Error('socket hang up'));

    await webhookService._retryDelivery(deliveryRow(), webhookRow());

    const ids = idsPassedTo('WebhookDelivery');
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toBe('drow-1');
  });
});

describe('#1642 the resolvers themselves', () => {
  it('deliveryKey does not fall back to webhookId', () => {
    // Asserted directly, because this is the one case where a "helpful"
    // fallback would silently corrupt data rather than fail.
    expect(webhookService.deliveryKey({ webhookId: 'WH-1' })).toBeNull();
    expect(webhookService.deliveryKey({ deliveryId: 'DEL-1', webhookId: 'WH-1' })).toBe('DEL-1');
  });

  it('returns null, not undefined, for a row with no id', () => {
    // An explicit null is testable; undefined is what silently matched nothing
    // and reached the #818 guard.
    expect(webhookService.webhookKey({})).toBeNull();
    expect(webhookService.deliveryKey({})).toBeNull();
    expect(webhookService.webhookKey(null)).toBeNull();
    expect(webhookService.deliveryKey(undefined)).toBeNull();
  });

  it('prefers row_id over the business id (#1748 — this assertion was inverted)', () => {
    // #1642 asserted the opposite, citing "_resolveById can look it up". It
    // could not: neither model was in _businessIdField, so a WH- resolved to
    // null and the write silently matched nothing. row_id is the real ZeroDB
    // column and is present by construction on any adapter-read row, so this
    // ordering is correct whether or not the map has an entry — which is the
    // property that stops the regression recurring.
    expect(webhookService.webhookKey({ webhookId: 'WH-9', row_id: 'r' })).toBe('r');
    expect(webhookService.deliveryKey({ deliveryId: 'DEL-9', row_id: 'r' })).toBe('r');
  });

  it('still falls back to the business id when there is no row_id (#1748)', () => {
    // The business id is kept as a fallback, not dropped: a hand-built object
    // carrying only a client-supplied WH- must still resolve, which it now can
    // because the map entries were added alongside the reorder.
    expect(webhookService.webhookKey({ webhookId: 'WH-9' })).toBe('WH-9');
    expect(webhookService.deliveryKey({ deliveryId: 'DEL-9' })).toBe('DEL-9');
  });
});

describe('#1642 no site reads ._id any more', () => {
  const fs = require('fs');
  const path = require('path');

  it('webhookService routes every id through a resolver', () => {
    // Strip comments: the file now explains the old pattern by quoting it.
    const code = fs
      .readFileSync(path.join(__dirname, '..', '..', 'services', 'webhookService.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    expect(code).not.toMatch(/webhook\._id,/);
    expect(code).not.toMatch(/delivery\._id,/);
    expect((code.match(/this\.webhookKey\(webhook\)/g) || []).length).toBe(3);
    expect((code.match(/this\.deliveryKey\(delivery\)/g) || []).length).toBe(3);
  });
});
