'use strict';

/**
 * Issues #922 / #937 / #923 — invite tokens are account-takeover credentials,
 * and none of the three user sanitisers stripped them.
 *
 * WHY A LEAKED INVITE TOKEN IS NOT AN ORDINARY DATA LEAK
 *
 * `POST /api/v1/employees/accept-invite` is UNAUTHENTICATED and its whole input
 * is `{ inviteToken, password }`. It then sets the password, activates the
 * account and issues a JWT. So reading a pending employee's token IS owning
 * that account — in whatever company it belongs to. No second factor, no
 * knowing the email, no login.
 *
 * #922/#937 — TWO DEFECTS THAT COMPOUND INTO CROSS-TENANT TAKEOVER
 *
 *   1. `getEmployee`'s privileged branch had no company term:
 *
 *        const PRIVILEGED_ROLES = ['super_admin','admin','founder','manager'];
 *        if (!PRIVILEGED_ROLES.includes(requestingUser.role) &&
 *            employee.userId !== requestingUser.userId) { 403 }
 *        // nothing compares employee.companyId to requestingUser.companyId
 *
 *      `founder`, `admin` and `manager` are ordinary per-company roles
 *      (#1007/#1008), so "can view any" meant any COMPANY's.
 *
 *   2. The response sanitisation deleted `password`, `passwordResetToken` and
 *      `passwordResetExpires` — and not `inviteToken`.
 *
 * Either alone is a bug; together they are a working cross-tenant account
 * takeover. #928 fixed `listEmployees` and never touched this handler, which is
 * what #937 caught by reading the file rather than trusting the closing comment.
 *
 * THE ROOT CAUSE WAS THE SHARED LIST, NOT THE HANDLER
 *
 * Three sanitisers existed and NONE stripped `inviteToken`:
 * `utils/sanitizeUser.js`'s SENSITIVE_FIELDS, `models/User.js`'s `toJSON`, and
 * `getEmployee`'s inline deletes. Meanwhile two other places DID know to strip
 * it, each with its own local code (`SPVInvestor.js`'s `stripInviteToken`,
 * `employeeSelfServiceController.getMyProfile`'s inline delete). So the rule was
 * understood twice and written down nowhere shared — the #984 shape, which is
 * why the central list never acquired it and every other consumer leaked.
 *
 * `listEmployees` is the proof this was wider than the filed handler: it was
 * correctly company-scoped by #928 and still returned every pending
 * colleague's live token, via `User.toJSON`. Scoping a leak to one tenant is
 * not the same as not leaking.
 *
 * #923 — THE SAME FAMILY, ON THE INVITE RECORDS THEMSELVES
 *
 * `inviteManagementController`'s getInviteById/updateInvite/deleteInvite had no
 * tenancy check at all. An invite is an account-creation primitive, so the write
 * side is worse than the read: rewriting another company's pending invite
 * redirects who gets an account there, and deleting one revokes a stranger's
 * onboarding.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
  // toJSON is deliberately the REAL implementation — it is under test.
  toJSON: jest.requireActual('../../models/User').toJSON,
}));
jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../../services/inviteEmailService', () => ({ sendEmployeeInvite: jest.fn() }));

const User = require('../../models/User');
const databaseAdapter = require('../../services/databaseAdapter');
const { sanitizeUser, SENSITIVE_FIELDS } = require('../../utils/sanitizeUser');

const employeeInviteController = require('../../controllers/employeeInviteController');
const inviteManagementController = require('../../controllers/inviteManagementController');

const MY_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const MANAGER = { userId: 'mgr-1', role: 'manager', companyId: MY_CO };
const FOUNDER = { userId: 'fnd-1', role: 'founder', companyId: MY_CO };
const PLATFORM = { userId: 'sa-1', role: 'super_admin', companyId: MY_CO };
const PLAIN_EMPLOYEE = { userId: 'emp-1', role: 'employee', companyId: MY_CO };

// A pending invite at ANOTHER company: the takeover target.
const VICTIM_PENDING = {
  userId: 'victim-emp',
  companyId: VICTIM_CO,
  email: 'newhire@victim.example',
  role: 'employee',
  status: 'pending',
  inviteToken: 'LIVE-TOKEN-THAT-GRANTS-AN-ACCOUNT',
  inviteTokenExpires: '2099-01-01T00:00:00.000Z',
  password: '$2b$10$hash',
};
const MY_PENDING = {
  ...VICTIM_PENDING, userId: 'my-emp', companyId: MY_CO, email: 'newhire@mine.example',
};

const mkRes = () => {
  const res = { statusCode: 200, body: null, sent: false };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn(() => { res.sent = true; return res; });
  return res;
};

const call = async (handler, user, { id, userId, body = {}, query = {} } = {}) => {
  const res = mkRes();
  const params = {};
  if (id !== undefined) params.id = id;
  if (userId !== undefined) params.userId = userId;
  await handler({ params, body, query, user }, res);
  return res;
};

beforeEach(() => { jest.resetAllMocks(); });

// ──────────────── The sanitiser: the actual root cause ───────────────────────

describe('#922 the shared sanitiser must treat invite tokens as credentials', () => {
  test('SENSITIVE_FIELDS lists both invite fields, and both spellings', () => {
    // Asserted on the list itself, not only on one caller's output: this list
    // is the single definition three sanitisers now share, and its omission is
    // what made the leak reachable from several unrelated handlers.
    expect(SENSITIVE_FIELDS).toContain('inviteToken');
    expect(SENSITIVE_FIELDS).toContain('inviteTokenExpires');
    // SPVInvestor spells the expiry differently; a sanitiser that misses a
    // field over a spelling difference is how this class of bug recurs.
    expect(SENSITIVE_FIELDS).toContain('inviteTokenExpiry');
  });

  test('sanitizeUser strips the token alongside the password', () => {
    const out = sanitizeUser(VICTIM_PENDING);

    expect(out.inviteToken).toBeUndefined();
    expect(out.inviteTokenExpires).toBeUndefined();
    expect(out.password).toBeUndefined();
    // Non-sensitive fields survive — this is a strip, not a whitelist.
    expect(out.email).toBe('newhire@victim.example');
  });

  test('User.toJSON strips it too, so listEmployees stops leaking colleagues\' tokens', () => {
    // listEmployees was correctly company-scoped by #928 and STILL returned
    // every pending colleague's live token through this function.
    const out = User.toJSON(VICTIM_PENDING);

    expect(out.inviteToken).toBeUndefined();
    expect(out.password).toBeUndefined();
    expect(out.email).toBe('newhire@victim.example');
  });
});

// ─────────────────────── #922/#937 getEmployee ───────────────────────────────

describe('#922/#937 getEmployee must not hand another company\'s invite token over', () => {
  test('a manager cannot read another company\'s employee record at all', async () => {
    User.findOne.mockResolvedValue(VICTIM_PENDING);

    const res = await call(employeeInviteController.getEmployee, MANAGER, {
      userId: 'victim-emp',
    });

    expect(res.statusCode).toBe(403);
  });

  test('a founder cannot either — these are per-company roles, not platform ones', async () => {
    User.findOne.mockResolvedValue(VICTIM_PENDING);

    const res = await call(employeeInviteController.getEmployee, FOUNDER, {
      userId: 'victim-emp',
    });

    expect(res.statusCode).toBe(403);
  });

  test('even a SAME-company read does not include the invite token', async () => {
    // The half #922 asked for independently of the ownership check. A manager
    // legitimately reading their own company's pending hire still must not
    // receive a credential that would let them claim that account.
    User.findOne.mockResolvedValue(MY_PENDING);

    const res = await call(employeeInviteController.getEmployee, MANAGER, {
      userId: 'my-emp',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.inviteToken).toBeUndefined();
    expect(res.body.inviteTokenExpires).toBeUndefined();
    expect(res.body.password).toBeUndefined();
    // The record itself is still returned — the fix is not a blanket refusal.
    expect(res.body.email).toBe('newhire@mine.example');
  });

  test('a platform role may still read across companies, without the token', async () => {
    User.findOne.mockResolvedValue(VICTIM_PENDING);

    const res = await call(employeeInviteController.getEmployee, PLATFORM, {
      userId: 'victim-emp',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.inviteToken).toBeUndefined();
  });

  test('a plain employee may still read their OWN record', async () => {
    // The self-service path the fix must not break. It cannot cross a tenant
    // boundary, because it compares userId to the caller's own.
    User.findOne.mockResolvedValue({ ...MY_PENDING, userId: 'emp-1' });

    const res = await call(employeeInviteController.getEmployee, PLAIN_EMPLOYEE, {
      userId: 'emp-1',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.inviteToken).toBeUndefined();
  });

  test('a plain employee still cannot read a same-company colleague\'s record', async () => {
    // The original role rule, preserved inside the tenant rather than replaced.
    User.findOne.mockResolvedValue(MY_PENDING);

    const res = await call(employeeInviteController.getEmployee, PLAIN_EMPLOYEE, {
      userId: 'my-emp',
    });

    expect(res.statusCode).toBe(403);
  });

  test('an untenanted employee record is denied rather than treated as ownerless', async () => {
    // #970: tenancy that cannot be established is denied, not assumed.
    const { companyId, ...noCompany } = VICTIM_PENDING;
    User.findOne.mockResolvedValue(noCompany);

    const res = await call(employeeInviteController.getEmployee, MANAGER, {
      userId: 'victim-emp',
    });

    expect(res.statusCode).toBe(403);
  });
});

// ───────────────────── #923 invite management by-ID ──────────────────────────

describe('#923 invite records must be company-scoped on read, write and delete', () => {
  const VICTIM_INVITE = {
    _id: 'inv-theirs', companyId: VICTIM_CO, email: 'target@victim.example', status: 'pending',
  };
  const MY_INVITE = {
    _id: 'inv-mine', companyId: MY_CO, email: 'target@mine.example', status: 'pending',
  };

  test('getInviteById refuses a cross-company read', async () => {
    databaseAdapter.findById.mockResolvedValue(VICTIM_INVITE);

    const res = await call(inviteManagementController.getInviteById, MANAGER, { id: 'inv-theirs' });

    expect(res.statusCode).toBe(403);
  });

  test('updateInvite refuses before writing — this redirects who gets an account', async () => {
    databaseAdapter.findById.mockResolvedValue(VICTIM_INVITE);

    const res = await call(inviteManagementController.updateInvite, MANAGER, {
      id: 'inv-theirs', body: { email: 'attacker@evil.example' },
    });

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('deleteInvite refuses before revoking a stranger\'s onboarding', async () => {
    databaseAdapter.findById.mockResolvedValue(VICTIM_INVITE);

    const res = await call(inviteManagementController.deleteInvite, MANAGER, { id: 'inv-theirs' });

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  test('updateInvite strips tenancy so an invite cannot be reassigned into the caller\'s company', async () => {
    // #1170's shape: without the strip, a caller could move a victim's pending
    // invite into their own company and then legitimately administer it.
    databaseAdapter.findById.mockResolvedValue(MY_INVITE);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(MY_INVITE);

    const res = await call(inviteManagementController.updateInvite, MANAGER, {
      id: 'inv-mine', body: { status: 'accepted', companyId: VICTIM_CO },
    });

    expect(res.statusCode).toBe(200);
    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload.companyId).toBeUndefined();
    expect(payload.status).toBe('accepted');
  });

  test('getAllInvites returns nothing to a scopeless caller, not every company\'s', async () => {
    // #1033: `if (companyId) query.companyId` skipped itself. Invite rows carry
    // the invitee's email address.
    databaseAdapter.find.mockResolvedValue([VICTIM_INVITE, MY_INVITE]);

    const res = await call(inviteManagementController.getAllInvites,
      { userId: 'x', role: 'manager', companyId: undefined }, { query: {} });

    expect(res.body).toEqual([]);
    // The refusal must precede the query — an unfiltered find() that is then
    // discarded still pulls every tenant's rows into the process.
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  test('createInvite cannot plant an invite in a company the caller names', async () => {
    // #1203's worst case: an invite is an account-creation primitive, so this
    // both plants a foothold in the named company and charges the seat against
    // that company's plan, since the limit check uses whichever companyId won.
    const res = await call(inviteManagementController.createInvite,
      { userId: 'x', role: 'manager', companyId: undefined },
      { body: { email: 'attacker@evil.example', companyId: VICTIM_CO } });

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  test('the caller\'s own invites still read, update and delete normally', async () => {
    databaseAdapter.findById.mockResolvedValue(MY_INVITE);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(MY_INVITE);
    databaseAdapter.findByIdAndDelete.mockResolvedValue(MY_INVITE);

    const get = await call(inviteManagementController.getInviteById, MANAGER, { id: 'inv-mine' });
    const upd = await call(inviteManagementController.updateInvite, MANAGER, {
      id: 'inv-mine', body: { status: 'accepted' },
    });
    const del = await call(inviteManagementController.deleteInvite, MANAGER, { id: 'inv-mine' });

    expect(get.statusCode).toBe(200);
    expect(upd.statusCode).toBe(200);
    expect(del.statusCode).toBe(204);
  });
});
