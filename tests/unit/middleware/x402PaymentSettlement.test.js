/**
 * x402 Payment Settlement Middleware Tests
 *
 * Covers the behavior that replaces the old unconditional
 * 501 PAYMENT_VERIFICATION_NOT_IMPLEMENTED response: a request presenting an
 * `X-Payment` header now has its payment really verified and really settled.
 *
 * THE CENTRAL SECURITY ASSERTION OF THIS FILE
 *
 * A settled payment does NOT grant access to company data. The published
 * terms in public/.well-known/ucp are explicit — identity_required: true,
 * identity_scheme: bearer, and "Payment authorizes the metered call only.
 * The caller must still present a bearer token for a company member holding
 * one of the allowed roles; payment never substitutes for authorization and
 * never grants cross-company access."
 *
 * So an anonymous payer who settles $1 must still receive 401, never a CSV.
 * That is not a limitation to be fixed later — it is the contract, and it is
 * the only coherent one: a cap table export is scoped to a company, and an
 * anonymous paying agent carries no company identity. Letting payment alone
 * unlock the export would let anyone with $1 download any company's cap
 * table. The "anonymous payer gets 401 after settling" cases below are the
 * regression guard on exactly that, and they must never be relaxed into a
 * 200 without a deliberate product decision about WHOSE data is served.
 *
 * The other invariant retained from the original middleware: a request with
 * a credential is untouched, so the existing human flow cannot regress.
 */

const express = require('express');
const request = require('supertest');

// Keep authMiddleware's AINative fallback off the network.
const mockInterceptors = { request: { use: jest.fn() }, response: { use: jest.fn() } };
jest.mock('axios', () => ({
  get: jest.fn().mockRejectedValue(new Error('Mock: AINative validation rejected')),
  post: jest.fn().mockRejectedValue(new Error('Mock: AINative validation rejected')),
  create: jest.fn(() => ({
    get: jest.fn().mockRejectedValue(new Error('Mock')),
    post: jest.fn().mockRejectedValue(new Error('Mock')),
    interceptors: mockInterceptors,
    defaults: { headers: { common: {} } },
  })),
  defaults: { headers: { common: {} } },
  interceptors: mockInterceptors,
}));

jest.mock('../../../models/User');
jest.mock('../../../services/databaseAdapter');

const databaseAdapter = require('../../../services/databaseAdapter');

const PLATFORM_WALLET = '0x5555555555555555555555555555555555555555';

describe('x402 payment settlement on GET /api/v1/exports/cap-table', () => {
  let app;
  let settlementService;

  beforeAll(() => {
    if (!process.env.JWT_SECRET) process.env.JWT_SECRET = 'test-secret-key-for-testing';
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.X402_PLATFORM_WALLET_ADDRESS = PLATFORM_WALLET;
    delete process.env.X402_SETTLEMENT_PRIVATE_KEY;

    app = express();
    app.use(express.json());
    app.use('/api/v1/exports', require('../../../routes/v1/exportRoutes'));

    settlementService = require('../../../services/x402SettlementService');
    settlementService.resetNonceCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /* ---------------------------------------------------------------- *
   * The 501 dead-end is gone
   * ---------------------------------------------------------------- */

  describe('the old 501 dead-end is gone', () => {
    it('no longer answers a payment attempt with 501 NOT_IMPLEMENTED', async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', Buffer.from(JSON.stringify({ x402Version: 1 })).toString('base64'));

      expect(response.status).not.toBe(501);
      expect(response.body?.error?.code).not.toBe('PAYMENT_VERIFICATION_NOT_IMPLEMENTED');
    });
  });

  /* ---------------------------------------------------------------- *
   * Invalid payments
   * ---------------------------------------------------------------- */

  describe('an invalid payment is rejected with 402 and a reason', () => {
    it('rejects a malformed payment payload', async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'this-is-not-a-payment');

      expect(response.status).toBe(402);
      expect(response.body.error.code).toBeDefined();
      expect(response.headers['content-disposition']).toBeUndefined();
    });

    it('re-advertises the payment terms so an agent can retry correctly', async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'garbage');

      expect(Array.isArray(response.body.accepts)).toBe(true);
      expect(response.body.accepts[0].pay_to).toBe(PLATFORM_WALLET);
      expect(response.body.discovery).toBe(
        'https://api.opencapstack.com/.well-known/x402'
      );
    });

    it('never serves cap-table data for an invalid payment', async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'garbage');

      expect(response.text).not.toMatch(/stakeholder/i);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });
  });

  /* ---------------------------------------------------------------- *
   * Verified but unsettled
   * ---------------------------------------------------------------- */

  describe('a verified payment that cannot be settled is not treated as paid', () => {
    it('returns 402, not 200, when settlement is unconfigured', async () => {
      // Verification succeeds; settlement cannot run. We must not serve the
      // resource for a payment we did not actually collect.
      jest.spyOn(settlementService, 'verifyPayment').mockReturnValue({
        valid: true,
        authorization: { from: `0x${'11'.repeat(20)}`, nonce: `0x${'22'.repeat(32)}` },
        signature: `0x${'33'.repeat(65)}`,
        payer: `0x${'11'.repeat(20)}`,
        terms: {},
      });
      jest.spyOn(settlementService, 'settlePayment').mockResolvedValue({
        settled: false,
        code: 'SETTLEMENT_NOT_CONFIGURED',
        message: 'not configured',
      });

      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'anything');

      expect(response.status).toBe(402);
      expect(response.body.error.code).toBe('SETTLEMENT_NOT_CONFIGURED');
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('returns 402 (not a hang or a 500) when settlement throws', async () => {
      // Express 4 does not catch async rejections, so an unguarded throw
      // would hang the request. It must become an explicit 402 instead.
      jest.spyOn(settlementService, 'verifyPayment').mockReturnValue({
        valid: true,
        authorization: { from: `0x${'11'.repeat(20)}`, nonce: `0x${'22'.repeat(32)}` },
        signature: `0x${'33'.repeat(65)}`,
        payer: `0x${'11'.repeat(20)}`,
        terms: {},
      });
      jest.spyOn(settlementService, 'settlePayment').mockRejectedValue(
        new Error('unexpected boom')
      );

      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'anything');

      expect(response.status).toBe(402);
      expect(response.body.error.code).toBe('SETTLEMENT_FAILED');
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('returns 402 when verification itself throws', async () => {
      jest.spyOn(settlementService, 'verifyPayment').mockImplementation(() => {
        throw new Error('verifier blew up');
      });

      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'anything');

      expect(response.status).toBe(402);
      expect(response.body.error.code).toBe('SETTLEMENT_FAILED');
    });

    it('returns 402 when settlement reverts on-chain', async () => {
      jest.spyOn(settlementService, 'verifyPayment').mockReturnValue({
        valid: true,
        authorization: { from: `0x${'11'.repeat(20)}`, nonce: `0x${'22'.repeat(32)}` },
        signature: `0x${'33'.repeat(65)}`,
        payer: `0x${'11'.repeat(20)}`,
        terms: {},
      });
      jest.spyOn(settlementService, 'settlePayment').mockResolvedValue({
        settled: false,
        code: 'SETTLEMENT_REVERTED',
        message: 'reverted',
        transactionHash: `0x${'ab'.repeat(32)}`,
      });

      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'anything');

      expect(response.status).toBe(402);
      expect(response.body.error.code).toBe('SETTLEMENT_REVERTED');
    });

    /* -------------------------------------------------------------- *
     * #1857 — an in-flight settlement must not read as "retry freely"
     * -------------------------------------------------------------- */

    it('tells the payer NOT to retry when the authorization is already broadcast', async () => {
      // settlePayment reports inFlight when it broadcast but could not
      // confirm. Both that and a pre-broadcast failure are a 402, so the
      // status code alone cannot distinguish them — an agent that retries on
      // every 402 would re-sign an authorization already in the mempool.
      jest.spyOn(settlementService, 'verifyPayment').mockReturnValue({
        valid: true,
        authorization: { from: `0x${'11'.repeat(20)}`, nonce: `0x${'22'.repeat(32)}` },
        signature: `0x${'33'.repeat(65)}`,
        payer: `0x${'11'.repeat(20)}`,
        terms: {},
      });
      jest.spyOn(settlementService, 'settlePayment').mockResolvedValue({
        settled: false,
        code: 'SETTLEMENT_TIMEOUT',
        inFlight: true,
        message: 'broadcast but not confirmed',
        transactionHash: `0x${'ab'.repeat(32)}`,
      });

      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'anything');

      expect(response.status).toBe(402);
      expect(response.body.in_flight).toBe(true);
      // The hash is the payer's only route to reconciling what happened.
      expect(response.body.transaction).toBe(`0x${'ab'.repeat(32)}`);
      expect(response.body.retry_guidance).toMatch(/do not re-send/i);
      // And it still never serves the resource.
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('does not claim in_flight for a failure that broadcast nothing', async () => {
      jest.spyOn(settlementService, 'verifyPayment').mockReturnValue({
        valid: true,
        authorization: { from: `0x${'11'.repeat(20)}`, nonce: `0x${'22'.repeat(32)}` },
        signature: `0x${'33'.repeat(65)}`,
        payer: `0x${'11'.repeat(20)}`,
        terms: {},
      });
      jest.spyOn(settlementService, 'settlePayment').mockResolvedValue({
        settled: false,
        code: 'SETTLEMENT_FAILED',
        message: 'ECONNREFUSED',
      });

      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'anything');

      expect(response.status).toBe(402);
      expect(response.body.in_flight).toBeUndefined();
      expect(response.body.retry_guidance).toBeUndefined();
    });
  });

  /* ---------------------------------------------------------------- *
   * THE CENTRAL ASSERTION — settlement is not authorization
   * ---------------------------------------------------------------- */

  describe('a SETTLED payment still does not grant access to company data', () => {
    beforeEach(() => {
      // A fully successful verify + settle.
      jest.spyOn(settlementService, 'verifyPayment').mockReturnValue({
        valid: true,
        authorization: { from: `0x${'11'.repeat(20)}`, nonce: `0x${'22'.repeat(32)}` },
        signature: `0x${'33'.repeat(65)}`,
        payer: `0x${'11'.repeat(20)}`,
        terms: {},
      });
      jest.spyOn(settlementService, 'settlePayment').mockResolvedValue({
        settled: true,
        transactionHash: `0x${'ab'.repeat(32)}`,
        payer: `0x${'11'.repeat(20)}`,
        network: 'base',
      });
    });

    it('an anonymous payer who settled still gets 401, never the CSV', async () => {
      // THE regression guard. The published UCP terms say identity is
      // required and payment never substitutes for authorization. If this
      // ever returns 200, anyone with $1 can download any company's cap
      // table — a severe data-exposure regression.
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'a-settled-payment');

      expect(response.status).toBe(401);
      expect(response.headers['content-disposition']).toBeUndefined();
      expect(response.text).not.toMatch(/stakeholder/i);
    });

    it('does not read any company data for an anonymous settled payer', async () => {
      await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'a-settled-payment');

      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('still reports the settlement, so the payer knows they were charged', async () => {
      // Honesty in both directions: we took the payment, and we say so,
      // even though the request then fails authorization.
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'a-settled-payment');

      expect(response.headers['x-payment-response']).toEqual(expect.any(String));
      const decoded = JSON.parse(
        Buffer.from(response.headers['x-payment-response'], 'base64').toString('utf8')
      );
      expect(decoded.success).toBe(true);
      expect(decoded.transaction).toBe(`0x${'ab'.repeat(32)}`);
    });

    it('explains that a bearer token is still required', async () => {
      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('X-Payment', 'a-settled-payment');

      expect(response.status).toBe(401);
      // The payer must be able to tell "pay again" from "add a token".
      expect(JSON.stringify(response.body)).toMatch(/token|authoriz|credential/i);
    });

    it('never sets a synthetic req.user from payment alone', async () => {
      // Direct unit check on the middleware, independent of routing.
      const { requirePaymentOrAuth } = require('../../../middleware/x402PaymentMiddleware');
      const req = { headers: { 'x-payment': 'a-settled-payment' }, query: {} };
      const res = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      const next = jest.fn();

      await new Promise((resolve) => {
        requirePaymentOrAuth()(req, res, (...args) => { next(...args); resolve(); });
        setImmediate(resolve);
      });

      expect(req.user).toBeUndefined();
      expect(req.role).toBeUndefined();
      expect(req.companyId).toBeUndefined();
    });
  });

  /* ---------------------------------------------------------------- *
   * REGRESSION — the credentialed path is untouched
   * ---------------------------------------------------------------- */

  describe('REGRESSION: a request carrying a credential is untouched', () => {
    it('does not attempt settlement when a bearer token is present', async () => {
      const verifySpy = jest.spyOn(settlementService, 'verifyPayment');
      const settleSpy = jest.spyOn(settlementService, 'settlePayment');

      const response = await request(app)
        .get('/api/v1/exports/cap-table')
        .set('Authorization', 'Bearer not-a-real-jwt');

      // Still a plain 401 from the normal auth chain — no 402, no payment work.
      expect(response.status).toBe(401);
      expect(verifySpy).not.toHaveBeenCalled();
      expect(settleSpy).not.toHaveBeenCalled();
    });

    it('still returns 402 (not 501) for a wholly anonymous request', async () => {
      const response = await request(app).get('/api/v1/exports/cap-table');
      expect(response.status).toBe(402);
      expect(response.headers['www-authenticate']).toMatch(/^Payment /);
    });
  });
});
