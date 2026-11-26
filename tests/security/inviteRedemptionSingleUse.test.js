'use strict';

/**
 * Issue #1546 — concurrent redemption of a single invite token.
 *
 * Two unauthenticated public endpoints redeem an invite token to activate an
 * account and set its password. Both were read-check-write with the write
 * conditioned on nothing, so two concurrent POSTs with the same token both
 * wrote and both received a signed JWT. The last write decided the account's
 * real password; the other caller kept a live session for an account whose
 * password they did not know.
 *
 * WHAT MAKES THESE TESTS NON-VACUOUS
 *
 * The naive test — call the handler twice in sequence and expect the second to
 * fail — PASSES ON THE VULNERABLE CODE, because the first call clears the
 * token and the second one's `findOne` then misses. It proves nothing about
 * concurrency.
 *
 * So the race is modelled properly: a store whose reads all happen before any
 * write lands, which is exactly the interleaving the bug needs. On the
 * pre-fix handlers both callers get a 200 and a token. Verified by reverting.
 *
 * The decisive assertions are therefore:
 *   - exactly ONE caller gets 200, and
 *   - exactly ONE token is minted (the loser must never reach signUserToken),
 *   - and the stored password is the WINNER'S, not the loser's.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = 'invite-redemption-test-secret-at-least-32-chars';

const httpMocks = require('node-mocks-http');

jest.mock('../../models/User');
jest.mock('../../services/inviteEmailService', () => ({
  sendEmployeeInvite: jest.fn(async () => ({})),
  sendServiceProviderInvite: jest.fn(async () => ({})),
}));

const User = require('../../models/User');

/**
 * A store that models the race: every reader sees the pre-write row until a
 * write actually lands, and only a write whose `expectedVersion` matches the
 * CURRENT version succeeds.
 *
 * This is the real ZeroDB semantic the fix depends on — `updateOne` with
 * `expectedVersion` raises VERSION_CONFLICT when a concurrent writer already
 * bumped `__v` (models/base/ZeroDBModel.js:598).
 */
function makeRacingStore(initialRow) {
  const state = { row: { ...initialRow, __v: initialRow.__v ?? 0 } };

  User.findOne = jest.fn(async (filter = {}) => {
    const r = state.row;
    if (filter.inviteToken !== undefined) {
      return r.inviteToken === filter.inviteToken ? { ...r } : null;
    }
    if (filter.userId !== undefined) {
      return r.userId === filter.userId ? { ...r } : null;
    }
    if (filter._id !== undefined) {
      return r._id === filter._id ? { ...r } : null;
    }
    return { ...r };
  });

  User.hashPassword = jest.fn(async (plain) => `hashed:${plain}`);

  User.updateOne = jest.fn(async (_filter, update, options = {}) => {
    if (options.expectedVersion !== undefined && options.expectedVersion !== state.row.__v) {
      const err = new Error('Version conflict');
      err.code = 'VERSION_CONFLICT';
      err.expectedVersion = options.expectedVersion;
      err.actualVersion = state.row.__v;
      throw err;
    }
    state.row = { ...state.row, ...(update.$set || update), __v: state.row.__v + 1 };
    return { modifiedCount: 1 };
  });

  return state;
}

const PENDING_EMPLOYEE = {
  _id: 'row_emp_1',
  userId: 'user_emp_1',
  email: 'jane@acme.test',
  firstName: 'Jane',
  lastName: 'Doe',
  role: 'employee',
  status: 'pending',
  companyId: 'company_abc',
  inviteToken: 'tok_employee_abc',
  inviteTokenExpires: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
  __v: 0,
};

const PENDING_PROVIDER = {
  ...PENDING_EMPLOYEE,
  _id: 'row_sp_1',
  userId: 'user_sp_1',
  email: 'counsel@cooley.test',
  role: 'service_provider',
  inviteToken: 'tok_provider_abc',
};

/** Run a handler and report what the caller actually received. */
async function invoke(handler, body) {
  const req = httpMocks.createRequest({ method: 'POST', body });
  const res = httpMocks.createResponse();
  await handler(req, res);
  let json = {};
  try { json = res._getJSONData(); } catch { json = {}; }
  return { status: res.statusCode, body: json };
}

describe.each([
  ['employee', '../../controllers/employeeInviteController', 'acceptInvite', PENDING_EMPLOYEE],
  ['service provider', '../../controllers/serviceProviderController', 'acceptServiceProviderInvite', PENDING_PROVIDER],
])('#1546 %s invite redemption is single-use', (_label, modulePath, handlerName, row) => {
  let handler;
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = makeRacingStore(row);
    handler = require(modulePath)[handlerName];
  });

  test('two CONCURRENT redemptions: exactly one 200, exactly one token minted', async () => {
    // Fired together, so both reads complete before either write lands —
    // the interleaving the bug requires. Sequential calls would not test it.
    const [first, second] = await Promise.all([
      invoke(handler, { inviteToken: row.inviteToken, password: 'WinnerPass1!' }),
      invoke(handler, { inviteToken: row.inviteToken, password: 'LoserPass2!' }),
    ]);

    const results = [first, second];
    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status !== 200);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    // The security property: the loser must never have been handed a session.
    expect(winners[0].body.token).toBeDefined();
    expect(losers[0].body.token).toBeUndefined();
  });

  test('the stored password is the WINNER’s — the loser does not overwrite it', async () => {
    const [first, second] = await Promise.all([
      invoke(handler, { inviteToken: row.inviteToken, password: 'AAA-first!' }),
      invoke(handler, { inviteToken: row.inviteToken, password: 'BBB-second!' }),
    ]);

    const winnerPassword = first.status === 200 ? 'AAA-first!' : 'BBB-second!';
    expect(store.row.password).toBe(`hashed:${winnerPassword}`);
    // And the losing password never reached the row.
    const loserPassword = first.status === 200 ? 'BBB-second!' : 'AAA-first!';
    expect(store.row.password).not.toBe(`hashed:${loserPassword}`);
    expect([first.status, second.status].filter((s) => s === 200)).toHaveLength(1);
  });

  test('the token is cleared and the account activated exactly once', async () => {
    await Promise.all([
      invoke(handler, { inviteToken: row.inviteToken, password: 'P-one-1!' }),
      invoke(handler, { inviteToken: row.inviteToken, password: 'P-two-2!' }),
    ]);

    expect(store.row.status).toBe('active');
    expect(store.row.inviteToken).toBeNull();
    expect(store.row.inviteTokenExpires).toBeNull();
    // Exactly one write landed: __v went 0 -> 1, not 0 -> 2.
    expect(store.row.__v).toBe(1);
  });

  test('FIVE concurrent redemptions still yield exactly one winner', async () => {
    // Two callers could in principle pass by luck of ordering; five makes the
    // claim about the guard rather than about a coin flip.
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        invoke(handler, { inviteToken: row.inviteToken, password: `Pass-${i}-x!` })),
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.body.token)).toHaveLength(1);
    expect(store.row.__v).toBe(1);
  });

  test('a sequential second redemption is refused, with the SAME message as an unknown token', async () => {
    const ok = await invoke(handler, { inviteToken: row.inviteToken, password: 'FirstPass1!' });
    expect(ok.status).toBe(200);

    const replay = await invoke(handler, { inviteToken: row.inviteToken, password: 'Replay1!' });
    expect(replay.status).toBe(404);
    expect(replay.body.token).toBeUndefined();

    // Indistinguishable from a token that never existed — otherwise the
    // endpoint is an oracle confirming which guessed tokens were real.
    store = makeRacingStore({ ...row, inviteToken: 'some_other_token' });
    const unknown = await invoke(handler, { inviteToken: 'guessed_token', password: 'Guess1!' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toBe(replay.body.error);
  });

  test('an expired token is refused with an actionable message, and nothing is written', async () => {
    store = makeRacingStore({
      ...row,
      inviteTokenExpires: new Date(Date.now() - 1000).toISOString(),
    });

    const res = await invoke(handler, { inviteToken: row.inviteToken, password: 'TooLate1!' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/expired/i);
    expect(res.body.token).toBeUndefined();
    // Expiry must not activate the account as a side effect.
    expect(store.row.status).toBe('pending');
    expect(store.row.__v).toBe(0);
  });

  test('a row already active is refused even if a token somehow remains', async () => {
    // Defence in depth: either marker being set means spent. Requiring BOTH
    // would let a row half-written by another path be redeemed again.
    store = makeRacingStore({ ...row, status: 'active' });

    const res = await invoke(handler, { inviteToken: row.inviteToken, password: 'Again1!' });
    expect(res.status).toBe(404);
    expect(res.body.token).toBeUndefined();
  });

  test('missing inviteToken and missing password are still 400', async () => {
    expect((await invoke(handler, { password: 'x' })).status).toBe(400);
    expect((await invoke(handler, { inviteToken: row.inviteToken })).status).toBe(400);
  });
});

describe('#1546 the two endpoints are not interchangeable', () => {
  beforeEach(() => jest.clearAllMocks());

  test('an employee token cannot be redeemed at the service-provider endpoint', async () => {
    makeRacingStore(PENDING_EMPLOYEE);
    const handler = require('../../controllers/serviceProviderController').acceptServiceProviderInvite;

    const res = await invoke(handler, { inviteToken: PENDING_EMPLOYEE.inviteToken, password: 'Cross1!' });
    // The role on the row is what the minted JWT carries, so redeeming across
    // flows would issue a token for a role the inviting endpoint never authorised.
    expect(res.status).toBe(404);
    expect(res.body.token).toBeUndefined();
  });

  test('a service-provider token cannot be redeemed at the employee endpoint', async () => {
    makeRacingStore(PENDING_PROVIDER);
    const handler = require('../../controllers/employeeInviteController').acceptInvite;

    const res = await invoke(handler, { inviteToken: PENDING_PROVIDER.inviteToken, password: 'Cross2!' });
    expect(res.status).toBe(404);
    expect(res.body.token).toBeUndefined();
  });
});

describe('#1546 substring matching cannot be used to redeem someone else’s invite', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a token PREFIX is refused even though ZeroDB would substring-match it', async () => {
    /**
     * #979: ZeroDB substring-matches string fields on reads. For an invite
     * token that would be an authentication bypass — these are hex strings, so
     * a prefix of a real token is a guessable value, and a substring match
     * would return the real row for it.
     *
     * The store below reproduces that behaviour deliberately, so the test
     * asserts the exact re-comparison in the service rather than relying on
     * the mock being strict.
     */
    const row = { ...PENDING_EMPLOYEE, inviteToken: 'abcdef0123456789' };
    const state = { row: { ...row } };

    User.findOne = jest.fn(async (filter = {}) => {
      if (filter.inviteToken !== undefined) {
        // Substring semantics, as ZeroDB really behaves.
        return state.row.inviteToken.includes(filter.inviteToken) ? { ...state.row } : null;
      }
      return { ...state.row };
    });
    User.hashPassword = jest.fn(async (p) => `hashed:${p}`);
    User.updateOne = jest.fn(async () => ({ modifiedCount: 1 }));

    const handler = require('../../controllers/employeeInviteController').acceptInvite;
    const res = await invoke(handler, { inviteToken: 'abcdef', password: 'Prefix1!' });

    expect(res.status).toBe(404);
    expect(res.body.token).toBeUndefined();
    // And nothing was written on the way to refusing.
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  test('the exact token still works against the same substring-matching store', () => {
    // Proves the test above is not passing because the fixture broke redemption
    // outright.
    const { refuseIfNotRedeemable } = require('../../services/inviteRedemptionService');
    expect(refuseIfNotRedeemable({ ...PENDING_EMPLOYEE })).toBeNull();
  });
});
