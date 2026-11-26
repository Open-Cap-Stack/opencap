'use strict';

/**
 * Issue #1532 — moving real money took one call, with no confirmation gate.
 *
 * `POST /api/v1/integrations/mercury/payments` validated `recipientId` and
 * `amount > 0`, then sent the payment on the same request. ACH, wire or check —
 * typically irreversible once it clears. `POST /transfers` had the identical
 * shape.
 *
 * The MCP tool `mercury_send_payment` exposed that endpoint to an LLM, and
 * `reconciliation.ts`'s own module comment had already named the gap when it
 * introduced a confirmation convention for cap-table writes:
 *
 *     "THE CONFIRMATION CONVENTION IS NEW. Nothing in this package had one —
 *      mercury_send_payment sends money with no gate at all."
 *
 * WHY BOTH LAYERS, AND WHY NEITHER ALONE IS ENOUGH
 *
 * The MCP schema's `confirm` field is **advisory**: it is a hint a cooperative
 * client respects. Any other caller — a script, curl, a second MCP server, or a
 * model that sets the flag on its own initiative — bypasses it entirely.
 *
 * The endpoint is the only place the requirement is **enforced**. So the schema
 * change makes the gate VISIBLE (the model sees it rather than discovering it
 * by calling and failing) and the endpoint makes it REAL. This suite asserts
 * the enforced half, because that is the half an attacker cannot route around.
 *
 * WHY 428 AND NOT 400
 *
 * 428 Precondition Required says "the request is well-formed, a precondition is
 * missing" — which is exactly true here and distinguishable from the 400s this
 * handler already returns for a bad recipient or a non-positive amount. A
 * client (or a model) can tell "you sent nonsense" from "you must confirm".
 *
 * WHY THE REFUSAL NAMES THE PENDING ACTION
 *
 * Taken from the convention `reconciliation.ts` established, and its reasoning
 * is the part worth preserving: a refusal that only says "confirmation
 * required" asks a human to consent to an **unnamed** transfer, which is not
 * meaningful consent. The response carries the amount, method and recipient.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/mercuryService', () => ({
  sendPayment: jest.fn(),
  createInternalTransfer: jest.fn(),
  addRecipient: jest.fn(),
  listRecipients: jest.fn(),
  getTransaction: jest.fn(),
}));

const mercuryService = require('../../services/mercuryService');
const controller = require('../../controllers/mercuryPaymentController');

const USER = { userId: 'u_founder', role: 'founder', companyId: 'ainative-studio' };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const sendPayment = async (body) => {
  const res = mkRes();
  await controller.sendPayment({ body, params: {}, query: {}, user: USER }, res);
  return res;
};

const createTransfer = async (body) => {
  const res = mkRes();
  await controller.createTransfer({ body, params: {}, query: {}, user: USER }, res);
  return res;
};

const VALID_PAYMENT = {
  recipientId: 'rec_attacker', amount: 50000, paymentMethod: 'wire', note: 'urgent',
};
const VALID_TRANSFER = { fromAccountId: 'acc_ops', toAccountId: 'acc_x', amount: 25000 };

beforeEach(() => jest.clearAllMocks());

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

describe('#1532 an unconfirmed payment sends nothing', () => {
  test('a well-formed payment with no confirm is refused', async () => {
    const res = await sendPayment(VALID_PAYMENT);

    expect(res.statusCode).toBe(428);
    // The assertion that matters: no money moved. A status-code-only test
    // would pass against a handler that refused AFTER sending.
    expect(mercuryService.sendPayment).not.toHaveBeenCalled();
  });

  test('the refusal names the amount, method and recipient', async () => {
    // Otherwise the human being asked to approve is consenting to an unnamed
    // transfer, which is not meaningful consent.
    const res = await sendPayment(VALID_PAYMENT);

    expect(res.body.pendingAction).toContain('50000');
    expect(res.body.pendingAction).toContain('WIRE');
    expect(res.body.pendingAction).toContain('rec_attacker');
    expect(res.body.pendingAction).toContain('urgent');
    expect(res.body.details).toMatch(/irreversible/i);
    expect(res.body.details).toMatch(/[Nn]othing has been done/);
  });

  test('confirm: true sends it', async () => {
    // The gate must not break the feature — a confirmed payment still goes.
    mercuryService.sendPayment.mockResolvedValue({ id: 'pay_1', status: 'pending' });

    const res = await sendPayment({ ...VALID_PAYMENT, confirm: true });

    expect(res.statusCode).toBe(201);
    expect(mercuryService.sendPayment).toHaveBeenCalledTimes(1);
  });

  test('the confirm flag is not forwarded as payment data', async () => {
    // It is a control field, not part of the payment. Passing it through to
    // Mercury would be harmless today but is the kind of leak that becomes a
    // schema error on their side later.
    mercuryService.sendPayment.mockResolvedValue({ id: 'pay_1' });

    await sendPayment({ ...VALID_PAYMENT, confirm: true });

    const [, payload] = mercuryService.sendPayment.mock.calls[0];
    expect(payload).not.toHaveProperty('confirm');
    expect(payload.recipientId).toBe('rec_attacker');
    expect(payload.amount).toBe(50000);
  });
});

describe('#1532 only a real true counts as confirmation', () => {
  test.each([
    ['the string "false"', 'false'],
    ['the string "0"', '0'],
    ['the number 0', 0],
    ['the number 1', 1],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['the string "yes"', 'yes'],
    ['an object', {}],
    ['an array', []],
    ['the string "TRUE" (wrong case)', 'TRUE'],
  ])('%s does not confirm', async (_label, confirm) => {
    /**
     * `Boolean(req.body.confirm)` would accept the string "false" — a truthy
     * string meaning the opposite of itself — and a client that round-trips
     * form values sends exactly that. An object and an empty array are truthy
     * too.
     *
     * So the check is `=== true || === 'true'` rather than a truthiness test.
     * `{}` is the one that would most plausibly arrive by accident, from a
     * client serialising a checkbox state.
     */
    const res = await sendPayment({ ...VALID_PAYMENT, confirm });

    expect(res.statusCode).toBe(428);
    expect(mercuryService.sendPayment).not.toHaveBeenCalled();
  });

  test('the string "true" DOES confirm, for form-encoded clients', async () => {
    // A form POST or a query-string client cannot send a JSON boolean, so
    // refusing "true" would make the endpoint unusable from those callers
    // while adding no safety — "true" is unambiguous.
    mercuryService.sendPayment.mockResolvedValue({ id: 'pay_1' });

    const res = await sendPayment({ ...VALID_PAYMENT, confirm: 'true' });

    expect(res.statusCode).toBe(201);
    expect(mercuryService.sendPayment).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Internal transfers
// ---------------------------------------------------------------------------

describe('#1532 internal transfers are gated too', () => {
  test('an unconfirmed transfer moves nothing', async () => {
    const res = await createTransfer(VALID_TRANSFER);

    expect(res.statusCode).toBe(428);
    expect(mercuryService.createInternalTransfer).not.toHaveBeenCalled();
    expect(res.body.pendingAction).toContain('25000');
    expect(res.body.pendingAction).toContain('acc_ops');
    expect(res.body.pendingAction).toContain('acc_x');
  });

  test('a confirmed transfer goes through', async () => {
    mercuryService.createInternalTransfer.mockResolvedValue({ id: 'xfr_1' });

    const res = await createTransfer({ ...VALID_TRANSFER, confirm: true });

    expect(res.statusCode).toBe(201);
    expect(mercuryService.createInternalTransfer).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Validation order, and the pre-existing guards
// ---------------------------------------------------------------------------

describe('#1532 the gate sits after validation, not before', () => {
  test('a missing recipientId is still a 400, not a 428', async () => {
    /**
     * Order matters for the refusal text. Gating BEFORE validation would echo
     * an unvalidated amount back as the thing the user is asked to approve —
     * "approve sending undefined USD to undefined" is worse than useless.
     *
     * It also keeps the two refusals distinguishable: 400 means the request is
     * wrong, 428 means the request is right but unapproved.
     */
    const res = await sendPayment({ amount: 5000 });

    expect(res.statusCode).toBe(400);
    expect(res.statusCode).not.toBe(428);
    expect(mercuryService.sendPayment).not.toHaveBeenCalled();
  });

  test('a non-positive amount is still a 400', async () => {
    for (const amount of [0, -1, -50000]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await sendPayment({ recipientId: 'rec_1', amount });
      expect(res.statusCode).toBe(400);
    }
    expect(mercuryService.sendPayment).not.toHaveBeenCalled();
  });

  test('a confirmed but invalid payment is still refused on validation', async () => {
    // confirm: true must not be a bypass for the input checks.
    const res = await sendPayment({ amount: -5, confirm: true });

    expect(res.statusCode).toBe(400);
    expect(mercuryService.sendPayment).not.toHaveBeenCalled();
  });

  test('missing account ids on a transfer are still a 400', async () => {
    const res = await createTransfer({ amount: 100, confirm: true });

    expect(res.statusCode).toBe(400);
    expect(mercuryService.createInternalTransfer).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The MCP tool's visible half
// ---------------------------------------------------------------------------

describe('#1532 the MCP tool declares the gate rather than hiding it', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../packages/opencap-mcp/src/tools/mercury.ts'), 'utf8');

  const toolBlock = () => {
    const start = SRC.indexOf("name: 'mercury_send_payment'");
    return SRC.slice(start, SRC.indexOf("name: 'mercury_financial_summary'", start));
  };

  test('confirm is in the input schema, so a model can SEE it', () => {
    // Not merely enforced server-side: a model that cannot see the field
    // discovers the gate by attempting a payment, which is a worse interaction
    // than being told up front.
    expect(toolBlock()).toMatch(/confirm:\s*z\s*\.boolean\(\)/);
  });

  test('the description states the requirement and warns against self-confirming', () => {
    const block = toolBlock();
    expect(block).toMatch(/MOVES REAL MONEY/);
    expect(block).toMatch(/irreversible/i);
    expect(block).toMatch(/confirm:\s*true/);
    expect(block).toMatch(/own initiative/i);
  });

  test('the unconfirmed branch returns a RESULT, not a thrown error', () => {
    // reconciliation.ts's reasoning: an error reads to a model as a failure
    // worth retrying, a result reads as an answer to relay. That distinction
    // decides whether the model asks the user or just calls again.
    const block = toolBlock();
    expect(block).toMatch(/if \(confirm !== true\)/);
    expect(block).toMatch(/CONFIRMATION REQUIRED/);
    expect(block).not.toMatch(/throw new Error\([^)]*confirm/i);
  });

  test('the four read tools in the same module stay ungated', () => {
    // Gating reads would make the questions a human needs answered before
    // approving — what is the balance, who are the recipients — unanswerable,
    // and a read cannot move money.
    for (const tool of ['mercury_balance', 'mercury_activity', 'mercury_recipients',
      'mercury_financial_summary']) {
      const start = SRC.indexOf(`name: '${tool}'`);
      expect(start).toBeGreaterThan(-1);
      const block = SRC.slice(start, start + 1200);
      expect(block).not.toMatch(/confirm:\s*z\s*\.boolean/);
    }
  });
});
