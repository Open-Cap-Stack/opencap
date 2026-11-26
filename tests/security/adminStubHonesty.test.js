'use strict';

/**
 * The admin auth stubs must fail honestly (#1319)
 *
 * WHY THIS EXISTS
 *
 * #1319 proposes deleting the admins CRUD, and gates that deletion on a live
 * check of the orphaned singular `admin` table — a check neither the filer nor
 * I can perform (the ZeroDB MCP servers are CONNECTION_CLOSED in both our
 * sessions). The deletion is therefore correctly blocked.
 *
 * But the issue also singles out one item as worth fixing regardless:
 *
 *   "changePassword returns 200 'Password changed' having changed nothing — a
 *    200-OK lie on a security-sensitive endpoint, which is the worst item here
 *    and arguably worth fixing even if the rest stays."
 *
 * That is right, and it does not depend on the live-store question at all, so
 * it is done here and the deletion is left for whoever has ZeroDB access.
 *
 * WHY A 200 HERE IS WORSE THAN A 500
 *
 * `PUT /api/v1/admin/admins/:id/change-password` answered
 * `200 {"message":"Password changed"}` with an empty body — no hashing, no
 * write, no lookup. The caller is told a credential rotation succeeded when
 * nothing happened. Two concrete consequences:
 *
 *   1. A super_admin rotating a suspected-compromised credential believes the
 *      old password is dead. It is not. That is the failure mode where a
 *      silent no-op is actively more dangerous than a loud error.
 *   2. Any automation or runbook built on the response treats 200 as
 *      confirmation, so the gap propagates into operational assumptions.
 *
 * `logoutAdmin` has the same shape (200 "Admin logged out", no session or token
 * invalidation). `loginAdmin` already answers 501 and is therefore honest —
 * asserted below so a later "cleanup" does not turn it into a fake success.
 *
 * WHY 501 AND NOT 404/410
 *
 * 501 Not Implemented states exactly the true condition: the route exists, the
 * caller was authorised to reach it, and the server has no implementation. A
 * 404 would imply the endpoint is gone (it is still mounted and still
 * reachable), and a 410 would imply it once worked — by the evidence in #1319,
 * the admins CRUD has never functioned, so "gone" would be a second untruth.
 * It also matches what loginAdmin in this same file already returns, so the
 * three auth stubs answer consistently.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * Each case asserts the response does NOT claim success, not merely that some
 * status came back: the body must not contain a success-sounding message, and
 * the status must not be 2xx. A handler that returned `200 {}` would satisfy a
 * bare status-code check against a wrong-but-specific code, so both halves are
 * pinned. The route-wiring test reads the real router rather than trusting the
 * controller in isolation.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  update: jest.fn(),
}));

const fs = require('fs');
const path = require('path');

const databaseAdapter = require('../../services/databaseAdapter');
const adminController = require('../../controllers/adminController');

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

const req = (over = {}) => ({
  params: { id: 'ADMIN-001' },
  query: {},
  body: {},
  user: { userId: 'u-1', _id: 'u-1', role: 'super_admin', companyId: 'co-1' },
  ...over,
});

/** The response must not read as a success to a caller or a runbook. */
function expectNotASuccessClaim(res) {
  const status = res.status.mock.calls[0]?.[0];
  expect(status).toBeDefined();
  // Not 2xx — a 200 on a no-op is the whole bug.
  expect(status).toBeGreaterThanOrEqual(400);

  const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
  // And the message must not sound like it worked, whatever the code.
  expect(body).not.toMatch(/password changed/i);
  expect(body).not.toMatch(/logged out/i);
  expect(body).not.toMatch(/\bsuccess/i);
}

describe('#1319 changePassword must not claim a rotation it did not perform', () => {
  beforeEach(() => jest.clearAllMocks());

  it('does not answer 2xx, and does not say "Password changed"', async () => {
    const res = makeRes();

    await adminController.changePassword(
      req({ body: { currentPassword: 'old', newPassword: 'new' } }), res
    );

    expectNotASuccessClaim(res);
  });

  it('answers 501, the status that is actually true here', async () => {
    const res = makeRes();

    await adminController.changePassword(
      req({ body: { currentPassword: 'old', newPassword: 'new' } }), res
    );

    // 501: route exists, caller authorised, no implementation. Not 404 (still
    // mounted and reachable) and not 410 (never worked, so "gone" would be a
    // second untruth).
    expect(res.status).toHaveBeenCalledWith(501);
  });

  it('writes nothing — the no-op must stay a no-op, not become a half-write', async () => {
    const res = makeRes();

    await adminController.changePassword(
      req({ body: { currentPassword: 'old', newPassword: 'new' } }), res
    );

    // Guards the obvious wrong fix: making it "work" against the orphaned
    // singular `admin` table that #1319 is still waiting to inspect.
    expect(databaseAdapter.update).not.toHaveBeenCalled();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('does not echo the submitted password back', async () => {
    const res = makeRes();

    await adminController.changePassword(
      req({ body: { currentPassword: 'oldSecret123!', newPassword: 'newSecret456!' } }), res
    );

    const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
    expect(body).not.toContain('oldSecret123!');
    expect(body).not.toContain('newSecret456!');
  });
});

describe('#1319 logoutAdmin must not claim a logout it did not perform', () => {
  beforeEach(() => jest.clearAllMocks());

  it('does not answer 2xx, and does not say "Admin logged out"', async () => {
    const res = makeRes();

    await adminController.logoutAdmin(req(), res);

    expectNotASuccessClaim(res);
  });

  it('answers 501', async () => {
    const res = makeRes();

    await adminController.logoutAdmin(req(), res);

    expect(res.status).toHaveBeenCalledWith(501);
  });

  it('invalidates nothing, so it cannot be mistaken for session teardown', async () => {
    const res = makeRes();

    await adminController.logoutAdmin(req(), res);

    expect(databaseAdapter.update).not.toHaveBeenCalled();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1319 loginAdmin was already honest and must stay that way', () => {
  beforeEach(() => jest.clearAllMocks());

  it('still refuses to mint a session', async () => {
    // Already 501 before this change. Pinned so a later "cleanup" that
    // normalises these three handlers cannot turn it into a fake success —
    // which is the direction the other two had already drifted.
    databaseAdapter.findOne.mockResolvedValue({ UserID: 'ADMIN-001', Email: 'a@b.c' });
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
    const res = makeRes();

    await adminController.loginAdmin(
      req({ body: { email: 'a@b.c', password: 'pw' } }), res
    );

    const status = res.status.mock.calls[0][0];
    expect(status).toBeGreaterThanOrEqual(400);
    const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
    expect(body).not.toMatch(/\btoken\b\s*:\s*"/i);
  });

  it('still validates its input before anything else', async () => {
    const res = makeRes();

    await adminController.loginAdmin(req({ body: {} }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(databaseAdapter.findOne).not.toHaveBeenCalled();
  });
});

describe('#1319 the stubs are genuinely reachable, so this is not theoretical', () => {
  const routerSrc = fs.readFileSync(
    path.join(__dirname, '..', '..', 'routes', 'v1', 'adminRoutes.js'), 'utf8'
  );

  it('change-password is still mounted and super_admin-gated', () => {
    // Anti-vacuity: if the route is ever removed, this fails rather than the
    // suite quietly passing against an unreachable handler.
    expect(routerSrc).toMatch(/change-password/);
    expect(routerSrc).toMatch(/change-password[^\n]*hasRole\(\['super_admin'\]\)|hasRole\(\['super_admin'\]\)[^\n]*changePassword/);
  });

  it('login and logout are mounted with NO role gate', () => {
    // Worth pinning: the router applies authenticateToken + requireUserNotAgent
    // globally, but these two carry no hasRole, so any authenticated non-agent
    // user reaches them. Harmless while they are honest 501s; it is the reason
    // they must not become fake successes.
    expect(routerSrc).toMatch(/\/admins\/login['"]\s*,\s*adminController\.loginAdmin/);
    expect(routerSrc).toMatch(/\/admins\/logout['"]\s*,\s*adminController\.logoutAdmin/);
  });
});
