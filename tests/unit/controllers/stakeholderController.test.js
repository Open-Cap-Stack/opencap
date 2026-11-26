/**
 * Stakeholder Controller Test Suite
 *
 * Tests for the ZeroDB-migrated stakeholder controller
 * Issue #17: Migrate Stakeholder controller to ZeroDB
 */

const Stakeholder = require('../../../models/Stakeholder');

// Mock Stakeholder model
jest.mock('../../../models/Stakeholder');

// Mock pagination middleware
jest.mock('../../../middleware/pagination', () => ({
  parsePagination: jest.fn((query) => ({
    limit: parseInt(query.limit) || 20,
    skip: parseInt(query.skip) || 0
  }))
}));

const { parsePagination } = require('../../../middleware/pagination');

// Import controller after mocking
const stakeholderController = require('../../../controllers/stakeholderController');

describe('Stakeholder Controller (ZeroDB)', () => {
  let mockReq;
  let mockRes;

  beforeEach(() => {
    jest.clearAllMocks();

    // Setup mock request and response
    // role: founder has company-wide stakeholder read access, unlike role: employee
    // which is restricted to its own record (see "Row-level scoping" tests below,
    // and Issue #196).
    mockReq = {
      body: {},
      params: {},
      query: {},
      user: { userId: 'user_123', companyId: 'company_123', role: 'founder', permissions: [] }
    };

    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
  });

  describe('createStakeholder', () => {
    it('should create a new stakeholder successfully', async () => {
      const stakeholderData = {
        stakeholderId: 'STK-001',
        name: 'John Doe',
        email: 'john@example.com',
        role: 'Investor',
        projectId: 'PRJ-001',
        companyId: 'COMP-001'
      };
      mockReq.body = stakeholderData;

      const mockCreatedStakeholder = {
        _id: 'zerodb-id-123',
        ...stakeholderData,
        createdAt: new Date().toISOString()
      };

      Stakeholder.create.mockResolvedValue(mockCreatedStakeholder);

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(Stakeholder.create).toHaveBeenCalledWith({
        ...stakeholderData,
        companyId: 'company_123', // user's companyId overrides body
        role: 'investor'
      });
      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        stakeholderId: 'STK-001',
        name: 'John Doe'
      }));
    });

    it('should return 500 when Stakeholder.create fails', async () => {
      mockReq.body = {
        stakeholderId: 'STK-001',
        name: 'John Doe',
        email: 'john@example.com',
        role: 'Investor',
        projectId: 'PRJ-001'
      };

      Stakeholder.create.mockRejectedValue(new Error('Database connection error'));

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({
        message: 'Database connection error',
        error: 'Database connection error'
      });
    });

    // Regression tests for issue #822: `type` was force-lowercased before
    // reaching Stakeholder.create, but STAKEHOLDER_TYPES (post-#811) mixes
    // case-sensitive values ('Individual', 'Institution') with legacy
    // lowercase ones ('common', 'preferred', ...) — lowercasing 'Individual'
    // to 'individual' made the model's own enum check reject every real
    // submission from the production form, which only ever sends the
    // capitalized values.
    it('does not lowercase type — preserves Individual/Institution exactly as sent (#822)', async () => {
      mockReq.body = {
        name: 'Jane QA',
        email: 'jane@example.com',
        role: 'stakeholder',
        type: 'Individual',
        companyId: 'COMP-001'
      };

      const mockCreated = { _id: 'zerodb-id-999', ...mockReq.body };
      Stakeholder.create.mockResolvedValue(mockCreated);

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(Stakeholder.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'Individual' })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
    });

    it('still lowercases role while leaving type untouched (#822)', async () => {
      mockReq.body = {
        name: 'Jane QA',
        email: 'jane@example.com',
        role: 'Stakeholder',
        type: 'Institution',
        companyId: 'COMP-001'
      };

      const mockCreated = { _id: 'zerodb-id-1000', ...mockReq.body };
      Stakeholder.create.mockResolvedValue(mockCreated);

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(Stakeholder.create).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'Institution', role: 'stakeholder' })
      );
    });
  });

  describe('getAllStakeholders', () => {
    // Issue #948: this handler read `req.query.companyId || req.user?.companyId`,
    // so the CLIENT-SUPPLIED value won with no role check. Any caller the route
    // gate admits — including `employee` and `service_provider`, the lowest
    // privilege roles on this route — could read another tenant's entire
    // stakeholder roster by passing ?companyId=<other company>.
    describe('companyId override (#948)', () => {
      it('ignores a cross-company companyId query param from a founder', async () => {
        mockReq.query = { companyId: 'victim-company' };
        Stakeholder.find.mockResolvedValue([]);

        await stakeholderController.getAllStakeholders(mockReq, mockRes);

        for (const call of Stakeholder.find.mock.calls) {
          expect(call[0].companyId).toBe('company_123');
          expect(call[0].companyId).not.toBe('victim-company');
        }
      });

      it.each(['employee', 'service_provider', 'manager'])(
        'ignores the override for a "%s" caller too',
        async (role) => {
          mockReq.user = { userId: 'u1', companyId: 'company_123', role, permissions: [] };
          mockReq.query = { companyId: 'victim-company' };
          Stakeholder.find.mockResolvedValue([]);

          await stakeholderController.getAllStakeholders(mockReq, mockRes);

          for (const call of Stakeholder.find.mock.calls) {
            expect(call[0].companyId).toBe('company_123');
          }
        }
      );

      it('honours the override for an admin-tier caller', async () => {
        mockReq.user = { userId: 'a1', companyId: 'company_123', role: 'super_admin', permissions: [] };
        mockReq.query = { companyId: 'other-company' };
        Stakeholder.find.mockResolvedValue([]);

        await stakeholderController.getAllStakeholders(mockReq, mockRes);

        const companies = Stakeholder.find.mock.calls.map((c) => c[0].companyId);
        expect(companies.every((c) => c === 'other-company')).toBe(true);
      });

      it('returns an empty list when there is no company scope at all', async () => {
        mockReq.user = { userId: 'u1', companyId: null, role: 'founder', permissions: [] };
        mockReq.query = {};

        await stakeholderController.getAllStakeholders(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(Stakeholder.find).not.toHaveBeenCalled();
      });
    });

    it('should return all stakeholders with pagination', async () => {
      const mockStakeholders = [
        { _id: '1', stakeholderId: 'STK-001', name: 'John Doe', role: 'founder', projectId: 'PRJ-001' },
        { _id: '2', stakeholderId: 'STK-002', name: 'Jane Smith', role: 'employee', projectId: 'PRJ-001' }
      ];

      // Controller queries each non-investor role separately and merges
      Stakeholder.find.mockResolvedValue(mockStakeholders);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(parsePagination).toHaveBeenCalledWith({});
      // Called multiple times (once per non-investor role)
      expect(Stakeholder.find).toHaveBeenCalled();
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ stakeholderId: 'STK-001' }),
        expect.objectContaining({ stakeholderId: 'STK-002' })
      ]));
    });

    // Issue #948: this asserted that a NON-ADMIN's companyId query param won —
    // which was the vulnerability. An admin may still target another company
    // deliberately, so the case is kept with an admin caller.
    it('should filter by an admin-supplied companyId when provided', async () => {
      mockReq.user = { userId: 'a1', companyId: 'company_123', role: 'super_admin', permissions: [] };
      mockReq.query.companyId = 'COMP-001';

      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      // Multi-role query: each call includes the companyId
      expect(Stakeholder.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'COMP-001' }),
        expect.objectContaining({ skip: 0 })
      );
    });

    it('should filter by projectId when provided', async () => {
      mockReq.query.projectId = 'PRJ-001';

      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(Stakeholder.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'company_123', projectId: 'PRJ-001' }),
        expect.objectContaining({ skip: 0 })
      );
    });

    it('should filter by role when provided', async () => {
      mockReq.query.role = 'Investor';

      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      // When role is explicitly set, it uses single query (not multi-role)
      expect(Stakeholder.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'company_123', role: 'investor' }),
        expect.objectContaining({ skip: 0 })
      );
    });

    it('should filter by status when provided', async () => {
      mockReq.query.status = 'Active';

      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(Stakeholder.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'company_123', status: 'active' }),
        expect.objectContaining({ skip: 0 })
      );
    });

    it('should return empty array when no stakeholders exist', async () => {
      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith([]);
    });

    it('should return empty when all role queries fail gracefully', async () => {
      // Multi-role queries catch errors individually, so total failure returns empty
      Stakeholder.find.mockRejectedValue(new Error('Database query error'));

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith([]);
    });

    it('should pass custom pagination params', async () => {
      mockReq.query = { limit: '10', skip: '5' };

      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(parsePagination).toHaveBeenCalledWith({ limit: '10', skip: '5' });
      expect(Stakeholder.find).toHaveBeenCalled();
    });

    // Regression test for issue #824: the default (no ?role filter) list
    // queries a hardcoded set of non-investor roles and merges results,
    // since ZeroDB has no $ne support. That set omitted 'stakeholder' (the
    // role PR #811/#822 made a valid, creatable value), so a stakeholder
    // created with role 'stakeholder' was accepted by the API (201) but
    // never appeared in the default list — confirmed live in production.
    it('includes role "stakeholder" in the default multi-role query (#824)', async () => {
      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(Stakeholder.find).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'stakeholder' }),
        expect.anything()
      );
    });

    it('returns a stakeholder-role record in the default list', async () => {
      const stakeholderRoleRecord = {
        _id: 's1', stakeholderId: 'STK-900', name: 'Q A Test', role: 'stakeholder', companyId: 'company_123'
      };
      Stakeholder.find.mockImplementation((filter) =>
        Promise.resolve(filter.role === 'stakeholder' ? [stakeholderRoleRecord] : [])
      );

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ stakeholderId: 'STK-900' })
      ]));
    });
  });

  describe('getAllStakeholders — row-level scoping (Issue #196)', () => {
    const allStakeholders = [
      { _id: '1', stakeholderId: 'STK-001', name: 'Founder Person', email: 'founder@example.com', role: 'founder', sharesOwned: 8000000 },
      { _id: '2', stakeholderId: 'STK-002', name: 'Some Employee', email: 'employee@example.com', role: 'employee', sharesOwned: 5000 },
      { _id: '3', stakeholderId: 'STK-003', name: 'Other Employee', email: 'other@example.com', role: 'employee', sharesOwned: 1000 }
    ];

    // The controller issues one Stakeholder.find call per non-investor role and
    // merges the results — mirror that so each call returns only its role's rows.
    const mockMultiRoleFind = () => {
      Stakeholder.find.mockImplementation((filter) =>
        Promise.resolve(allStakeholders.filter(sh => sh.role === filter.role))
      );
    };

    it('restricts role: employee callers to their own stakeholder record only', async () => {
      mockReq.user = { userId: 'user_456', companyId: 'company_123', role: 'employee', email: 'employee@example.com', permissions: [] };
      mockMultiRoleFind();

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      const returned = mockRes.json.mock.calls[0][0];
      expect(returned).toHaveLength(1);
      expect(returned[0]).toEqual(expect.objectContaining({ email: 'employee@example.com', stakeholderId: 'STK-002' }));
    });

    it('does not leak other stakeholders full equity data to an employee caller', async () => {
      mockReq.user = { userId: 'user_456', companyId: 'company_123', role: 'employee', email: 'employee@example.com', permissions: [] };
      mockMultiRoleFind();

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      const returned = mockRes.json.mock.calls[0][0];
      expect(returned.find(sh => sh.email === 'founder@example.com')).toBeUndefined();
      expect(returned.find(sh => sh.email === 'other@example.com')).toBeUndefined();
    });

    it('returns an empty list for an employee caller with no email on the token', async () => {
      mockReq.user = { userId: 'user_456', companyId: 'company_123', role: 'employee', permissions: [] };
      mockMultiRoleFind();

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith([]);
    });

    it('allows role: founder callers to see the full company stakeholder list', async () => {
      mockReq.user = { userId: 'user_789', companyId: 'company_123', role: 'founder', email: 'founder@example.com', permissions: [] };
      mockMultiRoleFind();

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      const returned = mockRes.json.mock.calls[0][0];
      expect(returned).toHaveLength(3);
    });

    it('allows role: admin callers to see the full company stakeholder list', async () => {
      mockReq.user = { userId: 'user_admin', companyId: 'company_123', role: 'admin', email: 'admin@example.com', permissions: [] };
      mockMultiRoleFind();

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      const returned = mockRes.json.mock.calls[0][0];
      expect(returned).toHaveLength(3);
    });

    it('allows role: manager callers to see the full company stakeholder list', async () => {
      mockReq.user = { userId: 'user_mgr', companyId: 'company_123', role: 'manager', email: 'mgr@example.com', permissions: [] };
      mockMultiRoleFind();

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      const returned = mockRes.json.mock.calls[0][0];
      expect(returned).toHaveLength(3);
    });
  });

  describe('getStakeholderById', () => {
    it('should return a stakeholder by _id successfully', async () => {
      const stakeholderId = 'zerodb-id-123';
      mockReq.params.id = stakeholderId;

      const mockStakeholder = {
        _id: stakeholderId,
        stakeholderId: 'STK-001',
        name: 'John Doe',
        role: 'Investor',
        projectId: 'PRJ-001',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      Stakeholder.findById.mockResolvedValue(mockStakeholder);

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findById).toHaveBeenCalledWith(stakeholderId);
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        stakeholder: expect.objectContaining({ stakeholderId: 'STK-001' })
      });
    });

    it('should fall back to stakeholderId lookup when _id not found', async () => {
      mockReq.params.id = 'STK-001';

      const mockStakeholder = {
        _id: 'zerodb-id-123',
        stakeholderId: 'STK-001',
        name: 'John Doe',
        role: 'Investor',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      Stakeholder.findById.mockResolvedValue(null);
      Stakeholder.findOne.mockResolvedValue(mockStakeholder);

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findById).toHaveBeenCalledWith('STK-001');
      expect(Stakeholder.findOne).toHaveBeenCalledWith({ stakeholderId: 'STK-001' });
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        stakeholder: expect.objectContaining({ stakeholderId: 'STK-001' })
      });
    });

    it('should return 404 when stakeholder is not found by either id', async () => {
      mockReq.params.id = 'non-existent-id';

      Stakeholder.findById.mockResolvedValue(null);
      Stakeholder.findOne.mockResolvedValue(null);

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Stakeholder not found' });
    });

    it('should return 500 when Stakeholder.findById fails', async () => {
      mockReq.params.id = 'zerodb-id-123';

      Stakeholder.findById.mockRejectedValue(new Error('Database query error'));

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Error fetching stakeholder' });
    });

    it('should block cross-company access even for a founder (Issue #797)', async () => {
      mockReq.params.id = 'zerodb-id-999';
      mockReq.user = { userId: 'user_123', companyId: 'company_A', role: 'founder' };

      const mockStakeholder = {
        _id: 'zerodb-id-999',
        stakeholderId: 'STK-999',
        companyId: 'company_B',
        email: 'other@example.com'
      };
      Stakeholder.findById.mockResolvedValue(mockStakeholder);

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('another company') })
      );
    });

    it('should block an employee reading another employee\'s record by ID (Issue #797 / #196 sibling)', async () => {
      mockReq.params.id = 'zerodb-id-456';
      mockReq.user = { userId: 'user_456', companyId: 'company_123', email: 'me@example.com', role: 'employee' };

      const mockStakeholder = {
        _id: 'zerodb-id-456',
        stakeholderId: 'STK-456',
        companyId: 'company_123',
        email: 'someone-else@example.com'
      };
      Stakeholder.findById.mockResolvedValue(mockStakeholder);

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('another user') })
      );
    });

    it('should allow an employee to read their own record by ID', async () => {
      mockReq.params.id = 'zerodb-id-456';
      mockReq.user = { userId: 'user_456', companyId: 'company_123', email: 'me@example.com', role: 'employee' };

      const mockStakeholder = {
        _id: 'zerodb-id-456',
        stakeholderId: 'STK-456',
        companyId: 'company_123',
        email: 'me@example.com'
      };
      Stakeholder.findById.mockResolvedValue(mockStakeholder);

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        stakeholder: expect.objectContaining({ stakeholderId: 'STK-456' })
      });
    });

    it('should allow a founder (not row-limited) to read any record in their own company', async () => {
      mockReq.params.id = 'zerodb-id-789';
      mockReq.user = { userId: 'user_123', companyId: 'company_123', role: 'founder' };

      const mockStakeholder = {
        _id: 'zerodb-id-789',
        stakeholderId: 'STK-789',
        companyId: 'company_123',
        email: 'someone-else@example.com'
      };
      Stakeholder.findById.mockResolvedValue(mockStakeholder);

      await stakeholderController.getStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        stakeholder: expect.objectContaining({ stakeholderId: 'STK-789' })
      });
    });
  });

  describe('updateStakeholderById', () => {
    it('should update a stakeholder by _id successfully', async () => {
      const stakeholderId = 'zerodb-id-123';
      mockReq.params.id = stakeholderId;
      mockReq.body = {
        name: 'John Doe Updated',
        role: 'Lead Investor'
      };

      const mockUpdatedStakeholder = {
        _id: stakeholderId,
        stakeholderId: 'STK-001',
        name: 'John Doe Updated',
        role: 'lead_investor',
        projectId: 'PRJ-001',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      // Ownership pre-check
      Stakeholder.findById.mockResolvedValue({ _id: stakeholderId, companyId: 'company_123' });
      Stakeholder.findByIdAndUpdate.mockResolvedValue(mockUpdatedStakeholder);

      await stakeholderController.updateStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findById).toHaveBeenCalledWith(stakeholderId);
      // role gets normalized to lowercase with underscores
      expect(Stakeholder.findByIdAndUpdate).toHaveBeenCalledWith(
        stakeholderId,
        expect.objectContaining({ name: 'John Doe Updated', role: 'lead_investor' }),
        { new: true }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({
        stakeholder: expect.objectContaining({ name: 'John Doe Updated' })
      });
    });

    // Regression test for issue #822 on the update path — same bug as
    // createStakeholder, fixed the same way: `type` must not be lowercased.
    it('does not lowercase type on update — preserves Individual/Institution exactly (#822)', async () => {
      const stakeholderId = 'zerodb-id-456';
      mockReq.params.id = stakeholderId;
      mockReq.body = { type: 'Institution', role: 'Investor' };

      Stakeholder.findById.mockResolvedValue({ _id: stakeholderId, companyId: 'company_123' });
      Stakeholder.findByIdAndUpdate.mockResolvedValue({ _id: stakeholderId, ...mockReq.body });

      await stakeholderController.updateStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findByIdAndUpdate).toHaveBeenCalledWith(
        stakeholderId,
        expect.objectContaining({ type: 'Institution', role: 'investor' }),
        { new: true }
      );
    });

    it('should fall back to stakeholderId lookup for update', async () => {
      mockReq.params.id = 'STK-001';
      mockReq.body = { name: 'Updated Name' };

      const mockUpdatedStakeholder = {
        _id: 'zerodb-id-123',
        stakeholderId: 'STK-001',
        name: 'Updated Name',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      // Ownership pre-check: findById returns null, findOne returns result
      Stakeholder.findById.mockResolvedValue(null);
      Stakeholder.findOne.mockResolvedValue({ _id: 'zerodb-id-123', stakeholderId: 'STK-001', companyId: 'company_123' });
      Stakeholder.findByIdAndUpdate.mockResolvedValue(null);
      Stakeholder.findOneAndUpdate.mockResolvedValue(mockUpdatedStakeholder);

      await stakeholderController.updateStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findByIdAndUpdate).toHaveBeenCalledWith('STK-001', mockReq.body, { new: true });
      expect(Stakeholder.findOneAndUpdate).toHaveBeenCalledWith(
        { stakeholderId: 'STK-001' },
        mockReq.body,
        { new: true }
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });

    it('should return 404 when stakeholder to update is not found', async () => {
      mockReq.params.id = 'non-existent-id';
      mockReq.body = { name: 'Updated Name' };

      // Ownership pre-check returns nothing
      Stakeholder.findById.mockResolvedValue(null);
      Stakeholder.findOne.mockResolvedValue(null);

      await stakeholderController.updateStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Stakeholder not found' });
    });

    it('should return 500 when Stakeholder.findById fails during ownership check', async () => {
      mockReq.params.id = 'zerodb-id-123';
      mockReq.body = { name: 'Updated Name' };

      Stakeholder.findById.mockRejectedValue(new Error('Database update error'));

      await stakeholderController.updateStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Error updating stakeholder' });
    });
  });

  describe('deleteStakeholderById', () => {
    it('should delete a stakeholder by _id successfully', async () => {
      const stakeholderId = 'zerodb-id-123';
      mockReq.params.id = stakeholderId;

      const mockDeletedStakeholder = {
        _id: stakeholderId,
        stakeholderId: 'STK-001',
        name: 'John Doe',
        role: 'Investor',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      // Ownership pre-check
      Stakeholder.findById.mockResolvedValue(mockDeletedStakeholder);
      Stakeholder.findByIdAndDelete.mockResolvedValue(mockDeletedStakeholder);

      await stakeholderController.deleteStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findById).toHaveBeenCalledWith(stakeholderId);
      expect(Stakeholder.findByIdAndDelete).toHaveBeenCalledWith(stakeholderId);
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({ message: 'Stakeholder deleted' });
    });

    it('should fall back to stakeholderId lookup for delete', async () => {
      mockReq.params.id = 'STK-001';

      const mockDeletedStakeholder = {
        _id: 'zerodb-id-123',
        stakeholderId: 'STK-001',
        name: 'John Doe',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      // Ownership pre-check: findById null, findOne finds it
      Stakeholder.findById.mockResolvedValue(null);
      Stakeholder.findOne.mockResolvedValue(mockDeletedStakeholder);
      Stakeholder.findByIdAndDelete.mockResolvedValue(null);
      Stakeholder.findOneAndDelete.mockResolvedValue(mockDeletedStakeholder);

      await stakeholderController.deleteStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findById).toHaveBeenCalledWith('STK-001');
      // Issue #1142: the delete now targets the RESOLVED row's own key rather
      // than re-resolving the request param. That is the point of the fix —
      // the row authorised is by construction the row deleted, so a resolve
      // and a delete cannot disagree about which record they mean (#1202).
      // Here the row resolved by stakeholderId carries _id 'zerodb-id-123',
      // so that is what gets deleted.
      expect(Stakeholder.findByIdAndDelete).toHaveBeenCalledWith('zerodb-id-123');
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({ message: 'Stakeholder deleted' });
    });

    it('should return 404 when stakeholder to delete is not found', async () => {
      mockReq.params.id = 'non-existent-id';

      // Ownership pre-check returns nothing
      Stakeholder.findById.mockResolvedValue(null);
      Stakeholder.findOne.mockResolvedValue(null);

      await stakeholderController.deleteStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Stakeholder not found' });
    });

    it('should return 500 when Stakeholder.findById fails during ownership check', async () => {
      mockReq.params.id = 'zerodb-id-123';

      Stakeholder.findById.mockRejectedValue(new Error('Database delete error'));

      await stakeholderController.deleteStakeholderById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Error deleting stakeholder' });
    });
  });

  describe('Edge Cases and Error Handling', () => {
    it('should return 400 for empty request body on create', async () => {
      mockReq.body = {};

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({ error: 'Name is required' });
      expect(Stakeholder.create).not.toHaveBeenCalled();
    });

    it('should handle multiple query filters with pagination', async () => {
      // Issue #948: an admin caller, since a non-admin's companyId query param
      // is now correctly ignored in favour of their own company.
      mockReq.user = { userId: 'a1', companyId: 'company_123', role: 'super_admin', permissions: [] };
      mockReq.query = {
        companyId: 'COMP-001',
        projectId: 'PRJ-001',
        role: 'Investor',
        status: 'Active'
      };

      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(Stakeholder.find).toHaveBeenCalledWith(
        {
          companyId: 'COMP-001',
          projectId: 'PRJ-001',
          role: 'investor',
          status: 'active'
        },
        expect.objectContaining({ skip: 0 })
      );
    });

    it('should normalize hyphenated roles to underscore format on create', async () => {
      mockReq.body = {
        name: 'Jane Doe',
        email: 'jane@example.com',
        role: 'Co-Founder'
      };

      Stakeholder.create.mockResolvedValue({ _id: '1', ...mockReq.body, role: 'co_founder', companyId: 'company_123' });

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(Stakeholder.create).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'co_founder' })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
    });

    it('should normalize spaced roles to underscore format on create', async () => {
      mockReq.body = {
        name: 'Jane Doe',
        email: 'jane@example.com',
        role: 'Venture Capitalist',
        companyId: 'COMP-001'
      };

      Stakeholder.create.mockResolvedValue({ _id: '1', ...mockReq.body, role: 'venture_capitalist', companyId: 'company_123' });

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(Stakeholder.create).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'venture_capitalist' })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
    });

    it('should normalize spaced roles in query filter to underscore format', async () => {
      mockReq.query.role = 'Board Member';

      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(Stakeholder.find).toHaveBeenCalledWith(
        { companyId: 'company_123', role: 'board_member' },
        expect.objectContaining({ skip: 0 })
      );
    });

    it('should convert underscore roles to title case in display response', async () => {
      const mockStakeholder = {
        _id: '1',
        stakeholderId: 'STK-001',
        name: 'Jane Doe',
        role: 'co_founder',
        status: 'active',
        type: 'common',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      Stakeholder.find.mockResolvedValue([mockStakeholder]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(mockRes.json).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ role: 'Co Founder', status: 'Active', type: 'Common' })
        ])
      );
    });
  });

  describe('Integration with Stakeholder Model', () => {
    it('should use Stakeholder.find for fetching stakeholders', async () => {
      Stakeholder.find.mockResolvedValue([]);

      await stakeholderController.getAllStakeholders(mockReq, mockRes);

      expect(Stakeholder.find).toHaveBeenCalled();
    });

    it('should use Stakeholder.create for creating stakeholders', async () => {
      mockReq.body = {
        stakeholderId: 'STK-001',
        name: 'John Doe',
        email: 'john@example.com',
        role: 'Investor',
        projectId: 'PRJ-001',
        companyId: 'COMP-001'
      };

      Stakeholder.create.mockResolvedValue({ _id: '1', ...mockReq.body, companyId: 'company_123' });

      await stakeholderController.createStakeholder(mockReq, mockRes);

      expect(Stakeholder.create).toHaveBeenCalledWith({
        stakeholderId: 'STK-001',
        name: 'John Doe',
        email: 'john@example.com',
        role: 'investor',
        projectId: 'PRJ-001',
        companyId: 'company_123' // user's companyId overrides body
      });
    });

    it('should use Stakeholder.findByIdAndUpdate for updates', async () => {
      mockReq.params.id = 'zerodb-id-123';
      mockReq.body = { name: 'Updated Name' };

      // Ownership check calls findById first
      Stakeholder.findById.mockResolvedValue({ _id: 'zerodb-id-123', name: 'Old Name', companyId: 'company_123' });
      Stakeholder.findByIdAndUpdate.mockResolvedValue({ _id: '123', name: 'Updated Name', companyId: 'company_123' });

      await stakeholderController.updateStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findById).toHaveBeenCalledWith('zerodb-id-123');
      expect(Stakeholder.findByIdAndUpdate).toHaveBeenCalledWith(
        'zerodb-id-123',
        { name: 'Updated Name' },
        { new: true }
      );
    });

    it('should use Stakeholder.findByIdAndDelete for deletion', async () => {
      mockReq.params.id = 'zerodb-id-123';

      // Ownership check calls findById first
      Stakeholder.findById.mockResolvedValue({ _id: 'zerodb-id-123', companyId: 'company_123' });
      Stakeholder.findByIdAndDelete.mockResolvedValue({ _id: 'zerodb-id-123', companyId: 'company_123' });

      await stakeholderController.deleteStakeholderById(mockReq, mockRes);

      expect(Stakeholder.findById).toHaveBeenCalledWith('zerodb-id-123');
      expect(Stakeholder.findByIdAndDelete).toHaveBeenCalledWith('zerodb-id-123');
    });
  });
});
