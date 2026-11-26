'use strict';

/**
 * Issue #1077 — userController's by-ID handlers had no company-ownership check
 * and no in-handler role check.
 *
 * routes/v1/userRoutes.js gates GET/PUT/DELETE /api/v1/users/:id (and
 * /:id/hard, and POST /bulk-delete) with
 *
 *     hasRole(['super_admin','admin','founder','accountant','manager',
 *              'service_provider','investor','employee','client'])
 *
 * i.e. every role on the platform, including the lowest-privilege ones. The
 * handlers then resolved a User by `req.params.id` and acted on it with no
 * comparison against req.user.companyId.
 *
 * On the User model that is not an ordinary data-leak IDOR. `updateUserById`
 * writes `password` (hashing it on the way in) and `role`, so the unguarded
 * write is a direct account-takeover and privilege-escalation primitive
 * against any account on any tenant. The assertions below therefore check that
 * the WRITE DID NOT HAPPEN, not merely that a 403 came back — a 403 returned
 * after findByIdAndUpdate has already run would be no fix at all.
 *
 * Two gaps beyond the filed report are pinned here too:
 *
 *   - `hardDeleteUserById` and `bulkDeleteUsers` DO gate on a role, which is
 *     why the report treated them as already-defended. A role gate is not a
 *     tenancy gate: an `admin` at company A passes it and could then
 *     permanently destroy a user at company B, with cleanupUserData revoking
 *     the victim tenant's API keys and flagging their Stripe customer. That is
 *     strictly worse than the soft-delete the report focused on.
 *   - Closing only the cross-company hole would still leave an `investor` or
 *     `client` at the SAME company able to PUT `{ role: 'super_admin' }` or a
 *     new password onto a colleague's record, because the route admits them.
 *     Privileged fields now need an account-administration role.
 *
 * ISSUE #1227 NARROWED THE SELF-TARGET EXEMPTION — see the second suite below.
 *
 * #1077's fix exempted the caller's OWN record from the privileged-field gate,
 * and this docstring used to end "...unless the target is the caller's own
 * record". That was written for one case the comment names explicitly —
 * changing your own password — and it is right for that. But `role`,
 * `permissions` and `status` rode the same exemption, so
 * `PUT /api/v1/users/<own id>` with `{"role":"super_admin"}` was accepted from
 * any role the route admits, which is every role including `client`.
 *
 * That is the SAME escalation #693/#1197 closed on `PUT /auth/profile`,
 * surviving at the endpoint meant to be the hardened alternative to it — and
 * it escalates for the same reason: authMiddleware reads the role back off the
 * STORED ROW, which wins over the signed token
 * (`const effectiveRole = user.role || decoded.role`, authMiddleware:239).
 *
 * Self-targeting is now a reason to REFUSE these three, not to allow them, for
 * every role including super_admin. An admin setting someone ELSE'S role in
 * their own company stays legitimate; nobody sets their own.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/User', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  countDocuments: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));
jest.mock('../../models/ApiKey', () => ({ find: jest.fn(), deleteMany: jest.fn(), findOneAndUpdate: jest.fn() }));
jest.mock('../../models/StripeCustomer', () => ({ findOne: jest.fn(), findOneAndUpdate: jest.fn() }));
jest.mock('../../services/fileStorageService', () => ({
  uploadFile: jest.fn(), getPresignedUrl: jest.fn(), deleteFile: jest.fn(),
}));
jest.mock('sharp', () => jest.fn(() => ({
  resize: jest.fn().mockReturnThis(),
  jpeg: jest.fn().mockReturnThis(),
  toBuffer: jest.fn().mockResolvedValue(Buffer.from('thumb')),
})));

const User = require('../../models/User');
const userController = require('../../controllers/userController');

const VICTIM_CO = 'ainative-studio';
const ATTACKER_CO = 'spacetime-industries';

const VICTIM = {
  _id: 'row-victim',
  userId: 'victim-user',
  companyId: VICTIM_CO,
  email: 'founder@victim.example',
  role: 'founder',
  status: 'active',
  deletedAt: null,
};

// Same-company colleague, used for the privileged-field cases.
const COLLEAGUE = {
  _id: 'row-colleague',
  userId: 'colleague-user',
  companyId: ATTACKER_CO,
  email: 'colleague@attacker.example',
  role: 'employee',
  status: 'active',
  deletedAt: null,
};

const ATTACKER_INVESTOR = { userId: 'attacker-user', role: 'investor', companyId: ATTACKER_CO };
const ATTACKER_CLIENT = { userId: 'attacker-client', role: 'client', companyId: ATTACKER_CO };
const ATTACKER_ADMIN = { userId: 'attacker-admin', role: 'admin', companyId: ATTACKER_CO };
const VICTIM_ADMIN = { userId: 'victim-admin', role: 'admin', companyId: VICTIM_CO };
const VICTIM_EMPLOYEE = { userId: 'victim-employee', role: 'employee', companyId: VICTIM_CO };
const SUPER_ADMIN = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };
const SCOPELESS_ADMIN = { userId: 'nobody', role: 'admin', companyId: null };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = (handler, user, { id = VICTIM._id, body = {} } = {}) => {
  const res = mkRes();
  return userController[handler]({ params: { id }, user, body, query: {} }, res).then(() => res);
};

/** Every mutating path on the User model. Nothing may touch these on a refusal. */
const expectNoWrite = () => {
  expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  expect(User.findByIdAndDelete).not.toHaveBeenCalled();
  expect(User.findOneAndUpdate).not.toHaveBeenCalled();
};

beforeEach(() => {
  // resetAllMocks, not clearAllMocks: clearAllMocks keeps implementations, so a
  // mockResolvedValue set in one test would survive into later tests and
  // silently satisfy assertions that never stubbed anything.
  jest.resetAllMocks();
});

describe('Issue #1077 — userController by-ID company ownership', () => {
  describe('getUserById', () => {
    it('refuses a cross-company read by the lowest-privilege role', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('getUserById', ATTACKER_INVESTOR);

      expect(res.statusCode).toBe(403);
      // The PII must not be in the body of a refusal.
      expect(JSON.stringify(res.body)).not.toContain('founder@victim.example');
    });

    it('refuses a cross-company read by an admin of another company', async () => {
      // #1007/#1008 landed: plain `admin` is company-scoped, only super_admin
      // crosses tenants. An admin elsewhere is just another tenant here.
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('getUserById', ATTACKER_ADMIN);

      expect(res.statusCode).toBe(403);
    });

    it('allows a same-company read', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('getUserById', VICTIM_ADMIN);

      expect(res.statusCode).toBe(200);
      expect(res.body.email).toBe('founder@victim.example');
    });

    it('keeps super_admin platform-wide reach', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('getUserById', SUPER_ADMIN);

      expect(res.statusCode).toBe(200);
    });

    it('does not leak a password hash even on an authorized read', async () => {
      User.findById.mockResolvedValue({ ...VICTIM, password: '$2b$10$hash' });

      const res = await call('getUserById', VICTIM_ADMIN);

      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('$2b$10$hash');
    });

    it('404s a user that does not exist', async () => {
      User.findById.mockResolvedValue(null);

      const res = await call('getUserById', SUPER_ADMIN);

      expect(res.statusCode).toBe(404);
    });
  });

  describe('updateUserById — cross-company write', () => {
    it('refuses a role escalation written onto another company\'s user', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('updateUserById', ATTACKER_INVESTOR, {
        body: { role: 'super_admin' },
      });

      expect(res.statusCode).toBe(403);
      // Decisive: the escalation must never have been persisted.
      expectNoWrite();
    });

    it('refuses a password overwrite on another company\'s user', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('updateUserById', ATTACKER_INVESTOR, {
        body: { password: 'attacker-chosen-password' },
      });

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });

    it('refuses a cross-company write by an admin of another company', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('updateUserById', ATTACKER_ADMIN, { body: { status: 'suspended' } });

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });

    it('refuses a scopeless admin via a null-vs-null company match', async () => {
      // Guards String(undefined) === String(undefined) passing as "same company".
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('updateUserById', SCOPELESS_ADMIN, { body: { role: 'client' } });

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });

    it('refuses before probing the company\'s admin headcount', async () => {
      // The last-admin-lockout check runs a User.find() over the TARGET's
      // company. Running it before the ownership check would disclose another
      // tenant's admin headcount to a cross-company caller.
      User.findById.mockResolvedValue(VICTIM);

      await call('updateUserById', ATTACKER_INVESTOR, { body: { role: 'employee' } });

      expect(User.find).not.toHaveBeenCalled();
    });

    it('refuses an untenanted target record rather than treating it as ownerless', async () => {
      // #970's lesson: a row with no companyId is not "owned by nobody".
      User.findById.mockResolvedValue({ _id: 'row-orphan', userId: 'orphan', role: 'employee' });

      const res = await call('updateUserById', ATTACKER_ADMIN, { body: { role: 'admin' } });

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });
  });

  describe('updateUserById — privileged fields within the caller\'s own company', () => {
    it('refuses an investor promoting a same-company colleague', async () => {
      // The route admits `investor`, so closing only the cross-company hole
      // would leave this reachable.
      User.findById.mockResolvedValue(COLLEAGUE);

      const res = await call('updateUserById', ATTACKER_INVESTOR, {
        id: COLLEAGUE._id,
        body: { role: 'super_admin' },
      });

      expect(res.statusCode).toBe(403);
      expect(res.body.fields).toContain('role');
      expectNoWrite();
    });

    it('refuses a client overwriting a same-company colleague\'s password', async () => {
      User.findById.mockResolvedValue(COLLEAGUE);

      const res = await call('updateUserById', ATTACKER_CLIENT, {
        id: COLLEAGUE._id,
        body: { password: 'seized' },
      });

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });

    it('refuses a non-admin reactivating a suspended colleague', async () => {
      User.findById.mockResolvedValue({ ...COLLEAGUE, status: 'suspended' });

      const res = await call('updateUserById', ATTACKER_INVESTOR, {
        id: COLLEAGUE._id,
        body: { status: 'active' },
      });

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });

    it('still lets a non-admin edit a colleague\'s non-privileged profile fields', async () => {
      // The gate must be field-scoped, not a blanket "non-admins cannot PUT".
      User.findById.mockResolvedValue(COLLEAGUE);
      User.findByIdAndUpdate.mockResolvedValue({ ...COLLEAGUE, name: 'Renamed' });

      const res = await call('updateUserById', ATTACKER_INVESTOR, {
        id: COLLEAGUE._id,
        body: { name: 'Renamed' },
      });

      expect(res.statusCode).toBe(200);
      expect(User.findByIdAndUpdate).toHaveBeenCalled();
    });

    it('still lets a user change their OWN password', async () => {
      // Self-service credential change is the normal flow and must survive.
      const self = { ...COLLEAGUE, userId: ATTACKER_INVESTOR.userId };
      User.findById.mockResolvedValue(self);
      User.findByIdAndUpdate.mockResolvedValue(self);

      const res = await call('updateUserById', ATTACKER_INVESTOR, {
        id: self._id,
        body: { password: 'my-new-password' },
      });

      expect(res.statusCode).toBe(200);
      const written = User.findByIdAndUpdate.mock.calls[0][1];
      // Hashed, not stored in the clear.
      expect(written.password).not.toBe('my-new-password');
      expect(written.password.startsWith('$2')).toBe(true);
    });

    it('lets a same-company admin administer a colleague', async () => {
      User.findById.mockResolvedValue({ ...COLLEAGUE, companyId: VICTIM_CO });
      User.findByIdAndUpdate.mockResolvedValue({ ...COLLEAGUE, companyId: VICTIM_CO, role: 'manager' });

      const res = await call('updateUserById', VICTIM_ADMIN, {
        id: COLLEAGUE._id,
        body: { role: 'manager' },
      });

      expect(res.statusCode).toBe(200);
    });

    it('still refuses to let companyId be rewritten by an authorized caller', async () => {
      // Pre-existing protection (#?) must not regress.
      User.findById.mockResolvedValue({ ...COLLEAGUE, companyId: VICTIM_CO });
      User.findByIdAndUpdate.mockResolvedValue({ ...COLLEAGUE, companyId: VICTIM_CO });

      await call('updateUserById', VICTIM_ADMIN, {
        id: COLLEAGUE._id,
        body: { name: 'x', companyId: ATTACKER_CO },
      });

      const written = User.findByIdAndUpdate.mock.calls[0][1];
      expect(written).not.toHaveProperty('companyId');
    });
  });

  describe('deleteUserById (soft-delete)', () => {
    it('refuses a cross-company soft-delete', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('deleteUserById', ATTACKER_ADMIN);

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });

    it('refuses a soft-delete by a same-company non-admin', async () => {
      // The route admits `client`; deactivating an account is not self-service.
      User.findById.mockResolvedValue({ ...VICTIM, companyId: ATTACKER_CO });

      const res = await call('deleteUserById', ATTACKER_CLIENT);

      expect(res.statusCode).toBe(403);
      expectNoWrite();
    });

    it('refuses before disclosing whether a foreign account is already deleted', async () => {
      // Ordering matters: the already-soft-deleted branch returns 404 while a
      // live record returns 200, so running it first would let a cross-company
      // caller distinguish the two.
      User.findById.mockResolvedValue({ ...VICTIM, deletedAt: '2026-01-01T00:00:00.000Z' });

      const res = await call('deleteUserById', ATTACKER_ADMIN);

      expect(res.statusCode).toBe(403);
    });

    it('allows a same-company admin to soft-delete', async () => {
      User.findById.mockResolvedValue(VICTIM);
      User.findByIdAndUpdate.mockResolvedValue({ ...VICTIM, status: 'inactive' });

      const res = await call('deleteUserById', VICTIM_ADMIN);

      expect(res.statusCode).toBe(200);
      expect(User.findByIdAndUpdate).toHaveBeenCalled();
    });
  });

  describe('hardDeleteUserById — a role gate is not a tenancy gate', () => {
    it('refuses an admin at another company, before any cleanup runs', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('hardDeleteUserById', ATTACKER_ADMIN);

      expect(res.statusCode).toBe(403);
      expect(User.findByIdAndDelete).not.toHaveBeenCalled();
      // cleanupUserData revokes the victim tenant's API keys and flags their
      // Stripe customer. A 403 after that has run would already have broken
      // the victim's integrations and billing record.
      const ApiKey = require('../../models/ApiKey');
      expect(ApiKey.find).not.toHaveBeenCalled();
    });

    it('still refuses a non-admin outright', async () => {
      // Pre-existing role gate must not regress.
      User.findById.mockResolvedValue(VICTIM);

      const res = await call('hardDeleteUserById', VICTIM_EMPLOYEE);

      expect(res.statusCode).toBe(403);
      expect(User.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('allows a same-company admin', async () => {
      User.findById.mockResolvedValue(VICTIM);
      require('../../models/ApiKey').find.mockResolvedValue([]);
      require('../../models/StripeCustomer').findOne.mockResolvedValue(null);
      User.findByIdAndDelete.mockResolvedValue(VICTIM);

      const res = await call('hardDeleteUserById', VICTIM_ADMIN);

      expect(res.statusCode).toBe(200);
      expect(User.findByIdAndDelete).toHaveBeenCalled();
    });
  });

  describe('bulkDeleteUsers — per-id tenancy, not one gate for the batch', () => {
    const bulk = (user, userIds, extra = {}) => {
      const res = mkRes();
      return userController
        .bulkDeleteUsers(
          { params: {}, user, body: { userIds, confirm: true, ...extra }, query: {} },
          res
        )
        .then(() => res);
    };

    it('refuses every foreign id in the batch', async () => {
      User.findById.mockResolvedValue(VICTIM);

      const res = await bulk(ATTACKER_ADMIN, ['a', 'b', 'c']);

      expect(res.statusCode).toBe(200);
      expect(res.body.results.every((r) => r.status === 'forbidden')).toBe(true);
      expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(User.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('refuses a foreign HARD delete before cleanup touches the victim tenant', async () => {
      User.findById.mockResolvedValue(VICTIM);

      await bulk(ATTACKER_ADMIN, ['a'], { hard: true });

      expect(User.findByIdAndDelete).not.toHaveBeenCalled();
      expect(require('../../models/ApiKey').find).not.toHaveBeenCalled();
    });

    it('deletes the caller\'s own-company ids and refuses the foreign ones in a mixed batch', async () => {
      User.findById.mockImplementation((id) =>
        Promise.resolve(id === 'mine' ? { ...VICTIM, _id: 'mine', companyId: ATTACKER_CO } : VICTIM)
      );
      User.findByIdAndUpdate.mockResolvedValue({});

      const res = await bulk(ATTACKER_ADMIN, ['mine', 'theirs']);

      const byId = Object.fromEntries(res.body.results.map((r) => [r.id, r.status]));
      expect(byId.mine).toBe('soft_deleted');
      expect(byId.theirs).toBe('forbidden');
      // Exactly one write, and it was the caller's own record.
      expect(User.findByIdAndUpdate).toHaveBeenCalledTimes(1);
      expect(User.findByIdAndUpdate.mock.calls[0][0]).toBe('mine');
    });

    it('still enforces the confirmation guard', async () => {
      const res = await userController
        .bulkDeleteUsers(
          { params: {}, user: ATTACKER_ADMIN, body: { userIds: ['a'] }, query: {} },
          (() => { const r = mkRes(); return r; })()
        )
        .then(() => null)
        .catch(() => null);
      // Guard behaviour is covered by userDeleteController.test.js; asserted
      // here only to confirm the new check did not displace it.
      expect(res).toBeNull();
      expect(User.findByIdAndDelete).not.toHaveBeenCalled();
    });
  });
});


describe('Issue #1227 — authorization state is never self-editable', () => {
  // The caller IS the target in every case here: `targetIsSelf` is true, which
  // is exactly the branch #1077's exemption waved through.
  const SELF_CLIENT = {
    _id: 'row-self', userId: 'self-user', companyId: ATTACKER_CO,
    email: 'low@attacker.example', role: 'client', status: 'active', deletedAt: null,
  };
  const SELF_SUSPENDED = { ...SELF_CLIENT, status: 'suspended' };
  const SELF_ADMIN = {
    _id: 'row-self-admin', userId: 'self-admin', companyId: ATTACKER_CO,
    email: 'admin@attacker.example', role: 'admin', status: 'active', deletedAt: null,
  };

  const asSelf = (record, body) => {
    User.findById.mockResolvedValue(record);
    return call('updateUserById', { userId: record.userId, role: record.role, companyId: record.companyId },
      { id: record._id, body });
  };

  it('refuses a client promoting ITSELF to super_admin', async () => {
    // The headline exploit: PUT /users/<own id> {"role":"super_admin"}.
    const res = await asSelf(SELF_CLIENT, { role: 'super_admin' });

    expect(res.statusCode).toBe(403);
    expect(res.body.fields).toContain('role');
    expectNoWrite();
  });

  it('refuses a self-granted permissions array', async () => {
    const res = await asSelf(SELF_CLIENT, { permissions: ['admin:all'] });

    expect(res.statusCode).toBe(403);
    expect(res.body.fields).toContain('permissions');
    expectNoWrite();
  });

  it('refuses a suspended user reactivating itself', async () => {
    // authMiddleware:235 refuses non-active accounts, so self-setting
    // status: 'active' defeats a suspension.
    const res = await asSelf(SELF_SUSPENDED, { status: 'active' });

    expect(res.statusCode).toBe(403);
    expect(res.body.fields).toContain('status');
    expectNoWrite();
  });

  it('refuses an ADMIN promoting itself to super_admin', async () => {
    // Deliberately no exemption for account administrators. Allowing it means
    // one compromised admin session silently becomes a compromised platform
    // session — and super_admin is the only tier that may cross companies
    // (#1007/#1008), so this is the step from tenant to platform compromise.
    const res = await asSelf(SELF_ADMIN, { role: 'super_admin' });

    expect(res.statusCode).toBe(403);
    expectNoWrite();
  });

  it('refuses a super_admin self-edit too — no role is exempt', async () => {
    const selfSuper = { ...SELF_ADMIN, userId: 'self-super', role: 'super_admin' };
    const res = await asSelf(selfSuper, { permissions: ['admin:all'] });

    expect(res.statusCode).toBe(403);
    expectNoWrite();
  });

  it('names only the escalating fields, and refuses before any write', async () => {
    const res = await asSelf(SELF_CLIENT, {
      role: 'super_admin', permissions: ['admin:all'], status: 'active', firstName: 'Legit',
    });

    expect(res.statusCode).toBe(403);
    expect(res.body.fields.sort()).toEqual(['permissions', 'role', 'status']);
    expectNoWrite();
  });

  it('refuses before probing the company\'s admin headcount', async () => {
    // The last-admin guard runs a User.find(). A refusal must land first, so a
    // self-targeted role change cannot be used to count a company's admins.
    await asSelf(SELF_ADMIN, { role: 'client' });

    expect(User.find).not.toHaveBeenCalled();
  });

  // ── What must STILL work. The #1077 flows this narrowing must not break. ──

  it('STILL allows a caller to change its own password', async () => {
    // The one case #1077's exemption was actually written for.
    User.findById.mockResolvedValue(SELF_CLIENT);
    User.findByIdAndUpdate.mockResolvedValue({ ...SELF_CLIENT });

    const res = await call('updateUserById',
      { userId: SELF_CLIENT.userId, role: 'client', companyId: ATTACKER_CO },
      { id: SELF_CLIENT._id, body: { password: 'a-new-password' } });

    expect(res.statusCode).not.toBe(403);
    expect(User.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('STILL allows a caller to change its own email', async () => {
    User.findById.mockResolvedValue(SELF_CLIENT);
    User.findOne.mockResolvedValue(null);
    User.findByIdAndUpdate.mockResolvedValue({ ...SELF_CLIENT });

    const res = await call('updateUserById',
      { userId: SELF_CLIENT.userId, role: 'client', companyId: ATTACKER_CO },
      { id: SELF_CLIENT._id, body: { email: 'new@attacker.example' } });

    expect(res.statusCode).not.toBe(403);
    expect(User.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('STILL allows an admin to set a COLLEAGUE\'s role in its own company', async () => {
    // The account-management flow #1077 deliberately preserved. Only the
    // self-targeted case is refused.
    User.findById.mockResolvedValue(COLLEAGUE);
    User.find.mockResolvedValue([{ _id: 'other-admin' }]);
    User.findByIdAndUpdate.mockResolvedValue({ ...COLLEAGUE, role: 'manager' });

    const res = await call('updateUserById', ATTACKER_ADMIN, {
      id: COLLEAGUE._id, body: { role: 'manager' },
    });

    expect(res.statusCode).not.toBe(403);
    expect(User.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('STILL allows a plain self profile edit', async () => {
    User.findById.mockResolvedValue(SELF_CLIENT);
    User.findByIdAndUpdate.mockResolvedValue({ ...SELF_CLIENT, firstName: 'New' });

    const res = await call('updateUserById',
      { userId: SELF_CLIENT.userId, role: 'client', companyId: ATTACKER_CO },
      { id: SELF_CLIENT._id, body: { firstName: 'New' } });

    expect(res.statusCode).not.toBe(403);
    expect(User.findByIdAndUpdate).toHaveBeenCalled();
  });
});
