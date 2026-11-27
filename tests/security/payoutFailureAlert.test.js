'use strict';

/**
 * Issue #1985 — the Stripe Connect payout-failure alert, and the vacuous test
 * that let it survive.
 *
 * `handlePayoutFailed` called `emailService.sendAlert(...)` behind
 * `typeof emailService.sendAlert === 'function'`, against a module that
 * defines no `sendAlert`. The guard evaluated false on every `payout.failed`
 * event, so the alert about real money failing to reach someone's bank
 * account was unreachable by construction and had never fired.
 *
 * WHY THIS FILE EXISTS RATHER THAN MORE CASES IN tests/stripeConnectWebhook.test.js
 *
 * That suite already had two cases naming this behaviour — `'should log error
 * and attempt email alert gracefully'` and `'should handle payout.failed event
 * without error'` — and BOTH passed with the entire alert block deleted.
 * Measured, not assumed: removing the whole `try { ... } catch { ... }` from
 * `handlePayoutFailed` left that file at 12/12 green. The first case asserts
 * only the `console.error` on the line BEFORE the alert block; the second
 * asserts only the `200 {received:true}` the handler returns before
 * dispatching at all. Neither can distinguish a working alert from no alert,
 * which is precisely how a zero-definition call survived code review and a
 * test suite that appeared to cover it.
 *
 * So the contract here is: every case below must FAIL if the send is removed,
 * and the file lives in tests/security/ because "a money-movement alert that
 * cannot fire" is the same silent-failure class as #1900's silent email
 * delivery, not a controller unit-test concern.
 *
 * The cases drive the ONE real I/O boundary — `nodemailer.createTransport` —
 * rather than mocking `emailService` itself. #1983 and #1963 both record what
 * a service-level mock costs: a spy the code under test never reaches passes
 * vacuously, and asserting `toBeDefined()` on it would have left that green
 * and worthless. Mocking nodemailer means the real `sendOperatorAlert`, the
 * real recipient resolution, the real `send()` and the real #1900
 * accepted/rejected handling all execute.
 */

const nodemailer = require('nodemailer');

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

jest.mock('../../services/stripeService', () => ({
  constructEvent: jest.fn(),
  getStripe: jest.fn()
}));

jest.mock('../../models/User', () => ({ find: jest.fn() }));

const {
  handlePayoutFailed
} = require('../../controllers/stripeConnectWebhookController');
const emailService = require('../../services/emailService');

/** A `payout.failed` event shaped the way Stripe actually sends one. */
function payoutFailedEvent(overrides = {}) {
  return {
    type: 'payout.failed',
    data: {
      object: {
        id: 'po_1Q2failed',
        amount: 24975,
        currency: 'usd',
        destination: 'acct_1Qaccountant',
        failure_code: 'account_closed',
        failure_message: 'The bank account has been closed.',
        ...overrides
      }
    }
  };
}

describe('#1985 payout-failure operator alert', () => {
  let sendMail;
  let errorSpy;
  let warnSpy;
  let logSpy;
  const savedEnv = {};

  beforeEach(() => {
    jest.clearAllMocks();

    for (const key of ['OPS_ALERT_EMAIL', 'EMAIL_PASS', 'RESEND_API_KEY', 'EMAIL_FROM']) {
      savedEnv[key] = process.env[key];
    }
    // A credential must be present or `send()` skips with a warning before it
    // ever reaches the transport (emailService.js:189) — correct behaviour for
    // local dev, but it would make every case below pass for the wrong reason.
    process.env.EMAIL_PASS = 're_test_key';
    process.env.OPS_ALERT_EMAIL = 'ops@opencapstack.com';

    // Resend reports `accepted`/`rejected`; #1900's send() reads both.
    sendMail = jest.fn().mockResolvedValue({
      messageId: 'msg_1',
      accepted: ['ops@opencapstack.com'],
      rejected: []
    });
    nodemailer.createTransport.mockReturnValue({ sendMail, close: jest.fn() });

    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
  });

  // ─── The defect itself ─────────────────────────────────────────────────────

  it('actually sends mail when a payout fails', async () => {
    await handlePayoutFailed(payoutFailedEvent());

    // The assertion the old suite was missing. Before the fix this is 0:
    // the `typeof` guard skipped the block and nothing reached a transport.
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('addresses the alert to the configured operator address', async () => {
    process.env.OPS_ALERT_EMAIL = 'payouts-oncall@opencapstack.com';

    await handlePayoutFailed(payoutFailedEvent());

    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'payouts-oncall@opencapstack.com' })
    );
  });

  it('sends from the sender emailService resolves, not a second copy of it', async () => {
    // #1938: the sender is defined in exactly one place. If this alert path
    // grew its own `from`, the preflight would report on a different sender
    // than this actually uses — the drift that fix exists to prevent.
    process.env.EMAIL_FROM = 'alerts@opencapstack.com';

    await handlePayoutFailed(payoutFailedEvent());

    const [[payload]] = sendMail.mock.calls;
    expect(payload.from).toBe(emailService.resolveFrom());
    expect(payload.from).toBe('alerts@opencapstack.com');
  });

  it('carries the payout id and Stripe failure reason into the message', async () => {
    await handlePayoutFailed(
      payoutFailedEvent({
        id: 'po_specific_id',
        failure_message: 'Account frozen by issuing bank'
      })
    );

    const [[payload]] = sendMail.mock.calls;
    // Asserted on the real payload the transport receives, not on a
    // reconstruction of what the template ought to produce.
    expect(payload.subject).toContain('po_specific_id');
    expect(payload.html).toContain('Account frozen by issuing bank');
    expect(payload.html).toContain('acct_1Qaccountant');
  });

  it('still logs the payout.failed line, so log-based triage is unchanged', async () => {
    await handlePayoutFailed(payoutFailedEvent());

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('payout.failed')
    );
  });

  // ─── The guard against re-introducing the silence ──────────────────────────

  it('does NOT swallow an unconfigured alert address — it says the alert was lost', async () => {
    delete process.env.OPS_ALERT_EMAIL;

    await handlePayoutFailed(payoutFailedEvent({ id: 'po_no_recipient' }));

    expect(sendMail).not.toHaveBeenCalled();

    // The whole point. `if (!recipients.length) return;` would reproduce #1985
    // one layer along: no alert and no signal. A deployment with no alert
    // address must be visible in logs.
    const lines = errorSpy.mock.calls.map((c) => c.join(' '));
    expect(lines.some((l) => l.includes('ALERT NOT SENT'))).toBe(true);
    expect(lines.some((l) => l.includes('po_no_recipient'))).toBe(true);
    expect(lines.some((l) => l.includes('OPS_ALERT_EMAIL'))).toBe(true);
  });

  it('reports a transport failure at error level, naming the lost alert', async () => {
    sendMail.mockRejectedValue(new Error('EAUTH: invalid API key'));

    await handlePayoutFailed(payoutFailedEvent({ id: 'po_transport_down' }));

    const lines = errorSpy.mock.calls.map((c) => c.join(' '));
    expect(lines.some((l) => l.includes('ALERT NOT SENT'))).toBe(true);
    expect(lines.some((l) => l.includes('po_transport_down'))).toBe(true);
    // At `error`, not `warn`. A dropped payout alert logged at warn is the
    // same invisibility the issue is about — it has to be greppable as a
    // failure, and distinguishable from "no payout failed".
    const warnLines = warnSpy.mock.calls.map((c) => c.join(' '));
    expect(warnLines.some((l) => l.includes('ALERT NOT SENT'))).toBe(false);
  });

  it('does not throw out of the handler when mail fails', async () => {
    // Stripe has already been answered 200 by the time this runs, so throwing
    // buys nothing and risks the handler. The catch stays; only its
    // visibility changed.
    sendMail.mockRejectedValue(new Error('connection refused'));

    await expect(handlePayoutFailed(payoutFailedEvent())).resolves.toBeUndefined();
  });

  it('treats an all-recipients-rejected send as a failure, per #1900', async () => {
    // A resolved sendMail with empty `accepted` is NOT a delivery. This is the
    // exact shape that made #1900 report success while delivering nothing, and
    // an alert path that re-swallowed it would be #1985 again with extra steps.
    sendMail.mockResolvedValue({
      messageId: 'msg_2',
      accepted: [],
      rejected: ['ops@opencapstack.com'],
      rejectedErrors: [
        { recipient: 'ops@opencapstack.com', response: "550 Invalid 'to' field" }
      ]
    });

    await handlePayoutFailed(payoutFailedEvent({ id: 'po_all_rejected' }));

    const lines = errorSpy.mock.calls.map((c) => c.join(' '));
    expect(lines.some((l) => l.includes('ALERT NOT SENT'))).toBe(true);
    expect(lines.some((l) => l.includes('po_all_rejected'))).toBe(true);
  });

  // ─── The method actually exists now, which is what #1985 reported ──────────

  it('exposes sendOperatorAlert, the method the controller calls', () => {
    // #1985 was a call to a method defined nowhere. A direct assertion that
    // the name resolves is cheap and fails loudly if it is ever renamed on one
    // side only — the shape of the original bug.
    expect(typeof emailService.sendOperatorAlert).toBe('function');
    expect(typeof emailService.resolveOperatorAlertRecipients).toBe('function');
  });

  it('no longer references a sendAlert that does not exist', () => {
    const src = require('fs').readFileSync(
      require('path').resolve(__dirname, '../../controllers/stripeConnectWebhookController.js'),
      'utf8'
    );
    // Allowed in the explanatory comment, but not as a call.
    expect(src).not.toMatch(/emailService\.sendAlert\s*\(/);
    // And the module it used to reach for is no longer required here at all:
    // it is three 409A templates and was never the right home for this.
    expect(src).not.toContain("require('../services/valuation409AEmailService')");
  });
});

describe('#1985 sendOperatorAlert, directly', () => {
  let sendMail;
  let errorSpy;
  let warnSpy;
  let logSpy;
  const savedEnv = {};

  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of ['OPS_ALERT_EMAIL', 'EMAIL_PASS', 'RESEND_API_KEY']) {
      savedEnv[key] = process.env[key];
    }
    process.env.EMAIL_PASS = 're_test_key';
    process.env.OPS_ALERT_EMAIL = 'ops@opencapstack.com';

    sendMail = jest.fn().mockResolvedValue({
      messageId: 'm',
      accepted: ['ops@opencapstack.com'],
      rejected: []
    });
    nodemailer.createTransport.mockReturnValue({ sendMail, close: jest.fn() });
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('throws rather than returning quietly with no recipient configured', async () => {
    delete process.env.OPS_ALERT_EMAIL;

    await expect(
      emailService.sendOperatorAlert({ subject: 'Something broke', message: 'details' })
    ).rejects.toThrow(/OPS_ALERT_EMAIL/);
  });

  it('fans out to every configured address rather than one joined header', async () => {
    process.env.OPS_ALERT_EMAIL = 'a@opencapstack.com, b@opencapstack.com';
    sendMail.mockImplementation(({ to }) =>
      Promise.resolve({ messageId: 'm', accepted: [to], rejected: [] })
    );

    await emailService.sendOperatorAlert({ subject: 'S', message: 'M' });

    expect(sendMail).toHaveBeenCalledTimes(2);
    const recipients = sendMail.mock.calls.map(([p]) => p.to);
    expect(recipients).toEqual(['a@opencapstack.com', 'b@opencapstack.com']);
  });

  it('survives one bad address when another is deliverable', async () => {
    // Matching sendAccountantQueueNotification: one refused address must not
    // take down the alert to everyone else.
    process.env.OPS_ALERT_EMAIL = 'bad@invalid, good@opencapstack.com';
    sendMail.mockImplementation(({ to }) =>
      to === 'bad@invalid'
        ? Promise.resolve({ messageId: 'm', accepted: [], rejected: [to] })
        : Promise.resolve({ messageId: 'm', accepted: [to], rejected: [] })
    );

    await expect(
      emailService.sendOperatorAlert({ subject: 'S', message: 'M' })
    ).resolves.toBeUndefined();

    const lines = errorSpy.mock.calls.map((c) => c.join(' '));
    expect(lines.some((l) => l.includes('partially delivered'))).toBe(true);
  });

  it('throws when no configured address accepted the alert', async () => {
    process.env.OPS_ALERT_EMAIL = 'a@invalid, b@invalid';
    sendMail.mockResolvedValue({ messageId: 'm', accepted: [], rejected: ['x'] });

    await expect(
      emailService.sendOperatorAlert({ subject: 'S', message: 'M' })
    ).rejects.toThrow(/reached no recipient/);
  });

  it('escapes provider-supplied text, which is not ours', async () => {
    // Stripe's `failure_message` and the ids land in an HTML body. Same reason
    // sendCompanyClaimInvite escapes: the values come from outside.
    await emailService.sendOperatorAlert({
      subject: 'S',
      message: '<script>alert(1)</script>',
      detail: { Destination: '<img onerror=x>' }
    });

    const [[payload]] = sendMail.mock.calls;
    expect(payload.html).not.toContain('<script>');
    expect(payload.html).toContain('&lt;script&gt;');
    expect(payload.html).not.toContain('<img onerror');
  });

  it('omits detail rows with no value instead of rendering empty ones', async () => {
    await emailService.sendOperatorAlert({
      subject: 'S',
      message: 'M',
      detail: { Present: 'yes', Missing: undefined, Blank: '', Nulled: null }
    });

    const [[payload]] = sendMail.mock.calls;
    expect(payload.html).toContain('Present');
    expect(payload.html).not.toContain('Missing');
    expect(payload.html).not.toContain('Blank');
    expect(payload.html).not.toContain('Nulled');
  });

  it('renders a zero amount, which is a real value and not an absent one', async () => {
    // The `|| ''` trap this repo keeps paying for (#1873's class): a payout of
    // 0 is a legitimate figure to report, and a falsy-filter would drop it.
    await emailService.sendOperatorAlert({
      subject: 'S',
      message: 'M',
      detail: { Amount: 0 }
    });

    const [[payload]] = sendMail.mock.calls;
    expect(payload.html).toContain('Amount');
    expect(payload.html).toContain('0');
  });

  it('parses the recipient list the same way the sender does', () => {
    process.env.OPS_ALERT_EMAIL = ' a@x.com ,, b@x.com , ';
    expect(emailService.resolveOperatorAlertRecipients()).toEqual([
      'a@x.com',
      'b@x.com'
    ]);

    delete process.env.OPS_ALERT_EMAIL;
    expect(emailService.resolveOperatorAlertRecipients()).toEqual([]);
  });
});
