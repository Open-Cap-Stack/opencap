'use strict';

/**
 * Issue #1912 — 409A review payments never routed to the accountant.
 *
 * `createReviewPaymentIntent` looked up the assigned accountant's Stripe
 * Connect account as `accountant.stripeAccountId`. That field is **never
 * written to a User row anywhere in the repo**. The field that is written is
 * `stripeConnectAccountId`, and it is written in this same file:
 *
 *   :573  await User.updateOne(fk, { $set: { stripeConnectAccountId: stripeAccountId, ... } });
 *
 * Four reads in this controller spell it correctly and ONE does not:
 *
 *   :462  if (accountant?.stripeConnectAccountId)        correct (releaseToCompany)
 *   :467  destination: accountant.stripeConnectAccountId correct
 *   :562  let stripeAccountId = user.stripeConnectAccountId      correct
 *   :599  const stripeAccountId = user.stripeConnectAccountId    correct
 *   :815  if (accountant?.stripeAccountId)              WRONG
 *
 * The mistake's shape is visible in that list: :562 and :599 read the row
 * correctly and assign it to a LOCAL VARIABLE named `stripeAccountId`. At :815
 * the local variable's name was read back off the row.
 *
 * WHY IT IS SILENT, WHICH IS THE PART THAT MATTERS
 *
 * `connectedAccountId` stays `null`, so `stripeService.createPaymentIntent`
 * never sets `transfer_data.destination` (`services/stripeService.js:204-206`)
 * and the whole 409A review charge settles to the platform account. The
 * accountant who did the review is paid nothing through this path.
 *
 * Nothing fails:
 *
 *   1. `if (accountant?.stripeAccountId)` is a PRESENCE check, so an absent
 *      field is indistinguishable from "this accountant has not onboarded to
 *      Connect yet" — a legitimate state the code is right to tolerate.
 *   2. The surrounding `catch { /* proceed without connected account *\/ }`
 *      swallows everything else.
 *   3. The endpoint returns 200 with a valid `clientSecret`. The payment
 *      WORKS. It just goes to the wrong place.
 *
 * So there is no error, no log, and no difference in the API response between
 * "routed to the accountant" and "not routed". This is the #1748 family
 * (a silent no-op from a field name nothing validates) applied to money.
 *
 * WHAT THESE TESTS ASSERT, AND WHY ON `transfer_data`
 *
 * The load-bearing assertion is not "the field name is spelled right" — a grep
 * would do that and would prove nothing about behaviour (#1835). It is that
 * `transfer_data.destination` reaches Stripe, because that is the thing that
 * actually moves the money. The tests therefore inspect the params handed to
 * `createPaymentIntent`, and the no-Connect cases assert `transfer_data` is
 * ABSENT rather than merely falsy, since Stripe treats a present-but-empty
 * `transfer_data` differently from an omitted one.
 */

jest.mock('../../models/Valuation409A', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../../models/AccountantQueue', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn().mockReturnValue(true),
  getStripe: jest.fn(),
  createPaymentIntent: jest.fn(),
}));

const Valuation409A = require('../../models/Valuation409A');
const AccountantQueue = require('../../models/AccountantQueue');
const User = require('../../models/User');
const stripeService = require('../../services/stripeService');
const accountantController = require('../../controllers/accountantController');

const COMPANY = 'COMP-1912';
const VALUATION_ID = 'VAL-1912';
const CONNECT_ID = 'acct_1912accountant';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return res;
};

/**
 * `valuationId` comes from `req.body`, not `req.params` — the handler's first
 * statement is `const { valuationId } = req.body`. I had it in `params` first
 * and got a 400 from the `if (!valuationId)` guard, which is a fixture bug
 * masquerading as the defect under test. Checked against the source rather
 * than adjusted until green.
 */
const makeReq = () => ({
  params: {},
  body: { valuationId: VALUATION_ID },
  user: {
    _id: 'u-founder', userId: 'u-founder',
    role: 'founder', companyId: COMPANY,
  },
});

/**
 * The assigned accountant's User row, spelled the way the write path at :573
 * actually writes it. `stripeAccountId` is deliberately ABSENT — that is the
 * real data shape, and a fixture carrying both fields would make this test
 * pass against the bug.
 */
const accountantRow = (overrides = {}) => ({
  userId: 'u-accountant',
  role: 'accountant',
  stripeConnectAccountId: CONNECT_ID,
  ...overrides,
});

describe('#1912 409A review payment routes to the assigned accountant', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    stripeService.isConfigured.mockReturnValue(true);
    stripeService.createPaymentIntent.mockResolvedValue({
      id: 'pi_1912', client_secret: 'pi_1912_secret', amount: 50000,
    });
    Valuation409A.findOne.mockResolvedValue({
      valuationId: VALUATION_ID,
      companyId: COMPANY,
      status: 'pending_review',
      reviewPrice: 50000,
    });
    AccountantQueue.find.mockResolvedValue([
      { valuationId: VALUATION_ID, assignedAccountantId: 'u-accountant' },
    ]);
    User.findOne.mockResolvedValue(accountantRow());
  });

  const paymentIntentParams = () => {
    expect(stripeService.createPaymentIntent).toHaveBeenCalled();
    return stripeService.createPaymentIntent.mock.calls[0][0];
  };

  it('passes the accountant Connect account as connectedAccountId', async () => {
    // Pre-fix this was `null`, because `accountant.stripeAccountId` does not
    // exist on the row — only `stripeConnectAccountId` is ever written.
    const res = makeRes();
    await accountantController.createReviewPaymentIntent(makeReq(), res);

    expect(paymentIntentParams().connectedAccountId).toBe(CONNECT_ID);
  });

  it('still returns a usable clientSecret — the fix must not break the happy path', async () => {
    // The pre-fix behaviour ALSO returned 200 with a valid clientSecret, which
    // is precisely why nobody noticed. Asserted so a fix that routes correctly
    // but breaks the response is caught.
    const res = makeRes();
    await accountantController.createReviewPaymentIntent(makeReq(), res);

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).toContain('pi_1912_secret');
  });

  it('looks the accountant up by the id the queue assigns', async () => {
    // Guards the lookup, not just the field: resolving the wrong USER would be
    // a different way to route money to the wrong place.
    const res = makeRes();
    await accountantController.createReviewPaymentIntent(makeReq(), res);

    expect(User.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-accountant' })
    );
  });
});

describe('#1912 the legitimate no-Connect cases stay tolerated', () => {
  /**
   * The presence check at :815 was not WRONG to be a presence check — an
   * accountant who has not onboarded to Connect is a real state, and the
   * endpoint should still take the payment. These cases pin that, so the fix
   * narrows to the field name and does not turn a tolerated state into a
   * failure.
   *
   * `transfer_data` absent rather than falsy: Stripe treats a present-but-empty
   * `transfer_data` differently from an omitted one.
   */
  beforeEach(() => {
    jest.clearAllMocks();
    stripeService.isConfigured.mockReturnValue(true);
    stripeService.createPaymentIntent.mockResolvedValue({
      id: 'pi_1912', client_secret: 'pi_1912_secret', amount: 50000,
    });
    Valuation409A.findOne.mockResolvedValue({
      valuationId: VALUATION_ID, companyId: COMPANY,
      status: 'pending_review', reviewPrice: 50000,
    });
  });

  it('takes the payment with no connected account when the accountant has not onboarded', async () => {
    AccountantQueue.find.mockResolvedValue([
      { valuationId: VALUATION_ID, assignedAccountantId: 'u-accountant' },
    ]);
    User.findOne.mockResolvedValue({ userId: 'u-accountant', role: 'accountant' });

    const res = makeRes();
    await accountantController.createReviewPaymentIntent(makeReq(), res);

    expect(res.statusCode).toBe(200);
    expect(stripeService.createPaymentIntent.mock.calls[0][0].connectedAccountId)
      .toBeFalsy();
  });

  it('takes the payment when no accountant is assigned yet', async () => {
    AccountantQueue.find.mockResolvedValue([{ valuationId: VALUATION_ID }]);

    const res = makeRes();
    await accountantController.createReviewPaymentIntent(makeReq(), res);

    expect(res.statusCode).toBe(200);
    expect(stripeService.createPaymentIntent.mock.calls[0][0].connectedAccountId)
      .toBeFalsy();
  });

  it('takes the payment when the queue lookup throws', async () => {
    // The `catch { /* proceed without connected account */ }` is deliberate —
    // a queue read failure should not block a customer's payment.
    AccountantQueue.find.mockRejectedValue(new Error('zerodb unavailable'));

    const res = makeRes();
    await accountantController.createReviewPaymentIntent(makeReq(), res);

    expect(res.statusCode).toBe(200);
  });
});

describe('#1912 stripeService turns connectedAccountId into transfer_data', () => {
  /**
   * The other half of the chain, tested directly: a correct
   * `connectedAccountId` is worthless if it does not become
   * `transfer_data.destination`. Mutating either half alone must fail
   * something — the practice that caught my own test gap on #1898.
   */
  const realStripeService = jest.requireActual('../../services/stripeService');

  const fakeStripe = () => {
    const create = jest.fn().mockResolvedValue({ id: 'pi_x', client_secret: 's' });
    return { stripe: { paymentIntents: { create } }, create };
  };

  it('sets transfer_data.destination when a connected account is supplied', async () => {
    const { stripe, create } = fakeStripe();
    jest.spyOn(realStripeService, 'getStripe').mockReturnValue(stripe);

    await realStripeService.createPaymentIntent({
      amount: 50000, description: 'review', connectedAccountId: CONNECT_ID,
    });

    expect(create.mock.calls[0][0].transfer_data)
      .toEqual({ destination: CONNECT_ID });
    jest.restoreAllMocks();
  });

  it('OMITS transfer_data entirely when there is no connected account', async () => {
    const { stripe, create } = fakeStripe();
    jest.spyOn(realStripeService, 'getStripe').mockReturnValue(stripe);

    await realStripeService.createPaymentIntent({
      amount: 50000, description: 'review',
    });

    expect(create.mock.calls[0][0]).not.toHaveProperty('transfer_data');
    jest.restoreAllMocks();
  });
});

describe('#1912 no read of a User field that is never written', () => {
  /**
   * A text assertion, kept DELIBERATELY NARROW and explicitly secondary to the
   * behavioural tests above — a grep ratchet verifies text exists, not that
   * code behaves (#1835).
   *
   * Its one job is to stop the specific regression this issue is: reading
   * `.stripeAccountId` OFF A ROW in this controller. It must not forbid the
   * identifier outright, because `:562`/`:571`/`:577`/`:599`/`:606`/`:610`/`:618`
   * legitimately use a LOCAL VARIABLE of that name — and that local is exactly
   * what made the original mistake look right.
   */
  const fs = require('fs');
  const path = require('path');

  /**
   * Comments are stripped before matching, and that is not a convenience.
   *
   * The fix's own comment QUOTES the wrong spelling, deliberately — the
   * explanation of a field-name bug is worthless if it cannot name the field.
   * This test failed on that comment first, and the two ways out were to
   * weaken the documentation or to make the matcher understand what it is
   * reading. Weakening the comment would trade a durable explanation for a
   * regex's convenience, which is backwards: the comment is what stops the
   * next person reintroducing this, and the test is only a tripwire.
   *
   * Stripping block and line comments is crude but exactly sufficient here —
   * neither spelling ever appears inside a string literal in this file, which
   * is the case a crude stripper would get wrong.
   */
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('reads the Connect account only as stripeConnectAccountId', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/accountantController.js'),
      'utf8'
    );
    const code = stripComments(src);

    // Matches `<something>.stripeAccountId` / `<something>?.stripeAccountId`,
    // i.e. a PROPERTY read off an object — not a bare local variable, of which
    // this file has seven legitimate uses (:562/:571/:577/:599/:606/:610/:618)
    // and whose name is exactly what made the original mistake look right.
    const rowReads = code.match(/\w+\??\.stripeAccountId\b/g) || [];
    expect(rowReads).toEqual([]);

    // Anti-vacuity, two ways. Without these the test would pass on a file that
    // had deleted the lookup altogether, or on a comment-stripper that had
    // accidentally eaten the whole file.
    expect(code).toContain('stripeConnectAccountId');
    expect(code).toContain('connectedAccountId = accountant.stripeConnectAccountId');
  });

  it('the comment stripper does not eat real code', () => {
    // Guards the guard. A stripper that removed too much would make the
    // assertion above vacuously true, which is #1835's failure mode arriving
    // through the test's own helper.
    const stripped = stripComments([
      'const a = 1; // .stripeAccountId in a line comment',
      '/* .stripeAccountId in a block comment */',
      'const b = row.stripeConnectAccountId;',
      'const url = "https://example.com/x";',
    ].join('\n'));

    expect(stripped).toContain('const a = 1;');
    expect(stripped).toContain('const b = row.stripeConnectAccountId;');
    expect(stripped).toContain('https://example.com/x');
    expect(stripped).not.toMatch(/\.stripeAccountId/);
  });
});
