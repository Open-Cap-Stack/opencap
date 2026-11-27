'use strict';

/**
 * Issue #1488, item (1) — the verification fallback is indistinguishable from
 * "verification was never required".
 *
 * ## WHAT THIS IS AND IS NOT
 *
 * #1488 was filed claiming #851's gate fails open in production. Its author
 * then CORRECTED that publicly: `RESEND_API_KEY` and `EMAIL_PASS` are both set
 * on production, so `requireVerification` is `true` and the gate is live. What
 * they actually observed was their own probe address — `qa.probe@example.com`
 * — being refused by Resend with `550 Invalid 'to' field`, which tripped the
 * deliberate activate-on-send-failure fallback at authController.js:342-359.
 *
 * So this is NOT a fail-open fix. The fallback is correct and #514 is the
 * cleanup that motivated it: stranding an account as `pending` with no
 * reachable mailbox is worse than letting it in.
 *
 * What remains is the thing that caused the misdiagnosis in the first place:
 * the fallback is invisible from outside.
 *
 * ## THE AMBIGUITY, TRACED RATHER THAN ASSUMED
 *
 * Before this change, the three reachable states were:
 *
 *   verification NOT required (no provider / dev)
 *     -> emailVerificationRequired=false  verificationEmailSent=false  token=issued
 *   verification required, send FAILED (the fallback)
 *     -> emailVerificationRequired=false  verificationEmailSent=false  token=issued
 *   verification required, send OK
 *     -> emailVerificationRequired=true   verificationEmailSent=true   token=null
 *
 * Rows one and two are BYTE-IDENTICAL and mean opposite things: "this
 * deployment does not gate" versus "we tried to gate you, the mail
 * permanently bounced, and we let you in anyway". `verificationEmailSent`
 * already existed but does not disambiguate, because it is `false` in both.
 *
 * An open gate was therefore unattributable without reading server logs —
 * which is exactly how a correctly-working fallback got filed as a
 * production vulnerability.
 *
 * ## WHAT THIS CHANGE DOES
 *
 * Adds `verificationStatus`, a closed enum, so `false` stops being overloaded:
 *
 *   'sent'         — gate active, mail away, account pending
 *   'not_required' — gate inactive for this deployment (no provider, or dev)
 *   'send_failed'  — gate active, send threw, account activated by fallback
 *
 * Observability only. No behaviour changes: the fallback still activates, the
 * token is still issued, a pending account still gets `token: null`. Item (2)
 * of #1488 — refusing registration outright on a PERMANENT address rejection
 * — is deliberately NOT done here, because refusing a signup is a
 * conversion-affecting product decision rather than an agent's call.
 *
 * The existing-behaviour assertions below are the point of this file as much as
 * the new field: an observability change that silently altered the fallback
 * would be a regression wearing a fix's clothes.
 */

jest.mock('../../models/User', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  updateLastLogin: jest.fn().mockResolvedValue({})
}));

jest.mock('../../middleware/authMiddleware', () => ({
  blacklistToken: jest.fn().mockResolvedValue(true),
  isTokenBlacklisted: jest.fn().mockResolvedValue(false),
  authenticateToken: jest.fn((req, res, next) => next()),
  provisionAINativeUser: jest.fn()
}));

jest.mock('../../services/emailService', () => ({
  sendEmailVerification: jest.fn().mockResolvedValue(true),
  sendWelcome: jest.fn().mockResolvedValue(true)
}));

jest.mock('../../services/analyticsService', () => ({
  trackSignup: jest.fn().mockResolvedValue(true),
  trackLogin: jest.fn().mockResolvedValue(true)
}));

jest.mock('axios');

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() }))
}));

const httpMocks = require('node-mocks-http');
const authController = require('../../controllers/authController');
const User = require('../../models/User');
const emailService = require('../../services/emailService');

const VALID_BODY = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.com',
  password: 'Aa1!aaaaaa',
  role: 'employee'
};

const ORIGINAL_ENV = { ...process.env };

let req;
let res;
const body = () => JSON.parse(res._getData());

/**
 * Put the process in the state that makes `requireVerification` true or false.
 *
 * requireVerification = Boolean(EMAIL_PASS || RESEND_API_KEY) && !isDevelopment,
 * so both halves have to be set deliberately — a test that only sets the
 * provider would still be in development and silently take the other branch.
 */
function setGate({ provider, nodeEnv }) {
  delete process.env.EMAIL_PASS;
  delete process.env.RESEND_API_KEY;
  if (provider) process.env.RESEND_API_KEY = 're_test_key';
  process.env.NODE_ENV = nodeEnv;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ORIGINAL_ENV };
  process.env.JWT_SECRET = 'test-secret';
  process.env.SKIP_DB_SETUP = 'true';

  req = httpMocks.createRequest({ method: 'POST', url: '/api/v1/auth/register' });
  res = httpMocks.createResponse();

  User.findOne.mockResolvedValue(null);
  User.create.mockImplementation(async (data) => ({ ...data, _id: 'u-1488' }));
  User.findOneAndUpdate.mockImplementation(async (_f, update) => ({ ...update }));
});

afterAll(() => {
  process.env = { ...ORIGINAL_ENV };
});

// ---------------------------------------------------------------------------
// The three states must be mutually distinguishable
// ---------------------------------------------------------------------------

describe('#1488 the three registration outcomes are distinguishable', () => {
  it("reports 'sent' when the gate is active and the mail goes out", async () => {
    setGate({ provider: true, nodeEnv: 'production' });
    req.body = { ...VALID_BODY };

    await authController.registerUser(req, res);

    const data = body();
    expect(data.verificationStatus).toBe('sent');
    // Existing contract, unchanged.
    expect(data.emailVerificationRequired).toBe(true);
    expect(data.verificationEmailSent).toBe(true);
    expect(data.token).toBeNull();
  });

  it("reports 'not_required' when no provider is configured", async () => {
    setGate({ provider: false, nodeEnv: 'production' });
    req.body = { ...VALID_BODY };

    await authController.registerUser(req, res);

    const data = body();
    expect(data.verificationStatus).toBe('not_required');
    expect(data.emailVerificationRequired).toBe(false);
    expect(data.verificationEmailSent).toBe(false);
    // No send should even have been attempted.
    expect(emailService.sendEmailVerification).not.toHaveBeenCalled();
  });

  it("reports 'not_required' in development even with a provider set", async () => {
    // The other half of the precondition. A test that only toggled the
    // provider would never exercise this branch.
    setGate({ provider: true, nodeEnv: 'development' });
    req.body = { ...VALID_BODY };

    await authController.registerUser(req, res);

    expect(body().verificationStatus).toBe('not_required');
    expect(emailService.sendEmailVerification).not.toHaveBeenCalled();
  });

  it("reports 'send_failed' when the gate is active but the send throws", async () => {
    // The state that caused #1488's misdiagnosis. Using the REAL Resend
    // rejection the issue author hit, so this case is recognisably the one
    // they observed rather than a generic error.
    setGate({ provider: true, nodeEnv: 'production' });
    emailService.sendEmailVerification.mockRejectedValue(
      new Error("Message failed: 550 Invalid `to` field. Please use our testing email address instead of domains like `example.com`.")
    );
    req.body = { ...VALID_BODY };

    await authController.registerUser(req, res);

    const data = body();
    expect(data.verificationStatus).toBe('send_failed');
    // The fallback's observable effects are UNCHANGED — that is the point.
    expect(data.emailVerificationRequired).toBe(false);
    expect(data.verificationEmailSent).toBe(false);
    expect(data.token).not.toBeNull();
  });

  it('send_failed and not_required are no longer the same response', async () => {
    // The actual defect, asserted directly: before this change these two
    // bodies were byte-identical on every field a caller could see.
    setGate({ provider: false, nodeEnv: 'production' });
    req.body = { ...VALID_BODY };
    await authController.registerUser(req, res);
    const notRequired = body();

    jest.clearAllMocks();
    User.findOne.mockResolvedValue(null);
    User.create.mockImplementation(async (data) => ({ ...data, _id: 'u-1488b' }));
    User.findOneAndUpdate.mockImplementation(async (_f, update) => ({ ...update }));
    setGate({ provider: true, nodeEnv: 'production' });
    emailService.sendEmailVerification.mockRejectedValue(new Error('550 Invalid `to` field'));
    req = httpMocks.createRequest({ method: 'POST', url: '/api/v1/auth/register' });
    res = httpMocks.createResponse();
    req.body = { ...VALID_BODY, email: 'ada2@example.com' };
    await authController.registerUser(req, res);
    const sendFailed = body();

    // The fields that were identical, still are — no behaviour moved.
    expect(sendFailed.emailVerificationRequired).toBe(notRequired.emailVerificationRequired);
    expect(sendFailed.verificationEmailSent).toBe(notRequired.verificationEmailSent);
    // And the one that now tells them apart.
    expect(sendFailed.verificationStatus).not.toBe(notRequired.verificationStatus);
  });

  it('verificationStatus is always one of the three known values', async () => {
    // A closed enum, so a client can branch on it and an unexpected value is
    // a test failure rather than a silently-ignored string.
    const KNOWN = ['sent', 'not_required', 'send_failed'];
    const scenarios = [
      { provider: true, nodeEnv: 'production', throws: false },
      { provider: false, nodeEnv: 'production', throws: false },
      { provider: true, nodeEnv: 'development', throws: false },
      { provider: true, nodeEnv: 'production', throws: true }
    ];

    for (const s of scenarios) {
      jest.clearAllMocks();
      User.findOne.mockResolvedValue(null);
      User.create.mockImplementation(async (data) => ({ ...data, _id: 'u-x' }));
      User.findOneAndUpdate.mockImplementation(async (_f, update) => ({ ...update }));
      setGate(s);
      if (s.throws) {
        emailService.sendEmailVerification.mockRejectedValue(new Error('boom'));
      } else {
        emailService.sendEmailVerification.mockResolvedValue(true);
      }
      req = httpMocks.createRequest({ method: 'POST', url: '/api/v1/auth/register' });
      res = httpMocks.createResponse();
      req.body = { ...VALID_BODY };
      // eslint-disable-next-line no-await-in-loop
      await authController.registerUser(req, res);
      expect(KNOWN).toContain(body().verificationStatus);
    }
  });
});

// ---------------------------------------------------------------------------
// Nothing about the fallback's behaviour may change
// ---------------------------------------------------------------------------

describe('#1488 the #514/#851 fallback behaviour is untouched', () => {
  beforeEach(() => {
    setGate({ provider: true, nodeEnv: 'production' });
    emailService.sendEmailVerification.mockRejectedValue(new Error('550 Invalid `to` field'));
  });

  it('still activates the account rather than stranding it pending', async () => {
    // #514's lesson: an account nobody can reach is worse than an ungated one.
    req.body = { ...VALID_BODY };
    await authController.registerUser(req, res);

    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ userId: expect.anything() }),
      expect.objectContaining({ status: 'active', emailVerified: true }),
      expect.anything()
    );
  });

  it('still issues a usable token on the fallback path', async () => {
    req.body = { ...VALID_BODY };
    await authController.registerUser(req, res);

    const data = body();
    expect(data.token).toBeTruthy();
    expect(data.ainativeToken).toBe(data.token);
  });

  it('still returns 201, not an error', async () => {
    // Item (2) of #1488 would change this to a 400 on a PERMANENT rejection.
    // That is a product decision about signup conversion and is deliberately
    // not taken here; pinned so taking it later is a visible, deliberate
    // change rather than an accident.
    req.body = { ...VALID_BODY };
    await authController.registerUser(req, res);
    expect(res.statusCode).toBe(201);
  });

  it('still logs the failure, so the server-side trail is not removed', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    req.body = { ...VALID_BODY };
    await authController.registerUser(req, res);

    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toMatch(/verification email/i);
    spy.mockRestore();
  });

  it('a pending account still receives no token', async () => {
    emailService.sendEmailVerification.mockResolvedValue(true);
    req.body = { ...VALID_BODY };
    await authController.registerUser(req, res);

    const data = body();
    expect(data.token).toBeNull();
    expect(data.ainativeToken).toBeNull();
  });

  it('the account is still created pending BEFORE the send is attempted', async () => {
    // Ordering matters: creating it active and then gating would leave a
    // window where an unverified account is usable.
    req.body = { ...VALID_BODY };
    await authController.registerUser(req, res);

    expect(User.create).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending', emailVerified: false })
    );
  });
});
