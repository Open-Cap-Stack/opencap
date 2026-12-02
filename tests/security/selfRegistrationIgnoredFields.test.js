/**
 * Issue #2141: self-registration discards `role` and `companyId` from the
 * request body (#851, #1197). That is the right security control, but it was
 * SILENT: the response looked identical whether the caller sent no role, a
 * typo, or an escalation attempt, so a caller could not tell a control from
 * a no-op.
 *
 * The issue asked for one of two options. This pins option 2 — keep
 * ignoring the fields, but make it explicit — because rejecting with a 400
 * would break a live client: the accountant signup page sends
 * `role: 'accountant'` with an invite code, and older clients still send a
 * role (see the #851 note in registerUser). Explicit means:
 *
 *   - the persisted user is always `investor` with `companyId: null`;
 *   - the 201 response lists the discarded fields in `ignoredFields`;
 *   - the server logs a warning naming them, so it is auditable.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-2141';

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
  sendWelcome: jest.fn().mockResolvedValue({}),
  sendEmail: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/analyticsService', () => ({
  trackSignup: jest.fn().mockResolvedValue({})
}));

const authController = require('../../controllers/authController');
const User = require('../../models/User');

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn().mockReturnValue(res);
  return res;
};

const body = (extra = {}) => ({
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.org',
  password: 'Str0ng!Passw0rd1',
  ...extra
});

const register = async (extra) => {
  const res = makeRes();
  await authController.registerUser({ body: body(extra) }, res);
  return res;
};

describe('self-registration ignores role/companyId explicitly (#2141)', () => {
  const savedInviteCode = process.env.ACCOUNTANT_INVITE_CODE;
  let warnSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    User.findOne.mockResolvedValue(null);
    User.create.mockImplementation((d) => Promise.resolve(d));
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    if (savedInviteCode === undefined) delete process.env.ACCOUNTANT_INVITE_CODE;
    else process.env.ACCOUNTANT_INVITE_CODE = savedInviteCode;
  });

  it('registers as investor with companyId null and reports both fields as ignored', async () => {
    const res = await register({ role: 'employee', companyId: 'company_123' });

    expect(res.status).toHaveBeenCalledWith(201);
    const payload = res.json.mock.calls[0][0];
    expect(payload.user.role).toBe('investor');
    expect(payload.user.companyId).toBeNull();
    expect(payload.ignoredFields).toEqual(['role', 'companyId']);

    const written = User.create.mock.calls[0][0];
    expect(written.role).toBe('investor');
    expect(written.companyId).toBeNull();
  });

  it('logs a warning naming the ignored fields', async () => {
    await register({ role: 'super_admin', companyId: 'ainative-studio' });

    expect(warnSpy).toHaveBeenCalled();
    const logged = warnSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toMatch(/#2141/);
    expect(logged).toMatch(/role/);
    expect(logged).toMatch(/companyId/);
  });

  it('reports only the field that was actually sent', async () => {
    const res = await register({ companyId: 'company_123' });
    expect(res.json.mock.calls[0][0].ignoredFields).toEqual(['companyId']);
  });

  it('reports an empty list and logs nothing when neither field is sent', async () => {
    const res = await register();

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].ignoredFields).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not report role as ignored when the accountant invite path honours it', async () => {
    process.env.ACCOUNTANT_INVITE_CODE = 'invite-2141';
    const res = await register({ role: 'accountant', accountantInviteCode: 'invite-2141' });

    expect(res.status).toHaveBeenCalledWith(201);
    const payload = res.json.mock.calls[0][0];
    expect(payload.user.role).toBe('accountant');
    expect(payload.ignoredFields).toEqual([]);
  });

  it('does not reject the request — signup must keep working for clients that send a role', async () => {
    const res = await register({ role: 'employee' });

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(res.status).toHaveBeenCalledWith(201);
  });
});
