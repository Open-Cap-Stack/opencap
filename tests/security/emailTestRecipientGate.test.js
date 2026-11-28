'use strict';

/**
 * Issue #2138 — outbound mail has no test/disposable-recipient gate, so QA
 * probes hard-bounce on the shared Resend account.
 *
 * The shared Resend suppression list carries ~8 OpenCapStack-originated hard
 * bounces from the 2026-11-26/27 QA session: `ocs1825probe@opencapstack.com`,
 * `test1..3+toby@opencapstack.com`, `ocs-probe-*@ainative.studio`, and so on.
 * Hard-bounce rate is a sending-reputation signal against the shared
 * `ainative.studio` domain — the same domain core's password resets depend on.
 * Core gates its sends through `is_bot_or_test_email()`; this repo had no
 * equivalent anywhere in `services/emailService.js`, `utils/`, or
 * `middleware/`.
 *
 * TWO failure modes bound this gate from both sides, and the tests below are
 * deliberately written so that neither can be traded for the other:
 *
 *  (a) NO gate — the #2138 bounces. Covered by the "refuses" cases.
 *  (b) An OVER-BROAD gate — core#11165, where a regex that matched "test"
 *      loosely silently ate 9 real gmail users' password resets. Covered by
 *      the "must still send" negative controls, which are the more important
 *      half of this suite: a dropped real reset is worse than a bounce.
 *      Plus-addressed real inboxes (`*+developer@ainative.studio`,
 *      `*+toby@opencapstack.com`) are this project's own QA convention — they
 *      DELIVER, and they must keep delivering.
 *
 * And the #11165 lesson about HOW it fails: a refusal must be loud and must
 * reach the caller. #1900/#1917 fixed `send()` so a non-delivery throws rather
 * than resolving success-shaped; a gate refusal is a non-delivery and takes the
 * same exit. Anything that returns normally here would re-open #1900 from a new
 * direction — `verificationStatus: 'sent'` for mail that was never handed to
 * the transport.
 */

// ─── Helpers ──────────────────────────────────────────────────────────────────

const ENV_KEYS = [
  'RESEND_API_KEY', 'EMAIL_PASS', 'EMAIL_FROM',
  'EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER', 'FRONTEND_URL',
  'NODE_ENV', 'EMAIL_BLOCKED_RECIPIENT_PATTERNS',
];

/**
 * Load emailService with nodemailer replaced. Same module-registry pinning as
 * tests/security/emailDeliveryRejectionSurfaced.test.js (#1900) and for the
 * same reason documented there: emailService resolves its transport at SEND
 * time, so a `jest.spyOn` installed around the require is gone by then and the
 * suite silently tests the live Resend endpoint instead of this repo's code.
 *
 * Defaults to NODE_ENV=production because that is the environment the gate is
 * scoped to — a local or CI harness sending to its own throwaway mailbox is
 * not the problem #2138 describes.
 */
function loadService(env = {}) {
  const saved = {};
  ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; });
  Object.assign(process.env, {
    NODE_ENV: 'production',
    RESEND_API_KEY: 'test-key',
    ...env,
  });

  // Resolves as a fully accepted send, so a test that reaches the transport
  // succeeds for the right reason and any failure is attributable to the gate.
  const sendMailMock = jest.fn((opts) => Promise.resolve({
    accepted: [opts.to],
    rejected: [],
    messageId: '<accepted@resend>',
  }));

  jest.resetModules();
  jest.doMock('nodemailer', () => ({
    createTransport: jest.fn(() => ({ sendMail: sendMailMock })),
  }));

  return {
    emailService: require('../../services/emailService'),
    sendMailMock,
    restoreEnv: () => {
      ENV_KEYS.forEach((k) => {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      });
    },
  };
}

let restoreEnv = () => {};
let errorSpy;
let logSpy;

beforeEach(() => {
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  restoreEnv();
  restoreEnv = () => {};
  jest.restoreAllMocks();
  jest.resetModules();
  jest.dontMock('nodemailer');
});

const resetArgs = (to) => ({ to, resetUrl: 'https://opencapstack.com/reset/tok' });
const verifyArgs = (to) => ({
  to,
  firstName: 'QA',
  verificationUrl: 'https://opencapstack.com/verify-email/tok',
});

// ─── 1. Positive controls: the addresses that actually hard-bounced ──────────

describe('refuses the test-shaped recipients that bounced in #2138', () => {
  /**
   * Every address here is drawn from the real Resend suppression list in the
   * issue, so a regression is measured against mail that genuinely bounced
   * rather than against an invented shape.
   */
  const BOUNCED = [
    'ocs1825probe@opencapstack.com',
    'ocs-probe-1126@ainative.studio',
    'ocs-probe-adversarial@ainative.studio',
    'probe@opencapstack.com',
    'qa-probe-7@opencapstack.com',
  ];

  it.each(BOUNCED)('refuses %s instead of handing it to the transport', async (to) => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs(to)))
      .rejects.toThrow(/test|probe|disposable|blocked/i);

    // The point of the gate: nothing reaches Resend, so nothing can bounce.
    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });

  it('refuses known disposable domains', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    for (const to of [
      'anything@mailinator.com',
      'anything@temp-mail.org',
      'x@guerrillamail.com',
      'x@yopmail.com',
      'x@10minutemail.com',
      'x@trashmail.com',
      'x@sharklasers.com',
      'x@dispostable.com',
    ]) {
      await expect(loaded.emailService.sendPasswordReset(resetArgs(to)))
        .rejects.toThrow(/disposable|test|blocked/i);
    }
    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });

  it('refuses a disposable domain regardless of case and surrounding whitespace', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    for (const to of ['  X@MailInator.COM  ', 'Probe@OpenCapStack.com']) {
      await expect(loaded.emailService.sendPasswordReset(resetArgs(to))).rejects.toThrow();
    }
    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });

  it('refuses a subdomain of a disposable domain', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs('x@mail.mailinator.com')))
      .rejects.toThrow();
    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });

  it('applies at the chokepoint, so every send path is gated', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;
    const { emailService } = loaded;
    const to = 'ocs1825probe@opencapstack.com';

    await expect(emailService.sendPasswordReset(resetArgs(to))).rejects.toThrow();
    await expect(emailService.sendEmailVerification(verifyArgs(to))).rejects.toThrow();
    await expect(emailService.sendWelcome({ to, firstName: 'X', role: 'employee' }))
      .rejects.toThrow();
    await expect(emailService.sendEmployeeInvite({
      to, firstName: 'X', companyName: 'Co', inviteToken: 't',
    })).rejects.toThrow();

    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });
});

// ─── 2. The #11165 contract: a refusal is LOUD and VISIBLE ───────────────────

describe('a refusal is loud and reaches the caller (#11165, #1900/#1917)', () => {
  const to = 'ocs1825probe@opencapstack.com';

  it('throws rather than returning success-shaped — the #1900/#1917 contract', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    // `.rejects` rather than inspecting a return value: a resolved call is
    // indistinguishable from a delivered one to every caller in this repo,
    // which is exactly the #1900 bug.
    await expect(loaded.emailService.sendPasswordReset(resetArgs(to))).rejects.toThrow();
  });

  it('names the refused recipient and the reason in the error', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    const err = await loaded.emailService
      .sendPasswordReset(resetArgs(to)).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain(to);
    expect(err.message).toMatch(/test|probe|disposable|blocked/i);
  });

  it('carries a machine-readable flag so a caller can branch without parsing prose', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    const err = await loaded.emailService
      .sendPasswordReset(resetArgs(to)).catch((e) => e);

    // Same rationale as #1488 item 2's `permanentRejection`: a flag survives
    // rewording, `message.includes(...)` does not.
    expect(err.testRecipientRefused).toBe(true);
  });

  it('logs the refusal at error level, naming the recipient', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs(to))).rejects.toThrow();

    // core#11165's actual cost was not the drop, it was that the drop left no
    // trace, so nine users' missing resets took days to attribute.
    const logged = errorSpy.mock.calls.map((a) => a.join(' ')).join('\n');
    expect(logged).toContain(to);
    expect(logged).toMatch(/refus|block/i);
  });

  it('never claims a successful send for a refused recipient', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs(to))).rejects.toThrow();

    const claimedSent = logSpy.mock.calls.some((a) => String(a[0]).includes('[Email] Sent'));
    expect(claimedSent).toBe(false);
  });
});

// ─── 3. NEGATIVE CONTROLS — the core#11165 half, and the important one ───────

describe('must still send: plus-addressed real inboxes (the QA convention)', () => {
  /**
   * These are the addresses the issue explicitly names as legitimate and
   * deliverable. They are also the exact shape core#11165's over-broad regex
   * destroyed. If any assertion in this block goes red, the gate is too wide
   * and must be narrowed, never widened to accommodate a new probe shape.
   */
  const MUST_DELIVER = [
    'developer+ocs2138@ainative.studio',
    'toby+ocs2138@opencapstack.com',
    'developer+test@ainative.studio',
    'toby+probe@opencapstack.com',
    'developer+qa.adversarial@ainative.studio',
    'toby+test1@opencapstack.com',
  ];

  it.each(MUST_DELIVER)('delivers %s', async (to) => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs(to))).resolves.not.toThrow();
    expect(loaded.sendMailMock).toHaveBeenCalledTimes(1);
    expect(loaded.sendMailMock.mock.calls[0][0].to).toBe(to);
  });

  it('delivers a plus-addressed gmail inbox — core#11165 ate nine of these', async () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    // Note this exact address appears on the #2138 suppression list, and it is
    // STILL not the gate's business: a real person's gmail plus-address is a
    // deliverable mailbox. Gating it is the #11165 mistake, and the bounce it
    // caused belongs to the QA convention fix the issue asks for in docs, not
    // to a regex.
    await expect(
      loaded.emailService.sendPasswordReset(resetArgs('qa.adversarial.test+ocs1126@gmail.com'))
    ).resolves.not.toThrow();
    expect(loaded.sendMailMock).toHaveBeenCalledTimes(1);
  });
});

describe('must still send: ordinary real recipients', () => {
  const MUST_DELIVER = [
    'toby@opencapstack.com',
    'developer@ainative.studio',
    'jane.doe@gmail.com',
    // Substring traps. Each contains a gate keyword inside an ordinary name,
    // and each belongs to a plausible real person or company.
    'protests@gmail.com',          // contains "test"
    'contest@example.com',         // contains "test"
    'testa.ngelo@gmail.com',       // starts "test"
    'probert@gmail.com',           // contains "probe"
    'kate.probert@acme.com',       // contains "probe"
    'accounts@testudo-capital.com', // "test" in a real company domain
    'ops@mailinator-partners.com', // disposable name as a prefix of a real domain
    'cfo@notmailinator.com',       // disposable name as a suffix of a real domain
    'qa@ainative.studio',          // a real shared QA mailbox on our own domain
    'test@ainative.studio',        // a real shared mailbox whose name is "test"
  ];

  it.each(MUST_DELIVER)('delivers %s', async (to) => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs(to))).resolves.not.toThrow();
    expect(loaded.sendMailMock).toHaveBeenCalledTimes(1);
  });
});

// ─── 4. Scope: production only, and no interference with other outcomes ─────

describe('scope', () => {
  it('does not gate outside production — local and CI harnesses still send', async () => {
    for (const NODE_ENV of ['development', 'test', undefined]) {
      const loaded = loadService(NODE_ENV === undefined ? { NODE_ENV: '' } : { NODE_ENV });
      restoreEnv = loaded.restoreEnv;

      await expect(
        loaded.emailService.sendPasswordReset(resetArgs('ocs1825probe@opencapstack.com'))
      ).resolves.not.toThrow();
      expect(loaded.sendMailMock).toHaveBeenCalledTimes(1);

      restoreEnv();
      restoreEnv = () => {};
    }
  });

  it('leaves the no-provider skip path alone', async () => {
    const loaded = loadService({ RESEND_API_KEY: '' });
    restoreEnv = loaded.restoreEnv;

    // Without a key there is no send to refuse and nothing can bounce; the
    // pre-existing graceful skip (#1938) must not become a throw.
    await expect(
      loaded.emailService.sendPasswordReset(resetArgs('ocs1825probe@opencapstack.com'))
    ).resolves.not.toThrow();
    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });

  it('still surfaces a transport rejection for an allowed recipient (#1900 intact)', async () => {
    const saved = {};
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; });
    process.env.NODE_ENV = 'production';
    process.env.RESEND_API_KEY = 'test-key';
    restoreEnv = () => ENV_KEYS.forEach((k) => {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    });

    jest.resetModules();
    jest.doMock('nodemailer', () => ({
      createTransport: jest.fn(() => ({
        sendMail: jest.fn((opts) => Promise.resolve({
          accepted: [],
          rejected: [opts.to],
          rejectedErrors: [{ recipient: opts.to, responseCode: 550, response: "550 Invalid 'to' field" }],
        })),
      })),
    }));
    const emailService = require('../../services/emailService');

    const err = await emailService
      .sendPasswordReset(resetArgs('developer+ok@ainative.studio')).catch((e) => e);

    expect(err.message).toMatch(/refused/i);
    // A transport rejection is NOT a gate refusal; the two must stay
    // distinguishable or the logs cannot tell a bounce from a block.
    expect(err.testRecipientRefused).toBeUndefined();
  });
});

// ─── 5. Configurable extras ──────────────────────────────────────────────────

describe('EMAIL_BLOCKED_RECIPIENT_PATTERNS', () => {
  it('refuses an operator-configured extra domain', async () => {
    const loaded = loadService({
      EMAIL_BLOCKED_RECIPIENT_PATTERNS: 'loadtest.example.com, another.invalid',
    });
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs('x@loadtest.example.com')))
      .rejects.toThrow(/blocked|disposable|test/i);
    await expect(loaded.emailService.sendPasswordReset(resetArgs('y@another.invalid')))
      .rejects.toThrow();
    expect(loaded.sendMailMock).not.toHaveBeenCalled();
  });

  it('refuses an operator-configured exact address without touching its neighbours', async () => {
    const loaded = loadService({
      EMAIL_BLOCKED_RECIPIENT_PATTERNS: 'smoke-run@opencapstack.com',
    });
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs('smoke-run@opencapstack.com')))
      .rejects.toThrow();
    // An entry is a domain or an exact address, never a substring: a config
    // typo must not silently widen into real mailboxes.
    await expect(loaded.emailService.sendPasswordReset(resetArgs('smoke-runner@opencapstack.com')))
      .resolves.not.toThrow();
    expect(loaded.sendMailMock).toHaveBeenCalledTimes(1);
  });

  it('ignores blank and malformed entries rather than blocking everything', async () => {
    const loaded = loadService({ EMAIL_BLOCKED_RECIPIENT_PATTERNS: ' , ,,  ' });
    restoreEnv = loaded.restoreEnv;

    await expect(loaded.emailService.sendPasswordReset(resetArgs('toby@opencapstack.com')))
      .resolves.not.toThrow();
    expect(loaded.sendMailMock).toHaveBeenCalledTimes(1);
  });
});

// ─── 6. The predicate itself, exported for reuse and for exact assertions ────

describe('isBlockedTestRecipient', () => {
  it('is exported so other send paths can ask the same question', () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;
    expect(typeof loaded.emailService.isBlockedTestRecipient).toBe('function');
  });

  it('answers false for anything unparseable rather than blocking it', () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;
    const { isBlockedTestRecipient } = loaded.emailService;

    // Fail OPEN on a shape it does not understand. A gate that blocks what it
    // cannot parse is core#11165 again; `send()` and the transport already
    // reject genuinely invalid addresses loudly.
    for (const bad of [undefined, null, '', 'not-an-email', 'a@', '@b.com', 42, {}]) {
      expect(isBlockedTestRecipient(bad)).toBe(false);
    }
  });

  it('gives a human reason for a block, for the log line', () => {
    const loaded = loadService();
    restoreEnv = loaded.restoreEnv;
    const { blockedRecipientReason } = loaded.emailService;

    expect(blockedRecipientReason('x@mailinator.com')).toMatch(/disposable/i);
    expect(blockedRecipientReason('ocs1825probe@opencapstack.com')).toMatch(/probe|harness/i);
    expect(blockedRecipientReason('toby+probe@opencapstack.com')).toBe(null);
  });
});
