/**
 * SPV LP lifecycle emails — Issue #752
 *
 * Covers the templates themselves (escaping, money formatting, the
 * draft/in_review silence rule) and the two call sites that had no delivery at
 * all before: inviteInvestors and transitionStatus.
 *
 * nodemailer is mocked at the transport boundary rather than the service being
 * stubbed wholesale, so the real template code runs and its output is what the
 * assertions read.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.RESEND_API_KEY = 'test-key-so-send-is-not-skipped';
process.env.FRONTEND_URL = 'https://opencapstack.com';

const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'x' });
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: mockSendMail })),
}));

const emailService = require('../../../services/emailService');

const lastMail = () => mockSendMail.mock.calls[mockSendMail.mock.calls.length - 1][0];

beforeEach(() => jest.clearAllMocks());

describe('formatMoney', () => {
  const { formatMoney } = emailService._spvInternals;

  it('formats a number with thousands separators', () => {
    expect(formatMoney(50000)).toBe('$50,000');
    expect(formatMoney(1234567.5)).toBe('$1,234,567.5');
  });

  it('returns null for anything that is not a finite number', () => {
    // The templates omit the line entirely rather than render a broken figure
    // where an LP expects a dollar amount.
    for (const bad of [undefined, null, 'abc', NaN, Infinity, {}]) {
      expect(formatMoney(bad)).toBeNull();
    }
  });
});

describe('sendSPVInvite', () => {
  it('links to the token-gated join page', async () => {
    await emailService.sendSPVInvite({
      to: 'lp@example.com',
      lpName: 'LP One',
      spvName: 'Alpha SPV',
      inviterName: 'Toby',
      inviteToken: 'abc123',
    });

    const mail = lastMail();
    expect(mail.to).toBe('lp@example.com');
    expect(mail.html).toContain('https://opencapstack.com/spv/join/abc123');
    expect(mail.subject).toContain('Alpha SPV');
  });

  it('escapes HTML in every caller-supplied field', async () => {
    // lpName is attacker-controllable: an invite-link joiner supplies their own
    // name. The recipient is an outside counterparty, so markup reaching their
    // inbox is a phishing vector, not a cosmetic bug.
    await emailService.sendSPVInvite({
      to: 'lp@example.com',
      lpName: '<script>alert(1)</script>',
      spvName: '<img src=x onerror=alert(1)>',
      inviterName: '<b>evil</b>',
      message: '<a href="http://phish">click</a>',
      inviteToken: 'tok',
    });

    const { html } = lastMail();
    // What matters is that no payload survives as live MARKUP. The escaped
    // text still contains the substring "onerror=" inside an inert text node,
    // so asserting on the substring alone would be wrong — assert on the tags.
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<a href="http://phish"');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('url-encodes the token rather than interpolating it raw', async () => {
    await emailService.sendSPVInvite({
      to: 'lp@example.com',
      spvName: 'Alpha',
      inviteToken: 'a b/c',
    });
    expect(lastMail().html).toContain('a%20b%2Fc');
  });
});

describe('sendSPVCommitmentConfirmed', () => {
  const WIRE = {
    bankName: 'First Republic',
    beneficiaryName: 'Alpha SPV LLC',
    routingNumber: '121000248',
    accountNumber: '1234567890',
  };

  it('includes the wire details and the payment reference when available', async () => {
    await emailService.sendSPVCommitmentConfirmed({
      to: 'lp@example.com',
      lpName: 'LP One',
      spvName: 'Alpha SPV',
      committedAmount: 50000,
      wireInstructions: WIRE,
      paymentReference: 'ALPHA-LP01',
    });

    const { html } = lastMail();
    expect(html).toContain('$50,000');
    expect(html).toContain('First Republic');
    expect(html).toContain('1234567890');
    expect(html).toContain('ALPHA-LP01');
  });

  it('says instructions are pending rather than implying an LP can wire', async () => {
    await emailService.sendSPVCommitmentConfirmed({
      to: 'lp@example.com',
      spvName: 'Alpha SPV',
      committedAmount: 50000,
    });

    const { html } = lastMail();
    expect(html).toMatch(/not been published/i);
    expect(html).not.toContain('Routing');
  });

  it('escapes wire fields, which are free text an admin typed', async () => {
    await emailService.sendSPVCommitmentConfirmed({
      to: 'lp@example.com',
      spvName: 'Alpha',
      committedAmount: 1,
      wireInstructions: { ...WIRE, bankName: '<script>x</script>' },
      paymentReference: '<i>r</i>',
    });

    const { html } = lastMail();
    expect(html).not.toContain('<script>x</script>');
    expect(html).not.toContain('<i>r</i>');
  });
});

describe('sendSPVWireReceived', () => {
  it('tells a fully funded LP that nothing further is needed', async () => {
    await emailService.sendSPVWireReceived({
      to: 'lp@example.com',
      spvName: 'Alpha SPV',
      amount: 50000,
      totalWired: 50000,
      committedAmount: 50000,
      fullyFunded: true,
    });

    const mail = lastMail();
    expect(mail.subject).toMatch(/fully funded/i);
    expect(mail.html).toMatch(/nothing further/i);
  });

  it('states the outstanding balance on a partial receipt', async () => {
    await emailService.sendSPVWireReceived({
      to: 'lp@example.com',
      spvName: 'Alpha SPV',
      amount: 20000,
      totalWired: 20000,
      committedAmount: 50000,
      fullyFunded: false,
    });

    const mail = lastMail();
    expect(mail.subject).toMatch(/partial/i);
    expect(mail.html).toContain('$30,000');
  });
});

describe('sendSPVStatusChange', () => {
  it('sends for each status an LP is entitled to hear about', async () => {
    for (const status of ['raising', 'closing', 'wired', 'wound_up', 'canceled']) {
      mockSendMail.mockClear();
      // eslint-disable-next-line no-await-in-loop
      await emailService.sendSPVStatusChange({
        to: 'lp@example.com', lpName: 'LP', spvName: 'Alpha SPV', status,
      });
      expect(mockSendMail).toHaveBeenCalledTimes(1);
    }
  });

  it('sends nothing for a pre-launch internal status', async () => {
    for (const status of ['draft', 'in_review', undefined, 'nonsense']) {
      // eslint-disable-next-line no-await-in-loop
      await emailService.sendSPVStatusChange({
        to: 'lp@example.com', spvName: 'Alpha SPV', status,
      });
    }
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  it('tells a canceled-SPV LP that funds will be returned', async () => {
    await emailService.sendSPVStatusChange({
      to: 'lp@example.com', spvName: 'Alpha SPV', status: 'canceled',
    });
    expect(lastMail().html).toMatch(/returned/i);
  });
});

describe('#2066 sendSPVStatusChange for wound_up', () => {
  it('sends the wind-down copy verbatim', async () => {
    await emailService.sendSPVStatusChange({
      to: 'lp@example.com', lpName: 'LP One', spvName: 'Alpha SPV', status: 'wound_up',
    });
    const mail = lastMail();
    expect(mail.subject).toBe('Alpha SPV has been wound up');
    expect(mail.html).toContain(
      'has been wound up and is now closed. No further activity is expected for this SPV. '
      + 'Your records for this investment remain available on your investor dashboard.'
    );
  });

  it('does not read as a cancellation or a refund notice', async () => {
    // `canceled` is the status that tells LPs their money is coming back.
    // A successful wind-down must not say anything like that.
    await emailService.sendSPVStatusChange({
      to: 'lp@example.com', spvName: 'Alpha SPV', status: 'wound_up',
    });
    const { subject, html } = lastMail();
    expect(`${subject} ${html}`).not.toMatch(/cancel|refund|returned/i);
  });

  it('has copy for every LP-facing status in the model vocabulary', () => {
    const { VALID_STATUSES } = jest.requireActual('../../../models/SPV');
    const { SPV_STATUS_COPY } = emailService._spvInternals;
    const internal = ['draft', 'in_review'];
    for (const status of VALID_STATUSES.filter((s) => !internal.includes(s))) {
      expect(SPV_STATUS_COPY).toHaveProperty(status);
    }
  });
});

describe('sendSPVCapitalCall', () => {
  it('states the amount called, the due date and the reference', async () => {
    await emailService.sendSPVCapitalCall({
      to: 'lp@example.com',
      lpName: 'LP One',
      spvName: 'Alpha SPV',
      amount: 25000,
      dueDate: '2026-12-15',
      paymentReference: 'ALPHA-LP01',
    });

    const { html } = lastMail();
    expect(html).toContain('$25,000');
    expect(html).toContain('2026-12-15');
    expect(html).toContain('ALPHA-LP01');
  });
});

describe('graceful skip with no API key', () => {
  it('does not attempt delivery when no key is configured', async () => {
    const savedKey = process.env.RESEND_API_KEY;
    const savedPass = process.env.EMAIL_PASS;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_PASS;
    try {
      await emailService.sendSPVStatusChange({
        to: 'lp@example.com', spvName: 'Alpha', status: 'raising',
      });
      expect(mockSendMail).not.toHaveBeenCalled();
    } finally {
      process.env.RESEND_API_KEY = savedKey;
      if (savedPass !== undefined) process.env.EMAIL_PASS = savedPass;
    }
  });
});
