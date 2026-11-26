/**
 * Regression tests for #1197.
 *
 * WHY THIS IS CATEGORICALLY WORSE THAN THE ~35 IDORs CLOSED IN THIS SWEEP, and
 * the distinction is the point rather than a flourish.
 *
 * Every other finding has been "an authenticated caller reaches data outside
 * their tenant". This is "an unauthenticated stranger BECOMES a member of a
 * tenant". The resulting JWT is not forged and not over-privileged — it is
 * genuine and CORRECTLY SCOPED. So every ownership check added across this
 * entire sweep will correctly agree the attacker belongs there.
 *
 *   There is no downstream guard that SHOULD catch it, because the downstream
 *   guards are working as designed.
 *
 * It is the same self-legitimising shape as #1161/#1162's tenancy reassignment
 * — where moving a record makes every later comparison agree — except applied
 * to the PRINCIPAL rather than to a record, and at the front door.
 *
 * Company slugs are predictable ('ainative-studio'), so the attack needed no
 * invite, no prior relationship, and no guessing of ids: POST /auth/register
 * naming a real customer, verify your OWN email, receive a working token
 * inside that company.
 *
 * EMAIL VERIFICATION IS NOT MITIGATION. The attacker uses their own address, so
 * that step is satisfiable by construction. #851 made verification real, which
 * is good and entirely orthogonal — and #851's own 30-case suite still passes
 * on this tree, confirming these are independent properties rather than one
 * fix undoing another.
 *
 * A SECOND INSTANCE WAS NOT IN THE REPORT, and it is strictly worse. Found by
 * grepping every companyId use in the file rather than the two lines named:
 *
 *   PUT /api/v1/auth/profile is gated by authenticateToken ALONE, with no role
 *   check, and let any authenticated user rewrite their own companyId, role AND
 *   permissions. Registration grants `investor` in a chosen company; this
 *   grants ANY role with ANY permissions in ANY company, to an account that is
 *   already verified.
 *
 * A self-service profile endpoint has no business writing authorization state.
 *
 * I CHECKED EVERY LEGITIMATE COMPANY-ASSOCIATION PATH BEFORE REFUSING THE
 * CLIENT VALUE, because "it fails closed so it must be safe" is how #1007 broke
 * SPV lifecycle transitions:
 *
 *   - User.companyId already defaults to null, so a null is a supported state.
 *   - employeeInviteController derives it from the INVITER's JWT
 *     (`req.user?.companyId`), never from the registrant's body.
 *   - the company-claim flow redeems a token that IS the credential.
 *   - the accountant path already proves authority with a shared invite code
 *     before granting that role, and that gate is untouched.
 *   - the ADMIN_SECRET break-glass route at line ~1666 legitimately accepts a
 *     companyId and is correctly gated; left alone.
 *
 * So refusing the client value breaks none of them.
 *
 * VERIFIED BY EXECUTION before these tests were written:
 *   register with companyId: 'ainative-studio'  -> companyId written = null
 *   profile update with companyId/role/perms    -> all three undefined,
 *                                                  firstName still applied
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn((d) => Promise.resolve(d)),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  findOneAndUpdate: jest.fn(),
  findByUserId: jest.fn()
}));

jest.mock('../../services/emailService', () => ({
  sendVerificationEmail: jest.fn().mockResolvedValue({}),
  sendEmail: jest.fn().mockResolvedValue({})
}));

const authController = require('../../controllers/authController');
const User = require('../../models/User');

const VICTIM_COMPANY = 'ainative-studio';

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn().mockReturnValue(res);
  return res;
};

const registrationBody = (extra = {}) => ({
  firstName: 'Ed',
  lastName: 'Ward',
  email: 'attacker@evil.example',
  password: 'Str0ng!Passw0rd1',
  confirmPassword: 'Str0ng!Passw0rd1',
  ...extra
});

describe('self-registration cannot claim a company (#1197)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.findOne.mockResolvedValue(null);
    User.findById.mockResolvedValue(null);
    User.create.mockImplementation((d) => Promise.resolve(d));
  });

  it('writes companyId: null even when the body names a real customer', async () => {
    // The whole attack in one assertion. Asserting on the PERSISTED VALUE
    // rather than a status code, because the request legitimately succeeds —
    // registration is a public endpoint and should work. What must not happen
    // is the company association.
    await authController.registerUser({ body: registrationBody({ companyId: VICTIM_COMPANY }) }, makeRes());

    expect(User.create).toHaveBeenCalled();
    expect(User.create.mock.calls[0][0].companyId).toBeNull();
  });

  it.each([
    ['ainative-studio-team', 'a neighbouring real tenant'],
    ['spacetime-industries', 'another real customer'],
    ['COMP-ANYTHING', 'an arbitrary slug']
  ])('discards %s (%s)', async (companyId) => {
    await authController.registerUser({ body: registrationBody({ companyId }) }, makeRes());

    const written = User.create.mock.calls[0][0];
    expect(written.companyId).toBeNull();
    expect(JSON.stringify(written)).not.toContain(companyId);
  });

  it('still registers successfully — the endpoint is public and must work', async () => {
    // The fix must not break signup. Refusing the request outright would be
    // the #1007 mistake: failing closed on a path that has to stay open.
    const res = makeRes();
    await authController.registerUser({ body: registrationBody({ companyId: VICTIM_COMPANY }) }, res);

    expect(User.create).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(403);
  });

  it('still forces the self-registration role regardless of what is requested', async () => {
    // #851's property, re-asserted here so a future edit to this block cannot
    // quietly reopen it while the companyId fix stays in place.
    await authController.registerUser(
      { body: registrationBody({ companyId: VICTIM_COMPANY, role: 'super_admin' }) },
      makeRes()
    );

    expect(User.create.mock.calls[0][0].role).not.toBe('super_admin');
  });

  it('still refuses an accountant role without the invite code', async () => {
    // The one path that DOES escalate role on registration proves authority
    // with a shared secret first. Untouched by this fix, and asserted so it
    // stays that way.
    const res = makeRes();
    await authController.registerUser(
      { body: registrationBody({ role: 'accountant', accountantInviteCode: 'wrong' }) },
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(User.create).not.toHaveBeenCalled();
  });
});

describe('PUT /auth/profile cannot rewrite authorization state (#1197, second instance)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.findOne.mockResolvedValue({
      userId: 'u',
      email: 'legit@own.example',
      role: 'investor',
      companyId: null,
      profile: {}
    });
    User.updateOne.mockResolvedValue({ matchedCount: 1 });
    User.findOneAndUpdate.mockResolvedValue({ userId: 'u' });
  });

  const captured = () => {
    const call = User.updateOne.mock.calls[0] || User.findOneAndUpdate.mock.calls[0];
    expect(call).toBeDefined();
    const arg = call[1];
    return arg.$set || arg;
  };

  const profileReq = (body) => ({ user: { userId: 'u' }, body });

  it('ignores a companyId in the body', async () => {
    // Strictly worse than the registration path: this account already exists
    // and is already verified, so the attacker skips even the email step.
    await authController.updateUserProfile(
      profileReq({ firstName: 'Legit', companyId: VICTIM_COMPANY }),
      makeRes()
    );

    expect(captured().companyId).toBeUndefined();
  });

  it('ignores a role in the body — this is privilege escalation, not scoping', async () => {
    await authController.updateUserProfile(
      profileReq({ firstName: 'Legit', role: 'super_admin' }),
      makeRes()
    );

    expect(captured().role).toBeUndefined();
  });

  it('ignores a permissions array in the body', async () => {
    await authController.updateUserProfile(
      profileReq({ firstName: 'Legit', permissions: ['admin:all', 'platform:manage_tenants'] }),
      makeRes()
    );

    expect(captured().permissions).toBeUndefined();
  });

  it('ignores all three together — the full escalation payload', async () => {
    await authController.updateUserProfile(
      profileReq({
        companyId: VICTIM_COMPANY,
        role: 'super_admin',
        permissions: ['admin:all']
      }),
      makeRes()
    );

    const set = captured();
    expect(set.companyId).toBeUndefined();
    expect(set.role).toBeUndefined();
    expect(set.permissions).toBeUndefined();
  });

  it('STILL APPLIES the legitimate profile fields alongside them', async () => {
    // The endpoint has a real job. Dropping the whole update because it carried
    // an authorization field would break profile editing for any client that
    // has always echoed companyId back — which is why these are silently
    // ignored rather than answered with a 403.
    await authController.updateUserProfile(
      profileReq({
        firstName: 'Legit',
        lastName: 'User',
        companyId: VICTIM_COMPANY,
        role: 'super_admin'
      }),
      makeRes()
    );

    const set = captured();
    expect(set.firstName).toBe('Legit');
    expect(set.lastName).toBe('User');
    expect(set.companyId).toBeUndefined();
  });

  it('does not answer 403 for a request whose other fields are legitimate', async () => {
    const res = makeRes();
    await authController.updateUserProfile(
      profileReq({ firstName: 'Legit', companyId: VICTIM_COMPANY }),
      res
    );

    expect(res.status).not.toHaveBeenCalledWith(403);
  });
});

describe('the fix is recorded structurally (#1197)', () => {
  it('neither path reads companyId, role or permissions from the request body', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'authController.js'),
      'utf8'
    );

    // Strip comments FIRST: this file now explains the removed lines verbatim,
    // and three times today a textual assertion matched my own prose quoting
    // the code it was checking for, reporting the fix as the bug.
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).not.toMatch(/if \(req\.body\.companyId\) updates\.companyId/);
    expect(code).not.toMatch(/if \(req\.body\.role\) updates\.role/);
    expect(code).not.toMatch(/if \(req\.body\.permissions\) updates\.permissions/);

    // Anti-vacuity: the stripper must leave real code behind.
    //
    // My first version asserted `exports.registerUser` — this file declares
    // `const registerUser = async (...)` and exports it in a block at the
    // bottom instead. The anti-vacuity check caught my wrong assumption about
    // the file's shape, which is exactly what it is for: without it, a
    // comment-stripper that had blanked the file would have made the three
    // `not.toMatch` assertions above pass vacuously.
    expect(code).toContain('const registerUser = async');
    expect(code).toContain('const updateUserProfile = async');
  });

  it('the ADMIN_SECRET break-glass route still accepts a companyId', () => {
    // Deliberately untouched: it is gated by a shared secret, which is a real
    // credential rather than a client claim. Asserted so a future sweep does
    // not "complete" this fix by removing a legitimate operator path — the
    // taxDocumentController/SPV.js trap, where narrowing removed access a role
    // was relying on.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'authController.js'),
      'utf8'
    );

    expect(src).toMatch(/adminSecret[\s\S]{0,200}companyId/);
  });

  it('stays greppable — no NUL bytes', () => {
    const fs = require('fs');
    const path = require('path');
    expect(
      fs.readFileSync(path.join(__dirname, '..', '..', 'controllers', 'authController.js')).includes(0)
    ).toBe(false);
  });
});
