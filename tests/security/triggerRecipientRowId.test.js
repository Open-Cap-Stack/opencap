/**
 * Regression tests for #1695 — the trigger engine addresses recipient rows by
 * `_id`, which production rows do not have.
 *
 * WHY THIS SURVIVED #1661'S SWEEP OF THE SAME FILE
 *
 * #1661 fixed this file's `trigger` and `scheduled` rows (lines 345, 440, 459,
 * 475) and imported the shared `rowKey` helper to do it. It did not touch the
 * *recipient* rows, which are the same class of row read back through the same
 * adapter. Four sites were left: the dedup key (:583), the Notification's
 * `recipient` (:640) and `UserInvolved` (:643), and TriggerHistory's
 * `recipientIds` (:704).
 *
 * WHY NO EXISTING TEST CAUGHT IT, AND WHAT THAT MEANS FOR THIS FILE
 *
 * `zerodbService`'s local fallback invents an `_id` (zerodbService.js:520-523)
 * while the remote branch stores row_data verbatim, and the fallback is gated
 * out of production. So `row._id` is defined in every test and undefined on the
 * real API — the trap this very file's header comment (lines 13-19) documents.
 *
 * tests/security/triggerEngineRecipientScope.test.js builds its USERS fixture
 * with `_id` and no `row_id`. It is a good test of #1194's tenancy scoping and
 * it passes both before and after this fix — but its fixture is shaped like the
 * local fallback rather than like production, so it could never have found
 * this. THE FIXTURES HERE DELIBERATELY CARRY `row_id` AND NO `_id`, which is
 * what `databaseAdapter` returns in production (databaseAdapter.js:1094-1099
 * unwraps as `{ ...row_data, row_id }`).
 *
 * THE THREE MEASURED CONSEQUENCES (all verified by running the real service
 * against a production-shaped stub before these tests were written):
 *
 *   1. 2 of 3 recipients silently dropped. The dedup keys on `undefined`, so
 *      the first recipient seeds `seen` with `undefined` and every later one
 *      collides with it. Every trigger notified exactly ONE recipient and
 *      reported success.
 *   2. Notification rows written with `recipient: undefined` and
 *      `UserInvolved: undefined`. Both are `required: true` in the model, but
 *      `databaseAdapter.create` bypasses model validation, so the row is
 *      STORED broken rather than rejected. controllers/Notification.js:84
 *      scopes reads by `recipient`, so it can never be delivered — #1379's
 *      shape through a different field.
 *   3. `TriggerHistory.recipientIds: [null]` — the record of who was notified
 *      destroyed, and unreconstructable afterwards (#1365's category).
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  create: jest.fn((m, d) => Promise.resolve(d)),
  findOne: jest.fn()
}));

const TriggerEngineService = require('../../services/triggerEngineService');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN';

// Production shape: `row_id`, NO `_id`. This is the whole point of the file.
const PROD_USERS = [
  { row_id: 'row-alice', companyId: OWN, role: 'admin', email: 'alice@own.example' },
  { row_id: 'row-bob', companyId: OWN, role: 'admin', email: 'bob@own.example' },
  { row_id: 'row-carol', companyId: OWN, role: 'admin', email: 'carol@own.example' }
];

const TRIGGER = {
  triggerId: 'TRG-1',
  companyId: OWN,
  eventType: 'vesting',
  name: 'Vesting reminder'
};

const MESSAGE = { subject: 'Subject', body: 'Body', channels: ['in_app'] };

const wireAdapter = (users) => {
  databaseAdapter.find.mockImplementation(async (model, filter) =>
    users.filter((u) => {
      if (filter.companyId && String(u.companyId) !== String(filter.companyId)) return false;
      if (filter.role?.$in && !filter.role.$in.includes(u.role)) return false;
      return true;
    })
  );
};

const createdOfType = (model) =>
  databaseAdapter.create.mock.calls.filter((c) => c[0] === model).map((c) => c[1]);

let engine;

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.create.mockImplementation((m, d) => Promise.resolve(d));
  engine = new TriggerEngineService();
});

describe('#1695 recipients resolved from production-shaped rows', () => {
  beforeEach(() => wireAdapter(PROD_USERS));

  it('keeps ALL distinct recipients — the dedup must not collapse them on a missing _id', async () => {
    // Pre-fix: 1. The `seen` set is seeded with `undefined` by the first row,
    // and rows 2 and 3 then "match" it. Two real people are never told.
    const out = await engine.resolveRecipients({ roles: ['admin'] }, {}, OWN);

    expect(out).toHaveLength(3);
    expect(out.map((r) => r.email).sort()).toEqual([
      'alice@own.example',
      'bob@own.example',
      'carol@own.example'
    ]);
  });

  it('still deduplicates a row that genuinely appears twice', async () => {
    // The fix must not simply delete the dedup. A user matching BOTH the roles
    // branch and the specificUsers branch is pushed twice and must collapse to
    // one, or the recipient is notified twice for one event.
    databaseAdapter.find.mockImplementation(async (model, filter) => {
      if (filter.role?.$in) return [PROD_USERS[0]];
      return [PROD_USERS[0]];
    });

    const out = await engine.resolveRecipients(
      { roles: ['admin'], specificUsers: ['row-alice'] },
      {},
      OWN
    );

    expect(out).toHaveLength(1);
    expect(out[0].email).toBe('alice@own.example');
  });

  it('treats two DIFFERENT keyless rows as distinct rather than as duplicates', async () => {
    // `rowKey` returns undefined when there is no usable key at all. Falling
    // back to the old behaviour there would re-create the exact bug for that
    // population, so a keyless row must be kept, not collapsed into the first.
    wireAdapter([
      { companyId: OWN, role: 'admin', email: 'nokey-1@own.example' },
      { companyId: OWN, role: 'admin', email: 'nokey-2@own.example' }
    ]);

    const out = await engine.resolveRecipients({ roles: ['admin'] }, {}, OWN);

    expect(out).toHaveLength(2);
  });
});

describe('#1695 in-app notifications are addressed to a real id', () => {
  beforeEach(() => wireAdapter(PROD_USERS));

  it('writes a defined `recipient` and `UserInvolved` for every recipient', async () => {
    // Pre-fix: both undefined. `databaseAdapter.create` does not run model
    // validation, so these rows land in the table rather than being refused —
    // silent corruption, which is worse than a rejected write.
    const recipients = PROD_USERS.slice();
    await engine.dispatchInAppNotification(MESSAGE, recipients, TRIGGER);

    const notifications = createdOfType('Notification');
    expect(notifications).toHaveLength(3);

    for (const n of notifications) {
      expect(n.recipient).toBeDefined();
      expect(n.recipient).not.toBe('undefined');
      expect(n.UserInvolved).toBeDefined();
    }

    expect(notifications.map((n) => n.recipient).sort()).toEqual([
      'row-alice',
      'row-bob',
      'row-carol'
    ]);
  });

  it('writes a `recipient` that the notification reader can actually match', async () => {
    // controllers/Notification.js:84 scopes a list read with
    //   filter.recipient = String(ownId)
    // and :52 authorises a single read with
    //   String(notification?.recipient) === String(ownId)
    // so the stored value must equal String(<the id the user is known by>).
    // This asserts deliverability, not merely definedness: `recipient:
    // undefined` passes a definedness check once stringified by accident, and
    // #1379 was exactly a notification that was written but unreadable.
    await engine.dispatchInAppNotification(MESSAGE, [PROD_USERS[1]], TRIGGER);

    const [n] = createdOfType('Notification');
    const ownId = PROD_USERS[1].row_id;
    expect(String(n.recipient)).toBe(String(ownId));
  });
});

describe('#1695 the trigger history records who was actually notified', () => {
  it('writes real ids in recipientIds, not nulls', async () => {
    // Pre-fix: [null]. TriggerHistory exists to answer "who was notified for
    // this event"; an array of nulls cannot, and cannot be reconstructed later.
    await engine.logTriggerExecution(TRIGGER, MESSAGE, PROD_USERS.slice(), 'success');

    const [history] = createdOfType('TriggerHistory');
    expect(history.recipientCount).toBe(3);
    expect(history.recipientIds).toEqual(['row-alice', 'row-bob', 'row-carol']);
    expect(history.recipientIds.some((id) => id === null || id === undefined)).toBe(false);
  });
});

describe('#1695 model-created rows carrying a real _id keep working', () => {
  // ZeroDBModel.create DOES write an `_id`, so that population must be
  // unaffected. `rowKey` tries row_id first, then _id, which preserves it.
  const MODEL_USERS = [
    { _id: 'U-1', companyId: OWN, role: 'admin', email: 'one@own.example' },
    { _id: 'U-2', companyId: OWN, role: 'admin', email: 'two@own.example' }
  ];

  beforeEach(() => wireAdapter(MODEL_USERS));

  it('resolves, addresses and logs them by their _id', async () => {
    const out = await engine.resolveRecipients({ roles: ['admin'] }, {}, OWN);
    expect(out).toHaveLength(2);

    await engine.dispatchInAppNotification(MESSAGE, out, TRIGGER);
    expect(createdOfType('Notification').map((n) => n.recipient).sort()).toEqual(['U-1', 'U-2']);

    await engine.logTriggerExecution(TRIGGER, MESSAGE, out, 'success');
    expect(createdOfType('TriggerHistory')[0].recipientIds).toEqual(['U-1', 'U-2']);
  });
});
