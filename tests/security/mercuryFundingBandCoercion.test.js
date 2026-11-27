/**
 * Issue #1987: verifyFunding's wire-match band was built with `amount + tolerance`
 * on unvalidated request-body values, so a string operand CONCATENATED instead of
 * adding and the band's ceiling exploded.
 *
 *   {"amount":"250000","tolerance":1}  ->  maxAmount "2500001"   (band width 2,250,002)
 *   {"amount":250000,"tolerance":"1"}  ->  maxAmount "2500001"   (band width 2,250,002)
 *
 * `minAmount` used `-`, which coerces, so the FLOOR was always right. That is why
 * this survived review: the band looks sane from the side a reviewer checks first.
 *
 * WHY THIS LIVES IN tests/security RATHER THAN tests/unit
 *
 * The consequence is not a bad search result. `verifyFunding` persists the match
 * as `fundingVerification` — the audit record for why a SAFE is funded — and
 * transitions the instrument to `funded`, which `validTransitions` makes the sole
 * precondition for `converted`. So a wide band manufactures a funding attestation
 * for a wire that never funded the SAFE, on the one endpoint whose entire purpose
 * is to replace a human attestation with machine evidence.
 *
 * TWO-SIDED, AND BOTH HALVES ARE MUTATION-TESTED BELOW
 *
 * Either operand alone reproduces it. A fix that coerces only `amount` passes a
 * test that only varies `amount`, so each half is asserted independently and the
 * "both numeric" control proves the assertions are not vacuous.
 *
 * NOT numericField(). utils/numericField.js is for a STORED field and its own
 * docblock excludes request input ("do not use it to paper over a field that
 * should have been validated at the boundary"). Coercing here would turn
 * `amount: "abc"` into a search for a $0 wire — a confident wrong answer, which
 * is worse than the bug. The boundary REJECTS instead.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/mercuryService');
jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn(),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  queryRows: jest.fn(),
}));
jest.mock('../../models/SAFE', () => ({
  findOne: jest.fn(),
  canTransitionTo: jest.fn(),
  transitionTo: jest.fn(),
  updateOne: jest.fn(),
}));

const httpMocks = require('node-mocks-http');
const mercuryService = require('../../services/mercuryService');
const SAFE = require('../../models/SAFE');
const controller = require('../../controllers/mercuryController');

describe('Issue #1987: verifyFunding wire-match band coercion', () => {
  let req, res;

  // DB-shaped: a real SAFE row as models/SAFE.js stores it, at the caller's
  // own company (#1066 made verifyFunding authorize against req.user).
  const baseSafe = {
    _id: 'row-1',
    safeId: 'safe_abc123',
    companyId: 'company_456',
    investmentAmount: 250000,
    status: 'fully_signed',
    investorName: 'Alice',
  };

  beforeEach(() => {
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    req.user = { userId: 'user_123', _id: 'user_123', companyId: 'company_456', role: 'admin' };
    jest.clearAllMocks();
    SAFE.findOne.mockResolvedValue(baseSafe);
    SAFE.canTransitionTo.mockReturnValue(false); // keep these cases read-only
    mercuryService.searchTransactions.mockResolvedValue([]);
  });

  const bandFromCall = () => {
    const { minAmount, maxAmount } = mercuryService.searchTransactions.mock.calls[0][0];
    return { minAmount, maxAmount };
  };

  describe('the band is numeric and tight regardless of which operand is a string', () => {
    // The control. If this one ever fails the others prove nothing.
    it('both operands numeric — the band a correct caller already got', async () => {
      req.body = { safeId: 'safe_abc123', amount: 250000, tolerance: 1 };
      await controller.verifyFunding(req, res);

      expect(bandFromCall()).toEqual({ minAmount: 249999, maxAmount: 250001 });
    });

    it('string amount, numeric tolerance — half one of the defect', async () => {
      req.body = { safeId: 'safe_abc123', amount: '250000', tolerance: 1 };
      await controller.verifyFunding(req, res);

      const band = bandFromCall();
      // Pre-fix this was the string "2500001" — a $2,250,002-wide window.
      expect(band).toEqual({ minAmount: 249999, maxAmount: 250001 });
      expect(typeof band.maxAmount).toBe('number');
    });

    it('numeric amount, string tolerance — half two, which a one-sided fix misses', async () => {
      req.body = { safeId: 'safe_abc123', amount: 250000, tolerance: '1' };
      await controller.verifyFunding(req, res);

      const band = bandFromCall();
      expect(band).toEqual({ minAmount: 249999, maxAmount: 250001 });
      expect(typeof band.maxAmount).toBe('number');
    });

    it('both operands strings', async () => {
      req.body = { safeId: 'safe_abc123', amount: '250000', tolerance: '1' };
      await controller.verifyFunding(req, res);

      expect(bandFromCall()).toEqual({ minAmount: 249999, maxAmount: 250001 });
    });

    it('a large round amount, where concat was most destructive', async () => {
      // "2000000" + 1 -> "20000001": an 18,000,002-wide band.
      req.body = { safeId: 'safe_abc123', amount: '2000000', tolerance: 1 };
      await controller.verifyFunding(req, res);

      expect(bandFromCall()).toEqual({ minAmount: 1999999, maxAmount: 2000001 });
    });

    it('a non-default tolerance, which is the likelier string in practice', async () => {
      // tolerance is optional, so a form sends "500" as readily as 500.
      req.body = { safeId: 'safe_abc123', amount: 50000, tolerance: '500' };
      await controller.verifyFunding(req, res);

      expect(bandFromCall()).toEqual({ minAmount: 49500, maxAmount: 50500 });
    });

    it('omitted tolerance still defaults to 1', async () => {
      req.body = { safeId: 'safe_abc123', amount: 250000 };
      await controller.verifyFunding(req, res);

      expect(bandFromCall()).toEqual({ minAmount: 249999, maxAmount: 250001 });
    });
  });

  describe('the boundary refuses a value it cannot price, rather than coercing it to 0', () => {
    // The whole argument for rejecting over coercing: `numericField('abc')` is 0,
    // and a search for a $0 wire that matched would mark a real SAFE funded.
    it.each([
      ['a non-numeric amount', { amount: 'abc' }],
      ['an empty-string amount', { amount: '' }],
      ['a negative amount', { amount: -250000 }],
      ['an Infinity amount', { amount: Infinity }],
      ['an object amount', { amount: { $gt: 0 } }],
      ['an array amount', { amount: [250000] }],
    ])('400s on %s, and never reaches Mercury', async (_label, patch) => {
      req.body = { safeId: 'safe_abc123', tolerance: 1, ...patch };
      await controller.verifyFunding(req, res);

      expect(res.statusCode).toBe(400);
      expect(res._getJSONData().success).toBe(false);
      expect(mercuryService.searchTransactions).not.toHaveBeenCalled();
    });

    it.each([
      ['a non-numeric tolerance', { tolerance: 'wide' }],
      ['a negative tolerance', { tolerance: -5 }],
      ['an Infinity tolerance', { tolerance: Infinity }],
      ['an object tolerance', { tolerance: {} }],
    ])('400s on %s, and never reaches Mercury', async (_label, patch) => {
      req.body = { safeId: 'safe_abc123', amount: 250000, ...patch };
      await controller.verifyFunding(req, res);

      expect(res.statusCode).toBe(400);
      expect(res._getJSONData().success).toBe(false);
      expect(mercuryService.searchTransactions).not.toHaveBeenCalled();
    });

    it('a zero tolerance is legitimate — an exact-amount match', async () => {
      req.body = { safeId: 'safe_abc123', amount: 250000, tolerance: 0 };
      await controller.verifyFunding(req, res);

      expect(res.statusCode).toBe(200);
      expect(bandFromCall()).toEqual({ minAmount: 250000, maxAmount: 250000 });
    });

    it('amount:0 is still refused by the pre-existing presence check path, not silently searched', async () => {
      // 0 is not a fundable SAFE amount; it must not become a $0 wire hunt.
      req.body = { safeId: 'safe_abc123', amount: 0, tolerance: 1 };
      await controller.verifyFunding(req, res);

      expect(res.statusCode).toBe(400);
      expect(mercuryService.searchTransactions).not.toHaveBeenCalled();
    });
  });

  describe('the recorded match is the closest wire, not whichever arrived first', () => {
    /**
     * searchTransactions pushes in account-then-transaction order, and the
     * handler took matchingTxns[0]. With a correct tight band that is harmless;
     * it is what converts a wide band into a WRONG PERSISTED RECORD rather than
     * merely a noisy one, so it is fixed alongside.
     */
    const wires = [
      { id: 'txn_series_a', amount: 2000000, createdAt: '2026-11-25T00:00:00Z', status: 'sent' },
      { id: 'txn_other', amount: 1200000, createdAt: '2026-11-26T00:00:00Z', status: 'sent' },
      { id: 'txn_the_safe', amount: 250000, createdAt: '2026-11-20T00:00:00Z', status: 'sent' },
    ];

    it('picks the wire nearest the requested amount even when it is last', async () => {
      SAFE.canTransitionTo.mockReturnValue(true);
      SAFE.transitionTo.mockResolvedValue({ ...baseSafe, status: 'funded' });
      mercuryService.searchTransactions.mockResolvedValue(wires);

      req.body = { safeId: 'safe_abc123', amount: 250000, tolerance: 1 };
      await controller.verifyFunding(req, res);

      const { fundingVerification } = res._getJSONData().data;
      expect(fundingVerification.mercuryTransactionId).toBe('txn_the_safe');
      expect(fundingVerification.verifiedAmount).toBe(250000);
    });

    it('the attested amount is never an unrelated wire, which is the audit harm', async () => {
      SAFE.canTransitionTo.mockReturnValue(true);
      SAFE.transitionTo.mockResolvedValue({ ...baseSafe, status: 'funded' });
      mercuryService.searchTransactions.mockResolvedValue(wires);

      req.body = { safeId: 'safe_abc123', amount: 250000, tolerance: 1 };
      await controller.verifyFunding(req, res);

      const { verifiedAmount } = res._getJSONData().data.fundingVerification;
      expect(verifiedAmount).not.toBe(2000000);
      expect(verifiedAmount).not.toBe(1200000);
    });

    it('a credit is compared by magnitude, so a sign convention cannot flip the pick', async () => {
      SAFE.canTransitionTo.mockReturnValue(true);
      SAFE.transitionTo.mockResolvedValue({ ...baseSafe, status: 'funded' });
      mercuryService.searchTransactions.mockResolvedValue([
        { id: 'txn_far', amount: 400000, createdAt: '2026-11-25T00:00:00Z' },
        { id: 'txn_near_negative', amount: -250000, createdAt: '2026-11-20T00:00:00Z' },
      ]);

      req.body = { safeId: 'safe_abc123', amount: 250000, tolerance: 200000 };
      await controller.verifyFunding(req, res);

      const { fundingVerification } = res._getJSONData().data;
      expect(fundingVerification.mercuryTransactionId).toBe('txn_near_negative');
      expect(fundingVerification.verifiedAmount).toBe(250000);
    });

    it('a Mercury amount arriving as a string still ranks by magnitude', async () => {
      // The service passes Mercury JSON through untouched; a string here must
      // not sort lexicographically into the wrong pick.
      SAFE.canTransitionTo.mockReturnValue(true);
      SAFE.transitionTo.mockResolvedValue({ ...baseSafe, status: 'funded' });
      mercuryService.searchTransactions.mockResolvedValue([
        { id: 'txn_big', amount: '2000000', createdAt: '2026-11-25T00:00:00Z' },
        { id: 'txn_exact', amount: '250000', createdAt: '2026-11-20T00:00:00Z' },
      ]);

      req.body = { safeId: 'safe_abc123', amount: 250000, tolerance: 1 };
      await controller.verifyFunding(req, res);

      expect(res._getJSONData().data.fundingVerification.mercuryTransactionId).toBe('txn_exact');
    });
  });
});
