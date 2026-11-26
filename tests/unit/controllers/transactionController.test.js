/**
 * Unit Tests for Transaction Controller (ZeroDB Migration)
 *
 * Feature: OCAE-18: Migrate Transaction controller to ZeroDB
 * TDD Red Phase: Tests written before implementation
 */

const transactionController = require('../../../controllers/transactionController');
const zerodbService = require('../../../services/zerodbService');

// Mock ZeroDB service
jest.mock('../../../services/zerodbService');

describe('Transaction Controller (ZeroDB)', () => {
  let mockReq;
  let mockRes;
  let mockNext;

  beforeEach(() => {
    jest.clearAllMocks();

    mockReq = {
      params: {},
      query: {},
      body: {},
      // Transactions are company-scoped: without a companyId the list
      // handler now correctly returns nothing rather than querying every
      // company (#843).
      user: { id: 'user-123', userId: 'user-123', role: 'employee', companyId: 'test-company' }
    };

    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };

    mockNext = jest.fn();

    // Reset ZeroDB mock
    zerodbService.queryTable = jest.fn();
    zerodbService.insertRow = jest.fn();
    zerodbService.updateRows = jest.fn();
    zerodbService.deleteRows = jest.fn();
    zerodbService.countRows = jest.fn();
  });

  describe('createTransaction', () => {
    // #1009: companyId in the body is now ignored — createTransaction pins the
    // row to the caller's own company via resolveTargetCompanyId — so this
    // fixture's 'company-456' is deliberately left in place as the value that
    // must NOT reach the row. (It previously declared companyId twice; the
    // stray duplicate is removed.)
    const validTransactionData = {
      transactionId: 'txn-001',
      userId: 'user-123',
      companyId: 'company-456',
      amount: 1000,
      currency: 'USD',
      type: 'payment',
      status: 'pending',
      description: 'Test transaction'
    };

    it('should create a new transaction successfully', async () => {
      mockReq.body = validTransactionData;
      const createdTransaction = {
        ...validTransactionData,
        id: 'zerodb-id-123',
        createdAt: new Date().toISOString()
      };

      zerodbService.insertRow.mockResolvedValue({ rows: [createdTransaction] });

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          transactionId: 'txn-001',
        companyId: 'test-company',
          userId: 'user-123',
          amount: 1000,
          currency: 'USD',
          type: 'payment',
          status: 'pending'
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        transactionId: 'txn-001'
      }));
    });

    it('should return 400 for missing required fields', async () => {
      mockReq.body = { amount: 1000 }; // Missing required fields

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.any(String) })
      );
    });

    it('should return 400 for invalid currency code', async () => {
      mockReq.body = {
        ...validTransactionData,
        currency: 'INVALID'
      };

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('currency') })
      );
    });

    it('should return 400 for invalid transaction type', async () => {
      mockReq.body = {
        ...validTransactionData,
        type: 'invalid_type'
      };

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('type') })
      );
    });

    it('should return 400 for invalid transaction status', async () => {
      mockReq.body = {
        ...validTransactionData,
        status: 'invalid_status'
      };

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('status') })
      );
    });

    it('should return 400 for negative amount', async () => {
      mockReq.body = {
        ...validTransactionData,
        amount: -100
      };

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('amount') })
      );
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.body = validTransactionData;
      zerodbService.insertRow.mockRejectedValue(new Error('ZeroDB connection failed'));

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.any(String) })
      );
    });
  });

  describe('getTransaction', () => {
    it('should retrieve a transaction by ID', async () => {
      mockReq.params.id = 'txn-001';
      const mockTransaction = {
        id: 'zerodb-id-123',
        transactionId: 'txn-001',
        companyId: 'test-company',
        userId: 'user-123',
        amount: 1000,
        currency: 'USD',
        type: 'payment',
        status: 'completed'
      };

      zerodbService.queryTable.mockResolvedValue([mockTransaction]);

      await transactionController.getTransaction(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: { transactionId: 'txn-001' }
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(mockTransaction);
    });

    it('should return 400 for missing transaction ID', async () => {
      mockReq.params.id = undefined;

      await transactionController.getTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('ID') })
      );
    });

    it('should return 404 when transaction not found', async () => {
      mockReq.params.id = 'non-existent-txn';
      zerodbService.queryTable.mockResolvedValue([]);

      await transactionController.getTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('not found') })
      );
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.params.id = 'txn-001';
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB query failed'));

      await transactionController.getTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.any(String) })
      );
    });
  });

  describe('listTransactions', () => {
    const mockTransactions = [
      { transactionId: 'txn-001', amount: 1000, status: 'completed' },
      { transactionId: 'txn-002', amount: 2000, status: 'pending' }
    ];

    it('should list all transactions with pagination', async () => {
      mockReq.query = { page: 1, limit: 10 };
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      // Controller fetches with filter and sort, then paginates in-memory
      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.any(Object),
          sort: { createdAt: -1 }
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        transactions: expect.any(Array),
        totalCount: expect.any(Number),
        currentPage: 1,
        totalPages: expect.any(Number)
      }));
    });

    it('ignores a query companyId naming another company and uses the session', async () => {
      // Resolving as `req.query.companyId || req.user.companyId` let the query
      // param win, so a non-admin could still read another tenant (#843).
      mockReq.query = { companyId: 'company-456' };
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.objectContaining({ companyId: 'test-company' })
        })
      );
    });

    it('scopes to the session company when no companyId is supplied', async () => {
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.objectContaining({ companyId: 'test-company' })
        })
      );
    });

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to super_admin rather than deleted, so the legitimate
    // platform-override path stays covered.
    it('lets a super_admin target another company explicitly', async () => {
      // The cross-company override is deliberate for the platform tier, which
      // is why the param is honoured rather than stripped outright.
      mockReq.user = { id: 'u1', userId: 'u1', role: 'super_admin', companyId: 'test-company' };
      mockReq.query = { companyId: 'company-456' };
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.objectContaining({ companyId: 'company-456' })
        })
      );
    });

    // Issue #1007/#1008: the inverted half — a plain `admin` naming another
    // company in the query is pinned back to its own company rather than
    // honoured, because `admin` no longer transcends company boundaries.
    it('does NOT let a plain admin target another company explicitly', async () => {
      mockReq.user = { id: 'u1', userId: 'u1', role: 'admin', companyId: 'test-company' };
      mockReq.query = { companyId: 'company-456' };
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.objectContaining({ companyId: 'test-company' })
        })
      );
    });

    it('returns an empty page and issues no query when no company resolves', async () => {
      mockReq.user = { id: 'u1', userId: 'u1', role: 'founder' }; // no companyId

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).not.toHaveBeenCalled();
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ transactions: [], totalCount: 0 })
      );
    });

    it('should filter transactions by status', async () => {
      mockReq.query = { status: 'completed' };
      zerodbService.queryTable.mockResolvedValue([mockTransactions[0]]);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.objectContaining({ status: 'completed' })
        })
      );
    });

    it('should filter transactions by type', async () => {
      mockReq.query = { type: 'payment' };
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.objectContaining({ type: 'payment' })
        })
      );
    });

    it('should filter transactions by date range in-memory', async () => {
      mockReq.query = {
        startDate: '2024-01-01',
        endDate: '2024-12-31'
      };
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      // Controller fetches all matching transactions then filters dates in-memory
      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: expect.any(Object),
          sort: { createdAt: -1 }
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });

    it('should sort transactions by date descending by default', async () => {
      zerodbService.queryTable.mockResolvedValue(mockTransactions);

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          sort: { createdAt: -1 }
        })
      );
    });

    it('should handle ZeroDB errors gracefully', async () => {
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB query failed'));

      await transactionController.listTransactions(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('updateTransaction', () => {
    const updateData = {
      status: 'completed',
      description: 'Updated description'
    };

    it('should update a transaction successfully', async () => {
      mockReq.params.id = 'txn-001';
      mockReq.body = updateData;

      const existingTransaction = {
        transactionId: 'txn-001',
        companyId: 'test-company',
        status: 'pending',
        amount: 1000
      };

      const updatedTransaction = {
        ...existingTransaction,
        ...updateData
      };

      zerodbService.queryTable.mockResolvedValue([existingTransaction]);
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await transactionController.updateTransaction(mockReq, mockRes, mockNext);

      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'transactions',
        {
          filter: { transactionId: 'txn-001' },
          update: expect.objectContaining(updateData)
        }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });

    it('should return 400 for missing transaction ID', async () => {
      mockReq.params.id = undefined;
      mockReq.body = updateData;

      await transactionController.updateTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 when transaction not found', async () => {
      mockReq.params.id = 'non-existent-txn';
      mockReq.body = updateData;
      zerodbService.queryTable.mockResolvedValue([]);

      await transactionController.updateTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    it('should not allow updating immutable fields', async () => {
      mockReq.params.id = 'txn-001';
      mockReq.body = {
        transactionId: 'new-id', // Should not be allowed
        amount: 5000 // Should not be allowed after creation
      };

      zerodbService.queryTable.mockResolvedValue([{ transactionId: 'txn-001', companyId: 'test-company' }]);

      await transactionController.updateTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('immutable') })
      );
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.params.id = 'txn-001';
      mockReq.body = updateData;
      zerodbService.queryTable.mockResolvedValue([{ transactionId: 'txn-001', companyId: 'test-company' }]);
      zerodbService.updateRows.mockRejectedValue(new Error('ZeroDB update failed'));

      await transactionController.updateTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('deleteTransaction', () => {
    it('should delete a transaction successfully', async () => {
      mockReq.params.id = 'txn-001';

      zerodbService.queryTable.mockResolvedValue([{ transactionId: 'txn-001', companyId: 'test-company' }]);
      zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });

      await transactionController.deleteTransaction(mockReq, mockRes, mockNext);

      // deleteRows takes (tableName, { filter }) — passing the filter directly
      // as the second argument left options.filter undefined (#844).
      expect(zerodbService.deleteRows).toHaveBeenCalledWith(
        'transactions',
        { filter: { transactionId: 'txn-001' } }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('deleted') })
      );
    });

    it('should return 400 for missing transaction ID', async () => {
      mockReq.params.id = undefined;

      await transactionController.deleteTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 when transaction not found', async () => {
      mockReq.params.id = 'non-existent-txn';
      zerodbService.queryTable.mockResolvedValue([]);

      await transactionController.deleteTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    it('should handle ZeroDB errors gracefully', async () => {
      mockReq.params.id = 'txn-001';
      zerodbService.queryTable.mockResolvedValue([{ transactionId: 'txn-001', companyId: 'test-company' }]);
      zerodbService.deleteRows.mockRejectedValue(new Error('ZeroDB delete failed'));

      await transactionController.deleteTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('getTransactionsByUser', () => {
    it('should retrieve all transactions for a user', async () => {
      mockReq.params.userId = 'user-123';
      const userTransactions = [
        { transactionId: 'txn-001', userId: 'user-123', companyId: 'test-company' },
        { transactionId: 'txn-002', userId: 'user-123', companyId: 'test-company' }
      ];

      zerodbService.queryTable.mockResolvedValue(userTransactions);

      await transactionController.getTransactionsByUser(mockReq, mockRes, mockNext);

      // #1009: the filter used to be `{ userId }` alone — no company
      // constraint at all, so any caller could read every transaction of any
      // user on the platform by editing the URL. Now scoped at the query.
      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: { userId: 'user-123', companyId: 'test-company' }
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(userTransactions);
    });

    it('should return 400 for missing user ID', async () => {
      mockReq.params.userId = undefined;

      await transactionController.getTransactionsByUser(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });
  });

  describe('getTransactionsByCompany', () => {
    it('should retrieve all transactions for the caller\'s own company', async () => {
      mockReq.params.companyId = 'test-company';
      const companyTransactions = [
        { transactionId: 'txn-001', companyId: 'test-company' },
        { transactionId: 'txn-002', companyId: 'test-company' }
      ];

      zerodbService.queryTable.mockResolvedValue(companyTransactions);

      await transactionController.getTransactionsByCompany(mockReq, mockRes, mockNext);

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          filter: { companyId: 'test-company' }
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(companyTransactions);
    });

    it('refuses another company\'s id in the URL path', async () => {
      // Only a falsy companyId was rejected, so a targeted read of another
      // tenant by editing the URL still went through (#843).
      mockReq.params.companyId = 'company-456';

      await transactionController.getTransactionsByCompany(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    // Issue #1007/#1008: the inverted half — a plain `admin` reading another
    // company by editing the URL path is now a 403, same as any other
    // company-scoped role. Sits alongside the super_admin case below so both
    // halves of the decision are pinned.
    it('does NOT let a plain admin read another company by path', async () => {
      mockReq.user = { id: 'u1', userId: 'u1', role: 'admin', companyId: 'test-company' };
      mockReq.params.companyId = 'company-456';

      await transactionController.getTransactionsByCompany(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to super_admin rather than deleted, so the legitimate
    // platform-override path stays covered.
    it('lets a super_admin read another company by path', async () => {
      mockReq.user = { id: 'u1', userId: 'u1', role: 'super_admin', companyId: 'test-company' };
      mockReq.params.companyId = 'company-456';
      zerodbService.queryTable.mockResolvedValue([]);

      await transactionController.getTransactionsByCompany(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({ filter: { companyId: 'company-456' } })
      );
    });

    it('should return 400 for missing company ID', async () => {
      mockReq.params.companyId = undefined;

      await transactionController.getTransactionsByCompany(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });
  });

  describe('getTransactionSummary', () => {
    it('should calculate transaction summary for a company', async () => {
      mockReq.params.companyId = 'test-company';
      mockReq.query = { startDate: '2024-01-01', endDate: '2024-12-31' };

      const transactions = [
        { amount: 1000, type: 'payment', status: 'completed', fees: { processingFee: 10 } },
        { amount: 2000, type: 'payment', status: 'completed', fees: { processingFee: 20 } },
        { amount: 500, type: 'refund', status: 'completed', fees: { processingFee: 5 } }
      ];

      zerodbService.queryTable.mockResolvedValue(transactions);

      await transactionController.getTransactionSummary(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        totalTransactions: 3,
        totalAmount: expect.any(Number),
        totalFees: expect.any(Number),
        netAmount: expect.any(Number),
        byType: expect.any(Object),
        byStatus: expect.any(Object)
      }));
    });

    it('refuses a summary for another company\'s id in the URL path', async () => {
      mockReq.params.companyId = 'company-456';

      await transactionController.getTransactionSummary(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    it('should return 400 for missing company ID', async () => {
      mockReq.params.companyId = undefined;

      await transactionController.getTransactionSummary(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });
  });

  describe('processTransaction', () => {
    it('should process a pending transaction', async () => {
      mockReq.params.id = 'txn-001';

      const pendingTransaction = {
        transactionId: 'txn-001',
        companyId: 'test-company',
        status: 'pending',
        amount: 1000
      };

      zerodbService.queryTable.mockResolvedValue([pendingTransaction]);
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await transactionController.processTransaction(mockReq, mockRes, mockNext);

      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'transactions',
        {
          filter: { transactionId: 'txn-001' },
          update: expect.objectContaining({
            status: 'processing'
          })
        }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });

    it('should return 400 for already processed transaction', async () => {
      mockReq.params.id = 'txn-001';

      const completedTransaction = {
        transactionId: 'txn-001',
        companyId: 'test-company',
        status: 'completed'
      };

      zerodbService.queryTable.mockResolvedValue([completedTransaction]);

      await transactionController.processTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('already') })
      );
    });
  });

  describe('refundTransaction', () => {
    it('should create a refund for a completed transaction', async () => {
      mockReq.params.id = 'txn-001';
      mockReq.body = { amount: 500, reason: 'Customer request' };

      // #1009: this fixture declared companyId twice — 'test-company' then
      // 'company-456', the latter winning by key order — so the original
      // belonged to a company the caller is not in, and refunding it is now
      // correctly refused. This case is about the refund mechanics, not
      // cross-tenant access, so the row is the caller's own. The refusal
      // direction is covered in
      // tests/security/transactionControllerOwnership.test.js.
      const completedTransaction = {
        transactionId: 'txn-001',
        status: 'completed',
        amount: 1000,
        currency: 'USD',
        userId: 'user-123',
        companyId: 'test-company'
      };

      zerodbService.queryTable.mockResolvedValue([completedTransaction]);
      zerodbService.insertRow.mockResolvedValue({
        rows: [{
          transactionId: expect.any(String),
          type: 'refund'
        }]
      });
      zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1 });

      await transactionController.refundTransaction(mockReq, mockRes, mockNext);

      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({
          type: 'refund',
          amount: 500
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
    });

    it('should return 400 for refund amount greater than original', async () => {
      mockReq.params.id = 'txn-001';
      mockReq.body = { amount: 2000 };

      const completedTransaction = {
        transactionId: 'txn-001',
        companyId: 'test-company',
        status: 'completed',
        amount: 1000
      };

      zerodbService.queryTable.mockResolvedValue([completedTransaction]);

      await transactionController.refundTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('exceed') })
      );
    });

    it('should return 400 for non-completed transaction', async () => {
      mockReq.params.id = 'txn-001';
      mockReq.body = { amount: 500 };

      const pendingTransaction = {
        transactionId: 'txn-001',
        companyId: 'test-company',
        status: 'pending'
      };

      zerodbService.queryTable.mockResolvedValue([pendingTransaction]);

      await transactionController.refundTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('completed') })
      );
    });
  });

  describe('Validation', () => {
    const validCurrencies = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CNY', 'INR', 'CHF', 'BRL'];
    const validTypes = ['payment', 'refund', 'payout', 'deposit', 'withdrawal', 'transfer', 'fee', 'adjustment'];
    const validStatuses = ['pending', 'processing', 'completed', 'failed', 'cancelled', 'refunded', 'declined'];

    validCurrencies.forEach(currency => {
      it(`should accept ${currency} as valid currency`, async () => {
        mockReq.body = {
          transactionId: 'txn-001',
        companyId: 'test-company',
          userId: 'user-123',
          amount: 1000,
          currency,
          type: 'payment',
          status: 'pending'
        };

        zerodbService.insertRow.mockResolvedValue({ rows: [mockReq.body] });

        await transactionController.createTransaction(mockReq, mockRes, mockNext);

        expect(mockRes.status).toHaveBeenCalledWith(201);
      });
    });

    validTypes.forEach(type => {
      it(`should accept ${type} as valid transaction type`, async () => {
        mockReq.body = {
          transactionId: 'txn-001',
        companyId: 'test-company',
          userId: 'user-123',
          amount: 1000,
          currency: 'USD',
          type,
          status: 'pending'
        };

        zerodbService.insertRow.mockResolvedValue({ rows: [mockReq.body] });

        await transactionController.createTransaction(mockReq, mockRes, mockNext);

        expect(mockRes.status).toHaveBeenCalledWith(201);
      });
    });

    validStatuses.forEach(status => {
      it(`should accept ${status} as valid transaction status`, async () => {
        mockReq.body = {
          transactionId: 'txn-001',
        companyId: 'test-company',
          userId: 'user-123',
          amount: 1000,
          currency: 'USD',
          type: 'payment',
          status
        };

        zerodbService.insertRow.mockResolvedValue({ rows: [mockReq.body] });

        await transactionController.createTransaction(mockReq, mockRes, mockNext);

        expect(mockRes.status).toHaveBeenCalledWith(201);
      });
    });
  });

  describe('Error Handling', () => {
    it('should handle network errors', async () => {
      mockReq.params.id = 'txn-001';
      const networkError = new Error('Network error');
      networkError.code = 'ECONNREFUSED';

      zerodbService.queryTable.mockRejectedValue(networkError);

      await transactionController.getTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('Failed')
        })
      );
    });

    it('should handle timeout errors', async () => {
      mockReq.params.id = 'txn-001';
      const timeoutError = new Error('Request timeout');
      timeoutError.code = 'ETIMEDOUT';

      zerodbService.queryTable.mockRejectedValue(timeoutError);

      await transactionController.getTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });

    it('should handle invalid JSON in request body', async () => {
      mockReq.body = undefined;

      await transactionController.createTransaction(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #843 — unscoped list behind a router with no role gate
// ---------------------------------------------------------------------------

/**
 * listTransactions built its filter from the query string only — this file has
 * no req.user references at all — so a falsy companyId left an unconstrained
 * filter returning every company's transactions.
 *
 * It was not exploitable because routes/transactionRoutes.js is never mounted
 * in app.js. But that router also had authentication with NO role gate
 * whatsoever, so mounting it would have exposed every company's transactions
 * to any authenticated user with no further code change. Both halves are now
 * fixed so that mounting it later is safe by default.
 */
describe('listTransactions company scoping (#843)', () => {
  const unscopedUsers = [
    ['user with companyId null', { userId: 'u1', companyId: null }],
    ['user with undefined companyId', { userId: 'u1' }],
    ['user with empty-string companyId', { userId: 'u1', companyId: '' }],
    ['no user object at all', undefined],
  ];

  it.each(unscopedUsers)('returns nothing and issues no query for a %s', async (_l, user) => {
    jest.clearAllMocks();
    const req = { params: {}, query: {}, body: {}, user };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

    await transactionController.listTransactions(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].transactions).toEqual([]);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('scopes the query to the caller company', async () => {
    jest.clearAllMocks();
    zerodbService.queryTable.mockResolvedValue([]);
    const req = {
      params: {}, query: {}, body: {},
      user: { userId: 'u1', companyId: 'comp-1' },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

    await transactionController.listTransactions(req, res);

    expect(zerodbService.queryTable.mock.calls[0][1].filter).toEqual(
      expect.objectContaining({ companyId: 'comp-1' })
    );
  });
});
