/**
 * DilutionController Tests
 *
 * Issue #342: Division by zero risk in dilutionController.js
 *
 * Tests for input validation and edge cases to prevent division by zero errors.
 */

const httpMocks = require('node-mocks-http');
const dilutionController = require('../../../controllers/dilutionController');
const DilutionCalculatorService = require('../../../services/dilutionCalculationService');
const SAFEDilutionService = require('../../../services/safeDilutionService');
const OptionPoolCalculatorService = require('../../../services/optionPoolCalculatorService');

// Mock the services
jest.mock('../../../services/dilutionCalculationService');
jest.mock('../../../services/safeDilutionService');
jest.mock('../../../services/optionPoolCalculatorService');

describe('DilutionController', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    // Issue #945: these endpoints now verify the caller may act for the company
    // named in the request. createRequest() has no `user` — a shape that cannot
    // occur behind authenticateToken, and whose absence is precisely what let
    // an unchecked companyId through. The fixtures below all use
    // 'company-123', so give the caller that company.
    req.user = {
      _id: 'user-123',
      userId: 'user-123',
      role: 'founder',
      companyId: 'company-123'
    };
  });

  describe('calculate', () => {
    it('should return 400 when existingShares is zero', async () => {
      req.body = {
        companyId: 'company-123',
        preMoney: 10000000,
        newInvestment: 5000000,
        existingShares: 0
      };

      await dilutionController.calculate(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      // Zero is treated as a missing required field (falsy value)
      expect(data.error).toBeDefined();
    });

    it('should return 400 when existingShares is negative', async () => {
      req.body = {
        companyId: 'company-123',
        preMoney: 10000000,
        newInvestment: 5000000,
        existingShares: -100
      };

      await dilutionController.calculate(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('existingShares must be a positive number');
    });

    it('should return 400 when preMoney is negative', async () => {
      req.body = {
        companyId: 'company-123',
        preMoney: -10000000,
        newInvestment: 5000000,
        existingShares: 1000000
      };

      await dilutionController.calculate(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('preMoney and newInvestment cannot be negative');
    });

    it('should return 400 when newInvestment is negative', async () => {
      req.body = {
        companyId: 'company-123',
        preMoney: 10000000,
        newInvestment: -5000000,
        existingShares: 1000000
      };

      await dilutionController.calculate(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('preMoney and newInvestment cannot be negative');
    });

    it('should calculate dilution successfully with valid inputs', async () => {
      req.body = {
        companyId: 'company-123',
        preMoney: 10000000,
        newInvestment: 5000000,
        existingShares: 1000000
      };

      const mockResult = {
        postMoney: 15000000,
        newShares: 500000,
        dilutionPercentage: 33.33
      };

      DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue(mockResult);

      await dilutionController.calculate(req, res);

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.success).toBe(true);
      expect(data.data).toEqual(mockResult);
    });

    it('should return 400 when required fields are missing', async () => {
      req.body = {
        companyId: 'company-123'
        // Missing preMoney, newInvestment, existingShares
      };

      await dilutionController.calculate(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('Missing required fields');
    });
  });

  describe('calculateSAFE', () => {
    it('should return 400 when existingShares is zero', async () => {
      req.body = {
        companyId: 'company-123',
        safeAmount: 1000000,
        existingShares: 0,
        valuationCap: 10000000
      };

      await dilutionController.calculateSAFE(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      // Zero is treated as a missing required field (falsy value)
      expect(data.error).toBeDefined();
    });

    it('should return 400 when existingShares is negative', async () => {
      req.body = {
        companyId: 'company-123',
        safeAmount: 1000000,
        existingShares: -500,
        valuationCap: 10000000
      };

      await dilutionController.calculateSAFE(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('existingShares must be a positive number');
    });

    it('should return 400 when safeAmount is negative', async () => {
      req.body = {
        companyId: 'company-123',
        safeAmount: -1000000,
        existingShares: 1000000,
        valuationCap: 10000000
      };

      await dilutionController.calculateSAFE(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('safeAmount cannot be negative');
    });

    it('should return 400 when valuationCap is zero or negative', async () => {
      req.body = {
        companyId: 'company-123',
        safeAmount: 1000000,
        existingShares: 1000000,
        valuationCap: -1000
      };

      await dilutionController.calculateSAFE(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('valuationCap must be a positive number');
    });

    it('should return 400 when discountRate is out of range', async () => {
      req.body = {
        companyId: 'company-123',
        safeAmount: 1000000,
        existingShares: 1000000,
        discountRate: 150
      };

      await dilutionController.calculateSAFE(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('discountRate must be between 0 and 100');
    });

    it('should calculate SAFE dilution successfully with valid inputs', async () => {
      req.body = {
        companyId: 'company-123',
        safeAmount: 1000000,
        existingShares: 1000000,
        valuationCap: 10000000
      };

      const mockResult = {
        safeShares: 100000,
        dilutionPercentage: 9.09
      };

      SAFEDilutionService.calculateSAFEDilution = jest.fn().mockResolvedValue(mockResult);

      await dilutionController.calculateSAFE(req, res);

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.success).toBe(true);
      expect(data.data).toEqual(mockResult);
    });
  });

  describe('calculateOptionPool', () => {
    it('should return 400 when currentTotalShares is zero', async () => {
      req.body = {
        companyId: 'company-123',
        targetPoolPercentage: 15,
        currentTotalShares: 0
      };

      await dilutionController.calculateOptionPool(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      // Zero is treated as a missing required field (falsy value)
      expect(data.error).toBeDefined();
    });

    it('should return 400 when currentTotalShares is negative', async () => {
      req.body = {
        companyId: 'company-123',
        targetPoolPercentage: 15,
        currentTotalShares: -1000000
      };

      await dilutionController.calculateOptionPool(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('currentTotalShares must be a positive number');
    });

    it('should return 400 when targetPoolPercentage is out of range', async () => {
      req.body = {
        companyId: 'company-123',
        targetPoolPercentage: 150,
        currentTotalShares: 1000000
      };

      await dilutionController.calculateOptionPool(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('targetPoolPercentage must be between 0 and 100');
    });

    it('should return 400 when currentPoolShares is negative', async () => {
      req.body = {
        companyId: 'company-123',
        targetPoolPercentage: 15,
        currentTotalShares: 1000000,
        currentPoolShares: -50000
      };

      await dilutionController.calculateOptionPool(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('currentPoolShares cannot be negative');
    });

    it('should calculate option pool dilution successfully with valid inputs', async () => {
      req.body = {
        companyId: 'company-123',
        targetPoolPercentage: 15,
        currentTotalShares: 1000000,
        currentPoolShares: 50000
      };

      const mockResult = {
        newPoolShares: 100000,
        dilutionPercentage: 10.0
      };

      OptionPoolCalculatorService.calculateOptionPoolDilution = jest.fn().mockResolvedValue(mockResult);

      await dilutionController.calculateOptionPool(req, res);

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.success).toBe(true);
      expect(data.data).toEqual(mockResult);
    });
  });

  describe('calculateMultiRound', () => {
    it('should return 400 when initial existingShares is zero', async () => {
      req.body = {
        companyId: 'company-123',
        rounds: [
          {
            existingShares: 0,
            preMoney: 10000000,
            newInvestment: 5000000
          }
        ]
      };

      await dilutionController.calculateMultiRound(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('initial existingShares must be a positive number');
    });

    it('should return 400 when round preMoney is negative', async () => {
      req.body = {
        companyId: 'company-123',
        rounds: [
          {
            existingShares: 1000000,
            preMoney: -10000000,
            newInvestment: 5000000
          }
        ]
      };

      await dilutionController.calculateMultiRound(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('preMoney and newInvestment cannot be negative');
    });

    it('should return 400 when rounds array is empty', async () => {
      req.body = {
        companyId: 'company-123',
        rounds: []
      };

      await dilutionController.calculateMultiRound(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.error).toContain('Missing required fields');
    });

    it('should calculate multi-round dilution successfully with valid inputs', async () => {
      req.body = {
        companyId: 'company-123',
        rounds: [
          {
            name: 'Series A',
            existingShares: 1000000,
            preMoney: 10000000,
            newInvestment: 5000000
          }
        ]
      };

      const mockRoundResult = {
        postMoney: 15000000,
        newShares: 500000,
        totalShares: 1500000,
        dilutionPercentage: 33.33
      };

      DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue(mockRoundResult);

      await dilutionController.calculateMultiRound(req, res);

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.success).toBe(true);
      expect(data.data.rounds).toBeDefined();
      expect(data.data.summary).toBeDefined();
    });
  });

  /**
   * Issue #1859 — type validation BEFORE magnitude validation.
   *
   * Every numeric check in this controller was a magnitude comparison, and a
   * comparison against a non-numeric value is false in BOTH directions:
   *
   *   'abc' <= 0   -> false   so it passed "must be positive"
   *   'abc' >= 100 -> false   so it passed "must be under 100"
   *
   * So the guards did not reject garbage; they stopped meaning anything in its
   * presence, and the value reached the service to become NaN. The 21 tests
   * above all pass NUMBERS, which is exactly why they coexisted with this.
   *
   * These cases assert that a bad TYPE 400s, and — just as important — that a
   * numeric STRING is still accepted, because JSON bodies from forms and MCP
   * clients legitimately carry "10000000" and rejecting those would be a
   * breaking API change dressed up as a bug fix.
   */
  describe('#1859 numeric type validation', () => {
    const okServiceStubs = () => {
      DilutionCalculatorService.calculateFundingRound = jest.fn()
        .mockResolvedValue({ postMoney: 12000000, totalShares: 9600000, newShares: 1600000 });
      SAFEDilutionService.calculateSAFEDilution = jest.fn().mockResolvedValue({ ok: true });
      OptionPoolCalculatorService.calculateOptionPoolDilution = jest.fn()
        .mockResolvedValue({ ok: true });
    };

    describe('calculate', () => {
      it.each([
        ['a non-numeric string', 'abc'],
        ['a numeric-looking string with trailing garbage', '10000000abc'],
        ['an array', []],
        ['an object', {}],
        ['NaN', Number.NaN],
        ['Infinity', Number.POSITIVE_INFINITY],
      ])('400s when preMoney is %s', async (_label, bad) => {
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          preMoney: bad,
          newInvestment: 2000000,
          existingShares: 8000000
        };

        await dilutionController.calculate(req, res);

        expect(res.statusCode).toBe(400);
        expect(DilutionCalculatorService.calculateFundingRound).not.toHaveBeenCalled();
      });

      it('accepts numeric strings, which real JSON bodies carry', async () => {
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          preMoney: '10000000',
          newInvestment: '2000000',
          existingShares: '8000000'
        };

        await dilutionController.calculate(req, res);

        expect(res.statusCode).toBe(200);
        expect(DilutionCalculatorService.calculateFundingRound).toHaveBeenCalled();
      });

      it('400s on a non-numeric optional sharePrice rather than ignoring it', async () => {
        // Optional means "may be absent", not "may be rubbish". Absent is a
        // real case (#1189); rubbish is a client bug and deserves a 400.
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          preMoney: 10000000,
          newInvestment: 2000000,
          existingShares: 8000000,
          sharePrice: 'cheap'
        };

        await dilutionController.calculate(req, res);

        expect(res.statusCode).toBe(400);
        expect(DilutionCalculatorService.calculateFundingRound).not.toHaveBeenCalled();
      });

      it('still accepts an absent optional sharePrice', async () => {
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          preMoney: 10000000,
          newInvestment: 2000000,
          existingShares: 8000000
        };

        await dilutionController.calculate(req, res);

        expect(res.statusCode).toBe(200);
      });
    });

    describe('calculateSAFE', () => {
      it('400s on a non-numeric discountRate instead of passing the range check', async () => {
        // The clearest case in the file: `discountRate < 0 || discountRate > 100`
        // is false on BOTH sides for 'abc', so it passed a range check at both
        // ends and reached the service.
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          safeAmount: 250000,
          existingShares: 8000000,
          discountRate: 'abc'
        };

        await dilutionController.calculateSAFE(req, res);

        expect(res.statusCode).toBe(400);
        expect(SAFEDilutionService.calculateSAFEDilution).not.toHaveBeenCalled();
      });

      it('still rejects a numerically out-of-range discountRate', async () => {
        // Anti-regression: the type check must not displace the range check.
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          safeAmount: 250000,
          existingShares: 8000000,
          discountRate: 150
        };

        await dilutionController.calculateSAFE(req, res);

        expect(res.statusCode).toBe(400);
        expect(SAFEDilutionService.calculateSAFEDilution).not.toHaveBeenCalled();
      });

      it('accepts a numeric-string valuationCap', async () => {
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          safeAmount: '250000',
          existingShares: '8000000',
          valuationCap: '10000000'
        };

        await dilutionController.calculateSAFE(req, res);

        expect(res.statusCode).toBe(200);
        expect(SAFEDilutionService.calculateSAFEDilution).toHaveBeenCalled();
      });
    });

    describe('calculateOptionPool', () => {
      it('400s on a non-numeric targetPoolPercentage', async () => {
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          targetPoolPercentage: 'ten percent',
          currentTotalShares: 9000000
        };

        await dilutionController.calculateOptionPool(req, res);

        expect(res.statusCode).toBe(400);
        expect(OptionPoolCalculatorService.calculateOptionPoolDilution).not.toHaveBeenCalled();
      });
    });

    describe('calculateMultiRound', () => {
      it('400s on a round with no preMoney instead of computing NaN', async () => {
        /**
         * The headline of this issue's item (4). `round.preMoney < 0` was the
         * only check, and `undefined < 0` is false — so this body used to pass
         * validation, compute `undefined / currentShares` as the share price,
         * and return 200 with NaN figures throughout.
         */
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          rounds: [
            { existingShares: 8000000, preMoney: 10000000, newInvestment: 2000000 },
            { newInvestment: 5000000 }
          ]
        };

        await dilutionController.calculateMultiRound(req, res);

        expect(res.statusCode).toBe(400);
        const data = JSON.parse(res._getData());
        expect(data.error).toMatch(/preMoney/);
      });

      it('names the offending field so a ten-round body is debuggable', async () => {
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          rounds: [
            { existingShares: 8000000, preMoney: 10000000, newInvestment: 2000000 },
            { preMoney: 20000000, newInvestment: 'lots' }
          ]
        };

        await dilutionController.calculateMultiRound(req, res);

        expect(res.statusCode).toBe(400);
        const data = JSON.parse(res._getData());
        expect(data.error).toMatch(/newInvestment/);
      });

      it('accepts an all-numeric-string multi-round body', async () => {
        okServiceStubs();
        req.body = {
          companyId: 'company-123',
          rounds: [
            { existingShares: '8000000', preMoney: '10000000', newInvestment: '2000000' }
          ]
        };

        await dilutionController.calculateMultiRound(req, res);

        expect(res.statusCode).toBe(200);
      });
    });
  });
});
