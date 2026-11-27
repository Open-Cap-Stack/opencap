'use strict';

/**
 * Issue #1488 item (2) — a PERMANENT address rejection must refuse the signup
 * rather than silently auto-activating the account.
 *
 * #1488 item (1) made the three registration outcomes attributable
 * (`verificationStatus`: 'sent' | 'not_required' | 'send_failed') and
 * deliberately left the fallback's BEHAVIOUR alone, naming the remainder in the
 * code itself (`controllers/authController.js`):
 *
 *     NOT done here: refusing registration on a PERMANENT address rejection (a
 *     550 never becomes deliverable, unlike a timeout or a 5xx). That is #1488
 *     item (2), and refusing a signup is a conversion-affecting product
 *     decision rather than a hardening one.
 *
 * WHY THE DISTINCTION IS THE WHOLE POINT. #514/#851 established that stranding
 * an account as `pending` with no reachable mailbox is worse than letting it in,
 * and that reasoning holds for a TRANSIENT failure — a timeout, a connection
 * reset, a 4xx greylisting — because the address may well be deliverable on the
 * next attempt. Activating is the right call there, and this change does not
 * touch it.
 *
 * A PERMANENT rejection is the opposite case. A 550 means the recipient does not
 * exist or the address is invalid; it will never become deliverable, so there is
 * no later attempt to wait for. Activating the account on that signal does two
 * things at once:
 *
 *   - it grants an immediately-usable token for an address nobody controls,
 *     which is the email-ownership assumption #851 exists to establish, and
 *   - it creates an account whose owner can never be contacted — not even for
 *     a password reset.
 *
 * So the fallback's own justification ("do not strand an account nobody can
 * activate") inverts here: there is no mailbox to strand.
 *
 * HOW THE SIGNAL ARRIVES. #1900 established that a 550 comes back inside a
 * RESOLVED `sendMail` as `{ accepted: [], rejected: [addr], rejectedErrors: [
 * { responseCode: 550, ... } ] }`, and made `emailService.send` throw on zero
 * accepted recipients. This change has that throw carry the permanence, so the
 * controller decides policy on a flag rather than by parsing an error string.
 */

jest.mock('../../models/User', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  deleteOne: jest.fn().mockResolvedValue({}),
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
  email: 'ada@nonexistent.invalid',
  password: 'Aa1!aaaaaa'
};

const ORIGINAL_ENV = { ...process.env };

let req;
let res;
const body = () => JSON.parse(res._getData());

/** The gate is `Boolean(EMAIL_PASS || RESEND_API_KEY) && !isDevelopment`. */
function setGateActive() {
  delete process.env.EMAIL_PASS;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.NODE_ENV = 'production';
}

/** A permanent rejection as `emailService.send` reports it after this change. */
const permanentRejection = () => {
  const err = new Error(
    'Email delivery refused for "Verify your email" to ada@nonexistent.invalid '
    + "— ada@nonexistent.invalid: 550 Invalid 'to' field"
  );
  err.permanentRejection = true;
  err.responseCode = 550;
  return err;
};

/** A transient failure: the #514/#851 fallback must still apply. */
const transientFailure = () => {
  const err = new Error('connect ETIMEDOUT smtp.resend.com:465');
  err.code = 'ETIMEDOUT';
  return err;
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ORIGINAL_ENV };
  process.env.JWT_SECRET = 'test-secret';
  process.env.SKIP_DB_SETUP = 'true';
  setGateActive();

  req = httpMocks.createRequest({ method: 'POST', url: '/api/v1/auth/register' });
  res = httpMocks.createResponse();

  User.findOne.mockResolvedValue(null);
  User.create.mockImplementation(async (data) => ({ ...data, _id: 'u-1488' }));
  User.findOneAndUpdate.mockImplementation(async (_f, update) => ({ ...update }));
});

afterAll(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('#1488 item 2 — a permanent rejection refuses the signup', () => {
  beforeEach(() => {
    req.body = { ...VALID_BODY };
  });

  it('answers 400, not 201, when the address is permanently rejected', async () => {
    emailService.sendEmailVerification.mockRejectedValue(permanentRejection());

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(400);
  });

  it('issues no token for an address nobody controls', async () => {
    // The core of the fix. Before it, a 550 produced an immediately-usable JWT
    // for an unverifiable address — defeating the email-ownership assumption
    // #851 exists to establish.
    emailService.sendEmailVerification.mockRejectedValue(permanentRejection());

    await authController.registerUser(req, res);

    expect(body().token).toBeFalsy();
  });

  it('does NOT activate the account', async () => {
    emailService.sendEmailVerification.mockRejectedValue(permanentRejection());

    await authController.registerUser(req, res);

    // The fallback's `status: 'active', emailVerified: true` write must not run.
    const activations = User.findOneAndUpdate.mock.calls
      .map((c) => c[1])
      .filter((u) => u && (u.status === 'active' || u.emailVerified === true));
    expect(activations).toEqual([]);
  });

  it('says why, in a message a signup form can show', async () => {
    emailService.sendEmailVerification.mockRejectedValue(permanentRejection());

    await authController.registerUser(req, res);

    const b = body();
    // Attributable, per item (1)'s principle: the caller must be able to tell
    // this apart from a validation failure or a transient outage.
    expect(JSON.stringify(b)).toMatch(/email|address|deliver/i);
    expect(b.verificationStatus).toBe('address_rejected');
  });

  it('leaves no half-created account behind', async () => {
    // The account is created before the send is attempted, so refusing means
    // the row has to be removed — otherwise the address is permanently taken by
    // an account that cannot be activated, and a corrected retry hits
    // "User already exists".
    emailService.sendEmailVerification.mockRejectedValue(permanentRejection());

    await authController.registerUser(req, res);

    expect(User.deleteOne).toHaveBeenCalled();
  });

  it('a retry on the same address is not blocked by the refused attempt', async () => {
    // The consequence of the cleanup above, asserted end to end.
    emailService.sendEmailVerification.mockRejectedValue(permanentRejection());
    await authController.registerUser(req, res);

    // Second attempt, corrected address, mail accepted.
    jest.clearAllMocks();
    User.findOne.mockResolvedValue(null);
    User.create.mockImplementation(async (data) => ({ ...data, _id: 'u-1488b' }));
    emailService.sendEmailVerification.mockResolvedValue(true);
    const req2 = httpMocks.createRequest({ method: 'POST', url: '/api/v1/auth/register' });
    req2.body = { ...VALID_BODY, email: 'ada@example.com' };
    const res2 = httpMocks.createResponse();

    await authController.registerUser(req2, res2);

    expect(res2.statusCode).toBe(201);
  });
});

describe('#1488 item 2 — the #514/#851 fallback is untouched for TRANSIENT failures', () => {
  beforeEach(() => {
    req.body = { ...VALID_BODY, email: 'ada@example.com' };
  });

  it('still activates the account on a timeout', async () => {
    // The must-not-regress half. #514 established that stranding an account
    // whose address IS deliverable is worse than letting it in, and a timeout
    // says nothing about deliverability.
    emailService.sendEmailVerification.mockRejectedValue(transientFailure());

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(201);
    expect(body().verificationStatus).toBe('send_failed');
    expect(body().token).toBeTruthy();
  });

  it('still reports send_failed, not address_rejected, on a transient failure', async () => {
    // The two must stay distinguishable, which is item (1)'s principle applied
    // to the new state rather than abandoned for it.
    emailService.sendEmailVerification.mockRejectedValue(transientFailure());

    await authController.registerUser(req, res);

    expect(body().verificationStatus).toBe('send_failed');
    expect(body().verificationStatus).not.toBe('address_rejected');
  });

  it('treats an unflagged error as transient — fails OPEN, deliberately', async () => {
    // A plain Error carries no permanence signal. Defaulting it to "permanent"
    // would refuse signups on any unrecognised failure, which is a far wider
    // behaviour change than this issue asks for and the opposite of #514's
    // conclusion. Only an explicit permanent flag refuses.
    emailService.sendEmailVerification.mockRejectedValue(new Error('something unexpected'));

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(201);
    expect(body().verificationStatus).toBe('send_failed');
  });

  it('still reports sent when the mail goes out', async () => {
    emailService.sendEmailVerification.mockResolvedValue(true);

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(201);
    expect(body().verificationStatus).toBe('sent');
  });

  it('still reports not_required when no provider is configured', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_PASS;

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(201);
    expect(body().verificationStatus).toBe('not_required');
    // A permanent rejection cannot occur when nothing is ever sent.
    expect(emailService.sendEmailVerification).not.toHaveBeenCalled();
  });
});
