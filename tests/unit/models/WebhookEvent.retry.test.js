/**
 * WebhookEvent idempotency across a failure + retry.
 *
 * ROOT CAUSE (confirmed by reading models/base/ZeroDBModel.js): `create()` has
 * no uniqueness enforcement at all -- `eventId: { unique: true }` in the
 * schema is declarative only. Real enforcement exists only via
 * `createWithUniquenessCheck`, which `WebhookEvent.recordEvent` does not use.
 *
 * So today: event A is delivered, fails, and is marked `status: 'failed'`.
 * Stripe retries the SAME event id. `handleWebhookEvent`'s `isProcessed()`
 * check correctly says "not processed yet" (status is 'failed', not
 * 'processed'), so it proceeds to call `recordEvent(event.id, ...)` again --
 * which calls `create()` again and inserts a SECOND row with the same
 * eventId, rather than reusing/resetting the first. `isProcessed`'s
 * `findOne({eventId})` then has two matching rows and its result depends on
 * which one the store happens to return.
 */

jest.mock('../../../models/base/ZeroDBModel', () => {
  const rows = [];
  const baseModel = {
    async create(data) {
      const row = { ...data, row_id: `row_${rows.length + 1}` };
      rows.push(row);
      return row;
    },
    async findOne(query) {
      return rows.find((r) => Object.entries(query).every(([k, v]) => r[k] === v)) || null;
    },
    async updateOne(query, update) {
      const row = rows.find((r) => Object.entries(query).every(([k, v]) => r[k] === v));
      if (!row) return { acknowledged: true, modifiedCount: 0, matchedCount: 0 };
      Object.assign(row, update.$set || update);
      return { acknowledged: true, modifiedCount: 1, matchedCount: 1 };
    },
    find: jest.fn(),
    findById: jest.fn(),
    deleteOne: jest.fn(),
    countDocuments: jest.fn(),
  };
  return {
    createModel: () => baseModel,
    __rows: rows,
  };
});

const { __rows: rows } = require('../../../models/base/ZeroDBModel');
const WebhookEvent = require('../../../models/WebhookEvent');

describe('WebhookEvent — failure followed by a retry of the same event id', () => {
  beforeEach(() => {
    rows.length = 0;
  });

  it('does not create a second row for the same eventId on retry after a failure', async () => {
    await WebhookEvent.recordEvent('evt_dup_1', 'invoice.payment_failed');
    await WebhookEvent.markFailed('evt_dup_1', 'transient db error');

    // Stripe retries the same event id.
    const alreadyProcessed = await WebhookEvent.isProcessed('evt_dup_1');
    expect(alreadyProcessed).toBe(false); // correct: 'failed' is not 'processed', retry should proceed

    await WebhookEvent.recordEvent('evt_dup_1', 'invoice.payment_failed');

    const matching = rows.filter((r) => r.eventId === 'evt_dup_1');
    expect(matching).toHaveLength(1); // FAILS today: recordEvent() unconditionally creates a new row
  });

  it('resets a retried event back to a fresh pending/processed cycle, not stuck on the old error', async () => {
    await WebhookEvent.recordEvent('evt_dup_2', 'invoice.payment_failed');
    await WebhookEvent.markFailed('evt_dup_2', 'transient db error');

    await WebhookEvent.recordEvent('evt_dup_2', 'invoice.payment_failed');
    await WebhookEvent.markProcessed('evt_dup_2');

    const matching = rows.filter((r) => r.eventId === 'evt_dup_2');
    expect(matching).toHaveLength(1);
    expect(matching[0].status).toBe('processed');
  });

  it('still creates exactly one row for a genuinely new event id', async () => {
    await WebhookEvent.recordEvent('evt_new', 'checkout.session.completed');
    const matching = rows.filter((r) => r.eventId === 'evt_new');
    expect(matching).toHaveLength(1);
    expect(matching[0].status).toBe('pending');
  });
});
