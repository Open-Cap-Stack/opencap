/**
 * Tests for unified scenario fundraise endpoint
 * Issue #661: POST /api/v1/scenarios/fundraise
 */

jest.mock('../../../services/dilutionCalculationService');
jest.mock('../../../services/safeDilutionService');

const DilutionCalculatorService = require('../../../services/dilutionCalculationService');
const SAFEDilutionService = require('../../../services/safeDilutionService');
const scenarioFundraiseController = require('../../../controllers/scenarioFundraiseController');

function makeReq(overrides = {}) {
  return {
    body: {
      preMoney: 10000000,
      raiseAmount: 2000000,
      instrument: 'priced',
      optionPoolExpansionPct: 10,
      stakeholders: [
        { stakeholderId: 'sh-1', name: 'Alice', sharesOwned: 1000000 },
        { stakeholderId: 'sh-2', name: 'Bob', sharesOwned: 500000 }
      ],
      existingShares: 1500000
    },
    user: { userId: 'user-1', companyId: 'co-1' },
    ...overrides
  };
}

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  };
}

describe('scenarioFundraiseController.fundraise', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should return 400 when preMoney is missing', async () => {
    const req = makeReq({ body: { raiseAmount: 2000000, instrument: 'priced', existingShares: 1000000 } });
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should return 400 when raiseAmount is missing', async () => {
    const req = makeReq({ body: { preMoney: 10000000, instrument: 'priced', existingShares: 1000000 } });
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should return 400 for invalid instrument type', async () => {
    const req = makeReq({ body: { preMoney: 10000000, raiseAmount: 2000000, instrument: 'invalid', existingShares: 1000000 } });
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should call dilution calculator for priced instrument', async () => {
    DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue({
      newSharePrice: 10,
      newShares: 200000,
      stakeholders: [
        { stakeholderId: 'sh-1', preOwnership: 66.67, postOwnership: 55.56 },
        { stakeholderId: 'sh-2', preOwnership: 33.33, postOwnership: 27.78 }
      ]
    });

    const req = makeReq();
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const responseData = res.json.mock.calls[0][0];
    expect(responseData).toHaveProperty('scenarioId');
    expect(responseData).toHaveProperty('ownershipTable');
    expect(Array.isArray(responseData.ownershipTable)).toBe(true);
  });

  it('should call SAFE dilution service for SAFE instrument', async () => {
    SAFEDilutionService.calculateSAFEDilution = jest.fn().mockResolvedValue({
      conversionShares: 150000,
      effectiveDiscount: 0.2,
      stakeholders: [
        { stakeholderId: 'sh-1', preOwnership: 66.67, postOwnership: 58.33 }
      ]
    });

    const req = makeReq({
      body: {
        preMoney: 10000000,
        raiseAmount: 1000000,
        instrument: 'safe',
        valuationCap: 8000000,
        discountRate: 0.2,
        existingShares: 1500000,
        stakeholders: [
          { stakeholderId: 'sh-1', name: 'Alice', sharesOwned: 1000000 }
        ]
      }
    });
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('should return per-stakeholder pre and post ownership table', async () => {
    DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue({
      newSharePrice: 10,
      newShares: 200000,
      stakeholders: [
        { stakeholderId: 'sh-1', name: 'Alice', preOwnership: 66.67, postOwnership: 55.56, sharesOwned: 1000000 }
      ]
    });

    const req = makeReq();
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    const responseData = res.json.mock.calls[0][0];
    expect(responseData.ownershipTable).toBeDefined();
    const row = responseData.ownershipTable[0];
    expect(row).toHaveProperty('stakeholderId');
    expect(row).toHaveProperty('preOwnershipPct');
    expect(row).toHaveProperty('postOwnershipPct');
  });

  it('should include a scenario ID in the response', async () => {
    DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue({
      newSharePrice: 10,
      newShares: 200000,
      stakeholders: []
    });

    const req = makeReq();
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    const responseData = res.json.mock.calls[0][0];
    expect(responseData.scenarioId).toBeDefined();
    expect(typeof responseData.scenarioId).toBe('string');
    expect(responseData.scenarioId.length).toBeGreaterThan(0);
  });

  it('should include scenario inputs summary in response', async () => {
    DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue({
      newSharePrice: 10,
      newShares: 200000,
      stakeholders: []
    });

    const req = makeReq();
    const res = makeRes();

    await scenarioFundraiseController.fundraise(req, res);

    const responseData = res.json.mock.calls[0][0];
    expect(responseData.inputs).toBeDefined();
    expect(responseData.inputs.preMoney).toBe(10000000);
    expect(responseData.inputs.raiseAmount).toBe(2000000);
    expect(responseData.inputs.instrument).toBe('priced');
  });

  /**
   * Issue #1859 — this controller is the third entry point into
   * DilutionCalculatorService.calculateFundingRound, and the only one whose
   * share base is SUMMED rather than supplied:
   *
   *   existingShares || stakeholders.reduce((sum, sh) => sum + (sh.sharesOwned || 0), 0) || 1000000
   *
   * `|| 0` guards absence, not type, so with the string share counts ZeroDB
   * really returns (#1220) every stakeholder's holding concatenated into one
   * long numeric string — and because that string is truthy, the `|| 1000000`
   * fallback never fired either. The whole model then ran against a nonsense
   * share base with no error anywhere.
   *
   * The fixtures above all use NUMBERS, which is why 13 green tests coexisted
   * with this.
   */
  describe('#1859 share base is summed numerically', () => {
    const capture = async (body) => {
      DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue({
        newSharePrice: 10, newShares: 200000, stakeholders: []
      });
      const res = makeRes();
      await scenarioFundraiseController.fundraise(makeReq({ body }), res);
      return DilutionCalculatorService.calculateFundingRound.mock.calls[0][0];
    };

    it('sums string share counts to 1,500,000 rather than concatenating them', async () => {
      // Pre-fix: '1000000' + '500000' -> "01000000500000", truthy, so it became
      // the share base verbatim — fourteen digits for 1.5M shares.
      const args = await capture({
        preMoney: 10000000,
        raiseAmount: 2000000,
        instrument: 'priced',
        stakeholders: [
          { stakeholderId: 'sh-1', name: 'Alice', sharesOwned: '1000000' },
          { stakeholderId: 'sh-2', name: 'Bob', sharesOwned: '500000' }
        ]
        // existingShares deliberately absent, so the reduce is the source
      });

      expect(args.existingShares).toBe(1500000);
      expect(typeof args.existingShares).toBe('number');
    });

    it('coerces an explicitly supplied string existingShares', async () => {
      const args = await capture({
        preMoney: 10000000,
        raiseAmount: 2000000,
        instrument: 'priced',
        stakeholders: [],
        existingShares: '8000000'
      });

      expect(args.existingShares).toBe(8000000);
    });

    it('still reaches the 1,000,000 fallback when there is genuinely nothing to sum', async () => {
      // The fallback had become unreachable: a concatenated string is truthy.
      // This asserts it works again, which is the part of the fix that is easy
      // to lose while fixing the sum.
      const args = await capture({
        preMoney: 10000000,
        raiseAmount: 2000000,
        instrument: 'priced',
        stakeholders: []
      });

      expect(args.existingShares).toBe(1000000);
    });

    it('ignores a stakeholder whose share count is unusable rather than poisoning the sum', async () => {
      /**
       * A `NaN` term makes the whole sum NaN, and `NaN || 1000000` is
       * 1000000 — so a single unusable row silently replaced the real share
       * base with the fallback, which looks like a plausible cap table.
       *
       * The share counts here deliberately sum to 2,750,000, NOT to the
       * 1,000,000 fallback: an assertion that happened to equal the fallback
       * would pass for the wrong reason and prove nothing.
       */
      const args = await capture({
        preMoney: 10000000,
        raiseAmount: 2000000,
        instrument: 'priced',
        stakeholders: [
          { stakeholderId: 'sh-1', name: 'Alice', sharesOwned: '2000000' },
          { stakeholderId: 'sh-2', name: 'Bob' },
          { stakeholderId: 'sh-3', name: 'Carol', sharesOwned: 'lots' },
          { stakeholderId: 'sh-4', name: 'Dan', sharesOwned: 750000 }
        ]
      });

      expect(args.existingShares).toBe(2750000);
      expect(args.existingShares).not.toBe(1000000);
    });
  });
});
