/**
 * Issue #1892 — compounding read-modify-write counters that gate a decision.
 *
 * `(row.field || 0) + 1` where `row` came from a ZeroDB read concatenates
 * rather than adds, and because the result is written back the corruption
 * COMPOUNDS — one digit per operation. Where a threshold is then compared
 * against that value, the configured policy stops being the actual policy.
 *
 * WHY THE MOCK RETURNS STRINGS
 *
 * This is the entire point of the suite. ZeroDB returns schema-declared
 * numeric fields as STRINGS for real rows (#1220 measured it against live
 * production data) and the base model enforces no declared types (#1189). A
 * fixture that returned numbers would pass against the broken code, which is
 * exactly how these four sites survived since #118/#112/#88.
 *
 * Each case asserts BOTH halves, because they fail independently:
 *   - the STORED value (is it a true count, or `"11"`?), and
 *   - the DECISION (did the threshold fire when the policy says it should?).
 */

/** Captures what the model wrote, and serves rows back as ZeroDB would. */
function makeBaseMock() {
  const state = { row: null, writes: [] };
  const updateOne = jest.fn(async (query, update) => {
    const set = update && update.$set ? update.$set : update;
    state.writes.push(set);
    // Simulate the round-trip: ZeroDB hands declared numerics back as STRINGS
    // (#1220), which is what makes the next read-modify-write concatenate.
    state.row = { ...state.row, ...set };
    for (const k of Object.keys(set)) {
      if (typeof state.row[k] === 'number') state.row[k] = String(state.row[k]);
    }
    return state.row;
  });

  // The models bind the full base surface at module load, so every name has
  // to exist or the require throws before any test runs.
  const BOUND = [
    'find', 'findById', 'updateMany', 'findOneAndUpdate', 'findByIdAndUpdate',
    'deleteOne', 'deleteMany', 'findOneAndDelete', 'findByIdAndDelete',
    'countDocuments', 'exists', 'distinct', 'aggregate',
  ];

  const mock = {
    createModel: jest.fn(() => {
      const base = {
        create: jest.fn(async (data) => data),
        findOne: jest.fn(async () => state.row),
        updateOne,
      };
      BOUND.forEach((name) => { base[name] = jest.fn(async () => null); });
      base.find = jest.fn(async () => []);
      return base;
    }),
  };
  return { mock, state };
}

describe('#1892 counters that gate a decision', () => {
  /* ---------------------------------------------------------------- *
   * models/Webhook.js — disable after 10 consecutive failures
   * ---------------------------------------------------------------- */
  describe('Webhook.incrementFailureCount honours the configured limit of 10', () => {
    let Webhook;
    let state;

    beforeEach(() => {
      jest.resetModules();
      const built = makeBaseMock();
      state = built.state;
      jest.doMock('../../../models/base/ZeroDBModel', () => built.mock);
      // eslint-disable-next-line global-require
      Webhook = require('../../../models/Webhook');
      state.row = { webhookId: 'wh_1', status: 'active', failureCount: 0 };
    });

    it('does not disable a webhook on its SECOND failure', async () => {
      // The headline defect: `"1" + 1` is `"11"`, and `"11" >= 10` is true.
      await Webhook.incrementFailureCount('wh_1');
      await Webhook.incrementFailureCount('wh_1');

      const second = state.writes[1];
      expect(second.failureCount).toBe(2);
      expect(second.status).toBeUndefined();
    });

    it('keeps a true count across ten failures rather than growing a digit each time', async () => {
      for (let i = 0; i < 9; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await Webhook.incrementFailureCount('wh_1');
      }
      // Nine failures: still under the limit, and still an honest number.
      expect(state.writes[8].failureCount).toBe(9);
      expect(state.writes[8].status).toBeUndefined();
      expect(state.writes.every((w) => typeof w.failureCount === 'number')).toBe(true);
    });

    it('disables exactly ON the tenth failure', async () => {
      for (let i = 0; i < 10; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await Webhook.incrementFailureCount('wh_1');
      }
      const tenth = state.writes[9];
      expect(tenth.failureCount).toBe(10);
      expect(tenth.status).toBe('failed');
    });

    it('counts correctly when the stored value is already a string', async () => {
      state.row = { webhookId: 'wh_1', status: 'active', failureCount: '4' };
      await Webhook.incrementFailureCount('wh_1');
      expect(state.writes[0].failureCount).toBe(5);
      expect(state.writes[0].status).toBeUndefined();
    });

    it('treats an unreadable count as 0 rather than disabling on the spot', async () => {
      state.row = { webhookId: 'wh_1', status: 'active', failureCount: 'corrupt' };
      await Webhook.incrementFailureCount('wh_1');
      expect(state.writes[0].failureCount).toBe(1);
      expect(state.writes[0].status).toBeUndefined();
    });
  });

  describe('Webhook.isOperational compares the failure count numerically', () => {
    let Webhook;

    beforeEach(() => {
      jest.resetModules();
      const built = makeBaseMock();
      jest.doMock('../../../models/base/ZeroDBModel', () => built.mock);
      // eslint-disable-next-line global-require
      Webhook = require('../../../models/Webhook');
    });

    it.each([
      ['9', true, 'nine is under the limit'],
      [9, true, 'as a number too'],
      ['10', false, 'ten has reached it'],
      ['11', false, 'eleven is over it'],
      ['2', true, 'two is well under — the value the old bug produced'],
      [0, true, 'a fresh webhook'],
    ])('failureCount %p -> operational %p (%s)', (failureCount, expected) => {
      expect(Webhook.isOperational({ status: 'active', failureCount })).toBe(expected);
    });

    it('is not operational when the status is not active, whatever the count', () => {
      expect(Webhook.isOperational({ status: 'failed', failureCount: '0' })).toBe(false);
    });
  });

  /* ---------------------------------------------------------------- *
   * models/ScheduledReport.js — fail after 3 consecutive failures
   * ---------------------------------------------------------------- */
  describe('ScheduledReport.recordFailure honours the documented limit of 3', () => {
    let ScheduledReport;
    let state;

    beforeEach(() => {
      jest.resetModules();
      const built = makeBaseMock();
      state = built.state;
      jest.doMock('../../../models/base/ZeroDBModel', () => built.mock);
      // eslint-disable-next-line global-require
      ScheduledReport = require('../../../models/ScheduledReport');
      state.row = { scheduleId: 'sch_1', status: 'active', failureCount: 0 };
    });

    it('does not mark the schedule failed on its SECOND failure', async () => {
      await ScheduledReport.recordFailure('sch_1', 'boom');
      await ScheduledReport.recordFailure('sch_1', 'boom');
      expect(state.writes[1].failureCount).toBe(2);
      expect(state.writes[1].status).toBeUndefined();
    });

    it('marks it failed exactly on the THIRD', async () => {
      await ScheduledReport.recordFailure('sch_1', 'boom');
      await ScheduledReport.recordFailure('sch_1', 'boom');
      await ScheduledReport.recordFailure('sch_1', 'boom');
      expect(state.writes[2].failureCount).toBe(3);
      expect(state.writes[2].status).toBe('failed');
    });

    it('records the error alongside an honest count', async () => {
      await ScheduledReport.recordFailure('sch_1', 'disk full');
      expect(state.writes[0]).toMatchObject({ failureCount: 1, lastError: 'disk full' });
    });
  });

  /* ---------------------------------------------------------------- *
   * models/ScheduledTrigger.js — the INVERTED case
   * ---------------------------------------------------------------- */
  describe('ScheduledTrigger.markFailed stops retrying once attempts are exhausted', () => {
    let ScheduledTrigger;
    let state;

    beforeEach(() => {
      jest.resetModules();
      const built = makeBaseMock();
      state = built.state;
      jest.doMock('../../../models/base/ZeroDBModel', () => built.mock);
      // eslint-disable-next-line global-require
      ScheduledTrigger = require('../../../models/ScheduledTrigger');
    });

    it('marks a trigger failed when BOTH attempts and maxAttempts are strings', async () => {
      // THE INVERTED BUG. `"11" >= "3"` is FALSE because '1' < '3' at the
      // first character, so the trigger stayed `pending` and was retried
      // forever. This is the case the rest of the family does not produce.
      state.row = { scheduleId: 'tr_1', status: 'pending', attempts: '2', maxAttempts: '3' };
      await ScheduledTrigger.markFailed('tr_1', 'boom');
      expect(state.writes[0].attempts).toBe(3);
      expect(state.writes[0].status).toBe('failed');
    });

    it('stays pending while attempts remain, with both operands as strings', async () => {
      state.row = { scheduleId: 'tr_1', status: 'pending', attempts: '1', maxAttempts: '3' };
      await ScheduledTrigger.markFailed('tr_1', 'boom');
      expect(state.writes[0].attempts).toBe(2);
      expect(state.writes[0].status).toBe('pending');
    });

    it('does not retry past a two-digit limit that lexicographic comparison got wrong', async () => {
      // `"9" >= "10"` is TRUE lexicographically ('9' > '1'), so the old code
      // would have given up at 9 of 10. The inverse direction of the same bug.
      state.row = { scheduleId: 'tr_1', status: 'pending', attempts: '8', maxAttempts: '10' };
      await ScheduledTrigger.markFailed('tr_1', 'boom');
      expect(state.writes[0].attempts).toBe(9);
      expect(state.writes[0].status).toBe('pending');
    });

    it('falls back to the schema default rather than 0 when maxAttempts is unreadable', async () => {
      // numericField's own fallback of 0 would make `attempts >= 0` true and
      // disable the trigger on its first failure — a worse bug than the one
      // being fixed, which utils/numericField's header warns about explicitly.
      state.row = { scheduleId: 'tr_1', status: 'pending', attempts: '0', maxAttempts: null };
      await ScheduledTrigger.markFailed('tr_1', 'boom');
      expect(state.writes[0].attempts).toBe(1);
      expect(state.writes[0].status).toBe('pending');
    });

    it.each([[null], [''], [0], [-1], ['nonsense'], [undefined]])(
      'falls back to a real bound when maxAttempts is %p',
      async (maxAttempts) => {
        // Every one of these produced a limit of 0 under a naive
        // `numericField(x, 3)`, disabling the trigger on failure 1.
        state.row = { scheduleId: 'tr_1', status: 'pending', attempts: '0', maxAttempts };
        await ScheduledTrigger.markFailed('tr_1', 'boom');
        expect(state.writes[0].status).toBe('pending');
      }
    );
  });

  /* ---------------------------------------------------------------- *
   * models/WebhookDelivery.js — retry gate and backoff exponent
   * ---------------------------------------------------------------- */
  describe('WebhookDelivery.calculateNextRetry', () => {
    let WebhookDelivery;

    beforeEach(() => {
      jest.resetModules();
      const built = makeBaseMock();
      jest.doMock('../../../models/base/ZeroDBModel', () => built.mock);
      // eslint-disable-next-line global-require
      WebhookDelivery = require('../../../models/WebhookDelivery');
    });

    it('computes the backoff from a STRING attempt count, not 2^"11"', async () => {
      // The defect the #1892 sweep itself missed: Math.pow(2, '11') is 2048,
      // so a second-attempt delivery leapt straight to the 1-hour cap.
      const before = Date.now();
      const next = WebhookDelivery.calculateNextRetry({ attempts: '2' }, 60000, 5);
      const delayMs = next.getTime() - before;
      // 60000 * 2^2 == 240000 (~4 min), NOT the 3600000 cap.
      expect(delayMs).toBeGreaterThan(230000);
      expect(delayMs).toBeLessThan(250000);
    });

    it('matches the numeric case exactly', () => {
      const a = WebhookDelivery.calculateNextRetry({ attempts: '1' }, 60000, 5).getTime();
      const b = WebhookDelivery.calculateNextRetry({ attempts: 1 }, 60000, 5).getTime();
      expect(Math.abs(a - b)).toBeLessThan(1000);
    });

    it('stops retrying once a string attempt count reaches the limit', () => {
      expect(WebhookDelivery.calculateNextRetry({ attempts: '3' }, 60000, 3)).toBeNull();
    });

    it('still retries while a string attempt count is under the limit', () => {
      expect(WebhookDelivery.calculateNextRetry({ attempts: '2' }, 60000, 3)).not.toBeNull();
    });

    it('treats an absent attempt count as 0', () => {
      const next = WebhookDelivery.calculateNextRetry({}, 60000, 3);
      expect(next).not.toBeNull();
    });

    it('falls back to a real limit rather than 0 when maxRetries is null', () => {
      // numericField(null, 3) is 0, not 3 — Number(null) is finite — so a
      // naive fallback would mean "never retry". Caught by a test, not by
      // reading the helper's signature.
      expect(WebhookDelivery.calculateNextRetry({ attempts: '0' }, 60000, null))
        .not.toBeNull();
    });

    it('falls back to a real limit when maxRetries is zero or negative', () => {
      expect(WebhookDelivery.calculateNextRetry({ attempts: '0' }, 60000, 0))
        .not.toBeNull();
      expect(WebhookDelivery.calculateNextRetry({ attempts: '0' }, 60000, -1))
        .not.toBeNull();
    });
  });
});
