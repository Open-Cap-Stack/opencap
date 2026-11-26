/**
 * ShareClass Controller ZeroDB Migration Tests
 * Issue #20 - Batch 3 Controllers
 */

const databaseAdapter = require('../../../services/databaseAdapter');

// Mock the databaseAdapter
jest.mock('../../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

// Import controller after mocking
const {
  createShareClass,
  getAllShareClasses,
  getShareClassById,
  updateShareClassById,
  deleteShareClassById,
} = require('../../../controllers/shareClassController');

describe('ShareClass Controller - ZeroDB Migration', () => {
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

  describe('createShareClass', () => {
    it('should create a share class successfully', async () => {
      const shareClassData = {
        name: 'Common Stock',
        description: 'Common stock share class',
      };
      req.body = shareClassData;

      const mockCreatedShareClass = {
        _id: 'shareclass123',
        ...shareClassData,
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      databaseAdapter.create.mockResolvedValue(mockCreatedShareClass);

      await createShareClass(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith('ShareClass', expect.objectContaining(shareClassData));
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith({ shareClass: mockCreatedShareClass });
    });

    it('should return 400 if name is missing', async () => {
      req.body = { description: 'Test description' };

      await createShareClass(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Name is required' })
      }));
    });

    it('should create share class when only name is provided', async () => {
      req.body = { name: 'Common Stock' };
      const mockCreated = { ...req.body, _id: 'test-id' };
      databaseAdapter.create.mockResolvedValue(mockCreated);

      await createShareClass(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith({ shareClass: mockCreated });
    });

    it('should return 500 on database error', async () => {
      req.body = { name: 'Common Stock', description: 'Test' };
      databaseAdapter.create.mockRejectedValue(new Error('Database error'));

      await createShareClass(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Error creating share class' })
      }));
    });
  });

  describe('getAllShareClasses', () => {
    it('should return all share classes', async () => {
      const mockShareClasses = [
        { _id: '1', name: 'Common', description: 'Common stock' },
        { _id: '2', name: 'Preferred', description: 'Preferred stock' },
      ];

      databaseAdapter.find.mockResolvedValue(mockShareClasses);

      await getAllShareClasses(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('ShareClass', { companyId: 'company_123' });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ shareClasses: mockShareClasses });
    });

    it('should return empty array when no share classes exist', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await getAllShareClasses(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ shareClasses: [] });
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await getAllShareClasses(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Error fetching share classes' })
      }));
    });
  });

  describe('getShareClassById', () => {
    it('should return a share class by shareClassId', async () => {
      const mockShareClass = {
        _id: 'internal-uuid-123',
        shareClassId: 'shareclass123',
        name: 'Common Stock',
        description: 'Common stock class',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };
      req.params.id = 'shareclass123';

      // Controller finds by shareClassId first, returns the record
      databaseAdapter.find.mockResolvedValue([mockShareClass]);

      await getShareClassById(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('ShareClass', { shareClassId: 'shareclass123' });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ shareClass: mockShareClass });
    });

    it('should fall back to findById when shareClassId not found', async () => {
      const mockShareClass = {
        _id: 'shareclass123',
        name: 'Common Stock',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };
      req.params.id = 'shareclass123';

      // find returns empty (no match by shareClassId), fallback to findById
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.findById.mockResolvedValue(mockShareClass);

      await getShareClassById(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('ShareClass', { shareClassId: 'shareclass123' });
      expect(databaseAdapter.findById).toHaveBeenCalledWith('ShareClass', 'shareclass123');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ shareClass: mockShareClass });
    });

    it('should return 404 when share class not found', async () => {
      req.params.id = 'nonexistent';
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.findById.mockResolvedValue(null);

      await getShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Share class not found' })
      }));
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'shareclass123';
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await getShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Error fetching share class' })
      }));
    });
  });

  describe('updateShareClassById', () => {
    it('should update a share class successfully', async () => {
      const updateData = { name: 'Updated Common Stock' };
      req.params.id = 'shareclass123';
      req.body = updateData;

      // Real ZeroDB rows never carry an `_id` field (only `row_id` —
      // see databaseAdapter.js's _findInZeroDB unwrap). Issue #818.
      // Issue #970: tenancy must be determinable for the ownership check.
      const existingShareClass = { row_id: 'internal-row-456', shareClassId: 'shareclass123', companyId: 'company_123' };
      const mockUpdatedShareClass = {
        row_id: 'internal-row-456',
        name: 'Updated Common Stock',
        description: 'Common stock class',
        // Issue #970: tenancy must be determinable for the ownership check.
        companyId: 'company_123',
      };

      // find returns the existing record so controller gets the real row_id
      databaseAdapter.find.mockResolvedValue([existingShareClass]);
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedShareClass);

      await updateShareClassById(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('ShareClass', { shareClassId: 'shareclass123' });
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'ShareClass',
        'internal-row-456',
        updateData,
        { new: true }
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ shareClass: mockUpdatedShareClass });
    });

    it('should return 404 when share class not found', async () => {
      req.params.id = 'nonexistent';
      req.body = { name: 'Updated' };
      // find returns empty, falls back to raw id
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await updateShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Share class not found' })
      }));
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'shareclass123';
      req.body = { name: 'Updated' };
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await updateShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Error updating share class' })
      }));
    });
  });

  describe('deleteShareClassById', () => {
    it('should delete a share class successfully', async () => {
      req.params.id = 'shareclass123';
      // Real ZeroDB rows never carry an `_id` field (only `row_id`). #818.
      // Issue #970: tenancy must be determinable for the ownership check.
      const existingShareClass = { row_id: 'internal-row-789', shareClassId: 'shareclass123', companyId: 'company_123' };
      const mockDeletedShareClass = { row_id: 'internal-row-789', name: 'Common', companyId: 'company_123' };

      databaseAdapter.find.mockResolvedValue([existingShareClass]);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(mockDeletedShareClass);

      await deleteShareClassById(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('ShareClass', { shareClassId: 'shareclass123' });
      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('ShareClass', 'internal-row-789');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ message: 'Share class deleted' });
    });

    it('should return 404 when share class not found', async () => {
      req.params.id = 'nonexistent';
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(null);

      await deleteShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Share class not found' })
      }));
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'shareclass123';
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await deleteShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Error deleting share class' })
      }));
    });
  });

  describe('cross-tenant scoping (Issue #797)', () => {
    it('getShareClassById: blocks reading another company\'s share class', async () => {
      req.params.id = 'shareclass123';
      req.user = { userId: 'user_123', companyId: 'company_A', role: 'founder' };
      const mockShareClass = { _id: 'uuid-1', shareClassId: 'shareclass123', companyId: 'company_B' };
      databaseAdapter.find.mockResolvedValue([mockShareClass]);

      await getShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.stringContaining('another company') })
      );
    });

    it('updateShareClassById: blocks writing to another company\'s share class', async () => {
      req.params.id = 'shareclass123';
      req.body = { name: 'Hostile Update' };
      req.user = { userId: 'user_123', companyId: 'company_A', role: 'founder' };
      const existing = { _id: 'uuid-2', shareClassId: 'shareclass123', companyId: 'company_B' };
      databaseAdapter.find.mockResolvedValue([existing]);

      await updateShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteShareClassById: blocks deleting another company\'s share class — most severe case, zero prior coverage', async () => {
      req.params.id = 'shareclass123';
      req.user = { userId: 'user_123', companyId: 'company_A', role: 'founder' };
      const existing = { _id: 'uuid-3', shareClassId: 'shareclass123', companyId: 'company_B' };
      databaseAdapter.find.mockResolvedValue([existing]);

      await deleteShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('deleteShareClassById: blocks deleting another company\'s share class via the raw-id fallback path', async () => {
      req.params.id = 'raw-internal-id';
      req.user = { userId: 'user_123', companyId: 'company_A', role: 'founder' };
      databaseAdapter.find.mockResolvedValue([]); // no shareClassId match, falls back
      databaseAdapter.findById.mockResolvedValue({ _id: 'raw-internal-id', companyId: 'company_B' });

      await deleteShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to super_admin rather than deleted, so the legitimate
    // platform-override path stays covered.
    it('allows a super_admin to read/update/delete another company\'s share class (platform-wide access preserved)', async () => {
      req.params.id = 'shareclass123';
      req.user = { userId: 'superadmin_1', companyId: 'company_A', role: 'super_admin' };
      // Real ZeroDB rows never carry an `_id` field (only `row_id`). #818.
      const existing = { row_id: 'row-4', shareClassId: 'shareclass123', companyId: 'company_B' };
      databaseAdapter.find.mockResolvedValue([existing]);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(existing);

      await deleteShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('ShareClass', 'row-4');
    });

    // Issue #1007/#1008: the inverted half — a plain `admin` is confined to its
    // own company, so a cross-company delete is a 403 with no write attempted.
    it('does NOT allow a plain admin to delete another company\'s share class', async () => {
      req.params.id = 'shareclass123';
      req.user = { userId: 'admin_1', companyId: 'company_A', role: 'admin' };
      // Real ZeroDB rows never carry an `_id` field (only `row_id`). #818.
      const existing = { row_id: 'row-4b', shareClassId: 'shareclass123', companyId: 'company_B' };
      databaseAdapter.find.mockResolvedValue([existing]);

      await deleteShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('allows same-company read/update/delete to proceed unaffected', async () => {
      req.params.id = 'shareclass123';
      req.user = { userId: 'user_123', companyId: 'company_A', role: 'founder' };
      // Real ZeroDB rows never carry an `_id` field (only `row_id`). #818.
      const existing = { row_id: 'row-5', shareClassId: 'shareclass123', companyId: 'company_A' };
      databaseAdapter.find.mockResolvedValue([existing]);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(existing);

      await deleteShareClassById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('ShareClass', 'row-5');
    });

    // Regression test for the real incident: resolving a record that has
    // ONLY row_id (no shareClassId, _id, or raw-id match at all) must still
    // delete that specific record — never fall through to an unconstrained
    // delete. This is the exact production data shape that caused #818.
    it('deleteShareClassById: resolves and deletes by row_id when it is the only identifier present (issue #818)', async () => {
      req.params.id = 'row-818-real';
      req.user = { userId: 'user_123', companyId: 'company_A', role: 'founder' };
      // find-by-shareClassId misses (no shareClassId field at all);
      // findById resolves it via the row_id fallback path in the real adapter.
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.findById.mockResolvedValue({
        row_id: 'row-818-real',
        name: 'Class A Common',
        companyId: 'company_A',
      });
      databaseAdapter.findByIdAndDelete.mockResolvedValue({ row_id: 'row-818-real', companyId: 'company_123' });

      await deleteShareClassById(req, res);

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('ShareClass', 'row-818-real');
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalledWith('ShareClass', undefined);
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #826 — create silently dropped issuedShares and totalInvested
// ---------------------------------------------------------------------------

/**
 * createShareClass destructured an explicit field allowlist that omitted
 * `issuedShares` and `totalInvested`, so values the form submitted were
 * silently discarded — 201 success, no error, field simply absent from the
 * stored record. updateShareClassById passes the whole body through, so
 * editing the same record afterwards persisted them fine. That asymmetry is
 * the bug: it produced quietly wrong cap table data (shares issued empty),
 * which downstream dilution and ownership maths depend on.
 */
describe('createShareClass field persistence (#826)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = { body: {}, params: {}, query: {}, user: { userId: 'u1', companyId: 'comp-1' } };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
  });

  it('persists issuedShares and totalInvested submitted on create', async () => {
    req.body = {
      name: 'QA Test Class Delta',
      authorizedShares: '1000000',
      issuedShares: '250000',
      totalInvested: '500000',
    };
    databaseAdapter.create.mockResolvedValue({ row_id: 'sc-1', ...req.body, companyId: 'company_123' });

    await createShareClass(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    const stored = databaseAdapter.create.mock.calls[0][1];
    expect(stored.issuedShares).toBe('250000');
    expect(stored.totalInvested).toBe('500000');
  });

  it.each([
    'name', 'description', 'shareClassId', 'amountRaised', 'ownershipPercentage',
    'dilutedShares', 'authorizedShares', 'issuedShares', 'totalInvested',
    'conversionRate', 'classType', 'parValue', 'pricePerShare',
    'liquidationPreference', 'votingRights', 'antiDilutionRights',
    'conversionRatio', 'votesPerShare', 'conversionRights', 'subType',
    'antidilutionProtection', 'seniorityRank', 'pariPassuGroup',
  ])('persists the %s field on create', async (field) => {
    req.body = { name: 'Class A', [field]: 'test-value' };
    databaseAdapter.create.mockResolvedValue({ row_id: 'sc-1', companyId: 'company_123' });

    await createShareClass(req, res);

    const stored = databaseAdapter.create.mock.calls[0][1];
    expect(stored[field]).toBe('test-value');
  });

  it('omits fields the caller did not supply rather than writing undefined', async () => {
    req.body = { name: 'Class A' };
    databaseAdapter.create.mockResolvedValue({ row_id: 'sc-1', companyId: 'company_123' });

    await createShareClass(req, res);

    const stored = databaseAdapter.create.mock.calls[0][1];
    expect(Object.prototype.hasOwnProperty.call(stored, 'issuedShares')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(stored, 'parValue')).toBe(false);
  });

  it('still requires a name', async () => {
    req.body = { issuedShares: '250000' };

    await createShareClass(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('still maps the type/classType alias', async () => {
    req.body = { name: 'Class A', type: 'preferred' };
    databaseAdapter.create.mockResolvedValue({ row_id: 'sc-1', companyId: 'company_123' });

    await createShareClass(req, res);

    const stored = databaseAdapter.create.mock.calls[0][1];
    expect(stored.classType).toBe('preferred');
    expect(stored.type).toBe('preferred');
  });
});
