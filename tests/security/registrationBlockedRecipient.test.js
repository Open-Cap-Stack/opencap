'use strict';

/**
 * Issue #1488 residual, introduced AFTER item (2) shipped: a recipient the
 * #2138/#2139 gate refuses must not auto-activate the account either.
 *
 * WHAT HAPPENED. The two fixes are each correct and were written against each
 * other's absence:
 *
 *   - #2136 (#1488 item 2) taught `registerUser` to refuse a signup when
 *     `emailService.send` throws with `permanentRejection`, and to keep the
 *     #514/#851 activate-anyway fallback for everything else. "Everything else"
 *     was, at that moment, transport failures only — a timeout, a reset, a 4xx.
 *   - #2139 then added a recipient gate at `send()`'s chokepoint that refuses a
 *     clearly-test-shaped address BEFORE the transport is touched, throwing with
 *     `err.testRecipientRefused = true`.
 *
 * A gate refusal is therefore a throw that carries NO `permanentRejection`, so
 * it lands in the transient branch and takes the fallback: the account is
 * activated, `emailVerified: true` is written, a usable 24h JWT is issued, and
 * the response says `verificationStatus: 'send_failed'`.
 *
 * Reproduced against the real `emailService` with NODE_ENV=production and a
 * RESEND_API_KEY set:
 *
 *     blockedRecipientReason('ocs-probe-1@ainative.studio')  -> BLOCKED
 *     sendEmailVerification(...)  -> THREW
 *        testRecipientRefused = true | permanentRejection = false
 *        => authController branch: AUTO-ACTIVATE + send_failed
 *
 * WHY IT IS THE PERMANENT CASE, NOT THE TRANSIENT ONE. The whole of item (2)
 * turns on one question — will this address ever be deliverable? A gate refusal
 * answers that more definitively than a 550 does. A 550 is the remote server's
 * opinion, and #2139's own reasoning notes an unrecognised rejection might not
 * repeat; a gate refusal is OUR OWN deterministic decision, taken before the
 * transport is touched, and it will return the identical answer on every future
 * attempt because it is a pure function of the address. There is no mailbox to
 * strand, so the fallback's justification inverts exactly as it does for a 550.
 *
 * And the fallback is worse here than for a 550, because the gate exists
 * precisely to stop invented mailboxes from being contacted — so it is
 * guaranteed that nobody can receive the verification mail, while the account
 * is handed a working token anyway.
 *
 * WHY THIS IS NOT A THEORETICAL PATH. #2138 was filed because ~8 such addresses
 * reached the shared Resend account in one session. Every one of those probes
 * that went through registration would, after #2139, now receive an active
 * account and a usable JWT instead of a bounce — which is #1488's original
 * finding ("register an account at an address you do not control and receive an
 * immediately-usable token") reappearing through a different door.
 *
 * SCOPE. The gate is deliberately narrow and that narrowness is what keeps this
 * fix safe: a plus-addressed inbox and an ordinary address are never blocked, so
 * no real user's signup is refused by this change. Verified in-suite below
 * rather than asserted, because core#11165 is the precedent where a loose
 * recipient pattern silently swallowed nine real users' mail.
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
  email: 'ocs-probe-1@ainative.studio',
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

/** A refusal exactly as #2139's recipient gate throws it. */
const blockedRecipient = () => {
  const err = new Error(
    'Refused to send "Verify your email" to ocs-probe-1@ainative.studio — '
    + '"ocs-probe-1" is a test-harness mailbox shape on our own domain ainative.studio.'
  );
  err.testRecipientRefused = true;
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
  req.body = { ...VALID_BODY };

  User.findOne.mockResolvedValue(null);
  User.create.mockImplementation(async (data) => ({ ...data, _id: 'u-1488r' }));
  User.findOneAndUpdate.mockImplementation(async (_f, update) => ({ ...update }));
});

afterAll(() => {
  process.env = { ...ORIGINAL_ENV };
});

const activationWrites = () => User.findOneAndUpdate.mock.calls
  .map((c) => c[1])
  .filter((u) => u && (u.status === 'active' || u.emailVerified === true));

describe('#1488 residual — a gate-refused recipient does not auto-activate', () => {
  it('answers 400, not 201', async () => {
    emailService.sendEmailVerification.mockRejectedValue(blockedRecipient());

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(400);
  });

  it('issues no token for a mailbox the gate guarantees nobody will receive', async () => {
    emailService.sendEmailVerification.mockRejectedValue(blockedRecipient());

    await authController.registerUser(req, res);

    expect(body().token).toBeFalsy();
  });

  it('does NOT write status:active / emailVerified:true', async () => {
    emailService.sendEmailVerification.mockRejectedValue(blockedRecipient());

    await authController.registerUser(req, res);

    expect(activationWrites()).toEqual([]);
  });

  it('removes the row, so a corrected retry is not met with "User already exists"', async () => {
    // Same reasoning as item (2): the account is created before the send is
    // attempted, so refusing without cleanup leaves the address permanently
    // claimed by an account that can never be activated.
    emailService.sendEmailVerification.mockRejectedValue(blockedRecipient());

    await authController.registerUser(req, res);

    expect(User.deleteOne).toHaveBeenCalledTimes(1);
  });

  it('is attributable from the response, not only from the logs', async () => {
    // Item (1)'s whole point: a caller must be able to tell WHICH refusal this
    // was. A gate block is not an invalid address the user can retype — it is
    // our own policy — so it must not be reported as `address_rejected`.
    emailService.sendEmailVerification.mockRejectedValue(blockedRecipient());

    await authController.registerUser(req, res);

    expect(body().verificationStatus).toBe('recipient_blocked');
    expect(body().success).toBe(false);
  });

  it('still refuses when cleanup itself fails, rather than 500ing', async () => {
    emailService.sendEmailVerification.mockRejectedValue(blockedRecipient());
    User.deleteOne.mockRejectedValue(new Error('zerodb unreachable'));

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(400);
    expect(body().token).toBeFalsy();
  });
});

describe('#1488 residual — the #514/#851 fallback is untouched', () => {
  it('a TRANSIENT failure still activates and still issues a token', async () => {
    // The regression guard. Narrowing this fix to the gate flag must not
    // broaden into "any send failure refuses the signup", which is the opposite
    // of #514's conclusion and a far wider behaviour change than #1488 asks
    // for.
    emailService.sendEmailVerification.mockRejectedValue(transientFailure());

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(201);
    expect(body().token).toBeTruthy();
    expect(body().verificationStatus).toBe('send_failed');
    expect(activationWrites().length).toBeGreaterThan(0);
  });

  it('a successful send is unaffected', async () => {
    emailService.sendEmailVerification.mockResolvedValue(true);

    await authController.registerUser(req, res);

    expect(res.statusCode).toBe(201);
    expect(body().verificationStatus).toBe('sent');
  });
});

describe('#1488 residual — the gate is narrow, so no real signup is refused', () => {
  // Driving the REAL emailService predicate, not the mocked module, because the
  // safety of this fix rests entirely on the gate's narrowness. core#11165 is
  // the precedent: a pattern that matched `test` loosely swallowed nine real
  // users' password resets.
  const { blockedRecipientReason } = jest.requireActual('../../services/emailService');

  it.each([
    ['real.user@gmail.com'],
    ['ada.lovelace@acme.com'],
    ['kate.probert@acme.com'],
    ['dev+probe@ainative.studio'],
    ['toby+test1@opencapstack.com'],
  ])('allows %s', (addr) => {
    expect(blockedRecipientReason(addr)).toBeNull();
  });

  it.each([
    ['ocs-probe-1@ainative.studio'],
    ['qa.probe@opencapstack.com'],
    ['throwaway@mailinator.com'],
  ])('blocks %s', (addr) => {
    expect(blockedRecipientReason(addr)).toBeTruthy();
  });
});
