'use strict';

/**
 * Issue #1139 — serviceProviderController's three by-ID handlers had no company
 * check of any kind.
 *
 *     const provider = await User.findOne({ userId });   // no companyId, anywhere
 *
 * The route gate is `MANAGE_ROLES = ['super_admin','admin','founder']`, which
 * carries no company dimension either, and `admin`/`founder` are PER-COMPANY
 * roles (#1007/#1008). So any founder at Company A could enumerate another
 * company's service-provider userIds and:
 *
 *   - read that provider's profile                      (getServiceProvider)
 *   - overwrite their `accessScopes`                     (updateServiceProviderScopes)
 *   - set their status to 'inactive'                     (revokeServiceProvider)
 *
 * The middle one is the worst and is easy to under-rate. A service provider is
 * a third-party legal / accounting / compliance / tax firm with an ACTIVE
 * engagement at the victim company, and `accessScopes` is what decides which of
 * the victim's documents and data that firm can reach. So the write is not
 * "edit a row in someone else's tenant" — it is *granting or withdrawing a real
 * outside party's access to another company's confidential records*, from an
 * account with no relationship to either.
 *
 * WHY THESE TESTS ASSERT ON THE WRITE, NOT JUST THE STATUS CODE
 *
 * #1202 is the cautionary case in this repo: a handler can resolve the wrong
 * row, pass an ownership check against THAT row, and write to it — the read and
 * the write agree perfectly, on the wrong record, so the 403 never fires and a
 * status-code-only test passes against vulnerable code. Every test here
 * therefore asserts that `User.findOneAndUpdate` was not called at all, and the
 * write-side tests additionally assert the company is present in the write
 * FILTER, not merely in the pre-fetch.
 *
 * The mock reproduces ZeroDB's real SUBSTRING matching (#979) rather than exact
 * match. An exact-match mock would make the prefix test below pass even without
 * the id assertion in `findOwnServiceProvider`, which is precisely how a suite
 * ends up green against a live bug.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/User', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  toJSON: undefined,
}));

jest.mock('../../services/inviteEmailService', () => ({
  sendServiceProviderInvite: jest.fn(),
}));

const User = require('../../models/User');
const controller = require('../../controllers/serviceProviderController');

const MY_CO = 'COMP-1139';
const VICTIM_CO = 'COMP-VICTIM';

const FOUNDER = { userId: 'u-founder', role: 'founder', companyId: MY_CO };
const ADMIN = { userId: 'u-admin', role: 'admin', companyId: MY_CO };
const SUPER = { userId: 'u-super', role: 'super_admin', companyId: null };
const NO_SCOPE = { userId: 'u-none', role: 'admin', companyId: null };

const MINE = {
  userId: 'sp-1', role: 'service_provider', companyId: MY_CO,
  email: 'mine@firm.test', status: 'active',
  profile: { engagementType: 'legal', accessScopes: ['documents:read'] },
};
const THEIRS = {
  userId: 'sp-99', role: 'service_provider', companyId: VICTIM_CO,
  email: 'theirs@firm.test', status: 'active',
  profile: { engagementType: 'accounting', accessScopes: ['documents:read'] },
};
// The #979 collision: 'sp-1' is a substring of 'sp-12'.
const THEIRS_PREFIX = {
  userId: 'sp-12', role: 'service_provider', companyId: VICTIM_CO,
  email: 'prefix@firm.test', status: 'active', profile: {},
};

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

/** ZeroDB's real substring semantics, not exact match. */
const zeroDbFindOne = (rows) => async (filter = {}) =>
  rows.find((row) => Object.entries(filter).every(([k, v]) => {
    if (v === undefined || v === null) return true;
    return row[k] !== undefined && String(row[k]).includes(String(v));
  })) || null;

const call = (handler, user, { userId, body = {} } = {}) => {
  const res = mkRes();
  return handler({ params: { userId }, body, query: {}, user }, res).then(() => res);
};

beforeEach(() => {
  jest.resetAllMocks();
  User.findOneAndUpdate.mockImplementation(async (_f, _u) => ({ ...MINE }));
});

// ---------------------------------------------------------------------------
// getServiceProvider
// ---------------------------------------------------------------------------

describe('#1139 getServiceProvider is confined to the caller\'s company', () => {
  test('a founder cannot read another company\'s service provider', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.getServiceProvider, FOUNDER, { userId: 'sp-99' });

    // 404 not 403: a 403 would confirm the guessed userId is real, which is the
    // enumeration oracle the whole attack depends on.
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toHaveProperty('email', THEIRS.email);
  });

  test('an admin cannot either — admin is per-company (#1007)', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.getServiceProvider, ADMIN, { userId: 'sp-99' });
    expect(res.statusCode).toBe(404);
  });

  test('a founder CAN still read their own company\'s provider', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.getServiceProvider, FOUNDER, { userId: 'sp-1' });

    expect(res.statusCode).toBe(200);
    expect(res.body.userId).toBe('sp-1');
  });

  test('super_admin retains cross-company access', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.getServiceProvider, SUPER, { userId: 'sp-99' });
    expect(res.statusCode).toBe(200);
  });

  test('a prefix userId does not resolve another company\'s provider (#979)', async () => {
    // Substring matching means findOne({userId:'sp-1'}) can return 'sp-12'.
    // Order the rows so the victim's comes first, which is what a naive
    // implementation would hand back.
    User.findOne.mockImplementation(zeroDbFindOne([THEIRS_PREFIX, MINE]));

    const res = await call(controller.getServiceProvider, FOUNDER, { userId: 'sp-1' });

    expect(res.statusCode).toBe(404);
    expect(res.body).not.toHaveProperty('userId', 'sp-12');
  });

  test('a caller with no company scope reads nothing', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.getServiceProvider, NO_SCOPE, { userId: 'sp-1' });
    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// updateServiceProviderScopes — the worst of the three
// ---------------------------------------------------------------------------

describe('#1139 updateServiceProviderScopes cannot re-scope another tenant\'s provider', () => {
  const ESCALATE = { accessScopes: ['documents:read', 'documents:write', 'captable:read'] };

  test('a founder cannot widen another company\'s provider access', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.updateServiceProviderScopes, FOUNDER,
      { userId: 'sp-99', body: ESCALATE });

    expect(res.statusCode).toBe(404);
    // The assertion that actually matters: no write happened at all.
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a founder cannot strip another company\'s provider access', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.updateServiceProviderScopes, FOUNDER,
      { userId: 'sp-99', body: { accessScopes: [] } });

    expect(res.statusCode).toBe(404);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a legitimate owner can still update, and the write is company-filtered', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.updateServiceProviderScopes, FOUNDER,
      { userId: 'sp-1', body: ESCALATE });

    expect(res.statusCode).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalled();

    // #1202: the company must be in the write FILTER, not only the pre-fetch.
    const [filter, update] = User.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ userId: 'sp-1', companyId: MY_CO });
    expect(update.$set.profile.accessScopes).toEqual(ESCALATE.accessScopes);
  });

  test('the prefix collision cannot be used to re-scope a victim\'s provider', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([THEIRS_PREFIX, MINE]));

    const res = await call(controller.updateServiceProviderScopes, FOUNDER,
      { userId: 'sp-1', body: ESCALATE });

    expect(res.statusCode).toBe(404);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('input validation still runs before the lookup', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE]));

    const missing = await call(controller.updateServiceProviderScopes, FOUNDER,
      { userId: 'sp-1', body: {} });
    expect(missing.statusCode).toBe(400);

    const notArray = await call(controller.updateServiceProviderScopes, FOUNDER,
      { userId: 'sp-1', body: { accessScopes: 'documents:read' } });
    expect(notArray.statusCode).toBe(400);

    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// revokeServiceProvider
// ---------------------------------------------------------------------------

describe('#1139 revokeServiceProvider cannot disable another tenant\'s engagement', () => {
  test('a founder cannot revoke another company\'s provider', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.revokeServiceProvider, FOUNDER, { userId: 'sp-99' });

    expect(res.statusCode).toBe(404);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a legitimate owner can still revoke, and the write is company-filtered', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([MINE, THEIRS]));

    const res = await call(controller.revokeServiceProvider, FOUNDER, { userId: 'sp-1' });

    expect(res.statusCode).toBe(200);
    const [filter, update] = User.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ userId: 'sp-1', companyId: MY_CO });
    expect(update.$set.status).toBe('inactive');
  });

  test('the prefix collision cannot be used to revoke a victim\'s provider', async () => {
    User.findOne.mockImplementation(zeroDbFindOne([THEIRS_PREFIX, MINE]));

    const res = await call(controller.revokeServiceProvider, FOUNDER, { userId: 'sp-1' });

    expect(res.statusCode).toBe(404);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// listServiceProviders — part 2 of the issue, the fail-open
// ---------------------------------------------------------------------------

describe('#1139 listServiceProviders refuses rather than querying unscoped', () => {
  test('a caller with no company scope is refused, not given every tenant', async () => {
    User.find.mockResolvedValue([MINE, THEIRS]);

    const res = await call(controller.listServiceProviders, NO_SCOPE, {});

    // The old `if (companyId) query.companyId = companyId` left the filter at
    // `{ role: 'service_provider' }` — every company's providers.
    expect(res.statusCode).toBe(403);
    expect(User.find).not.toHaveBeenCalled();
  });

  test('a scoped caller gets a company-filtered query', async () => {
    User.find.mockResolvedValue([MINE]);

    const res = await call(controller.listServiceProviders, FOUNDER, {});

    expect(res.statusCode).toBe(200);
    expect(User.find).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'service_provider', companyId: MY_CO })
    );
  });

  test('super_admin may still list platform-wide', async () => {
    User.find.mockResolvedValue([MINE, THEIRS]);

    const res = await call(controller.listServiceProviders, SUPER, {});

    expect(res.statusCode).toBe(200);
    expect(User.find).toHaveBeenCalled();
  });
});
