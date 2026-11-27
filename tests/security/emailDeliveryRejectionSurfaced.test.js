'use strict';

/**
 * Issue #1900 — a refused delivery must not be reported as a successful send.
 *
 * Registered 7 throwaway accounts against production, across two domains whose
 * mail actually arrives. Every response said:
 *
 *   { emailVerificationRequired: true, verificationEmailSent: true,
 *     verificationStatus: "sent" }
 *
 * and not one email was delivered. Login then returns
 * 401 EMAIL_NOT_VERIFIED forever, because the only thing that clears that
 * state is the mail that never comes.
 *
 * ROOT CAUSE, and it is one line of missing code rather than a provider
 * outage: `services/emailService.js`'s `send()` awaited
 * `transporter.sendMail(...)` and discarded the result. nodemailer RESOLVES
 * when the SMTP server accepts the envelope but refuses the recipients —
 * `{ accepted: [], rejected: [addr], rejectedErrors: [{ responseCode: 550 }] }`
 * is a fulfilled promise, not a rejected one. It only REJECTS when the whole
 * transaction fails (ECONNREFUSED, EAUTH on a bad key, …). So a totally
 * undelivered message was indistinguishable from a delivered one.
 *
 * controllers/authController.js was already written correctly for the other
 * half of this: it awaits the send, and on throw it activates the account
 * rather than stranding it (#514, #851) and reports
 * `verificationStatus: 'send_failed'` so an open gate is attributable (#1488).
 * None of that could ever run. #1488's own post-mortem even named this exact
 * SMTP reply (Resend's `550 Invalid 'to' field`) and concluded the fallback
 * "worked correctly" — it had never fired, because a 550 is a resolve.
 *
 * These tests are written against the result shapes nodemailer genuinely
 * returns, which is precisely what the pre-existing
 * tests/unit/services/emailService.test.js could not catch: its mock resolves
 * `{ messageId: 'mock-id' }`, a shape with no `accepted`/`rejected` fields, so
 * no assertion in it could ever observe a rejection.
 */

// ─── Helpers ──────────────────────────────────────────────────────────────────

const ENV_KEYS = [
  'RESEND_API_KEY', 'EMAIL_PASS', 'EMAIL_FROM',
  'EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER', 'FRONTEND_URL',
];

/**
 * Load emailService with nodemailer replaced, so sendMail answers exactly as
 * instructed and each test controls the transport's reply.
 *
 * `jest.doMock` + `jest.resetModules`, NOT `jest.spyOn` inside
 * `jest.isolateModules`: emailService calls `getTransporter()` (and therefore
 * `nodemailer.createTransport`) at SEND time, not at require time, so a spy
 * installed during the isolated require is already gone by the time the send
 * runs. The first draft of this suite did exactly that and the tests opened
 * real TLS connections to smtp.resend.com, failing with
 * `535 Authentication credentials invalid` — a mocked-transport test that was
 * silently testing the live provider instead. Pinning the mock through the
 * module registry is what makes these assertions actually about this repo's
 * code.
 */
function loadWithSendMail(impl, env = { RESEND_API_KEY: 'test-key' }) {
  const saved = {};
  ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; });
  Object.entries(env).forEach(([k, v]) => { process.env[k] = v; });

  const sendMailMock = jest.fn(impl);
  jest.resetModules();
  jest.doMock('nodemailer', () => ({
    createTransport: jest.fn(() => ({ sendMail: sendMailMock })),
  }));
  const svc = require('../../services/emailService');

  return { emailService: svc, sendMailMock, restoreEnv: () => {
    ENV_KEYS.forEach((k) => {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    });
  } };
}

let restoreEnv = () => {};

afterEach(() => {
  restoreEnv();
  restoreEnv = () => {};
  jest.restoreAllMocks();
  jest.resetModules();
  jest.dontMock('nodemailer');
});

const VERIFICATION_ARGS = {
  to: 'qa-1900@ainative.studio',
  firstName: 'QA',
  verificationUrl: 'https://opencapstack.com/verify-email/tok',
};

// ─── 1. The exact production shape: all recipients refused ───────────────────

describe('a send whose recipients are all refused', () => {
  /**
   * The literal reply Resend returns for an address it will not accept. Before
   * the fix this resolved and `send()` logged `[Email] Sent …`.
   */
  const allRejected = (opts) => Promise.resolve({
    accepted: [],
    rejected: [opts.to],
    rejectedErrors: [{
      recipient: opts.to,
      responseCode: 550,
      response: "550 Invalid 'to' field",
    }],
    response: '250 Queued',
    messageId: '<queued@resend>',
  });

  it('rejects rather than resolving — sendEmailVerification', async () => {
    const loaded = loadWithSendMail(allRejected);
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).rejects.toThrow(/refused/i);
  });

  it('names the recipient and the SMTP reply in the error', async () => {
    const loaded = loadWithSendMail(allRejected);
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).rejects.toThrow(/qa-1900@ainative\.studio.*Invalid 'to' field/s);
  });

  it('does not claim a successful send on the console', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const loaded = loadWithSendMail(allRejected);
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).rejects.toThrow();

    const claimedSent = log.mock.calls.some(
      (args) => String(args[0]).includes('[Email] Sent')
    );
    expect(claimedSent).toBe(false);
  });

  it('applies to every send path, not just verification', async () => {
    const loaded = loadWithSendMail(allRejected);
    restoreEnv = loaded.restoreEnv;
    const { emailService } = loaded;

    await expect(
      emailService.sendPasswordReset({ to: 'x@ainative.studio', resetUrl: 'https://o/r' })
    ).rejects.toThrow(/refused/i);
    await expect(
      emailService.sendWelcome({ to: 'x@ainative.studio', firstName: 'X', role: 'employee' })
    ).rejects.toThrow(/refused/i);
    await expect(
      emailService.sendEmployeeInvite({ to: 'x@ainative.studio', firstName: 'X', companyName: 'Co', inviteToken: 't' })
    ).rejects.toThrow(/refused/i);
  });

  /**
   * Some SMTP transports populate `rejected` but not `rejectedErrors`. The
   * failure must still surface, with whatever detail is available.
   */
  it('still throws when the transport reports no per-recipient detail', async () => {
    const loaded = loadWithSendMail((opts) => Promise.resolve({
      accepted: [], rejected: [opts.to], messageId: '<x>',
    }));
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).rejects.toThrow(/qa-1900@ainative\.studio/);
  });
});

// ─── 2. A delivered send must stay successful ────────────────────────────────

describe('a send that is actually delivered', () => {
  it('resolves when the recipient is accepted', async () => {
    const loaded = loadWithSendMail((opts) => Promise.resolve({
      accepted: [opts.to], rejected: [], messageId: '<ok@resend>',
    }));
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).resolves.toBeUndefined();
  });

  /**
   * The pre-existing unit suite mocks sendMail as `{ messageId: 'mock-id' }`,
   * with neither `accepted` nor `rejected`. An absent `rejected` is not a
   * rejection, so that shape must keep resolving — otherwise this fix would
   * break ~30 passing tests and every transport that omits the fields.
   */
  it('resolves on a result shape that reports neither accepted nor rejected', async () => {
    const loaded = loadWithSendMail(() => Promise.resolve({ messageId: 'mock-id' }));
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).resolves.toBeUndefined();
  });

  /**
   * A fan-out send (sendAccountantQueueNotification mails each address on its
   * own call) partly succeeded. The message DID go out, so failing the whole
   * call would misreport the recipients that were accepted — log it, do not
   * throw.
   */
  it('logs but does not throw on a partial rejection', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const loaded = loadWithSendMail(() => Promise.resolve({
      accepted: ['good@ainative.studio'],
      rejected: ['bad@ainative.studio'],
      rejectedErrors: [{ recipient: 'bad@ainative.studio', responseCode: 550, response: '550 no such user' }],
      messageId: '<partial@resend>',
    }));
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).resolves.toBeUndefined();

    const warned = err.mock.calls.some(
      (args) => String(args[0]).includes('Partially delivered')
    );
    expect(warned).toBe(true);
  });

  it('keeps the no-credential skip silent and non-throwing', async () => {
    const loaded = loadWithSendMail(() => { throw new Error('must not be called'); }, {});
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).resolves.toBeUndefined();
    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });

  /**
   * A whole-transaction failure (bad key → EAUTH) already rejected before this
   * change. Probed against smtp.resend.com with an invalid key while
   * diagnosing #1900: `535 Authentication credentials invalid`, thrown. Pin it
   * so the two failure modes are known to converge on the same signal.
   */
  it('still propagates a transport-level rejection', async () => {
    const eauth = Object.assign(new Error('Invalid login: 535 Authentication credentials invalid'), {
      code: 'EAUTH', responseCode: 535,
    });
    const loaded = loadWithSendMail(() => Promise.reject(eauth));
    restoreEnv = loaded.restoreEnv;

    await expect(
      loaded.emailService.sendEmailVerification(VERIFICATION_ARGS)
    ).rejects.toThrow(/535/);
  });
});

// ─── 3. The regression this actually fixes, end to end ───────────────────────

/**
 * The point of throwing is not the error itself — it is that
 * controllers/authController.js's existing fallback finally receives the
 * signal it was always written to expect. Assert the user-visible outcome:
 * a refused verification email leaves a LOGIN-CAPABLE account and an HONEST
 * response, instead of a permanently-pending one that claims success.
 */
describe('registration when the verification email is refused', () => {
  let authController;
  let User;
  let sendMailMock;
  let req;
  let res;
  let savedEnv;

  beforeEach(() => {
    jest.resetModules();
    savedEnv = {
      NODE_ENV: process.env.NODE_ENV,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      EMAIL_PASS: process.env.EMAIL_PASS,
      JWT_SECRET: process.env.JWT_SECRET,
    };
    process.env.NODE_ENV = 'production';
    process.env.RESEND_API_KEY = 'test-key';
    delete process.env.EMAIL_PASS;
    process.env.JWT_SECRET = 'test-secret-for-1900';

    jest.doMock('../../models/User', () => ({
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((data) => Promise.resolve({ ...data })),
      findOneAndUpdate: jest.fn().mockResolvedValue({ status: 'active', emailVerified: true }),
    }));
    jest.doMock('../../services/analyticsService', () => ({
      trackSignup: jest.fn().mockResolvedValue(undefined),
    }));

    // Only the TRANSPORT is faked. emailService itself — and therefore the
    // real `send()` under test — is left intact, so the controller sees
    // exactly what production's nodemailer would hand it for a refused
    // recipient.
    sendMailMock = jest.fn((opts) => Promise.resolve({
      accepted: [],
      rejected: [opts.to],
      rejectedErrors: [{ recipient: opts.to, responseCode: 550, response: "550 Invalid 'to' field" }],
      messageId: '<queued@resend>',
    }));
    jest.doMock('nodemailer', () => ({
      createTransport: jest.fn(() => ({ sendMail: sendMailMock })),
    }));

    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});

    authController = require('../../controllers/authController');
    User = require('../../models/User');

    req = {
      body: {
        firstName: 'QA',
        lastName: 'Verify1900',
        email: 'qa-1900@ainative.studio',
        password: 'TestPass123!',
        confirmPassword: 'TestPass123!',
      },
    };
    res = {
      statusCode: null,
      payload: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.payload = payload; return this; },
    };
  });

  afterEach(() => {
    Object.entries(savedEnv).forEach(([k, v]) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
    jest.resetModules();
    jest.dontMock('nodemailer');
  });

  it('reports the send as failed instead of claiming it was sent', async () => {
    await authController.registerUser(req, res);

    // Guard against the failure mode the first draft of this suite had: if the
    // transport mock is not actually wired in, these assertions would pass or
    // fail for reasons having nothing to do with rejected recipients.
    expect(sendMailMock).toHaveBeenCalled();

    expect(res.statusCode).toBe(201);
    expect(res.payload.verificationEmailSent).toBe(false);
    expect(res.payload.verificationStatus).toBe('send_failed');
  });

  it('activates the account so the user is not locked out forever', async () => {
    await authController.registerUser(req, res);

    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'active', emailVerified: true }),
      expect.anything()
    );
    // The whole point: a usable token, not `null` behind a pending account.
    expect(res.payload.emailVerificationRequired).toBe(false);
    expect(typeof res.payload.token).toBe('string');
  });

  it('still refuses to let the caller self-assign role or company', async () => {
    req.body.role = 'super_admin';
    req.body.companyId = 'ainative-studio';
    await authController.registerUser(req, res);

    // #851 / #1197: both are server-controlled. Verified against production
    // during #1900 — a request naming super_admin/ainative-studio still came
    // back investor/null. That is the control working, not a bug.
    expect(User.create).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'investor', companyId: null })
    );
    expect(res.payload.user.role).toBe('investor');
    expect(res.payload.user.companyId).toBeNull();
  });
});
