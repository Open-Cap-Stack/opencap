'use strict';

/**
 * Issues #1290 and #1335 — the two billing handlers that took a client-supplied
 * `sessionId` and never compared it to the caller's company.
 *
 * Every other handler in `billingController.js` derives `companyId` strictly
 * from the JWT (the #951/#993 convention). These two were the exceptions:
 *
 *   #1290  GET  /api/v1/billing/checkout-session/:sessionId   (read)
 *   #1335  POST /api/v1/billing/verify-session                (write)
 *
 * Both are gated `hasRole(['super_admin','admin','founder','accountant'])`,
 * which checks role and never tenancy — and three of those four are
 * per-company roles (#1007/#1008).
 *
 * THE READ (#1290) returned another tenant's `customer_details.email`,
 * `subscription` id and `amount_total`.
 *
 * THE WRITE (#1335) is worse in kind. `BillingService.verifyCheckoutSession`
 * reads the session's own `metadata.companyId` and calls
 * `_syncSubscriptionFromStripe` against it, so an uninvolved caller holding a
 * leaked `cs_...` id could force ANOTHER company's `Subscription` row to resync
 * from Stripe at a time of their choosing — racing a legitimate downgrade, say
 * — and have that company's id confirmed back in the response body.
 *
 * ON SEVERITY, HONESTLY
 *
 * Both issues temper this themselves and they are right to: Stripe checkout
 * session ids are long random tokens, not enumerable, so exploitation needs a
 * leaked id rather than brute force. What makes the leak plausible is that
 * Stripe redirects to `{success_url}?session_id={CHECKOUT_SESSION_ID}` by
 * convention — so the id is the literal query parameter on the page the paying
 * user's browser lands on, and thus lands in browser history, referrer headers,
 * analytics, and support-ticket screenshots.
 *
 * WHY ONE RESOLVER AND NOT TWO CHECKS
 *
 * #1335 exists as a separate filing from #1290 precisely because a read-side
 * fix would not have generalised to the write side. Two hand-rolled copies of
 * the same comparison in one file is the #984 drift, so both route through one
 * `resolveOwnedCheckoutSession`. The last describe block pins that, because the
 * whole point is that the next sibling handler inherits the guard.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn(() => true),
  retrieveCheckoutSession: jest.fn(),
}));
jest.mock('../../services/billingService', () => ({
  verifyCheckoutSession: jest.fn(async () => ({ success: true, companyId: 'COMP-VICTIM' })),
}));
jest.mock('../../services/analyticsService', () => ({
  trackEvent: jest.fn(async () => ({})),
}));

const stripeService = require('../../services/stripeService');
const BillingService = require('../../services/billingService');
const billingController = require('../../controllers/billingController');

const MINE = 'COMP-MINE';
const VICTIM = 'COMP-VICTIM';

const sessionFor = (companyId) => ({
  id: 'cs_leaked_token',
  status: 'complete',
  payment_status: 'paid',
  customer_details: { email: 'cfo@victim.example' },
  amount_total: 499900,
  currency: 'usd',
  subscription: 'sub_victim_123',
  created: Math.floor(Date.now() / 1000),
  metadata: { companyId },
});

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  res.setHeader = jest.fn();
  return res;
};

const user = (role, companyId = MINE) => ({ userId: `u-${role}`, role, companyId });

/**
 * Sentinel for "no sessionId at all".
 *
 * `undefined` cannot express it: a JS default parameter fires on an explicitly
 * passed `undefined` exactly as on an omitted argument, so `callGet(u, undefined)`
 * silently received the default id and never reached the validation branch.
 * (The same trap #1109 hit in production code.)
 */
const NO_SESSION_ID = Symbol('noSessionId');

const callGet = async (u, sessionId = 'cs_leaked_token') => {
  const res = mkRes();
  // `params` carries the key only when a sessionId was given, so the
  // absent-parameter branch is genuinely exercised.
  const params = sessionId === NO_SESSION_ID ? {} : { sessionId };
  await billingController.getCheckoutSession(
    { user: u, params, body: {}, query: {}, headers: {} }, res);
  return res;
};

const callVerify = async (u, sessionId = 'cs_leaked_token') => {
  const res = mkRes();
  const body = sessionId === NO_SESSION_ID ? {} : { sessionId };
  await billingController.verifyCheckoutSession(
    { user: u, params: {}, body, query: {}, headers: {} }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  stripeService.isConfigured.mockReturnValue(true);
});

// ---------------------------------------------------------------------------
// #1290 — the read
// ---------------------------------------------------------------------------

describe('#1290 getCheckoutSession will not disclose another company\'s session', () => {
  test.each([['admin', 'admin'], ['founder', 'founder'], ['accountant', 'accountant']])(
    'a %s at another company is refused', async (_label, role) => {
      stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor(VICTIM));

      const res = await callGet(user(role));

      // 404 rather than 403: a 403 would confirm the leaked cs_... token is
      // real and tell the holder it belongs to someone else.
      expect(res.statusCode).toBe(404);
      // The assertion that matters — none of the victim's data came back.
      const body = JSON.stringify(res.body);
      expect(body).not.toContain('cfo@victim.example');
      expect(body).not.toContain('sub_victim_123');
      expect(body).not.toContain('499900');
      expect(body).not.toContain('4999');
    });

  test('the owning company CAN still read its own session', async () => {
    stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor(MINE));

    const res = await callGet(user('founder'));

    expect(res.statusCode).toBe(200);
    expect(res.body.session.id).toBe('cs_leaked_token');
    expect(res.body.session.customerEmail).toBe('cfo@victim.example');
  });

  test('super_admin may read across companies', async () => {
    stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor(VICTIM));

    const res = await callGet({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(res.statusCode).toBe(200);
  });

  test('a session with no owner in metadata is refused, not treated as public', async () => {
    // #970: unattributable ownership is denied, not assumed. Sessions created
    // before `metadata: { companyId }` was stamped fall here.
    const orphan = sessionFor(MINE);
    delete orphan.metadata;
    stripeService.retrieveCheckoutSession.mockResolvedValue(orphan);

    const res = await callGet(user('founder'));
    expect(res.statusCode).toBe(404);
  });

  test('a caller with no company scope is refused', async () => {
    stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor(MINE));

    const res = await callGet({ userId: 'u-n', role: 'founder', companyId: null });
    expect(res.statusCode).toBe(404);
  });

  test('a company whose id is a prefix of the owner\'s cannot read it', async () => {
    // Guards against a startsWith/includes comparison creeping in.
    stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor('COMP-MINE-HOLDINGS'));

    const res = await callGet(user('founder', 'COMP-MINE'));
    expect(res.statusCode).toBe(404);
  });

  test('an unknown session is a 404 and not a crash', async () => {
    stripeService.retrieveCheckoutSession.mockResolvedValue(null);

    const res = await callGet(user('founder'), 'cs_nonexistent');
    expect(res.statusCode).toBe(404);
  });

  test('the missing-sessionId validation still runs first', async () => {
    const res = await callGet(user('founder'), NO_SESSION_ID);

    expect(res.statusCode).toBe(400);
    expect(stripeService.retrieveCheckoutSession).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #1335 — the write
// ---------------------------------------------------------------------------

describe('#1335 verifyCheckoutSession will not resync another company\'s subscription', () => {
  test.each([['admin', 'admin'], ['founder', 'founder'], ['accountant', 'accountant']])(
    'a %s at another company cannot trigger the sync', async (_label, role) => {
      stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor(VICTIM));

      const res = await callVerify(user(role));

      expect(res.statusCode).toBe(404);
      // The write must not happen at all. A status-code-only assertion would
      // pass against a handler that refused AFTER syncing.
      expect(BillingService.verifyCheckoutSession).not.toHaveBeenCalled();
      // And the victim's companyId must not be echoed back — the enumeration
      // leak #1335 flags in the response body.
      expect(JSON.stringify(res.body)).not.toContain(VICTIM);
    });

  test('the owning company CAN still verify its own session', async () => {
    stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor(MINE));
    BillingService.verifyCheckoutSession.mockResolvedValue({ success: true, companyId: MINE });

    const res = await callVerify(user('founder'));

    expect(res.statusCode).toBe(200);
    expect(BillingService.verifyCheckoutSession).toHaveBeenCalledWith('cs_leaked_token');
  });

  test('super_admin may still verify across companies', async () => {
    stripeService.retrieveCheckoutSession.mockResolvedValue(sessionFor(VICTIM));

    const res = await callVerify({ userId: 'u-s', role: 'super_admin', companyId: null });

    expect(res.statusCode).toBe(200);
    expect(BillingService.verifyCheckoutSession).toHaveBeenCalled();
  });

  test('an unattributable session does not reach the sync', async () => {
    const orphan = sessionFor(MINE);
    orphan.metadata = {};
    stripeService.retrieveCheckoutSession.mockResolvedValue(orphan);

    const res = await callVerify(user('founder'));

    expect(res.statusCode).toBe(404);
    expect(BillingService.verifyCheckoutSession).not.toHaveBeenCalled();
  });

  test('the missing-sessionId validation still runs first', async () => {
    const res = await callVerify(user('founder'), NO_SESSION_ID);

    expect(res.statusCode).toBe(400);
    expect(stripeService.retrieveCheckoutSession).not.toHaveBeenCalled();
    expect(BillingService.verifyCheckoutSession).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The shared guard
// ---------------------------------------------------------------------------

describe('#1290/#1335 both handlers share one guard', () => {
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../controllers/billingController.js'), 'utf8');

  test('neither handler hand-rolls its own comparison', () => {
    // #1335 exists as a separate filing because the read-side fix would not
    // have generalised. One resolver is the point, so that the next sibling
    // handler inherits the guard instead of repeating it.
    expect((SRC.match(/resolveOwnedCheckoutSession/g) || []).length).toBe(3); // 1 def + 2 uses
  });

  test('the guard uses the shared platform-role predicate, not a local list', () => {
    expect(SRC).toMatch(/require\(['"]\.\.\/middleware\/companyScope['"]\)/);
    expect(SRC).toMatch(/isPlatformRole/);
  });

  test('the write path is guarded in the controller, not pushed into the service', () => {
    // Deliberate: _handleCheckoutCompleted (the Stripe webhook path) reaches
    // the same _syncSubscriptionFromStripe with no req.user to compare
    // against, being authenticated by signature instead. A tenancy check in
    // the service would break that path or need a bypass flag threaded
    // through it.
    const verifyBody = SRC.slice(
      SRC.indexOf('async function verifyCheckoutSession'),
      SRC.indexOf('async function getCheckoutSession'),
    );
    expect(verifyBody).toMatch(/resolveOwnedCheckoutSession/);
  });
});
