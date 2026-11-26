'use strict';

/**
 * Issue #1441 — `accountantController.listAccountants` had two distinct defects.
 *
 *     exports.listAccountants = async (req, res) => {
 *       if (req.user.role !== 'admin') { ... 403 ... }
 *       const accountants = await User.find({ role: 'accountant' });
 *       res.json({ success: true, data: accountants });
 *     };
 *
 * 1. SANITISATION. The raw `User` rows went straight to the client.
 *    `models/User.js` declares `password` (a bcrypt hash), `passwordResetToken`
 *    and `passwordResetExpires` as plain fields on the same row — and
 *    `inviteToken`, an UNAUTHENTICATED account-takeover credential, lives there
 *    too. `User.toJSON` exists precisely to be the one place this is stripped
 *    (its own doc comment cites #922/#937 and the three-sanitiser drift it
 *    resolved), and this handler never called it.
 *
 *    The bcrypt hash is the headline, but `inviteToken` is arguably worse: a
 *    hash needs cracking, whereas a live invite token is a credential you can
 *    use as-is. So the tests below assert on the whole sanitised shape rather
 *    than on `password` alone.
 *
 * 2. ROLE CHECK, INVERTED. `req.user.role !== 'admin'` admits exactly one
 *    literal — so a genuine `super_admin` was REFUSED, while a company-scoped
 *    `admin` (#1007/#1008) was admitted to a list spanning EVERY tenant's
 *    accountants. The same shape fixed tonight in #1118/#1181/#1191, which is
 *    why every denial test here is paired with an allow test for the platform
 *    role: a suite asserting only "admin is denied" would pass against a
 *    handler that denies everyone.
 *
 * WHAT THE FILE SWEEP FOUND BEYOND THE FILED HANDLER
 *
 * #1441 names one handler. Sweeping the file for both defects turned up three
 * more `req.user.role !== 'admin'` gates, of which two mattered:
 *
 *   - `adminAssignQueueItem` — same inverted gate, AND no ownership check on
 *     the write at all, so any company's admin could reassign another tenant's
 *     409A review queue item, redirecting which accountant sees that company's
 *     valuation. Both fixed here.
 *   - `releaseToCompany` — same inverted gate, but it IS company-bounded by a
 *     following `assertCompanyOwnership`, so plain `admin` was correctly
 *     confined and only the refused-super_admin half was a defect.
 *
 * The five other `User.findOne` calls in the file read individual fields
 * (`stripeConnectAccountId`, `email`) internally and never return the row, so
 * they are not leaks. Checked rather than assumed — this is the file where
 * #988 needed three passes.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/AccountantQueue', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(async () => ({ modifiedCount: 1 })),
}));
jest.mock('../../models/Valuation409A', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn(() => false),
  retrieveCheckoutSession: jest.fn(),
}));

const User = require('../../models/User');
const AccountantQueue = require('../../models/AccountantQueue');
const controller = require('../../controllers/accountantController');

const MINE = 'COMP-MINE';
const VICTIM = 'COMP-VICTIM';

/** A raw User row, exactly as ZeroDB hands it back — secrets included. */
const rawAccountant = (userId, companyId) => ({
  userId,
  row_id: `row-${userId}`,
  companyId,
  email: `${userId}@firm.test`,
  firstName: 'A',
  lastName: 'Ccountant',
  role: 'accountant',
  status: 'active',
  password: '$2b$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH',
  passwordResetToken: 'prt_live_secret_token',
  passwordResetExpires: new Date(Date.now() + 3600e3).toISOString(),
  inviteToken: 'inv_live_takeover_credential',
});

const SECRETS = [
  '$2b$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH',
  'prt_live_secret_token',
  'inv_live_takeover_credential',
];

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const user = (role, companyId = MINE) => ({ userId: `u-${role}`, role, companyId });

const callList = async (u) => {
  const res = mkRes();
  await controller.listAccountants({ user: u, params: {}, query: {}, body: {} }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  User.find = jest.fn(async () => [rawAccountant('acct-1', MINE), rawAccountant('acct-2', VICTIM)]);
});

// ---------------------------------------------------------------------------
// 1. The sanitisation leak
// ---------------------------------------------------------------------------

describe('#1441 listAccountants does not return credentials', () => {
  test('no bcrypt hash, reset token or invite token reaches the client', async () => {
    const res = await callList({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(res.statusCode).toBeNull(); // res.json without an explicit status
    const serialised = JSON.stringify(res.body);

    for (const secret of SECRETS) {
      expect(serialised).not.toContain(secret);
    }
    // Assert on the KEYS too: a future field rename would slip past a
    // value-only check.
    for (const row of res.body.data) {
      expect(row).not.toHaveProperty('password');
      expect(row).not.toHaveProperty('passwordResetToken');
      expect(row).not.toHaveProperty('passwordResetExpires');
      expect(row).not.toHaveProperty('inviteToken');
    }
  });

  test('the useful fields survive — this is sanitisation, not suppression', async () => {
    const res = await callList({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0].userId).toBe('acct-1');
    expect(res.body.data[0].email).toBe('acct-1@firm.test');
    expect(res.body.data[0].role).toBe('accountant');
  });

  test('it routes through User.toJSON rather than a local field list', async () => {
    // #984: three separate sanitisers existed in this codebase and none
    // stripped inviteToken. Delegating means one list to correct, not three to
    // keep in step — so this asserts the shared sanitiser is what ran.
    const spy = jest.spyOn(User, 'toJSON');

    await callList({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  test('a null row from the model does not become a null entry in the response', async () => {
    User.find = jest.fn(async () => [rawAccountant('acct-1', MINE), null]);

    const res = await callList({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].userId).toBe('acct-1');
  });

  test('an empty or absent result is handled', async () => {
    for (const result of [[], null, undefined]) {
      User.find = jest.fn(async () => result);
      const res = await callList({ userId: 'u-s', role: 'super_admin', companyId: null });
      expect(res.body.data).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. The inverted role check — both directions
// ---------------------------------------------------------------------------

describe('#1441 listAccountants is reserved for platform roles', () => {
  test.each([
    ['admin (per-company per #1007)', 'admin'],
    ['founder', 'founder'],
    ['accountant', 'accountant'],
    ['manager', 'manager'],
    ['employee', 'employee'],
    ['investor', 'investor'],
  ])('%s is refused, and no query runs', async (_label, role) => {
    const res = await callList(user(role));

    expect(res.statusCode).toBe(403);
    // The list spans every tenant, so the read must not happen at all.
    expect(User.find).not.toHaveBeenCalled();
  });

  test('super_admin IS admitted — the half the bare `!==` broke', async () => {
    const res = await callList({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(res.statusCode).not.toBe(403);
    expect(User.find).toHaveBeenCalledWith({ role: 'accountant' });
  });

  test('the alternate and mixed-case platform spellings work', async () => {
    for (const role of ['superadmin', 'Super_Admin', 'SUPER_ADMIN']) {
      jest.clearAllMocks();
      User.find = jest.fn(async () => []);
      const res = await callList({ userId: 'u-s', role });
      expect(res.statusCode).not.toBe(403);
    }
  });

  test('an absent req.user is a 403, not a TypeError', async () => {
    const res = mkRes();
    await controller.listAccountants({ params: {}, query: {}, body: {} }, res);

    expect(res.statusCode).toBe(403);
    expect(User.find).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 3. The siblings the sweep found
// ---------------------------------------------------------------------------

describe('#1441 adminAssignQueueItem: inverted gate AND an unguarded write', () => {
  // A sentinel, not `undefined`: a JS default parameter fires on an explicitly
  // passed `undefined` exactly as on an omitted argument, so passing undefined
  // here silently supplied 'acct-9' and never reached the validation branch.
  const OMIT = Symbol('omit');
  const callAssign = async (u, queueId = 'Q-1', accountantUserId = 'acct-9') => {
    const res = mkRes();
    const body = accountantUserId === OMIT ? {} : { accountantUserId };
    await controller.adminAssignQueueItem(
      { user: u, params: { queueId }, body, query: {} }, res);
    return res;
  };

  beforeEach(() => {
    AccountantQueue.findOne = jest.fn(async () => ({
      queueId: 'Q-1', companyId: VICTIM, valuationId: 'V-1', status: 'pending',
    }));
  });

  test('a company admin can no longer reassign any tenant\'s queue item', async () => {
    const res = await callAssign(user('admin'));

    expect(res.statusCode).toBe(403);
    // The write is what matters: reassignment redirects which accountant sees
    // that company's 409A valuation.
    expect(AccountantQueue.updateOne).not.toHaveBeenCalled();
  });

  test('super_admin can still assign', async () => {
    const res = await callAssign({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(res.statusCode).not.toBe(403);
    expect(AccountantQueue.updateOne).toHaveBeenCalled();
  });

  test('the ownership check is present independently of the role gate', async () => {
    // Belt and braces, per #1202: a write whose only protection is a guard
    // somewhere above it is the shape that keeps regressing here. A platform
    // role is exempt from assertCompanyOwnership by design (#1007), so this
    // asserts the call site exists rather than re-testing the helper.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../controllers/accountantController.js'), 'utf8');
    const body = src.slice(src.indexOf('exports.adminAssignQueueItem'));
    const assignBody = body.slice(0, body.indexOf('\n};'));

    expect(assignBody).toMatch(/assertCompanyOwnership/);
    expect(assignBody).toMatch(/isPlatformRole/);
  });

  test('a missing accountantUserId is still a 400', async () => {
    const res = await callAssign({ userId: 'u-s', role: 'super_admin', companyId: null }, 'Q-1', OMIT);

    expect(res.statusCode).toBe(400);
    expect(AccountantQueue.updateOne).not.toHaveBeenCalled();
  });
});

describe('#1441 no bare admin-literal gate survives in this file', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../controllers/accountantController.js'), 'utf8');

  test('no bare admin literal stands alone as a privilege gate', () => {
    // Scoped to a GATE — `if (req.user.role !== 'admin') { ... }` on its own —
    // rather than any occurrence of the literal.
    //
    // One deliberate survivor is NOT a gate: `startReview` reads
    // `if (item.assignedAccountantId !== userId && req.user.role !== 'admin')`,
    // an escape hatch that WIDENS access for an operator on top of an
    // assignment check. Converting it to isPlatformRole would narrow who can
    // unstick a stalled review, which is a product call, not a security fix —
    // reported with this change rather than taken unilaterally.
    const gatePattern = /if\s*\(\s*req\.user\.role\s*!==\s*'admin'\s*\)/g;
    expect(SRC.match(gatePattern)).toBeNull();
  });

  test('the platform checks use the shared predicate', () => {
    expect(SRC).toMatch(/require\(['"]\.\.\/middleware\/companyScope['"]\)/);
    expect((SRC.match(/isPlatformRole/g) || []).length).toBeGreaterThanOrEqual(3);
  });
});
