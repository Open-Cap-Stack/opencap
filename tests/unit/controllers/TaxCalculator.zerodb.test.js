/**
 * TaxCalculator Controller ZeroDB Migration Tests
 * Issue #20 - Batch 3 Controllers
 *
 * Issue #1146/#1073 fixture corrections. Every record fixture below gained a
 * `companyId`, and the delete/update cases gained a `findById` stub.
 *
 * Both follow from the same root cause: tax calculation rows never carried a
 * company at all, which is why #1146's list filter matched nothing and #1073's
 * requested ownership check was unimplementable. These fixtures modelled that
 * untenanted shape, so they were asserting behaviour that only made sense while
 * the data was unscoped — the same class of correction #1087 made to
 * documentDownloadPreview.
 *
 * The `findById` stubs are not padding: the by-ID handlers now resolve and
 * authorize BEFORE writing or deleting, so a test that stubs only
 * findByIdAndDelete is describing a delete that never checks whose record it is.
 */

// Mock the TaxCalculator model (controller uses this directly, not databaseAdapter)
jest.mock('../../../models/TaxCalculator', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

// Import controller and mocked model
const {
  calculateTax,
  getTaxCalculations,
  getTaxCalculationById,
  deleteTaxCalculation,
  updateTaxCalculation,
} = require('../../../controllers/TaxCalculator');

const TaxCalculator = require('../../../models/TaxCalculator');

describe('TaxCalculator Controller - ZeroDB Migration', () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      body: {},
      params: {},
      query: {},
      user: { userId: 'user_123', companyId: 'company_123', role: 'employee' },
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
  });

  describe('calculateTax', () => {
    it('should create a tax calculation successfully', async () => {
      const taxData = {
        calculationId: 'TAX001',
        SaleScenario: 'IPO',
        ShareClassInvolved: 'Common',
        SaleAmount: 100000,
        TaxRate: 0.25,
        TaxImplication: 'Capital Gains',
        TaxDueDate: '2024-04-15',
      };
      req.body = taxData;

      const mockSavedCalculation = {
        _id: 'calc123',
        ...taxData,
        CalculatedTax: 25000,
      };

      TaxCalculator.create.mockResolvedValue(mockSavedCalculation);

      await calculateTax(req, res);

      expect(TaxCalculator.create).toHaveBeenCalledWith({
        companyId: 'company_123',
        ...taxData,
        CalculatedTax: 25000,
      });
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(mockSavedCalculation);
    });

    it('should return 400 if required fields are missing', async () => {
      req.body = { calculationId: 'TAX001' };

      await calculateTax(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: 'Invalid tax calculation data' });
    });

    it('should return 500 on database error', async () => {
      req.body = {
        calculationId: 'TAX001',
        SaleScenario: 'IPO',
        ShareClassInvolved: 'Common',
        SaleAmount: 100000,
        TaxRate: 0.25,
        TaxImplication: 'Capital Gains',
        TaxDueDate: '2024-04-15',
      };
      TaxCalculator.create.mockRejectedValue(new Error('Database error'));

      await calculateTax(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Server error' });
    });
  });

  describe('getTaxCalculations', () => {
    it('should return all tax calculations', async () => {
      const mockCalculations = [
        { _id: '1', calculationId: 'TAX001', SaleAmount: 100000 },
        { _id: '2', calculationId: 'TAX002', SaleAmount: 200000 },
      ];

      TaxCalculator.find.mockResolvedValue(mockCalculations);

      await getTaxCalculations(req, res);

      expect(TaxCalculator.find).toHaveBeenCalledWith({ companyId: 'company_123' });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ taxCalculations: mockCalculations });
    });

    it('should return 200 with empty array when no calculations found', async () => {
      TaxCalculator.find.mockResolvedValue([]);

      await getTaxCalculations(req, res);

      // Controller returns 200 with empty array for consistent REST API behavior
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ taxCalculations: [] });
    });

    it('should return 500 on database error', async () => {
      TaxCalculator.find.mockRejectedValue(new Error('Database error'));

      await getTaxCalculations(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Server error' });
    });
  });

  describe('getTaxCalculationById', () => {
    it('should return a tax calculation by ID', async () => {
      const mockCalculation = {
        _id: 'calc123',
        companyId: 'company_123',
        calculationId: 'TAX001',
        SaleAmount: 100000,
      };
      req.params.id = 'calc123';

      TaxCalculator.findById.mockResolvedValue(mockCalculation);

      await getTaxCalculationById(req, res);

      expect(TaxCalculator.findById).toHaveBeenCalledWith('calc123');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ taxCalculation: mockCalculation });
    });

    it('should return 404 when calculation not found', async () => {
      req.params.id = 'nonexistent';
      TaxCalculator.findById.mockResolvedValue(null);

      await getTaxCalculationById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: 'Tax calculation not found' });
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'calc123';
      TaxCalculator.findById.mockRejectedValue(new Error('Database error'));

      await getTaxCalculationById(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Server error' });
    });
  });

  describe('deleteTaxCalculation', () => {
    it('should delete a tax calculation successfully', async () => {
      req.params.id = 'calc123';
      const mockDeletedCalculation = {
        _id: 'calc123', companyId: 'company_123', calculationId: 'TAX001',
      };

      // Resolve-then-authorize: the handler fetches before deleting now.
      TaxCalculator.findById.mockResolvedValue(mockDeletedCalculation);
      TaxCalculator.findByIdAndDelete.mockResolvedValue(mockDeletedCalculation);

      await deleteTaxCalculation(req, res);

      expect(TaxCalculator.findByIdAndDelete).toHaveBeenCalledWith('calc123');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ message: 'Tax calculation deleted' });
    });

    it('should return 404 when calculation not found', async () => {
      req.params.id = 'nonexistent';
      // The 404 now comes from the resolve step, before any delete is attempted.
      TaxCalculator.findById.mockResolvedValue(null);
      TaxCalculator.findByIdAndDelete.mockResolvedValue(null);

      await deleteTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: 'Tax calculation not found' });
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'calc123';
      TaxCalculator.findById.mockRejectedValue(new Error('Database error'));
      TaxCalculator.findByIdAndDelete.mockRejectedValue(new Error('Database error'));

      await deleteTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Server error' });
    });
  });

  describe('updateTaxCalculation', () => {
    it('should update a tax calculation successfully', async () => {
      req.params.id = 'calc123';
      req.body = { SaleAmount: 150000 };

      const existingCalculation = {
        _id: 'calc123',
        companyId: 'company_123',
        calculationId: 'TAX001',
        SaleAmount: 100000,
        TaxRate: 0.25,
      };

      const updatedCalculation = {
        _id: 'calc123',
        calculationId: 'TAX001',
        SaleAmount: 150000,
        TaxRate: 0.25,
        CalculatedTax: 37500,
      };

      TaxCalculator.findById.mockResolvedValue(existingCalculation);
      TaxCalculator.findByIdAndUpdate.mockResolvedValue(updatedCalculation);

      await updateTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ taxCalculation: updatedCalculation });
    });

    it('should return 404 when calculation not found during update', async () => {
      req.params.id = 'nonexistent';
      req.body = { SaleAmount: 150000 };
      TaxCalculator.findById.mockResolvedValue(null);

      await updateTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: 'Tax calculation not found' });
    });

    it('should return 400 for invalid numeric values', async () => {
      req.params.id = 'calc123';
      req.body = { TaxRate: 1.5 }; // Invalid: > 1

      const existingCalculation = {
        _id: 'calc123',
        companyId: 'company_123',
        SaleAmount: 100000,
        TaxRate: 0.25,
      };

      TaxCalculator.findById.mockResolvedValue(existingCalculation);

      await updateTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: 'Invalid tax calculation data' });
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'calc123';
      req.body = { SaleScenario: 'M&A' };

      // The handler resolves and authorizes first now, so the owned record has
      // to exist for the write — and its failure — to be reached at all.
      TaxCalculator.findById.mockResolvedValue({
        _id: 'calc123', companyId: 'company_123', SaleAmount: 100000, TaxRate: 0.25,
      });
      TaxCalculator.findByIdAndUpdate.mockRejectedValue(new Error('Database error'));

      await updateTaxCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Server error' });
    });
  });
});
