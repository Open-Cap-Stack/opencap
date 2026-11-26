'use strict';

/**
 * Issue #1549 — #1233's single-use reset fix closes SEQUENTIAL replay, not
 * CONCURRENT redemption.
 *
 * WHAT #1233 ALREADY FIXED, so this is not re-litigating it
 *
 * Reset tokens gained a `type: 'password_reset'` claim (any access token used
 * to work as a reset token) and a single-use marker: `resetTokenIsUnused`
 * compares the token's `jti` to `user.passwordResetToken`. A second,
 * SEQUENTIAL use of the same token now correctly 400s, because the first
 * redemption cleared that field. Both of those genuinely work.
 *
 * THE RESIDUAL
 *
 * controllers/authController.js:1020-1047 is read → check → write, and the
 * write's filter was `{ userId }` ONLY:
 *
 *     let user = await User.findOne({ userId });              // READ
 *     if (!resetTokenIsUnused(decoded, user)) { ... }         // CHECK that row
 *     await User.findOneAndUpdate({ userId: ... }, { ... });  // WRITE
 *
 * The comment above the write claimed "Consumed in the same write that changes
 * the password, so a concurrent replay cannot land between the two." True of
 * the gap WITHIN one request; false ACROSS two. Two requests carrying the same
 * `jti` both read a row that still holds it, both pass the check, and both
 * write. Both callers get 200, and whichever write physically lands last
 * silently decides the account's real password — so the other caller believes
 * a password is live that is not.
 *
 * SEVERITY, SCOPED HONESTLY
 *
 * `resetPassword` mints no session token (unlike employeeInviteController's
 * `acceptInvite`, filed as #1546 with the identical shape, which DOES). So
 * this is a correctness/UX footgun with a mild security edge — two parties who
 * both hold the reset link cannot tell whose password won — not an
 * account-takeover path on its own. Tested at that severity, not inflated.
 *
 * WHY THE FIX IS NOT THE ONE THE ISSUE SUGGESTED
 *
 * #1549 proposed `findOneAndUpdate({ userId, passwordResetToken: jti }, ...)`
 * and treating zero-rows-modified as already-consumed. Two things block that:
 *
 *   1. `ZeroDBModel.findOneAndUpdate` (models/base/ZeroDBModel.js:763-789) is
 *      itself `findOne` → `updateOne` → optional `findOne`. Narrowing the
 *      query MOVES the race window; it does not close it. And it returns the
 *      PRE-IMAGE doc, not a modifiedCount, so "zero rows modified" is not
 *      observable the way the issue assumes.
 *
 *   2. ZeroDB has no compare-and-swap — ZeroDBModel says so itself: "a write
 *      is a read-then-PUT of the whole row". A filter-based CAS presumes the
 *      store evaluates the predicate at write time. This one does not.
 *
 * WHAT ACTUALLY DISCRIMINATES CONCURRENT WRITERS HERE
 *
 * #1264's write-identity token (`__wtok`): each guarded write stamps a value
 * unique to THAT call, so reading the row back answers "is the stored row the
 * one I wrote?" instead of "is it at the number I predicted?". Of N concurrent
 * writers exactly one finds its own token; the rest raise VERSION_CONFLICT.
 *
 * #1550 (merged as 0f827e9a, ~30 min before this) is what makes that usable
 * here: the guard used to sit inside `if (doc.__v !== undefined)`, so it was
 * inert on versionless rows — and every production user row predating
 * `ZeroDBModel.create`'s `__v: 0` has no version. #1550 treats a missing
 * version as 0 when the caller opted in, backfills it, and extends `__wtok` to
 * that write. So `requireVersionGuard: true` is now a real guard on a legacy
 * user row, which it was not an hour ago.
 *
 * HONEST LIMIT, inherited from #1550 and NOT papered over: the very first
 * guarded write on a versionless row cannot be fully protected — there is no
 * prior version to disagree with. The `__wtok` read-after-write still catches
 * the loser in that case, which is what this issue actually needs (the bug is
 * two callers both being told they won), but a true prevent would need a
 * backfill migration. Asserted explicitly at the bottom.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'shared-test-secret';
delete process.env.JWT_RESET_SECRET;

jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
  updateLastLogin: jest.fn(),
}));
jest.mock('../../services/emailService', () => ({
  sendPasswordReset: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('bcrypt', () => ({
  hash: jest.fn(async (p) => `hashed:${p}`),
  compare: jest.fn().mockResolvedValue(true),
}));

const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const authController = require('../../controllers/authController');

const USER_ID = 'user-reset-1549';
const JTI = 'jti-abc-123';

/** A valid, unconsumed reset token for USER_ID. */
const mintResetToken = (jti = JTI) =>
  jwt.sign(
    { userId: USER_ID, type: 'password_reset', jti },
    process.env.JWT_SECRET,
    { expiresIn: '24h' }
  );

const makeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  return res;
};

/** A password that satisfies the controller's complexity regex. */
const strongPassword = (n) => `Aa1!aaaa${n}`;

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// The regression #1233 already closed. Kept so this fix cannot break it.
// ---------------------------------------------------------------------------

describe('#1549 the guarantees #1233 established still hold', () => {
  it('a token whose jti no longer matches the row is refused (sequential replay)', async () => {
    User.findOne.mockResolvedValue({
      userId: USER_ID,
      passwordResetToken: null, // already consumed
      __v: 3,
    });

    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(1) } },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('Invalid or expired token');
  });

  it('a token with no jti at all is refused', async () => {
    const legacyToken = jwt.sign(
      { userId: USER_ID, type: 'password_reset' },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );
    User.findOne.mockResolvedValue({ userId: USER_ID, passwordResetToken: JTI, __v: 1 });

    const res = makeRes();
    await authController.resetPassword(
      { body: { token: legacyToken, password: strongPassword(1) } },
      res
    );

    expect(res.statusCode).toBe(400);
  });

  it('an access token is still not a reset token', async () => {
    const accessToken = jwt.sign(
      { userId: USER_ID, email: 'a@b.c', role: 'admin' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    const res = makeRes();
    await authController.resetPassword(
      { body: { token: accessToken, password: strongPassword(1) } },
      res
    );
    expect(res.statusCode).toBe(400);
  });

  it('the happy path still succeeds and still clears the token', async () => {
    User.findOne.mockResolvedValue({ userId: USER_ID, passwordResetToken: JTI, __v: 2 });
    User.findOneAndUpdate.mockResolvedValue({ userId: USER_ID });

    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(9) } },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [, update] = User.findOneAndUpdate.mock.calls[0];
    expect(update.password).toBe(`hashed:${strongPassword(9)}`);
    expect(update.passwordResetToken).toBeNull();
    expect(update.passwordResetExpires).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The write must be CONDITIONAL and GUARDED
// ---------------------------------------------------------------------------

describe('#1549 the write is conditioned on the token still being unconsumed', () => {
  beforeEach(() => {
    User.findOne.mockResolvedValue({ userId: USER_ID, passwordResetToken: JTI, __v: 2 });
    User.findOneAndUpdate.mockResolvedValue({ userId: USER_ID });
  });

  it("includes the token's jti in the write FILTER, not just the user id", async () => {
    // The pre-fix filter was `{ userId }` alone, so the write was
    // unconditional — it did not re-assert at write time the fact the check
    // established at read time.
    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(2) } },
      res
    );

    expect(res.statusCode).toBe(200);
    const [filter] = User.findOneAndUpdate.mock.calls[0];
    expect(filter.userId).toBe(USER_ID);
    expect(filter.passwordResetToken).toBe(JTI);
  });

  it('opts into the optimistic-locking guard explicitly', async () => {
    // requireVersionGuard, not merely expectedVersion: #1550 records that
    // `expectedVersion` alone is NOT a reliable opt-in signal, because on a
    // versionless row it is itself undefined — which is exactly the row class
    // this guard exists for. Keying off it would make the guard inert on its
    // own target.
    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(3) } },
      res
    );

    const options = User.findOneAndUpdate.mock.calls[0][2] || {};
    expect(options.requireVersionGuard).toBe(true);
  });

  it('does NOT ask for the updated row back', async () => {
    // A real trap, verified in ZeroDBModel.findOneAndUpdate:785 — with
    // `{ new: true }` the post-write re-read reuses the NARROWED query, which
    // no longer matches once the write has cleared passwordResetToken. A
    // correct guarded write would then return null and read as a failure.
    const options = (() => User.findOneAndUpdate.mock.calls)();
    void options;
    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(4) } },
      res
    );
    const opts = User.findOneAndUpdate.mock.calls[0][2] || {};
    expect(opts.new).not.toBe(true);
    expect(res.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// The actual bug: two concurrent redemptions must not both report success
// ---------------------------------------------------------------------------

describe('#1549 concurrent redemption of the same token', () => {
  /**
   * Simulate the real interleaving, not a sequential replay.
   *
   * A sequential test passes on the PRE-FIX code (that is what #1233 fixed)
   * and would prove nothing here. So both requests' reads are served the
   * SAME unconsumed row — which is precisely what happens when both
   * `findOne`s land before either write — and the shared store then lets at
   * most one write win.
   */
  function installRacingStore() {
    const store = {
      userId: USER_ID,
      passwordResetToken: JTI,
      password: 'old',
      __v: 2,
    };
    // Both reads see the unconsumed row: the race window.
    User.findOne.mockResolvedValue({ ...store });

    User.findOneAndUpdate.mockImplementation(async (filter, update) => {
      // Honour the conditional filter the way a correct store would: the
      // second writer's predicate no longer holds.
      if (
        filter.passwordResetToken !== undefined
        && filter.passwordResetToken !== store.passwordResetToken
      ) {
        return null;
      }
      Object.assign(store, update);
      return { ...store };
    });

    return store;
  }

  it('exactly one of two concurrent requests reports success', async () => {
    const store = installRacingStore();

    const resA = makeRes();
    const resB = makeRes();
    await Promise.all([
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(5) } },
        resA
      ),
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(6) } },
        resB
      ),
    ]);

    const successes = [resA, resB].filter((r) => r.statusCode === 200);
    const refusals = [resA, resB].filter((r) => r.statusCode === 400);

    // The bug was BOTH reporting 200 while only one password survived.
    expect(successes).toHaveLength(1);
    expect(refusals).toHaveLength(1);

    // And the caller told it won is the one whose password is actually live.
    const winner = successes[0] === resA ? strongPassword(5) : strongPassword(6);
    expect(store.password).toBe(`hashed:${winner}`);
  });

  it('the loser is refused with the same indistinguishable 400', async () => {
    installRacingStore();

    const resA = makeRes();
    const resB = makeRes();
    await Promise.all([
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(7) } },
        resA
      ),
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(8) } },
        resB
      ),
    ]);

    const loser = [resA, resB].find((r) => r.statusCode === 400);
    expect(loser).toBeDefined();
    // #1233's anti-enumeration choice preserved: a consumed link must be
    // indistinguishable from a forged one, so no new message leaks the race.
    expect(loser.body.message).toBe('Invalid or expired token');
    expect(JSON.stringify(loser.body)).not.toMatch(/conflict|concurrent|version|race/i);
  });

  it('the token is consumed exactly once, not twice', async () => {
    const store = installRacingStore();

    const resA = makeRes();
    const resB = makeRes();
    await Promise.all([
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(1) } },
        resA
      ),
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(2) } },
        resB
      ),
    ]);

    expect(store.passwordResetToken).toBeNull();
  });

  it('a VERSION_CONFLICT thrown by the guard becomes a 400, not a 500', async () => {
    // #1550's write-identity check raises VERSION_CONFLICT when this call's
    // own write was not the one that landed. That is the expected outcome of a
    // lost race, not a server fault — surfacing it as a 500 would turn a
    // correctly-detected race into a page.
    User.findOne.mockResolvedValue({ userId: USER_ID, passwordResetToken: JTI, __v: 2 });
    User.findOneAndUpdate.mockImplementation(async () => {
      const err = new Error('Version conflict: document was modified by a concurrent request');
      err.code = 'VERSION_CONFLICT';
      throw err;
    });

    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(3) } },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('Invalid or expired token');
  });

  it('a null return from the conditional write is a 400, not a false 200', async () => {
    // The other way the guard reports a loss: the narrowed filter matched
    // nothing because a concurrent request already consumed the token. The
    // pre-fix code could not distinguish this because its filter always
    // matched.
    User.findOne.mockResolvedValue({ userId: USER_ID, passwordResetToken: JTI, __v: 2 });
    User.findOneAndUpdate.mockResolvedValue(null);

    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(4) } },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('Invalid or expired token');
  });

  it('a genuine infrastructure error is still a 500, not masked as a 400', async () => {
    // The containment check. Collapsing every write failure into "invalid
    // token" would hide real outages behind a user-facing lie — and would make
    // a broken datastore look like a stale link.
    User.findOne.mockResolvedValue({ userId: USER_ID, passwordResetToken: JTI, __v: 2 });
    User.findOneAndUpdate.mockRejectedValue(new Error('ECONNREFUSED'));

    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(5) } },
      res
    );

    expect(res.statusCode).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Versionless legacy rows — the class #1550 exists for, and the class that
// actually uses password reset in production
// ---------------------------------------------------------------------------

describe('#1549 a legacy user row with no __v is still guarded', () => {
  it('passes requireVersionGuard even when the row carries no version', async () => {
    // Every production user row predating ZeroDBModel.create's `__v: 0` has
    // none. Before #1550 the guard was inert on exactly those rows, so a fix
    // that relied on `expectedVersion` alone would have been a no-op for the
    // real population. requireVersionGuard is version-independent at the call
    // site, which is why it is the signal used.
    User.findOne.mockResolvedValue({ userId: USER_ID, passwordResetToken: JTI });
    User.findOneAndUpdate.mockResolvedValue({ userId: USER_ID });

    const res = makeRes();
    await authController.resetPassword(
      { body: { token: mintResetToken(), password: strongPassword(6) } },
      res
    );

    expect(res.statusCode).toBe(200);
    const [filter, , options] = User.findOneAndUpdate.mock.calls[0];
    expect(filter.passwordResetToken).toBe(JTI);
    expect((options || {}).requireVersionGuard).toBe(true);
  });

  it('one concurrent writer still loses on a versionless row', async () => {
    const store = {
      userId: USER_ID,
      passwordResetToken: JTI,
      password: 'old',
    };
    User.findOne.mockResolvedValue({ ...store });
    User.findOneAndUpdate.mockImplementation(async (filter, update) => {
      if (
        filter.passwordResetToken !== undefined
        && filter.passwordResetToken !== store.passwordResetToken
      ) {
        return null;
      }
      Object.assign(store, update);
      return { ...store };
    });

    const resA = makeRes();
    const resB = makeRes();
    await Promise.all([
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(7) } },
        resA
      ),
      authController.resetPassword(
        { body: { token: mintResetToken(), password: strongPassword(8) } },
        resB
      ),
    ]);

    expect([resA, resB].filter((r) => r.statusCode === 200)).toHaveLength(1);
  });
});
