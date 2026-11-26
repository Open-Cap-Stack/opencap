/**
 * Issue #1500: EquityPlanModel.addParticipant / removeParticipant are
 * read-modify-write on the `participants` array with an unconditional `$set`.
 *
 *     const plan = await this.findByPlanId(planId);        // stale read
 *     const participants = plan.participants || [];        // from the stale read
 *     participants.push(participantId);
 *     await baseModel.updateOne(
 *       { planId, _type: 'equity_plan' },
 *       { $set: { participants } }                         // whole array, no version
 *     );
 *
 * Two concurrent adds both read the pre-change array, each pushes its own id
 * onto its own copy, and whichever write lands second overwrites the first.
 * One addition is silently lost, and the caller is told it succeeded — the
 * function returns a freshly-read plan with no failure check.
 *
 * 11th instance of this family (#1261/#1263/#1264/#1289/#1304/#1334/#1361/
 * #1428/#1437/#1489), here on an equity plan's participant roster rather than
 * a share count. A dropped participant means someone the plan administrator
 * believes is enrolled is not, which surfaces as a missing grant rather than
 * as an error.
 *
 * WHY guardedMerge AND NOT $addToSet
 *
 * zerodbService does implement `$addToSet` and `$pull` (#972/PR #1363), and my
 * first instinct was that the add path maps onto `$addToSet` — atomic at the
 * write layer, strictly better than retrying a read-modify-write. I checked
 * rather than assumed, and that is wrong: `_applyOperators` computes
 * `next[field] = [...arr, candidate]` on a row already read into memory, so
 * the operators are applied CLIENT-SIDE. They are a convenience over manual
 * array handling, not an atomic server-side operation, and they carry exactly
 * the same lost-update race. Using `$addToSet` here would have looked like a
 * fix and changed nothing.
 *
 * So `guardedMerge` is genuinely required: it supplies the optimistic
 * `expectedVersion` check and the re-read-and-re-merge retry that make the
 * update safe, which no write-layer operator in this stack provides.
 *
 * HOW THE RACE IS ACTUALLY DEMONSTRATED
 *
 * Not by asserting a call shape — that would pass against any refactor that
 * merely looked right. The mock store below behaves like the real one in the
 * two respects that matter: it holds a single mutable row with a `__v`, and
 * `updateOne` REFUSES a write whose `expectedVersion` does not match the row's
 * current version. Two interleaved calls are then driven against it, with the
 * first write delayed so the second lands in between. Under the old code both
 * writes succeed and one id is lost; under the fix the loser is refused,
 * re-reads, and merges onto the winner.
 */
process.env.SKIP_DB_SETUP = 'true';

/**
 * EquityPlanModel builds its base via `createModel(...)` at require time, so
 * the seam is createModel itself — spying on the ZeroDBModel module's own
 * methods does not work, because the model holds a per-model instance rather
 * than the module. (I tried that first; it fails with "Property `findOne` does
 * not exist in the provided object", which is a useful signal that the base is
 * constructed rather than shared.)
 */
// The factory is hoisted above the module body, so it cannot close over a
// `let` declared here — Jest rejects that outright ("The module factory of
// jest.mock() is not allowed to reference any out-of-scope variables"). The
// store is therefore reached through `global`, which the factory may touch.
jest.mock('../../models/base/ZeroDBModel', () => ({
  createModel: () => ({
    findOne: (...args) => global.__planStore.findOne(...args),
    updateOne: (...args) => global.__planStore.updateOne(...args),
    find: async () => [],
    create: async (d) => d,
    deleteOne: async () => ({ deletedCount: 1 }),
    countDocuments: async () => 0,
  }),
}));

const PLAN_ID = 'PLAN-ABC123';

const EquityPlanModel = require('../../models/EquityPlanModel');

/**
 * A store that enforces optimistic concurrency the way the real adapter does.
 *
 * Without the version check this harness could not distinguish the fix from
 * the bug: both would "work" against a store that accepts every write.
 */
function makeStore(initialParticipants = []) {
  const row = {
    planId: PLAN_ID,
    _type: 'equity_plan',
    participants: [...initialParticipants],
    __v: 0,
  };

  const store = {
    row,
    reads: 0,
    writes: 0,
    refusals: 0,
    lastOptions: null,
    /** Delay applied inside updateOne, to force a specific interleaving. */
    writeDelayMs: 0,
    /** When set, every write is refused — simulates unending contention. */
    alwaysConflict: false,

    async findOne() {
      store.reads += 1;
      // A copy, like a real read: a caller mutating what it read must not
      // mutate the stored row.
      return { ...row, participants: [...row.participants] };
    },

    async updateOne(_filter, update, options = {}) {
      if (store.writeDelayMs) {
        await new Promise((r) => setTimeout(r, store.writeDelayMs));
      }
      store.lastOptions = options;

      if (store.alwaysConflict) {
        const err = new Error('Version conflict');
        err.code = 'VERSION_CONFLICT';
        throw err;
      }

      const expected = options.expectedVersion;
      if (expected !== undefined && expected !== row.__v) {
        store.refusals += 1;
        const err = new Error('Version conflict');
        err.code = 'VERSION_CONFLICT';
        throw err;
      }

      const next = (update && update.$set) || {};
      if (Object.prototype.hasOwnProperty.call(next, 'participants')) {
        row.participants = [...next.participants];
      }
      row.__v += 1;
      store.writes += 1;
      return { modifiedCount: 1 };
    },
  };

  return store;
}

let store;

beforeEach(() => {
  store = makeStore();
  global.__planStore = store;
});

describe('#1500 concurrent participant writes do not lose an entry', () => {
  it('two interleaved adds both survive', async () => {
    // The first call's write is delayed so the second reads the same
    // pre-change array — the exact interleaving the issue describes.
    store.writeDelayMs = 30;
    const first = EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    await new Promise((r) => setTimeout(r, 5));
    store.writeDelayMs = 0;
    const second = EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-B');

    await Promise.allSettled([first, second]);

    // Under the old code the later write overwrote the earlier array and one
    // id was silently dropped while the caller was told it succeeded.
    expect(store.row.participants).toContain('stakeholder-A');
    expect(store.row.participants).toContain('stakeholder-B');
  });

  it('the losing writer was actually refused, not merely lucky', async () => {
    // Guards against a harness that passes because the interleaving did not
    // happen. If no write was ever refused, the test proved nothing about
    // concurrency.
    store.writeDelayMs = 30;
    const first = EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    await new Promise((r) => setTimeout(r, 5));
    store.writeDelayMs = 0;
    const second = EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-B');

    await Promise.allSettled([first, second]);

    expect(store.refusals).toBeGreaterThan(0);
  });

  it('a remove racing an add drops only the removed id', async () => {
    store = makeStore(['stakeholder-A']);
    global.__planStore = store;

    store.writeDelayMs = 30;
    const removal = EquityPlanModel.removeParticipant(PLAN_ID, 'stakeholder-A');
    await new Promise((r) => setTimeout(r, 5));
    store.writeDelayMs = 0;
    const addition = EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-B');

    await Promise.allSettled([removal, addition]);

    // The old code could produce ['stakeholder-A'] (removal lost) or []
    // (addition lost), depending on which write landed second.
    expect(store.row.participants).not.toContain('stakeholder-A');
    expect(store.row.participants).toContain('stakeholder-B');
  });

  it('the write carries an expectedVersion', async () => {
    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');

    // Without this the store has no basis to refuse anything, and no amount of
    // retrying helps — the version is what makes the guard work at all.
    expect(store.lastOptions).toBeTruthy();
    expect(store.lastOptions.expectedVersion).toBeDefined();
  });
});

describe('#1500 the non-concurrent behaviour is unchanged', () => {
  it('adds a participant', async () => {
    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    expect(store.row.participants).toEqual(['stakeholder-A']);
  });

  it('is idempotent — adding an existing participant does not duplicate', async () => {
    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    expect(store.row.participants).toEqual(['stakeholder-A']);
  });

  it('does not write at all when the participant is already present', async () => {
    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    const writesAfterFirst = store.writes;

    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');

    // The original short-circuited on `includes` and skipped the write. Worth
    // keeping: a no-op add should not bump __v and make a concurrent
    // legitimate write retry for nothing.
    expect(store.writes).toBe(writesAfterFirst);
  });

  it('removes a participant', async () => {
    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-B');

    await EquityPlanModel.removeParticipant(PLAN_ID, 'stakeholder-A');

    expect(store.row.participants).toEqual(['stakeholder-B']);
  });

  it('removing an absent participant is a no-op, not an error', async () => {
    await expect(
      EquityPlanModel.removeParticipant(PLAN_ID, 'never-added')
    ).resolves.toBeDefined();
    expect(store.row.participants).toEqual([]);
  });

  it('still throws when the plan does not exist', async () => {
    global.__planStore = { ...store, findOne: async () => null };

    await expect(
      EquityPlanModel.addParticipant('PLAN-NOPE', 'stakeholder-A')
    ).rejects.toThrow(/not found/i);
  });

  it('returns the updated plan', async () => {
    const result = await EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A');
    expect(result).toBeTruthy();
    expect(result.participants).toContain('stakeholder-A');
  });
});

describe('#1500 a persistent conflict is reported, never swallowed', () => {
  it('surfaces a conflict rather than claiming success', async () => {
    store.alwaysConflict = true;

    // Being told a write succeeded when it did not is the failure this whole
    // family exists to prevent, so exhausting the retry budget must raise.
    await expect(
      EquityPlanModel.addParticipant(PLAN_ID, 'stakeholder-A')
    ).rejects.toThrow();
  });
});
