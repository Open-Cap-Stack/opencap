/**
 * Issue #1108 — a RELEASED 409A valuation with no fair market value stored
 * anywhere on the record.
 *
 * ## Confirmed structural, not a one-off
 *
 * A 409A's entire purpose is establishing a defensible per-share FMV for ISO
 * strike pricing. Nothing in the approve/release workflow required one:
 *
 *  - `valuation409AController.createValuationRequest` writes
 *    `fairMarketValue` ONLY when the caller supplied one
 *    (`if (fairMarketValue !== undefined && !isNaN(...))`), so a request
 *    created without it has no such KEY at all — matching the issue's
 *    observation that the keys don't exist rather than being zero/null.
 *
 *  - `accountantController.approveAndSign` builds a legal sign-off statement
 *    ("I have reviewed this ... and confirm it meets professional standards for
 *    IRC Section 409A compliance") and stamps `fairMarketValue:
 *    val.fairMarketValue` into it. When the field is absent that records
 *    `undefined` — an accountant attesting to a number that does not exist.
 *
 *  - `accountantController.releaseToCompany` then checks only that the status
 *    is `accountant_approved` and flips it to `released`. No FMV check.
 *
 * The AI path (`valuation409AAgentService`) always writes a numeric
 * `fairMarketValue` from `reconciled.finalFmvPerShare`, so an AI-generated
 * valuation has one. A valuation that reached approval by any other route —
 * created manually without an FMV, or whose status was advanced directly —
 * sails through both gates with nothing stored.
 *
 * ## What these tests pin
 *
 * Both gates must refuse rather than release an unusable record, and the
 * refusal must be a 400 naming the missing field, not a 500. A zero FMV is
 * treated as absent on purpose: $0.00/share is not a defensible 409A result
 * and is the value `finalFmvPerShare` falls back to when the cap table has no
 * shares, so accepting it would let the exact failure this closes through in
 * numeric disguise.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Valuation409A', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn()
}));
jest.mock('../../models/AccountantQueue', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
  create: jest.fn()
}));
jest.mock('../../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../../models/TransferLog', () => ({ create: jest.fn(), find: jest.fn() }));
jest.mock('../../services/valuation409AEmailService', () => ({
  sendReportReleased: jest.fn().mockResolvedValue(true),
  sendValuationApproved: jest.fn().mockResolvedValue(true)
}));
jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn().mockReturnValue(false),
  getStripe: jest.fn()
}));

const Valuation409A = require('../../models/Valuation409A');
const AccountantQueue = require('../../models/AccountantQueue');
const accountantController = require('../../controllers/accountantController');

const COMPANY = 'comp-1108';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    status: jest.fn(function (code) { this.statusCode = code; return this; }),
    json: jest.fn(function (payload) { this.body = payload; return this; })
  };
  return res;
};

const makeReq = (role, overrides = {}) => ({
  params: { valuationId: 'val-1108' },
  body: { confirmApproval: true },
  ip: '203.0.113.7',
  headers: { 'user-agent': 'jest' },
  user: { userId: 'user-1108', email: 'acct@example.com', role, companyId: COMPANY },
  ...overrides
});

/** A valuation in the given status, with FMV present/absent/zero as asked. */
const valuation = ({ status, fmv = 'present' } = {}) => {
  const val = {
    valuationId: 'val-1108',
    row_id: 'row-1108',
    companyId: COMPANY,
    requestedBy: 'founder-1108',
    status
  };
  if (fmv === 'present') val.fairMarketValue = 4.25;
  if (fmv === 'zero') val.fairMarketValue = 0;
  if (fmv === 'null') val.fairMarketValue = null;
  if (fmv === 'string') val.fairMarketValue = 'not a number';
  // fmv === 'absent' leaves the key off entirely, which is the production
  // shape reported in the issue.
  return val;
};

/** The $set payload of the Nth updateOne call, or undefined. */
const writtenSet = (n = 0) => Valuation409A.updateOne.mock.calls[n]?.[1]?.$set;

describe('Issue #1108: approve and release require a real fair market value', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Valuation409A.updateOne.mockResolvedValue({ modifiedCount: 1, matchedCount: 1 });
    AccountantQueue.findOne.mockResolvedValue(null);
  });

  describe('releaseToCompany', () => {
    it('refuses to release a valuation with no fairMarketValue key', async () => {
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_approved', fmv: 'absent' })
      );

      const res = makeRes();
      await accountantController.releaseToCompany(makeReq('admin'), res);

      // 400, not 500: the request is well-formed, the record is not releasable.
      expect(res.statusCode).toBe(400);
      expect(String(res.body?.error)).toMatch(/fair market value/i);

      // And crucially: nothing was written, so the record cannot be left
      // 'released' while still carrying no FMV.
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('refuses a null fairMarketValue', async () => {
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_approved', fmv: 'null' })
      );

      const res = makeRes();
      await accountantController.releaseToCompany(makeReq('admin'), res);

      expect(res.statusCode).toBe(400);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('refuses a zero fairMarketValue', async () => {
      // $0.00/share is not a defensible 409A result, and it is exactly what
      // the AI reconciliation falls back to when the cap table has no shares
      // (`totalFDShares > 0 ? ... : 0`). Accepting it would readmit this bug
      // in numeric disguise.
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_approved', fmv: 'zero' })
      );

      const res = makeRes();
      await accountantController.releaseToCompany(makeReq('admin'), res);

      expect(res.statusCode).toBe(400);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('refuses a non-numeric fairMarketValue', async () => {
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_approved', fmv: 'string' })
      );

      const res = makeRes();
      await accountantController.releaseToCompany(makeReq('admin'), res);

      expect(res.statusCode).toBe(400);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('still releases a valuation that has a real fairMarketValue', async () => {
      // Regression guard: the gate must not block the legitimate path.
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_approved', fmv: 'present' })
      );

      const res = makeRes();
      await accountantController.releaseToCompany(makeReq('admin'), res);

      expect(res.statusCode).not.toBe(400);
      expect(Valuation409A.updateOne).toHaveBeenCalled();
      expect(writtenSet(0).status).toBe('released');
    });

    it('still enforces the accountant_approved precondition', async () => {
      // The pre-existing status gate must survive; the FMV check is additional,
      // not a replacement.
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_review', fmv: 'present' })
      );

      const res = makeRes();
      await accountantController.releaseToCompany(makeReq('admin'), res);

      expect(res.statusCode).toBe(400);
      expect(String(res.body?.error)).toMatch(/accountant_approved/);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('still requires the admin role', async () => {
      const res = makeRes();
      await accountantController.releaseToCompany(makeReq('founder'), res);

      expect(res.statusCode).toBe(403);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });
  });

  describe('approveAndSign', () => {
    it('refuses to sign a valuation with no fairMarketValue', async () => {
      // The signature statement attests to professional standards for IRC
      // Section 409A compliance and stamps `fairMarketValue` into the record.
      // Signing with the field absent recorded `undefined` — an attestation to
      // a number that does not exist.
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_review', fmv: 'absent' })
      );

      const res = makeRes();
      await accountantController.approveAndSign(makeReq('accountant'), res);

      expect(res.statusCode).toBe(400);
      expect(String(res.body?.error)).toMatch(/fair market value/i);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('refuses to sign a zero fairMarketValue', async () => {
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_review', fmv: 'zero' })
      );

      const res = makeRes();
      await accountantController.approveAndSign(makeReq('accountant'), res);

      expect(res.statusCode).toBe(400);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('signs a valuation that has a real fairMarketValue, recording that number', async () => {
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_review', fmv: 'present' })
      );

      const res = makeRes();
      await accountantController.approveAndSign(makeReq('accountant'), res);

      expect(res.statusCode).not.toBe(400);
      const set = writtenSet(0);
      expect(set.status).toBe('accountant_approved');
      // The attested figure must be the real stored number, never undefined.
      expect(set.accountantSignatureRecord.fairMarketValue).toBe(4.25);
    });

    it('still requires confirmApproval', async () => {
      Valuation409A.findOne.mockResolvedValue(
        valuation({ status: 'accountant_review', fmv: 'present' })
      );

      const res = makeRes();
      await accountantController.approveAndSign(
        makeReq('accountant', { body: { confirmApproval: false } }),
        res
      );

      expect(res.statusCode).toBe(400);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('still requires an accountant or admin role', async () => {
      const res = makeRes();
      await accountantController.approveAndSign(makeReq('founder'), res);

      expect(res.statusCode).toBe(403);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });
  });
});
