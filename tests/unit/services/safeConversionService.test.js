/**
 * SAFE Conversion Service Tests
 * Feature: Issue #68 - SAFE Conversion Engine
 */

jest.mock('../../../models/SAFE');
jest.mock('../../../models/SAFEConversion', () => {
  // Import the actual calculateConversion logic
  const actual = jest.requireActual('../../../models/SAFEConversion');
  return {
    ...actual,
    find: jest.fn(),
    findOne: jest.fn(),
    findById: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
    deleteOne: jest.fn(),
  };
});

const SAFEConversionService = require('../../../services/safeConversionService');
const SAFEConversion = require('../../../models/SAFEConversion');
const SAFE = require('../../../models/SAFE');

describe('SAFEConversionService', () => {
  describe('calculateConversion', () => {
    it('should use valuation cap when cap price is lower', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: 5000000,
        discountRate: 0.20,
        safeType: 'post-money'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      // Cap price = 5000000 / 5000000 = $1.00
      // Discount price = $2.00 * (1 - 0.20) = $1.60
      // Effective = MIN($1.00, $1.60) = $1.00
      expect(result.methodUsed).toBe('cap');
      expect(result.effectivePrice).toBe(1.00);
      expect(result.sharesIssued).toBe(100000); // 100000 / 1.00
    });

    it('should use discount when discount price is lower', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: 20000000,
        discountRate: 0.20,
        safeType: 'post-money'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      // Cap price = 20000000 / 5000000 = $4.00
      // Discount price = $2.00 * (1 - 0.20) = $1.60
      // Effective = MIN($4.00, $1.60) = $1.60
      expect(result.methodUsed).toBe('discount');
      expect(result.effectivePrice).toBe(1.60);
      expect(result.sharesIssued).toBe(62500); // floor(100000 / 1.60)
    });

    it('should use cap only when no discount rate', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: 5000000,
        discountRate: null,
        safeType: 'post-money'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      expect(result.methodUsed).toBe('cap');
      expect(result.effectivePrice).toBe(1.00);
    });

    it('should use discount only when no valuation cap', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: null,
        discountRate: 0.20,
        safeType: 'post-money'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      expect(result.methodUsed).toBe('discount');
      expect(result.effectivePrice).toBe(1.60);
    });

    it('should use series price when no cap or discount', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: null,
        discountRate: null,
        safeType: 'post-money'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      expect(result.methodUsed).toBe('series_price');
      expect(result.effectivePrice).toBe(2.00);
    });

    it('should handle MFN SAFE type', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: 5000000,
        discountRate: 0.20,
        safeType: 'mfn'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      expect(result.methodUsed).toBe('mfn');
    });

    it('should calculate ownership percentage', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: 5000000,
        safeType: 'post-money'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      // 100000 shares out of 5100000 post-conversion
      const expectedOwnership = (100000 / 5100000) * 100;
      expect(result.ownershipPercentage).toBeCloseTo(expectedOwnership, 2);
    });

    it('should calculate savings compared to series price', () => {
      const safeTerms = {
        investmentAmount: 100000,
        valuationCap: 5000000,
        safeType: 'post-money'
      };

      const roundTerms = {
        pricePerShare: 2.00,
        fullyDilutedShares: 5000000,
        preMoneyValuation: 10000000
      };

      const result = SAFEConversionService.calculateConversion(safeTerms, roundTerms);

      // Savings = ($2.00 - $1.00) * 100000 shares = $100,000
      expect(result.priceComparison.savings).toBe(100000);
    });
  });

  describe('previewRoundConversions', () => {
    /**
     * Issue #931: these fixtures are deliberately shaped like REAL ZeroDB rows,
     * which is the whole point of the issue.
     *
     * The previous version of this test mocked `SAFE.find` as a Mongoose query
     * builder — `mockReturnValue({ populate: jest.fn().mockResolvedValue(...) })`
     * — and gave each fixture an `_id` plus an `investorId` that was an OBJECT
     * carrying its own `._id`. None of that is true of this codebase: `SAFE.find`
     * resolves to a plain array (models/base/ZeroDBModel.js), ZeroDB rows carry
     * `row_id` and never `_id`, and `models/SAFE.js:18` declares `investorId` as
     * a `'string'`.
     *
     * So the test encoded the Mongoose fiction the production code was written
     * against, and therefore passed for every caller while the live endpoint
     * returned 500 `SAFE.find(...).populate is not a function` for everyone,
     * super_admin included. A mock that asserts the shape the code WISHES the
     * database had cannot catch the code being wrong about the database.
     *
     * Hence: no `populate`, no `_id`, `investorId` as a string, `row_id` present.
     */
    const zerodbSafeRows = () => ([
      {
        row_id: 'row-' + Math.random().toString(36).slice(2, 10),
        safeId: 'safe_1',
        companyId: 'COMP-test',
        investorId: 'stakeholder_1',
        investorName: 'Investor 1',
        investmentAmount: 100000,
        safeType: 'post-money',
        valuationCap: 5000000,
        discountRate: 0.20,
        proRataRights: true
      },
      {
        row_id: 'row-' + Math.random().toString(36).slice(2, 10),
        safeId: 'safe_2',
        companyId: 'COMP-test',
        investorId: 'stakeholder_2',
        investorName: 'Investor 2',
        investmentAmount: 50000,
        safeType: 'post-money',
        valuationCap: 8000000,
        discountRate: null,
        proRataRights: false
      }
    ]);

    const roundTerms = {
      pricePerShare: 2.00,
      fullyDilutedShares: 5000000,
      preMoneyValuation: 10000000
    };

    it('should preview conversions for all funded SAFEs', async () => {
      const companyId = 'id-' + Math.random().toString(36).slice(2, 10);
      SAFE.find = jest.fn().mockResolvedValue(zerodbSafeRows());

      const preview = await SAFEConversionService.previewRoundConversions(companyId, roundTerms);

      expect(preview.eligibleSAFEsCount).toBe(2);
      expect(preview.totalInvestment).toBe(150000);
      expect(preview.previews).toHaveLength(2);
      expect(preview.dilutionFromSAFEs).toBeGreaterThan(0);
    });

    it('does not call .populate() on the SAFE query (ZeroDB has no query builder)', async () => {
      const companyId = 'id-' + Math.random().toString(36).slice(2, 10);
      // A bare array, exactly what ZeroDBModel.find resolves to. If the service
      // still chains .populate(), this throws
      // "SAFE.find(...).populate is not a function" — the live 500 from #931.
      SAFE.find = jest.fn().mockResolvedValue(zerodbSafeRows());

      await expect(
        SAFEConversionService.previewRoundConversions(companyId, roundTerms)
      ).resolves.toBeDefined();

      expect(SAFE.find).toHaveBeenCalledWith({ companyId, status: 'funded' });
    });

    it('carries the business safeId forward, not a nonexistent _id', async () => {
      const companyId = 'id-' + Math.random().toString(36).slice(2, 10);
      SAFE.find = jest.fn().mockResolvedValue(zerodbSafeRows());

      const preview = await SAFEConversionService.previewRoundConversions(companyId, roundTerms);

      // `safe._id` is undefined on every ZeroDB row, so the old code put
      // undefined into SAFEConversion.safeId — a required field that
      // executeConversion later looks the SAFE up by.
      expect(preview.previews.map((p) => p.safeId)).toEqual(['safe_1', 'safe_2']);
      preview.previews.forEach((p) => {
        expect(p.safeId).toBeDefined();
        expect(typeof p.safeId).toBe('string');
      });
    });

    it('reads investorId as a plain string without dereferencing ._id', async () => {
      const companyId = 'id-' + Math.random().toString(36).slice(2, 10);
      SAFE.find = jest.fn().mockResolvedValue(zerodbSafeRows());

      const preview = await SAFEConversionService.previewRoundConversions(companyId, roundTerms);

      // models/SAFE.js:18 declares investorId as a string. The old code did
      // `safe.investorId._id`, which on a real row is undefined — and once
      // .populate() is removed would have been the next thing to break.
      expect(preview.previews.map((p) => p.investorId)).toEqual([
        'stakeholder_1',
        'stakeholder_2'
      ]);
    });

    it('survives a SAFE row with no investorId at all', async () => {
      const companyId = 'id-' + Math.random().toString(36).slice(2, 10);
      const [first] = zerodbSafeRows();
      delete first.investorId;
      SAFE.find = jest.fn().mockResolvedValue([first]);

      // `safe.investorId._id` would throw TypeError here. A null investorId must
      // degrade to a preview row, not a 500.
      const preview = await SAFEConversionService.previewRoundConversions(companyId, roundTerms);
      expect(preview.previews).toHaveLength(1);
      expect(preview.previews[0].investorId).toBeNull();
    });

    it('returns an empty preview when the company has no funded SAFEs', async () => {
      const companyId = 'id-' + Math.random().toString(36).slice(2, 10);
      SAFE.find = jest.fn().mockResolvedValue([]);

      const preview = await SAFEConversionService.previewRoundConversions(companyId, roundTerms);

      expect(preview.eligibleSAFEsCount).toBe(0);
      expect(preview.previews).toEqual([]);
      expect(preview.totalSharesFromConversion).toBe(0);
      // 0/5000000 — must be 0, not NaN.
      expect(preview.dilutionFromSAFEs).toBe(0);
    });
  });

  /**
   * Issue #931: the rest of the conversion workflow had the SAME MongoDB-era
   * breakage as previewRoundConversions, each an independent 500:
   *
   *   createRoundConversions   `new SAFEConversion(...)` + `.save()`
   *   approveRoundConversions  `conversion.approve(userId)`
   *   executeConversion        `conversion.execute(userId)`,
   *                            `SAFE.findById(safeId)`,
   *                            `safe.recordConversion(data, userId)`
   *
   * `models/SAFEConversion.js` and `models/SAFE.js` are OBJECT LITERALS of
   * statics (SAFEConversion.js:109, SAFE.js:110) — no constructor, no
   * prototype methods — and every static takes the id as its FIRST argument.
   * So fixing only the preview would have moved the 500 one step down the
   * workflow rather than making conversion work.
   */
  describe('conversion workflow uses ZeroDB statics, not Mongoose documents', () => {
    const previewSafeRow = {
      row_id: 'row-abc',
      safeId: 'safe_9',
      companyId: 'COMP-test',
      investorId: 'stakeholder_9',
      investorName: 'Investor 9',
      investmentAmount: 100000,
      safeType: 'post-money',
      valuationCap: 5000000,
      discountRate: 0.20,
      proRataRights: true
    };

    const roundTerms = {
      roundName: 'Series A',
      roundType: 'priced',
      pricePerShare: 2.0,
      fullyDilutedShares: 5000000,
      preMoneyValuation: 10000000,
      totalRoundSize: 2000000
    };

    it('createRoundConversions persists via SAFEConversion.create, not new+save', async () => {
      SAFE.find = jest.fn().mockResolvedValue([previewSafeRow]);
      SAFEConversion.create = jest.fn().mockImplementation(async (data) => ({
        ...data,
        conversionId: 'conv_test'
      }));

      const result = await SAFEConversionService.createRoundConversions(
        'COMP-test',
        'round_1',
        roundTerms,
        'sc_1',
        'user_1'
      );

      expect(SAFEConversion.create).toHaveBeenCalledTimes(1);
      expect(result.conversionsCreated).toBe(1);

      // The conversion must carry the SAFE's business key, because
      // executeConversion resolves the SAFE by it.
      const created = SAFEConversion.create.mock.calls[0][0];
      expect(created.safeId).toBe('safe_9');
      expect(created.companyId).toBe('COMP-test');
      expect(created.investorId).toBe('stakeholder_9');
      expect(created.createdBy).toBe('user_1');
    });

    it('approveRoundConversions calls the static with conversionId first', async () => {
      // Issue #1771 (part 2): the service no longer issues its own
      // `find({ fundingRoundId, status: 'pending' })`. That inline query was
      // unscoped, so a round-level approve approved every tenant's pending
      // conversions sharing the round key. It now reads through the model's
      // company-scoped `getPendingForRound`, which is the method this double
      // replaces.
      //
      // Mocking the selector rather than `find` keeps this test about what it
      // was always about (approve's argument ORDER), while the scoping itself
      // is asserted for real — against the live model and transport — in
      // tests/security/safeConversionRoundScope.test.js.
      SAFEConversion.getPendingForRound = jest.fn().mockResolvedValue([
        { conversionId: 'conv_a', investorName: 'A', companyId: 'COMP-test' },
        { conversionId: 'conv_b', investorName: 'B', companyId: 'COMP-test' }
      ]);
      SAFEConversion.approve = jest.fn().mockResolvedValue({ status: 'approved' });

      const result = await SAFEConversionService.approveRoundConversions(
        'round_1', 'user_1', 'COMP-test'
      );

      expect(result.approvedCount).toBe(2);
      // Argument ORDER is the bug: approve(conversionId, userId), not
      // approve(userId). Asserting the exact calls pins it.
      expect(SAFEConversion.approve).toHaveBeenNthCalledWith(1, 'conv_a', 'user_1');
      expect(SAFEConversion.approve).toHaveBeenNthCalledWith(2, 'conv_b', 'user_1');
      // The company the caller was authorized for reaches the selector, rather
      // than the selector being called unscoped and the result filtered after.
      expect(SAFEConversion.getPendingForRound)
        .toHaveBeenCalledWith('round_1', 'COMP-test');
    });

    it('executeConversion calls SAFEConversion.execute(conversionId, userId, grantId)', async () => {
      const conversion = {
        conversionId: 'conv_x',
        companyId: 'COMP-test',
        safeId: 'safe_9',
        fundingRoundId: 'round_1',
        shareClassId: 'sc_1',
        sharesIssued: 50000,
        pricePerShare: 1.0,
        calculation: { methodUsed: 'cap', effectivePrice: 1.0 }
      };

      SAFEConversion.findOne = jest.fn().mockResolvedValue(conversion);
      SAFEConversion.execute = jest.fn().mockResolvedValue({
        ...conversion,
        status: 'executed'
      });
      SAFE.findOne = jest.fn().mockResolvedValue({ safeId: 'safe_9', status: 'funded' });
      SAFE.recordConversion = jest.fn().mockResolvedValue({ status: 'converted' });

      const result = await SAFEConversionService.executeConversion(
        'conv_x',
        'user_1',
        'grant_1',
        'COMP-test'
      );

      expect(SAFEConversion.execute).toHaveBeenCalledWith('conv_x', 'user_1', 'grant_1');
      // The post-execution row, not the pre-execution snapshot.
      expect(result.status).toBe('executed');
    });

    it('executeConversion resolves the SAFE by safeId, never by findById(_id)', async () => {
      const conversion = {
        conversionId: 'conv_x',
        companyId: 'COMP-test',
        safeId: 'safe_9',
        sharesIssued: 50000,
        calculation: { methodUsed: 'cap', effectivePrice: 1.0 }
      };

      SAFEConversion.findOne = jest.fn().mockResolvedValue(conversion);
      SAFEConversion.execute = jest.fn().mockResolvedValue({ ...conversion, status: 'executed' });
      SAFE.findOne = jest.fn().mockResolvedValue({ safeId: 'safe_9', status: 'funded' });
      SAFE.recordConversion = jest.fn().mockResolvedValue({});
      // ZeroDBModel.findById filters on { _id: id } and ZeroDB rows have no
      // _id, so this ALWAYS resolved null — and the null was swallowed by
      // `if (safe)`, silently leaving the SAFE at 'funded' after its own
      // conversion executed. If the service still used it, SAFE.findOne would
      // not be called and recordConversion would be skipped.
      SAFE.findById = jest.fn().mockResolvedValue(null);

      await SAFEConversionService.executeConversion('conv_x', 'user_1', null, 'COMP-test');

      expect(SAFE.findOne).toHaveBeenCalledWith({ safeId: 'safe_9' });
      expect(SAFE.findById).not.toHaveBeenCalled();
      // recordConversion(safeId, data, userId) — id FIRST.
      expect(SAFE.recordConversion).toHaveBeenCalledTimes(1);
      const [safeIdArg, dataArg, userArg] = SAFE.recordConversion.mock.calls[0];
      expect(safeIdArg).toBe('safe_9');
      expect(dataArg.shares).toBe(50000);
      expect(userArg).toBe('user_1');
    });

    it('executeConversion still refuses a cross-company conversionId', async () => {
      SAFEConversion.findOne = jest.fn().mockResolvedValue({
        conversionId: 'conv_victim',
        companyId: 'COMP-victim',
        safeId: 'safe_v'
      });
      SAFEConversion.execute = jest.fn();
      SAFE.recordConversion = jest.fn();

      // #898's guard must survive this refactor — nothing may be written.
      await expect(
        SAFEConversionService.executeConversion('conv_victim', 'user_1', null, 'COMP-attacker')
      ).rejects.toThrow('Conversion not found');

      expect(SAFEConversion.execute).not.toHaveBeenCalled();
      expect(SAFE.recordConversion).not.toHaveBeenCalled();
    });
  });

  describe('calculateProRataAllocation', () => {
    it('should calculate pro-rata based on ownership', () => {
      const conversionPreview = {
        calculation: {
          ownershipPercentage: 2.0 // 2%
        }
      };

      const roundTerms = {
        totalRoundSize: 5000000
      };

      const allocation = SAFEConversionService.calculateProRataAllocation(conversionPreview, roundTerms);

      expect(allocation).toBe(100000); // 2% of $5M
    });

    it('should return null when no round size', () => {
      const conversionPreview = {
        calculation: { ownershipPercentage: 2.0 }
      };

      const roundTerms = {};

      const allocation = SAFEConversionService.calculateProRataAllocation(conversionPreview, roundTerms);

      expect(allocation).toBeNull();
    });
  });

  describe('calculateMFNTerms', () => {
    it('should find best terms among all SAFEs', async () => {
      const companyId = 'id-' + Math.random().toString(36).slice(2, 10);

      const mockSafes = [
        { valuationCap: 8000000, discountRate: 0.15 },
        { valuationCap: 5000000, discountRate: 0.20 },
        { valuationCap: 10000000, discountRate: 0.10 }
      ];

      SAFE.find = jest.fn().mockResolvedValue(mockSafes);

      const mfnTerms = await SAFEConversionService.calculateMFNTerms(companyId);

      expect(mfnTerms.valuationCap).toBe(5000000); // Lowest cap
      expect(mfnTerms.discountRate).toBe(0.20); // Highest discount
      expect(mfnTerms.safesAnalyzed).toBe(3);
    });
  });
});
