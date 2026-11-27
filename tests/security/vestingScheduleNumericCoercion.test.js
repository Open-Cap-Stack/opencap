'use strict';

/**
 * Issue #2054 — three older methods in `models/VestingSchedule.js` and one in
 * `services/vestingCalculatorService.js` read share counts off a ZeroDB row
 * with no coercion. ZeroDB returns declared-numeric fields as STRINGS for real
 * rows — measured live in #1220 — and that breaks in two unrelated-looking
 * ways one line apart:
 *
 *   ARITHMETIC   `+` CONCATENATES.  '250000' + '50000' -> "25000050000"
 *   COMPARISON   `>=` is LEXICOGRAPHIC. '250000' >= '1000000' -> true
 *
 * Only the first produces a visibly absurd number. The second returns one of
 * the real candidate answers, which is why it survives review — and the bias
 * is systematic, not random: a shorter numeric string with a higher leading
 * digit reliably wins a `>=` test.
 *
 * ## THE SITES
 *
 *   models/VestingSchedule.js addVestingEvent  `+` then `-`, written via $set
 *   models/VestingSchedule.js isFullyVested    `>=` on two raw fields
 *   services/vestingCalculatorService.js
 *     processVestingEvent                      `|| 0` that cannot retype "0"
 *
 * ## TWO SITES THAT LOOK BUGGY AND ARE NOT
 *
 * Both recorded with the measurement, so a later sweep does not "re-fix" sound
 * code — and so this suite does not take credit for bugs that never existed.
 *
 * `getVestingPercentage` — `/` always coerces both operands, so it was never
 * wrong. The issue itself makes this point and it is worth keeping.
 *
 * `processVestingEvent`'s `isComplete` — I expected this to be lexicographic
 * and checked: it is not. The hazard needs BOTH operands to be strings, and
 * `>=` with one numeric operand coerces the other numerically. Since
 * `newVestedShares` always arrives from `calculateVestedShares` as a computed
 * NUMBER, `newVestedShares >= schedule.totalShares` evaluated numerically even
 * with a stored-string total. Measured: `270833 >= '1000000'` is false, which
 * is correct. The model's `isFullyVested` differs precisely because both of
 * ITS operands come straight off the row.
 *
 * That site is still coerced, for type consistency — and that coercion is why
 * it then NEEDS a `totalShares > 0` guard it did not need before: `|| 0` turns
 * an unreadable total into 0, and `anything >= 0` is true. The #1973 shape in
 * miniature, and asserted below.
 *
 * ## WHY THIS FILE HAS BOTH HARDENED AND UNHARDENED METHODS
 *
 * #1428 added four guarded lifecycle writes to the same model and coerced
 * correctly throughout (:351, :408, :473, :544, :579). These three predate it
 * and its sweep did not reach them. The live vesting lifecycle goes through
 * #1428's methods, which is why this is LATENT rather than live — stated
 * plainly rather than implied, and verified here rather than taken on trust:
 * `addVestingEvent` has zero non-test callers across controllers/ and
 * services/.
 *
 * ## THE TRAP THE OBVIOUS FIX FALLS INTO
 *
 * Writing `isFullyVested` as
 *
 *   (Number(vestedShares) || 0) >= (Number(totalShares) || 0)
 *
 * collapses an unreadable `totalShares` to 0, and every share count is `>= 0`
 * — so a schedule with a corrupt total reports itself FULLY VESTED. "Fully
 * vested" is the direction that RELEASES shares, so a coerce-only fix would
 * have introduced a worse bug than the one it fixed. #1973 is the standing
 * record of a coercion sweep turning an unreadable field into a confident zero
 * and introducing #1962 that way.
 *
 * Measured against the ORIGINAL on identical inputs, the naive version flips
 * exactly two cases from false to true — `(undefined, undefined)` and
 * `(250000, 'garbage')`. Both are asserted below, so the suite fails against
 * the coerce-only fix as well as against the bug. That is the assertion that
 * makes this suite worth more than a one-line regression test.
 *
 * ## READ SIDE DEGRADES, WRITE SIDE REFUSES
 *
 * `addVestingEvent` THROWS on an unreadable count rather than coercing to 0,
 * because it is a $set to a share ledger: silently writing "vested nothing"
 * and recomputing `unvestedShares` to match produces a ledger that is
 * arithmetically self-consistent and wrong, which is harder to detect than the
 * concatenation it replaces. `processVestingEvent` bounds with `|| 0` instead,
 * because it only projects what an event would be. Both directions are
 * asserted.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

/**
 * Issue #2054: the write is asserted at the BYTES, by mocking the store under
 * the model rather than spying on a method above it.
 *
 * Two spy targets were tried first and both silently recorded nothing:
 *
 *   - `VestingSchedule.updateOne` — the extended model is built by spreading
 *     `...baseModel`, which copies the method onto a plain object, so this is
 *     a DIFFERENT function object from the one `addVestingEvent` invokes via
 *     `baseModel.updateOne.call(baseModel, ...)`. Verified:
 *     `VestingSchedule.updateOne === proto.updateOne` is false.
 *   - `ZeroDBModel.prototype.updateOne` — `createModel` installs `updateOne`
 *     as an OWN property on each instance (`hasOwnProperty` is true), so the
 *     prototype method is shadowed and a prototype spy never fires. And
 *     `createModel` returns a fresh instance per call, so a spy on a locally
 *     constructed one is not the object the model under test holds.
 *
 * Worth recording because of HOW both failed: the assertions threw "cannot
 * read property '1' of undefined" rather than reporting a wrong value. A spy
 * on the wrong object records nothing, which is indistinguishable from the
 * code never writing — so the symptom pointed at the production change instead
 * of at the test. Mocking the store removes the guesswork: whatever path the
 * model takes, the row_data it persists has to come through here.
 */
const mockPut = jest.fn(async () => ({ data: {} }));
const mockQueryTable = jest.fn();

jest.mock('../../services/zerodbService', () => ({
  projectId: 'proj_test',
  initialize: jest.fn(async () => undefined),
  useLocalFallback: false,
  client: { put: (...args) => mockPut(...args) },
  _withRetry: (fn) => fn(),
  queryTable: (...args) => mockQueryTable(...args),
  updateRows: jest.fn(async () => ({ data: [] })),
}));

const VestingSchedule = require('../../models/VestingSchedule');
const vestingCalculatorService = require('../../services/vestingCalculatorService');

/** The row_data of the most recent persisted write. */
const persistedRowData = () => {
  const call = mockPut.mock.calls.at(-1);
  return call?.[1]?.row_data;
};

/** The ZeroDB string shapes #1220 measured on live rows. */
const asStoredStrings = (vested, total) => ({
  scheduleId: 'VS-1',
  vestedShares: String(vested),
  totalShares: String(total),
});

describe('#2054 isFullyVested must not compare share counts as strings', () => {
  describe('ANTI-VACUITY: the premise', () => {
    it('lexicographic `>=` really does invert this comparison', () => {
      // If this stops being true the bug is gone and the assertions below
      // would pass for the wrong reason.
      expect('250000' >= '1000000').toBe(true);
      expect(250000 >= 1000000).toBe(false);
    });

    it('the bias is systematic, not a one-off coincidence', () => {
      // Worth pinning: a shorter string with a higher leading digit always
      // wins, so this is not a corner case that happened to be picked.
      expect('9' >= '10').toBe(true);
      expect('20' >= '100').toBe(true);
      expect('3' >= '2000000').toBe(true);
    });

    it('the string "0" is TRUTHY, which is what defeats `|| 0`', () => {
      // The premise for the processVestingEvent half, below.
      expect(Boolean('0')).toBe(true);
      expect('0' || 0).toBe('0');
      expect('0' === 0).toBe(false);
    });
  });

  describe('REPRODUCTION', () => {
    it('a quarter-vested schedule is NOT fully vested', () => {
      // Before the fix: true, because '250000' >= '1000000'.
      expect(VestingSchedule.isFullyVested(asStoredStrings(250000, 1000000))).toBe(false);
    });

    it('a genuinely fully-vested schedule still reports true', () => {
      // The fix narrows the answer; it must not disable the check.
      expect(VestingSchedule.isFullyVested(asStoredStrings(1000000, 1000000))).toBe(true);
    });

    it('an over-vested schedule still reports true', () => {
      expect(VestingSchedule.isFullyVested(asStoredStrings(1200000, 1000000))).toBe(true);
    });

    it('numeric inputs are unaffected', () => {
      expect(VestingSchedule.isFullyVested({ vestedShares: 500, totalShares: 1000 })).toBe(false);
      expect(VestingSchedule.isFullyVested({ vestedShares: 1000, totalShares: 1000 })).toBe(true);
    });
  });

  describe('THE COERCE-ONLY FIX WOULD HAVE BEEN WORSE: both flip cases', () => {
    // These two are the entire reason the fix is not a one-liner. On each,
    // `(Number(v) || 0) >= (Number(t) || 0)` answers TRUE — releasing shares
    // on a schedule whose total nobody can read.
    const naive = (s) => (Number(s.vestedShares) || 0) >= (Number(s.totalShares) || 0);

    it('an all-unreadable schedule is not fully vested', () => {
      const schedule = { vestedShares: undefined, totalShares: undefined };
      expect(naive(schedule)).toBe(true); // the trap, demonstrated
      expect(VestingSchedule.isFullyVested(schedule)).toBe(false);
    });

    it('a readable vested count against a corrupt total is not fully vested', () => {
      const schedule = { vestedShares: 250000, totalShares: 'garbage' };
      expect(naive(schedule)).toBe(true); // the trap, demonstrated
      expect(VestingSchedule.isFullyVested(schedule)).toBe(false);
    });

    it('an empty-string total is not fully vested', () => {
      expect(VestingSchedule.isFullyVested({ vestedShares: '', totalShares: '' })).toBe(false);
    });

    it('a zero total is not fully vested', () => {
      // `0 >= 0` is true, so the ORIGINAL said fully-vested for a schedule of
      // no shares. A zero-share schedule has nothing to vest, so "complete"
      // is a claim about shares that do not exist — and on the release side,
      // false is the answer that cannot hand anything over.
      expect(VestingSchedule.isFullyVested({ vestedShares: 0, totalShares: 0 })).toBe(false);
    });

    it('a corrupt vested count against a readable total is not fully vested', () => {
      expect(VestingSchedule.isFullyVested(asStoredStrings('garbage', 1000000))).toBe(false);
    });

    it('never answers true for any unreadable input', () => {
      // The invariant, swept rather than enumerated: no combination involving
      // an unreadable field may report fully-vested.
      const bad = [undefined, null, '', ' ', 'garbage', [], {}, NaN];
      for (const v of bad) {
        for (const t of bad) {
          expect(VestingSchedule.isFullyVested({ vestedShares: v, totalShares: t })).toBe(false);
        }
        expect(VestingSchedule.isFullyVested({ vestedShares: 250000, totalShares: v })).toBe(false);
      }
    });
  });

  describe('getVestingPercentage is deliberately NOT changed', () => {
    it('division already coerces, so it was never wrong', () => {
      // Recorded so a future sweep does not "fix" a working method: `/`
      // coerces both operands, unlike `+` and `>=`.
      expect(VestingSchedule.getVestingPercentage(asStoredStrings(250000, 1000000))).toBe(25);
      expect(VestingSchedule.getVestingPercentage({ vestedShares: 250, totalShares: 1000 })).toBe(25);
    });
  });
});

describe('#2054 addVestingEvent must not concatenate share counts', () => {
  const STORED = {
    scheduleId: 'VS-1',
    row_id: 'zrow_vs_1',
    vestedShares: '250000',
    totalShares: '1000000',
    vestingHistory: [],
  };

  let findSpy;

  beforeEach(() => {
    mockPut.mockClear();
    findSpy = jest.spyOn(VestingSchedule, 'findByScheduleId').mockResolvedValue({ ...STORED });
    // The base `updateOne` re-reads the row itself before writing, so the
    // store has to answer that read too — otherwise it finds nothing and
    // returns modifiedCount 0 without ever reaching the PUT.
    mockQueryTable.mockImplementation(async () => ({
      data: [{ row_id: STORED.row_id, row_data: { ...STORED } }],
    }));
  });

  afterEach(() => {
    findSpy.mockRestore();
  });

  describe('ANTI-VACUITY', () => {
    it('`+` on these exact stored strings concatenates', () => {
      expect('250000' + '50000').toBe('25000050000');
      // And the `-` on the next line then coerced that monster:
      expect('1000000' - '25000050000').toBe(-24999050000);
    });
  });

  describe('REPRODUCTION', () => {
    it('writes 300000 vested, not the string "25000050000"', async () => {
      await VestingSchedule.addVestingEvent('VS-1', {
        eventType: 'periodic',
        sharesVested: '50000',
      });

      const written = persistedRowData();
      expect(written.vestedShares).toBe(300000);
      expect(typeof written.vestedShares).toBe('number');
    });

    it('writes 700000 unvested, not -24999050000', async () => {
      await VestingSchedule.addVestingEvent('VS-1', {
        eventType: 'periodic',
        sharesVested: '50000',
      });

      const written = persistedRowData();
      expect(written.unvestedShares).toBe(700000);
      expect(written.unvestedShares).toBeGreaterThan(0);
    });

    it('records the event in history as a NUMBER', async () => {
      // The audit trail used to preserve the same raw string.
      await VestingSchedule.addVestingEvent('VS-1', {
        eventType: 'periodic',
        sharesVested: '50000',
      });
      const entry = persistedRowData().vestingHistory.at(-1);
      expect(entry.sharesVested).toBe(50000);
      expect(typeof entry.sharesVested).toBe('number');
    });

    it('defaults cumulativeVested to the POST-event total', async () => {
      // It used to default to `schedule.vestedShares`, the PRE-event figure —
      // off by exactly the event being recorded. And `|| schedule.vestedShares`
      // meant a legitimate `cumulativeVested: 0` fell through to that stale
      // value, the truthiness-vs-presence distinction #1565 records elsewhere.
      await VestingSchedule.addVestingEvent('VS-1', {
        eventType: 'periodic',
        sharesVested: '50000',
      });
      expect(persistedRowData().vestingHistory.at(-1).cumulativeVested).toBe(300000);
    });

    it('honours a caller-supplied cumulativeVested of 0', async () => {
      await VestingSchedule.addVestingEvent('VS-1', {
        eventType: 'periodic',
        sharesVested: '50000',
        cumulativeVested: 0,
      });
      expect(persistedRowData().vestingHistory.at(-1).cumulativeVested).toBe(0);
    });
  });

  describe('WRITE SIDE REFUSES rather than coercing to zero', () => {
    it('throws rather than writing a zeroed ledger for a corrupt stored count', async () => {
      // A `Number(x) || 0` fix here would have persisted "vested nothing" and
      // recomputed unvestedShares to match — arithmetically self-consistent
      // and wrong, which is harder to detect than a concatenation.
      findSpy.mockResolvedValue({ ...STORED, vestedShares: 'garbage' });
      await expect(
        VestingSchedule.addVestingEvent('VS-1', { eventType: 'periodic', sharesVested: 50000 })
      ).rejects.toThrow(/non-numeric share counts/);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('throws on a non-numeric event sharesVested', async () => {
      await expect(
        VestingSchedule.addVestingEvent('VS-1', { eventType: 'periodic', sharesVested: 'lots' })
      ).rejects.toThrow(/non-numeric share counts/);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('throws on a corrupt totalShares', async () => {
      findSpy.mockResolvedValue({ ...STORED, totalShares: undefined });
      await expect(
        VestingSchedule.addVestingEvent('VS-1', { eventType: 'periodic', sharesVested: 50000 })
      ).rejects.toThrow(/non-numeric share counts/);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('names the offending values, so the failure is diagnosable', async () => {
      findSpy.mockResolvedValue({ ...STORED, vestedShares: 'garbage' });
      await expect(
        VestingSchedule.addVestingEvent('VS-1', { eventType: 'periodic', sharesVested: 50000 })
      ).rejects.toThrow(/garbage/);
    });

    it('still accepts a legitimate zero event', async () => {
      // Over-denial control: 0 is a valid sharesVested, and a refusal keyed on
      // truthiness rather than readability would have rejected it.
      await VestingSchedule.addVestingEvent('VS-1', { eventType: 'periodic', sharesVested: 0 });
      expect(persistedRowData().vestedShares).toBe(250000);
    });

    it('still throws "Schedule not found" for an absent schedule', async () => {
      findSpy.mockResolvedValue(null);
      await expect(
        VestingSchedule.addVestingEvent('VS-404', { sharesVested: 1 })
      ).rejects.toThrow('Schedule not found');
    });
  });
});

describe('#2054 processVestingEvent: `|| 0` cannot retype a stored "0"', () => {
  /**
   * The field names `calculateVestedShares` actually destructures —
   * `vestingStartDate` and `cliffPeriodMonths`, NOT `startDate`/`cliffDate`.
   * This suite's first revision used the latter, so `new Date(undefined)` made
   * every calculation return `cliffReached: false` and every event came back
   * as `eventType: 'none'`. The assertions then failed for a fixture reason
   * with nothing to do with the fix — the same class of self-inflicted false
   * negative as the spy note above, and the reason the premise is asserted
   * separately below rather than assumed from a green run.
   */
  const baseSchedule = {
    scheduleId: 'VS-2',
    totalShares: '1000000',
    vestingStartDate: '2024-01-01T00:00:00.000Z',
    cliffPeriodMonths: 12,
    vestingPeriodMonths: 48,
    vestingFrequency: 'monthly',
    grantType: 'ISO',
  };

  it('ANTI-VACUITY: the fixture actually reaches its cliff', () => {
    // Without this, every assertion below could pass or fail for a date
    // reason rather than a coercion one.
    const result = vestingCalculatorService.calculateVestedShares(
      { ...baseSchedule, vestedShares: 0 },
      new Date('2025-02-01T00:00:00.000Z')
    );
    expect(result.cliffReached).toBe(true);
    expect(result.vestedShares).toBeGreaterThan(0);
  });

  it('classifies the first vesting as a CLIFF when the stored count is "0"', () => {
    // Before the fix: `'0' || 0` is `'0'`, and `'0' === 0` is false, so the
    // single most significant event in a vesting schedule was relabelled
    // `periodic`.
    const result = vestingCalculatorService.processVestingEvent(
      { ...baseSchedule, vestedShares: '0' },
      new Date('2025-02-01T00:00:00.000Z')
    );
    expect(result.previousVestedShares).toBe(0);
    expect(typeof result.previousVestedShares).toBe('number');
    expect(result.eventType).toBe('cliff');
  });

  it('agrees with the numeric-0 case, which always worked', () => {
    // The control: numeric 0 took the cliff branch before the fix too, so the
    // assertion above is about the STRING specifically.
    const result = vestingCalculatorService.processVestingEvent(
      { ...baseSchedule, vestedShares: 0 },
      new Date('2025-02-01T00:00:00.000Z')
    );
    expect(result.eventType).toBe('cliff');
  });

  it('does not report isComplete for a quarter-vested stored-string schedule', () => {
    const result = vestingCalculatorService.processVestingEvent(
      { ...baseSchedule, vestedShares: '250000' },
      new Date('2025-02-01T00:00:00.000Z')
    );
    expect(result.isComplete).toBe(false);
  });

  it("isComplete here was NOT lexicographically broken — the honest finding", () => {
    // Recorded as a correction to the tempting claim, because I checked it and
    // it is false. The lexicographic hazard needs BOTH operands to be strings;
    // `>=` with one numeric operand coerces the other numerically. And
    // `newVestedShares` always comes from `calculateVestedShares` as a
    // computed NUMBER. So `newVestedShares >= schedule.totalShares` evaluated
    // numerically all along, even with a stored-string total.
    //
    // Unlike the model's `isFullyVested`, where both sides come straight off
    // the row and the comparison genuinely inverted. Asserting the mechanism
    // so a future reader does not "re-fix" a site that was sound, and so this
    // suite does not claim credit for a bug that never existed.
    expect(270833 >= '1000000').toBe(false);
    expect('250000' >= '1000000').toBe(true);
  });

  it('does not report isComplete when totalShares is unreadable', () => {
    // THIS one is a real guard, and it exists because of the COERCION rather
    // than in spite of it — the #1973 shape in miniature. Originally
    // `NaN >= 'garbage'` was false, so a corrupt schedule read as incomplete.
    // Once `totalShares` is coerced with `|| 0`, a bare `>=` would become
    // `anything >= 0` and report every corrupt schedule as fully vested. The
    // `totalShares > 0` term is what stops tidying the type from introducing
    // a fail-open that the tidy-up would otherwise create.
    const result = vestingCalculatorService.processVestingEvent(
      { ...baseSchedule, totalShares: 'garbage', vestedShares: '250000' },
      new Date('2025-02-01T00:00:00.000Z')
    );
    expect(result.isComplete).toBe(false);
  });

  it.each([
    ['an empty-string total', ''],
    ['a zero total', 0],
    ['a stored-string zero total', '0'],
  ])('does not report isComplete for %s', (_label, totalShares) => {
    // THE CASE THAT MAKES THE GUARD REACHABLE, and the reason the first
    // revision of this suite could not kill the guard mutant. With an
    // UNREADABLE total (`'garbage'`, `undefined`) `calculateVestedShares`
    // returns NaN, and `NaN >= 0` is false — so dropping the guard changes
    // nothing there and the mutant survived.
    //
    // A ZERO-ish total is different: vested comes back as 0, so unguarded
    // `0 >= 0` is TRUE and a schedule of no shares reports itself fully
    // vested. Measured across both spellings plus the ZeroDB string form,
    // since `Number('') || 0` and `Number('0') || 0` are both 0 and all three
    // reach the same branch.
    const result = vestingCalculatorService.processVestingEvent(
      { ...baseSchedule, totalShares, vestedShares: '250000' },
      new Date('2025-02-01T00:00:00.000Z')
    );
    expect(result.isComplete).toBe(false);
  });

  it('still reports isComplete for a genuinely finished schedule', () => {
    // Over-denial control: the projection is narrowed, not disabled.
    const result = vestingCalculatorService.processVestingEvent(
      { ...baseSchedule, vestedShares: '1000000' },
      new Date('2030-01-01T00:00:00.000Z')
    );
    expect(result.isComplete).toBe(true);
  });

  it('computes unvestedShares as a number from a stored-string total', () => {
    const result = vestingCalculatorService.processVestingEvent(
      { ...baseSchedule, vestedShares: '250000' },
      new Date('2025-02-01T00:00:00.000Z')
    );
    expect(typeof result.unvestedShares).toBe('number');
    expect(Number.isFinite(result.unvestedShares)).toBe(true);
  });

  it('DEGRADES rather than throwing — it is a projection, not a ledger write', () => {
    // The deliberate asymmetry with addVestingEvent, pinned so the two are not
    // "made consistent" by a later sweep without reading why they differ.
    expect(() =>
      vestingCalculatorService.processVestingEvent(
        { ...baseSchedule, vestedShares: 'garbage', totalShares: 'garbage' },
        new Date('2025-02-01T00:00:00.000Z')
      )
    ).not.toThrow();
  });
});
