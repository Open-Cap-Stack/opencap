/**
 * Issue #1659: the four ways the optimistic-locking primitives silently
 * discarded or corrupted an explicit guard request, plus a ratchet pinning the
 * corrected contract.
 *
 * SCOPE. This file does NOT test the headline TOCTOU lost update. That defect
 * is real and reproduced (three independent harnesses, ~10% of two-way races
 * at ordinary latency, 0 conflicts surfaced in 360 trials), but it cannot be
 * fixed without a conditional write at the transport, which ZeroDB does not
 * offer — `services/zerodbService.js` says so directly: "ZeroDB has no
 * compare-and-swap and no conditional PUT". What IS fixed here is the
 * documented contract that overclaimed, and four separable defects underneath
 * it. #1659 stays open for the TOCTOU decision itself.
 *
 * WHY A MIRROR CANNOT TEST THE TOCTOU HALF — worth recording, because it is
 * why this went unseen through eleven closed issues.
 * `tests/unit/models/zerodbOptimisticLockFailOpen.test.js` is a hand-written
 * mirror of the version gate over an in-memory row, where the check and the
 * write happen on the SAME TICK. The in-flight window therefore does not exist
 * in the mirror, so the suite is structurally incapable of exposing the race
 * — and it is green alongside it. A mirror can be a faithful copy of the
 * LOGIC and still not be a test of the BEHAVIOUR, because the gap here is
 * entirely timing. Any future test of the race must drive `updateOne` through
 * a transport with latency.
 */
process.env.SKIP_DB_SETUP = 'true';

// The `__v` coercion cases below drive the REAL `updateOne` write path, so they
// stand up a transport on `zerodbService` (`useLocalFallback`, `_withRetry`,
// `client`). None of those three are on `tests/setup.js`'s global mock, and
// reading an absent plain member yields `undefined` SILENTLY rather than
// throwing — the #1512 trap. Unmocked here with the relative specifier the
// #1512 guard can match (an absolute path is its documented blind spot).
jest.unmock('../../services/zerodbService');

const fs = require('fs');
const path = require('path');

const {
  guardedTransition,
  guardedMerge,
} = require('../../models/base/guardedTransition');

const repoRoot = path.join(__dirname, '..', '..');

/**
 * A minimal model standing in for a ZeroDBModel. Deliberately NOT a mirror of
 * the version gate — these cases are about options reaching `updateOne` at
 * all, so the stub records what it was handed.
 */
function makeModel(row) {
  const calls = [];
  return {
    calls,
    async findOne() {
      return row ? { ...row } : null;
    },
    async updateOne(filter, update, options) {
      calls.push({ filter, update, options });
      return { acknowledged: true, modifiedCount: 1, matchedCount: 1 };
    },
  };
}

describe('#1659 (1) a non-callable precondition is refused, not skipped', () => {
  // `typeof precondition === 'function'` let any truthy non-function through
  // with the precondition silently NOT evaluated — the write proceeded
  // unchecked. All 19 real call sites pass arrow functions, so this was
  // latent; a guard that stops guarding when misconfigured is the #1550 shape.
  const notFunctions = [
    ['a string', 'status === "pending"'],
    ['an object', { check: true }],
    ['a number', 1],
    ['true', true],
    ['an array', [() => null]],
  ];

  it.each(notFunctions)('guardedTransition refuses %s', async (_label, bad) => {
    const model = makeModel({ resolutionId: 'R1', status: 'pending', __v: 1 });

    await expect(
      guardedTransition({
        model,
        filter: { resolutionId: 'R1' },
        precondition: bad,
        nextStatus: 'approved',
      })
    ).rejects.toThrow(/precondition must be a function when provided/);

    // The whole point: no write happened.
    expect(model.calls).toHaveLength(0);
  });

  it.each(notFunctions)('guardedMerge refuses %s', async (_label, bad) => {
    const model = makeModel({ resolutionId: 'R1', status: 'pending', __v: 1 });

    await expect(
      guardedMerge({
        model,
        filter: { resolutionId: 'R1' },
        precondition: bad,
        merge: () => ({ votesFor: 1 }),
      })
    ).rejects.toThrow(/precondition must be a function when provided/);

    expect(model.calls).toHaveLength(0);
  });

  it('still accepts an omitted precondition — both document it as optional', async () => {
    const model = makeModel({ safeId: 'S1', status: 'funded', __v: 3 });

    await guardedTransition({
      model,
      filter: { safeId: 'S1' },
      nextStatus: 'converted',
    });

    expect(model.calls).toHaveLength(1);
  });

  it.each([[undefined], [null]])('still accepts %p explicitly', async (value) => {
    const model = makeModel({ safeId: 'S1', status: 'funded', __v: 3 });

    await guardedMerge({
      model,
      filter: { safeId: 'S1' },
      precondition: value,
      merge: () => ({ note: 'x' }),
    });

    expect(model.calls).toHaveLength(1);
  });
});

describe('#1659 (2) an async precondition is refused by name, not as "[object Promise]"', () => {
  // A promise is always truthy, so an async precondition refused EVERY
  // transition with the message "[object Promise]" — the caller's code looked
  // right and the error named nothing.
  it('guardedTransition names the real mistake', async () => {
    const model = makeModel({ safeId: 'S1', status: 'funded', __v: 3 });

    await expect(
      guardedTransition({
        model,
        filter: { safeId: 'S1' },
        precondition: async () => null,
        nextStatus: 'converted',
      })
    ).rejects.toThrow(/precondition must be synchronous/);
  });

  it('guardedMerge names the real mistake', async () => {
    const model = makeModel({ safeId: 'S1', status: 'funded', __v: 3 });

    await expect(
      guardedMerge({
        model,
        filter: { safeId: 'S1' },
        precondition: async () => null,
        merge: () => ({ a: 1 }),
      })
    ).rejects.toThrow(/precondition must be synchronous/);
  });

  it('the old behaviour really was the uninformative message', async () => {
    // Anti-vacuity (#1635): proves the pre-fix failure mode, so this suite
    // documents what it fixed rather than only asserting the new message.
    const promise = (async () => null)();
    expect(String(promise)).toBe('[object Promise]');
    expect(Boolean(promise)).toBe(true);
    await promise;
  });
});

describe('#1659 (3) a guard request on a multi-row write is refused, not overridden', () => {
  // `updateMany` forced `{ ...options, skipVersionCheck: true }` with the flag
  // LAST, so it silently overrode a caller's own expectedVersion. One
  // expectedVersion cannot apply to many rows at differing versions, so the
  // honest answer is to refuse.
  const { ZeroDBModel } = require('../../models/base/ZeroDBModel');

  function modelWithDocs(docs) {
    const m = new ZeroDBModel('test_rows', {});
    m._ensureInitialized = async () => {};
    m.find = async () => docs;
    m.updateOne = jest.fn(async () => ({ modifiedCount: 1 }));
    return m;
  }

  it.each([
    ['expectedVersion', { expectedVersion: 2 }],
    ['requireVersionGuard', { requireVersionGuard: true }],
    ['both', { expectedVersion: 2, requireVersionGuard: true }],
  ])('updateMany refuses when the caller passes %s', async (_label, options) => {
    const model = modelWithDocs([{ _id: 'a', __v: 5 }, { _id: 'b', __v: 9 }]);

    await expect(
      model.updateMany({ companyId: 'C1' }, { $set: { flag: true } }, options)
    ).rejects.toThrow(/cannot honour optimistic locking/);

    // Refused BEFORE writing anything — a partial bulk write under a guard the
    // caller believed in would be worse than either outcome.
    expect(model.updateOne).not.toHaveBeenCalled();
  });

  it('carries a code so a caller can distinguish it from a conflict', async () => {
    const model = modelWithDocs([{ _id: 'a', __v: 5 }]);
    await model
      .updateMany({ companyId: 'C1' }, { $set: { f: 1 } }, { expectedVersion: 1 })
      .catch((err) => {
        expect(err.code).toBe('VERSION_GUARD_UNSUPPORTED');
      });
  });

  it('an UNGUARDED updateMany still works unchanged', async () => {
    // The 79-caller safety assertion: no existing caller passes guard options,
    // so none of them may change behaviour.
    const model = modelWithDocs([{ _id: 'a', __v: 5 }, { _id: 'b', __v: 9 }]);

    const result = await model.updateMany({ companyId: 'C1' }, { $set: { f: 1 } });

    expect(result.modifiedCount).toBe(2);
    expect(model.updateOne).toHaveBeenCalledTimes(2);
    // Still forced to skip, which is correct for a bulk write.
    expect(model.updateOne.mock.calls[0][2]).toEqual(
      expect.objectContaining({ skipVersionCheck: true })
    );
  });
});

describe('#1659 (4) findOneAndUpdate forwards the guard instead of dropping it', () => {
  // It called `this.updateOne(query, update)` with NO options, so a caller
  // asking for optimistic locking got an unguarded write and was told it
  // succeeded. findByIdAndUpdate delegates here and inherited the hole.
  const { ZeroDBModel } = require('../../models/base/ZeroDBModel');

  function modelWithDoc(doc) {
    const m = new ZeroDBModel('test_rows', {});
    m._ensureInitialized = async () => {};
    m.findOne = async () => doc;
    m.updateOne = jest.fn(async () => ({ modifiedCount: 1 }));
    return m;
  }

  it('forwards expectedVersion', async () => {
    const model = modelWithDoc({ _id: 'a', __v: 4 });

    await model.findOneAndUpdate({ _id: 'a' }, { $set: { f: 1 } }, { expectedVersion: 4 });

    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'a' },
      { $set: { f: 1 } },
      expect.objectContaining({ expectedVersion: 4 })
    );
  });

  it('forwards requireVersionGuard', async () => {
    const model = modelWithDoc({ _id: 'a', __v: 4 });

    await model.findOneAndUpdate({ _id: 'a' }, { $set: { f: 1 } }, { requireVersionGuard: true });

    expect(model.updateOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ requireVersionGuard: true })
    );
  });

  it('findByIdAndUpdate inherits the forwarding', async () => {
    const model = modelWithDoc({ _id: 'a', __v: 4 });

    await model.findByIdAndUpdate('a', { $set: { f: 1 } }, { expectedVersion: 4 });

    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'a' },
      { $set: { f: 1 } },
      expect.objectContaining({ expectedVersion: 4 })
    );
  });

  it('does NOT forward `new`/`upsert`, which are its own options', async () => {
    const model = modelWithDoc({ _id: 'a', __v: 4 });

    await model.findOneAndUpdate(
      { _id: 'a' },
      { $set: { f: 1 } },
      { new: true, upsert: false, expectedVersion: 4 }
    );

    const forwarded = model.updateOne.mock.calls[0][2];
    expect(forwarded).not.toHaveProperty('new');
    expect(forwarded).not.toHaveProperty('upsert');
    expect(forwarded.expectedVersion).toBe(4);
  });
});

describe('#1659 (5) a non-numeric __v neither concatenates nor bricks the row', () => {
  const { ZeroDBModel } = require('../../models/base/ZeroDBModel');
  const zerodbService = require('../../services/zerodbService');

  function modelOnRow(rowData) {
    const m = new ZeroDBModel('test_rows', {});
    m._ensureInitialized = async () => {};
    m.findOne = async () => ({ ...rowData, row_id: 'r1' });
    return m;
  }

  let puts;
  beforeEach(() => {
    puts = [];
    zerodbService.useLocalFallback = false;
    zerodbService.projectId = 'p';
    zerodbService._withRetry = async (fn) => fn();
    zerodbService.client = {
      put: async (_url, body) => {
        puts.push(body.row_data);
        return { data: {} };
      },
    };
  });

  it.each([
    ['a string "3"', '3', 4],
    ['a float 1.5', 1.5, 2],
    ['true', true, 2],
    ['a numeric string "41"', '41', 42],
  ])('%s increments numerically rather than concatenating', async (_l, stored, expected) => {
    const model = modelOnRow({ _id: 'a', __v: stored });
    // Reads resolve from the live row: the stored row before the PUT (so the
    // #1659 pre-PUT re-read sees the UNCHANGED version and does not conflict
    // with itself), the written row after (so the post-PUT `__wtok` verify
    // sees the token we wrote). Echoing only the last PUT broke once the
    // narrowing added a read before any PUT existed.
    model.findOne = jest.fn(async () => (puts.length
      ? { ...puts[puts.length - 1], row_id: 'r1' }
      : { _id: 'a', __v: stored, row_id: 'r1' }));

    await model.updateOne({ _id: 'a' }, { $set: { f: 1 } }, { requireVersionGuard: true });

    expect(puts[0].__v).toBe(expected);
    // The old behaviour, pinned so the regression is recognisable: "3" + 1
    // produced the string "31", which grew without bound on every write.
    expect(puts[0].__v).not.toBe(`${stored}1`);
  });

  it('a single-element array [3] coerces to 3, so the version is PRESERVED', async () => {
    // Deliberately separated from the NaN cases below, because this one is
    // better than "repaired" and the distinction is real: `Number([3])` is 3
    // (JS unwraps a one-element array), so the stored version survives and the
    // write lands at 4. The ORIGINAL bug here was `[3] + 1 === "31"` — string
    // concatenation — so the counter is now preserved rather than restarted,
    // which is the preferable outcome whenever coercion is possible.
    //
    // My first draft of this suite asserted 1 for `[3]`, lumping it in with
    // NaN. That expectation was wrong, not the fix; recording it so the
    // distinction is not "corrected" back.
    const model = modelOnRow({ _id: 'a', __v: [3] });
    model.findOne = jest.fn(async () => (puts.length
      ? { ...puts[puts.length - 1], row_id: 'r1' }
      : { _id: 'a', __v: [3], row_id: 'r1' }));

    await model.updateOne({ _id: 'a' }, { $set: { f: 1 } }, { requireVersionGuard: true });

    expect(puts[0].__v).toBe(4);
    expect(puts[0].__v).not.toBe('31');
  });

  it.each([
    ['NaN', NaN],
    ['a multi-element array [1,2]', [1, 2]],
    ['an object', {}],
  ])('%s is repaired rather than permanently bricking the row', async (_l, stored) => {
    // NaN !== NaN, so the version check used to refuse the row's OWN version;
    // guardedMerge then burned all 5 attempts and the row could never again be
    // written through a guarded path. Fails closed, but unrecoverably.
    const model = modelOnRow({ _id: 'a', __v: stored });
    model.findOne = jest.fn(async () => (puts.length
      ? { ...puts[puts.length - 1], row_id: 'r1' }
      : { _id: 'a', __v: stored, row_id: 'r1' }));

    await model.updateOne({ _id: 'a' }, { $set: { f: 1 } }, { requireVersionGuard: true });

    // Restarted from the synthesised 0 baseline, so the row is writable and
    // genuinely guarded from here on.
    expect(puts[0].__v).toBe(1);
  });

  it('a string version does NOT spuriously conflict with its own value', async () => {
    // The trap in this fix: `guardedMerge` passes `expectedVersion: current.__v`
    // RAW, so coercing only the stored side would make a "7" row conflict with
    // itself ("7" !== 7) on every attempt — turning a corruption bug into an
    // outage on exactly the rows being repaired.
    const model = modelOnRow({ _id: 'a', __v: '7' });
    model.findOne = jest.fn(async () => (puts.length
      ? { ...puts[puts.length - 1], row_id: 'r1' }
      : { _id: 'a', __v: '7', row_id: 'r1' }));

    await expect(
      model.updateOne({ _id: 'a' }, { $set: { f: 1 } }, { expectedVersion: '7' })
    ).resolves.toEqual(expect.objectContaining({ modifiedCount: 1 }));

    expect(puts[0].__v).toBe(8);
  });

  it('a genuinely stale expectedVersion still conflicts', async () => {
    // The coercion must not weaken the guard it is repairing.
    const model = modelOnRow({ _id: 'a', __v: 9 });

    await expect(
      model.updateOne({ _id: 'a' }, { $set: { f: 1 } }, { expectedVersion: 4 })
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    expect(puts).toHaveLength(0);
  });
});

describe('#1659 (6) ratchet: the contract must not re-overclaim', () => {
  const source = fs.readFileSync(
    path.join(repoRoot, 'models', 'base', 'guardedTransition.js'),
    'utf8'
  );

  /**
   * Prose in a JSDoc block is wrapped and ` * `-prefixed, so a sentence spans
   * lines. These assertions are about CONTENT, not line breaks — matching the
   * raw text would make the ratchet fail on a reflow, which is the brittleness
   * #1669 is open about for a sibling guard. Normalise instead.
   */
  const prose = source.replace(/^\s*\*/gm, ' ').replace(/\s+/g, ' ');

  it('documents the measured limit, naming the issue', () => {
    expect(prose).toMatch(/#1659/);
    expect(prose).toMatch(/no compare-and-swap and no conditional PUT/);
  });

  it('no longer ASSERTS that the loser is always told it lost', () => {
    // The exact sentence eleven closed issues cited. It still appears once, as
    // a QUOTATION explaining what was corrected — "This comment used to say
    // …" — which is the point of the rewrite, not a regression.
    //
    // This caught a real mistake in my own first draft of this ratchet: a bare
    // `not.toMatch` failed on my own corrected file, because quoting the
    // overclaim to retract it is indistinguishable from making it unless the
    // assertion looks at the framing. So: the sentence may appear at most
    // once, and only attributed to the past.
    const occurrences =
      prose.match(/loser of a race is told it lost instead of silently overwriting/g) || [];
    expect(occurrences).toHaveLength(1);
    expect(prose).toMatch(
      /used to say "the loser of a race is told it lost instead of silently overwriting/
    );
  });

  it('states plainly that the old wording was an overclaim', () => {
    // Without this, a future edit could drop the retraction and keep the
    // quotation, leaving the file asserting the thing it set out to correct.
    expect(prose).toMatch(/stronger than what the code delivers/);
    expect(prose).toMatch(/eleven closed issues/);
  });

  it('warns a caller not to build an "exactly one succeeds" invariant', () => {
    expect(prose).toMatch(/exactly one of N callers succeeds/);
  });

  it('records that the absence of a conflict is not proof of no contention', () => {
    // The actionable half for a caller, and the part most likely to be lost
    // in a future edit that trims the docblock for length.
    expect(prose).toMatch(/ABSENCE of a conflict is NOT proof/);
  });

  it('both helpers assert the precondition is usable', () => {
    // Pins that neither helper loses the check — the #1650/#1642 lesson that a
    // correction reaching one of two sibling call sites is the recurring shape.
    const occurrences = source.match(/assertUsablePrecondition\(/g) || [];
    // one definition + one call in each helper
    expect(occurrences.length).toBeGreaterThanOrEqual(3);
  });
});
