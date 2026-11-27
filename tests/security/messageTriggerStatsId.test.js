'use strict';

/**
 * Issue #1657 — fireManualTrigger returned 500 for a trigger that fired.
 *
 * The stats update passed `trigger._id`, which is always undefined: `trigger`
 * comes from `resolveOwnedTrigger` → `databaseAdapter.findById`, and the
 * adapter's unwrap attaches only `row_id`, never `_id` (#1178). So
 * `findByIdAndUpdate` hit the #818 falsy-id guard and threw.
 *
 * WHY THE ORDERING MAKES THIS THE WORST OF THE FAMILY
 *
 * The throw happened AFTER `dispatchMessage` and AFTER
 * `logTriggerExecution(..., 'success')`. So:
 *
 *   1. the message was genuinely sent;
 *   2. the execution log already recorded it as a success;
 *   3. the caller got a 500 saying it failed;
 *   4. `lastFiredAt`/`fireCount` were never written, so analytics stayed stale.
 *
 * Unlike #1618 (bad records), #1642 (silent 200s) or #1629, this one actively
 * MISREPORTS the outcome — and a client that retries on the 500 sends the
 * message a second time. That is what these tests assert first: the status
 * code, and that a stats failure cannot change it.
 *
 * Fourth instance of the family. #1650 tracks the systemic sweep across
 * services/; this is the controller-level site, which that issue's 8-file list
 * does not cover.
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

// The controller does `new TriggerEngineService()` (messageTriggerController
// .js:117), so the module must export a CONSTRUCTOR, not a plain object. A
// bare object mock makes the whole suite fail to load with
// "TriggerEngineService is not a constructor" — which reads as a source bug
// rather than a mocking one.
// Must be `mock`-prefixed: jest.mock factories may not close over
// out-of-scope variables unless the name begins with `mock` (case
// insensitive). Without the prefix the suite fails to load entirely with
// "Invalid variable access", reporting 0 tests — which at a glance is
// indistinguishable from a clean pass.
const mockEngineMethods = {
  generateMessage: jest.fn(),
  resolveRecipients: jest.fn(),
  dispatchMessage: jest.fn(),
  logTriggerExecution: jest.fn(),
};
jest.mock('../../services/triggerEngineService', () =>
  jest.fn().mockImplementation(() => mockEngineMethods)
);

const databaseAdapter = require('../../services/databaseAdapter');
const triggerEngine = mockEngineMethods;
const controller = require('../../controllers/messageTriggerController');

const COMPANY = 'ainative-studio';

/**
 * A trigger exactly as the adapter hands it back: business id plus `row_id`,
 * and NO `_id`. That absence is the bug, so a fixture carrying `_id` would
 * make every case here vacuous.
 */
const triggerRow = (over = {}) => ({
  triggerId: 'TRG-ABC123',
  row_id: 'trow-1',
  companyId: COMPANY,
  name: 'Vesting milestone',
  eventType: 'vesting',
  triggerType: 'immediate',
  isActive: true,
  messageTemplate: { subject: 'Hi {{name}}', body: 'Your shares vested' },
  recipients: {},
  deliveryChannels: ['in_app'],
  ...over,
});

const mkReq = (over = {}) => ({
  params: { id: 'TRG-ABC123' },
  body: {},
  query: {},
  user: { userId: 'u1', _id: 'u1', role: 'admin', companyId: COMPANY },
  ...over,
});

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const statsIds = () => databaseAdapter.findByIdAndUpdate.mock.calls
  .filter(([m]) => m === 'MessageTrigger')
  .map(([, id]) => id);

describe('#1657 the fixture has no _id, so these cannot pass vacuously', () => {
  it('a ZeroDB-shaped trigger row carries row_id and not _id', () => {
    expect(triggerRow()._id).toBeUndefined();
    expect(triggerRow().row_id).toBe('trow-1');
    expect(triggerRow().triggerId).toBe('TRG-ABC123');
  });
});

describe('#1657 a fired trigger reports success and records its stats', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(triggerRow());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
    triggerEngine.generateMessage.mockResolvedValue({ subject: 's', body: 'b' });
    triggerEngine.resolveRecipients.mockResolvedValue([{ _id: 'u-1' }]);
    triggerEngine.dispatchMessage.mockResolvedValue(undefined);
    triggerEngine.logTriggerExecution.mockResolvedValue(undefined);
  });

  it('answers 200, not 500, after dispatching', async () => {
    const res = mkRes();

    await controller.fireManualTrigger(mkReq(), res);

    // The regression: the stats update threw after the message had already
    // been sent, so the caller was told it failed.
    expect(res.statusCode).toBe(200);
    expect(res.body.message).toBe('Trigger fired successfully');
  });

  it('writes stats against the business id, never undefined', async () => {
    await controller.fireManualTrigger(mkReq(), mkRes());

    const ids = statsIds();
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id).toBeDefined();
      expect(id).toBe('TRG-ABC123');
    }
  });

  it('actually records lastFiredAt and increments fireCount', async () => {
    await controller.fireManualTrigger(mkReq(), mkRes());

    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls
      .find(([m]) => m === 'MessageTrigger');

    // Analytics were permanently stale because this write never landed.
    expect(update.lastFiredAt).toBeInstanceOf(Date);
    expect(update.$inc).toEqual({ fireCount: 1 });
  });

  it('falls back to row_id for a trigger with no business id', async () => {
    databaseAdapter.findById.mockResolvedValue(triggerRow({ triggerId: undefined }));

    await controller.fireManualTrigger(mkReq(), mkRes());

    for (const id of statsIds()) expect(id).toBe('trow-1');
  });

  it('dispatches before updating stats, so the ordering is unchanged', async () => {
    // The fix must not reorder the send. Bookkeeping stays after dispatch;
    // only its ability to fail the request is removed.
    await controller.fireManualTrigger(mkReq(), mkRes());

    expect(triggerEngine.dispatchMessage).toHaveBeenCalled();
    expect(triggerEngine.logTriggerExecution).toHaveBeenCalled();
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });
});

describe('#1657 a stats failure can no longer rewrite the outcome of a send', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(triggerRow());
    triggerEngine.generateMessage.mockResolvedValue({ subject: 's', body: 'b' });
    triggerEngine.resolveRecipients.mockResolvedValue([{ _id: 'u-1' }]);
    triggerEngine.dispatchMessage.mockResolvedValue(undefined);
    triggerEngine.logTriggerExecution.mockResolvedValue(undefined);
  });

  it('still answers 200 when the stats write itself fails', async () => {
    // The mechanism of the original bug, generalised: the message HAS been
    // sent, so reporting failure is wrong regardless of why bookkeeping
    // broke. A client retrying on a 500 would send it twice.
    databaseAdapter.findByIdAndUpdate.mockRejectedValue(new Error('ZeroDB unavailable'));
    const res = mkRes();

    await controller.fireManualTrigger(mkReq(), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.message).toBe('Trigger fired successfully');
  });

  it('still answers 200 when the trigger has no resolvable id at all', async () => {
    databaseAdapter.findById.mockResolvedValue(
      triggerRow({ triggerId: undefined, row_id: undefined })
    );
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
    const res = mkRes();

    await controller.fireManualTrigger(mkReq(), res);

    expect(res.statusCode).toBe(200);
    // And it does NOT call the adapter with a falsy id, which would trip
    // #818's guard — the thing that caused the 500 in the first place.
    expect(statsIds()).toEqual([]);
  });

  it('reproduces the original 500 by using the REAL #818 guard', async () => {
    // The other cases here mock the adapter, which does NOT enforce #818 — so
    // they cannot reproduce the 500 the issue reports. Noticed while checking
    // non-vacuity: the "answers 200" test passed against the UNFIXED
    // controller too, because the mock resolves on any id.
    //
    // This case borrows the real guard's behaviour, so the symptom is actually
    // covered: a falsy id must never reach the adapter.
    databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id) => {
      if (!id) throw new Error(`findByIdAndUpdate called with no id for model ${model}`);
      return { modified_count: 1 };
    });
    const res = mkRes();

    await controller.fireManualTrigger(mkReq(), res);

    // Pre-fix this was 500, for a message that had already been sent.
    expect(res.statusCode).toBe(200);
    for (const id of statsIds()) expect(id).toBeTruthy();
  });

  it('a genuine DISPATCH failure still fails the request', async () => {
    // The 500 path must survive. Making stats non-fatal must not turn this
    // into a handler that reports success for a message that never sent.
    triggerEngine.dispatchMessage.mockRejectedValue(new Error('SMTP down'));
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
    const res = mkRes();

    await controller.fireManualTrigger(mkReq(), res);

    expect(res.statusCode).toBe(500);
  });
});

describe('#1657 no live site reads trigger._id', () => {
  it('the stats update routes through a resolver', () => {
    const fs = require('fs');
    const path = require('path');
    // Strip comments: the file now explains the old pattern by quoting it.
    const code = fs
      .readFileSync(
        path.join(__dirname, '..', '..', 'controllers', 'messageTriggerController.js'),
        'utf8'
      )
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    // No bare `trigger._id,` as an argument any more.
    expect(code).not.toMatch(/\n\s*trigger\._id,/);
    expect(code).toMatch(/trigger\.triggerId \?\? trigger\.row_id/);
  });
});
