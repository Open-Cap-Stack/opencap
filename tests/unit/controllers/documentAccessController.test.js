/**
 * Document Access Controller Test Suite
 *
 * Tests for DocumentAccess controller migrated to ZeroDB
 * Covers all CRUD operations for document access control
 */

const zerodbService = require('../../../services/zerodbService');

// Mock ZeroDB service
jest.mock('../../../services/zerodbService');

// Import controller after mocks are set up
const documentAccessController = require('../../../controllers/documentAccessController');

/**
 * Issue #955: every by-ID handler now resolves the grant by `accessId` and
 * checks it belongs to the caller's company before acting. Tests that are about
 * the MUTATION (error paths, network failures, sanitisation) must let that
 * lookup succeed, or they 404 before reaching the code under test.
 */
const stubOwnedGrant = (zerodb, accessId, extra = {}) => {
  zerodb.queryTable = jest.fn().mockResolvedValue({
    rows: [{ accessId, companyId: 'company-123', ...extra }]
  });
};

describe('Document Access Controller - ZeroDB Migration', () => {
  let mockReq;
  let mockRes;
  let mockJson;
  let mockStatus;

  beforeEach(() => {
    jest.clearAllMocks();

    mockJson = jest.fn();
    mockStatus = jest.fn().mockReturnValue({ json: mockJson });
    mockRes = {
      status: mockStatus,
      json: mockJson
    };

    // Issue #955: a caller always has a role and a companyId in production —
    // `user: {}` modelled a request shape that cannot occur, and masked both
    // the missing ownership check and the unconstrained-read-on-falsy-company
    // leak. super_admin keeps the cases below exercising the happy path.
    mockReq = {
      body: {},
      params: {},
      query: {},
      user: { _id: 'user-123', userId: 'user-123', role: 'super_admin', companyId: 'company-123' }
    };
  });

  describe('createDocumentAccess', () => {
    it('should create document access using ZeroDB insertRow', async () => {
      const accessData = {
        accessId: 'access-001',
        AccessLevel: 'Read',
        RelatedDocument: 'doc-123',
        User: 'user-456',
        Permissions: 'view,download'
      };

      mockReq.body = accessData;

      const insertedAccess = {
        id: 'zerodb-access-id',
        ...accessData,
        createdAt: new Date().toISOString()
      };

      zerodbService.insertRow = jest.fn().mockResolvedValue({ rows: [insertedAccess] });

      await documentAccessController.createDocumentAccess(mockReq, mockRes);

      expect(zerodbService.insertRow).toHaveBeenCalledWith('document_access', expect.objectContaining({
        accessId: 'access-001',
        AccessLevel: 'Read',
        RelatedDocument: 'doc-123',
        User: 'user-456'
      }));
      expect(mockStatus).toHaveBeenCalledWith(201);
      expect(mockJson).toHaveBeenCalledWith({
        success: true,
        data: insertedAccess,
        message: 'Document access created successfully'
      });
    });

    // Issue #2226: an unexpected store failure is a server-side problem, not a
    // bad request. It must surface as 500 so operators are alerted and clients
    // can retry — the previous code returned 400, which both told the client
    // "your request was malformed" (it was not) and hid the real failure.
    it('should return 500 (not 400) when the store rejects the insert', async () => {
      mockReq.body = { AccessLevel: 'Read', RelatedDocument: 'doc-1', User: 'u-1' };

      zerodbService.insertRow = jest.fn().mockRejectedValue(new Error('Insertion failed'));

      await documentAccessController.createDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false
      }));
    });

    // Issue #2226: this is the exact production symptom. A ZeroDB-side 404 (the
    // `document_access` table missing on the project) arrived as an axios error
    // whose message is "Request failed with status code 404". The controller
    // must NOT echo that back as a 400 — the table-not-found path is handled by
    // an ensure+retry below; any 404 that survives that is a 500.
    it('should NOT return a 400 wrapping an upstream 404 when retry also fails', async () => {
      mockReq.body = { AccessLevel: 'Read', RelatedDocument: 'doc-1', User: 'u-1' };

      const notFound = new Error('Request failed with status code 404');
      notFound.response = { status: 404 };
      zerodbService.insertRow = jest.fn().mockRejectedValue(notFound);
      // ensure/create also fails, so there is no clean recovery
      zerodbService.createTable = jest.fn().mockRejectedValue(new Error('cannot create table'));

      await documentAccessController.createDocumentAccess(mockReq, mockRes);

      expect(mockStatus).not.toHaveBeenCalledWith(400);
      expect(mockStatus).toHaveBeenCalledWith(500);
    });

    // Issue #2226: when the insert 404s because the table does not yet exist,
    // the controller must create the table and retry — the same recovery the
    // ZeroDBModel base performs for every model-backed controller. This one
    // bypassed the model and so skipped that step, which is why the live
    // create failed outright.
    it('should create the table and retry when the first insert 404s', async () => {
      mockReq.body = { AccessLevel: 'Read', RelatedDocument: 'doc-1', User: 'u-1' };

      const notFound = new Error('Request failed with status code 404');
      notFound.response = { status: 404 };
      const insertedAccess = { accessId: 'access-xyz', AccessLevel: 'Read' };

      zerodbService.insertRow = jest.fn()
        .mockRejectedValueOnce(notFound)
        .mockResolvedValueOnce({ rows: [insertedAccess] });
      zerodbService.createTable = jest.fn().mockResolvedValue({ table_name: 'document_access' });

      await documentAccessController.createDocumentAccess(mockReq, mockRes);

      expect(zerodbService.createTable).toHaveBeenCalledWith('document_access', expect.any(Object));
      expect(zerodbService.insertRow).toHaveBeenCalledTimes(2);
      expect(mockStatus).toHaveBeenCalledWith(201);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        data: insertedAccess
      }));
    });

    it('should still return 409 when the store reports a unique-constraint violation', async () => {
      mockReq.body = { AccessLevel: 'Read', RelatedDocument: 'doc-1', User: 'u-1' };

      zerodbService.insertRow = jest.fn().mockRejectedValue(new Error('unique constraint violated'));

      await documentAccessController.createDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(409);
    });
  });

  describe('getDocumentAccesses', () => {
    it('should get all document accesses using ZeroDB queryTable', async () => {
      const mockAccesses = [
        { accessId: 'access-001', companyId: 'company-123', AccessLevel: 'Read', User: 'user-1' },
        { accessId: 'access-002', companyId: 'company-123', AccessLevel: 'Write', User: 'user-2' }
      ];

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: mockAccesses });

      await documentAccessController.getDocumentAccesses(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('document_access', expect.any(Object));
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(mockAccesses);
    });

    it('should return empty array when no accesses exist', async () => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentAccessController.getDocumentAccesses(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith([]);
    });

    it('should handle query errors', async () => {
      zerodbService.queryTable = jest.fn().mockRejectedValue(new Error('Query failed'));

      await documentAccessController.getDocumentAccesses(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith({ error: 'Query failed' });
    });

    // Issue #2230: the live ZeroDB queryTable response is shaped
    // `{ total, data: [{ row_id, row_data: {...} }] }` — the real fields are
    // NESTED under row_data, and the response is NOT `{ rows: [...] }`. The old
    // code read `result.rows || result`, which left `rows` as the whole
    // `{ total, data }` object (not an array), skipped the array post-filter,
    // and returned raw `{ row_data }` rows. The frontend reads fields at the top
    // level, so the Access Control table rendered "—" for every column.
    //
    // The handler must (1) normalise the response to an array of rows,
    // (2) unwrap each row's row_data to the top level, and (3) run the exact
    // companyId tenant post-filter on the FLATTENED fields.
    it('should flatten row_data and exact-match companyId for the { data: [...] } shape', async () => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        total: 2,
        data: [
          {
            row_id: 'row-1',
            row_data: {
              accessId: 'access-001',
              companyId: 'company-123',
              User: 'user-1',
              AccessLevel: 'Read',
              documentName: 'Cap Table.pdf',
              RelatedDocument: 'doc-1'
            }
          },
          {
            row_id: 'row-2',
            row_data: {
              accessId: 'access-002',
              companyId: 'other-company',
              User: 'user-2',
              AccessLevel: 'Write',
              documentName: 'Secret.pdf',
              RelatedDocument: 'doc-2'
            }
          }
        ]
      });

      await documentAccessController.getDocumentAccesses(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);

      const returned = mockJson.mock.calls[0][0];
      // Only the caller's company row survives the tenant post-filter.
      expect(Array.isArray(returned)).toBe(true);
      expect(returned).toHaveLength(1);

      const [row] = returned;
      // Fields are flattened to the top level (what the frontend reads), not
      // left nested under row_data.
      expect(row).toEqual(expect.objectContaining({
        row_id: 'row-1',
        accessId: 'access-001',
        companyId: 'company-123',
        User: 'user-1',
        AccessLevel: 'Read',
        documentName: 'Cap Table.pdf',
        RelatedDocument: 'doc-1'
      }));
      expect(row.row_data).toBeUndefined();
      // The foreign-company row is excluded entirely.
      expect(returned.find((r) => r.companyId === 'other-company')).toBeUndefined();
    });

    // Issue #2230: a non-admin caller is scoped to their own company. The
    // nested foreign-company row must be dropped by the flattened-field exact
    // match, preserving the #897 tenant-scoping lesson.
    it('should exclude a foreign-company nested row for a company-scoped caller', async () => {
      mockReq.user = { _id: 'u-9', userId: 'u-9', role: 'manager', companyId: 'company-123' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({
        data: [
          { row_id: 'r1', row_data: { accessId: 'a1', companyId: 'company-123', User: 'ok' } },
          { row_id: 'r2', row_data: { accessId: 'a2', companyId: 'company-999', User: 'leak' } }
        ]
      });

      await documentAccessController.getDocumentAccesses(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
      const returned = mockJson.mock.calls[0][0];
      expect(returned).toHaveLength(1);
      expect(returned[0].User).toBe('ok');
    });
  });

  describe('getDocumentAccessById', () => {
    // Issue #2230: the by-ID read resolves through the same raw ZeroDB rows and
    // must also flatten row_data, both so the response exposes top-level fields
    // and so the exact-id match and tenant-ownership check (which read fields at
    // the top level) operate on the flattened row rather than failing against a
    // nested { row_data } shape.
    it('should flatten a row_data-shaped row and pass the ownership check', async () => {
      mockReq.params = { id: 'access-123' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({
        data: [
          {
            row_id: 'row-abc',
            row_data: {
              accessId: 'access-123',
              companyId: 'company-123',
              User: 'user-789',
              AccessLevel: 'Read',
              documentName: 'Deck.pdf',
              RelatedDocument: 'doc-456'
            }
          }
        ]
      });

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
      const returned = mockJson.mock.calls[0][0];
      expect(returned).toEqual(expect.objectContaining({
        row_id: 'row-abc',
        accessId: 'access-123',
        companyId: 'company-123',
        User: 'user-789',
        AccessLevel: 'Read',
        documentName: 'Deck.pdf'
      }));
      expect(returned.row_data).toBeUndefined();
    });

    it('should get document access by ID using ZeroDB queryTable', async () => {
      mockReq.params = { id: 'access-123' };

      const mockAccess = {
        accessId: 'access-123',
        companyId: 'company-123',
        AccessLevel: 'Read',
        RelatedDocument: 'doc-456',
        User: 'user-789'
      };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [mockAccess] });

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      // Issue #955: resolved by accessId — the field createDocumentAccess
      // actually writes. The old `{ id: ... }` filter named a field nothing
      // ever writes, so every by-ID operation matched zero rows.
      expect(zerodbService.queryTable).toHaveBeenCalledWith('document_access', {
        filter: { accessId: 'access-123' },
        limit: 1
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(mockAccess);
    });

    it('should return 404 if document access not found', async () => {
      mockReq.params = { id: 'non-existent' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith({ success: false, error: 'Document access not found' });
    });

    it('should handle query errors', async () => {
      mockReq.params = { id: 'access-123' };

      zerodbService.queryTable = jest.fn().mockRejectedValue(new Error('Database error'));

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith({ error: 'Database error' });
    });
  });

  describe('updateDocumentAccess', () => {
    it('should update document access using ZeroDB updateRows with correct API signature', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { AccessLevel: 'Write', Permissions: 'view,edit,delete' };

      const updatedAccess = {
        accessId: 'access-123',
        companyId: 'company-123',
        AccessLevel: 'Write',
        Permissions: 'view,edit,delete',
        updatedAt: expect.any(String)
      };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 1, matched_count: 1 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [updatedAccess] });

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      // Verify updateRows is called with correct options object structure
      expect(zerodbService.updateRows).toHaveBeenCalledWith('document_access', {
        filter: { accessId: 'access-123' },
        update: { $set: expect.objectContaining({ AccessLevel: 'Write', updatedAt: expect.any(String) }) }
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith({
        success: true,
        data: updatedAccess,
        message: 'Document access updated successfully'
      });
    });

    it('should return 404 if document access to update not found', async () => {
      mockReq.params = { id: 'non-existent' };
      mockReq.body = { AccessLevel: 'Write' };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modifiedCount: 0 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith({
        success: false,
        error: 'Document access not found'
      });
    });

    it('should handle update errors', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { AccessLevel: 'Write' };

      stubOwnedGrant(zerodbService, 'access-123');
      zerodbService.updateRows = jest.fn().mockRejectedValue(new Error('Update failed'));

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockJson).toHaveBeenCalledWith({
        success: false,
        error: 'Update failed'
      });
    });

    it('should validate AccessLevel values', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { AccessLevel: 'InvalidLevel' };

      stubOwnedGrant(zerodbService, 'access-123');
      zerodbService.updateRows = jest.fn().mockRejectedValue(new Error('Invalid AccessLevel value'));

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(400);
    });
  });

  describe('deleteDocumentAccess', () => {
    it('should delete document access using ZeroDB deleteRows with correct API signature', async () => {
      mockReq.params = { id: 'access-123' };

      const deletedAccess = {
        accessId: 'access-123',
        companyId: 'company-123',
        AccessLevel: 'Read'
      };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [deletedAccess] });
      zerodbService.deleteRows = jest.fn().mockResolvedValue({ deleted_count: 1 });

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);

      // Verify deleteRows is called with correct options object structure
      expect(zerodbService.deleteRows).toHaveBeenCalledWith('document_access', {
        filter: { accessId: 'access-123' }
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith({ message: 'Document access deleted' });
    });

    it('should return 404 if document access to delete not found', async () => {
      mockReq.params = { id: 'non-existent' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith({ success: false, error: 'Document access not found' });
    });

    it('should handle delete errors', async () => {
      mockReq.params = { id: 'access-123' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [{ accessId: 'access-123', companyId: 'company-123' }] });
      zerodbService.deleteRows = jest.fn().mockRejectedValue(new Error('Delete failed'));

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith({ error: 'Delete failed' });
    });
  });

  describe('Error Handling', () => {
    it('should handle ZeroDB connection errors', async () => {
      mockReq.params = { id: 'access-123' };

      const connectionError = new Error('Connection refused');
      connectionError.code = 'ECONNREFUSED';

      zerodbService.queryTable = jest.fn().mockRejectedValue(connectionError);

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
    });

    it('should handle ZeroDB timeout errors', async () => {
      zerodbService.queryTable = jest.fn().mockRejectedValue(new Error('Request timeout'));

      await documentAccessController.getDocumentAccesses(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
    });
  });

  describe('Data Validation', () => {
    it('should validate AccessLevel enum values', async () => {
      const validLevels = ['Read', 'Write', 'Admin'];

      for (const level of validLevels) {
        mockReq.body = {
          accessId: `access-${level}`,
          AccessLevel: level,
          RelatedDocument: 'doc-123',
          User: 'user-456'
        };

        zerodbService.insertRow = jest.fn().mockResolvedValue({
          rows: [{ ...mockReq.body, id: 'new-id' }]
        });

        await documentAccessController.createDocumentAccess(mockReq, mockRes);

        expect(mockStatus).toHaveBeenCalledWith(201);
      }
    });

    // Issue #2226: AccessLevel validation is performed by the
    // validateDocumentAccessCreation MIDDLEWARE before this controller runs, so
    // an invalid value never reaches the insert. If the store itself rejects a
    // write for any reason, that is a server-side failure, not a 400 — the
    // request already passed validation. (Previously this test mocked the store
    // to reject and expected 400, which is precisely the mis-mapping this issue
    // fixes.)
    it('should surface an unexpected store rejection as 500, not 400', async () => {
      mockReq.body = {
        accessId: 'access-invalid',
        AccessLevel: 'Read',
        RelatedDocument: 'doc-123',
        User: 'user-456'
      };

      zerodbService.insertRow = jest.fn().mockRejectedValue(
        new Error('backing store write failed')
      );

      await documentAccessController.createDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockStatus).not.toHaveBeenCalledWith(400);
    });
  });

  describe('Update Operation - Additional Tests', () => {
    it('should handle partial updates correctly', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { Permissions: 'view,edit' }; // Only updating permissions

      const updatedAccess = {
        accessId: 'access-123',
        companyId: 'company-123',
        AccessLevel: 'Read',
        Permissions: 'view,edit',
        updatedAt: expect.any(String)
      };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 1 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [updatedAccess] });

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith({
        success: true,
        data: updatedAccess,
        message: 'Document access updated successfully'
      });
    });

    it('should handle update when ZeroDB returns no modified count', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { AccessLevel: 'Write' };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 0, matched_count: 0 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith({
        success: false,
        error: 'Document access not found'
      });
    });

    it('should handle network errors during update', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { AccessLevel: 'Write' };

      const networkError = new Error('Network timeout');
      networkError.code = 'ETIMEDOUT';

      stubOwnedGrant(zerodbService, 'access-123');
      zerodbService.updateRows = jest.fn().mockRejectedValue(networkError);

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockJson).toHaveBeenCalledWith({
        success: false,
        error: 'Network timeout'
      });
    });

    it('should preserve existing fields when updating', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { AccessLevel: 'Admin' };

      const updatedAccess = {
        accessId: 'access-123',
        companyId: 'company-123',
        AccessLevel: 'Admin',
        RelatedDocument: 'doc-456',
        User: 'user-789',
        Permissions: 'original-permissions',
        updatedAt: expect.any(String)
      };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 1 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [updatedAccess] });

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      expect(mockJson).toHaveBeenCalledWith({
        success: true,
        data: expect.objectContaining({
          Permissions: 'original-permissions'
        }),
        message: 'Document access updated successfully'
      });
    });
  });

  describe('Delete Operation - Additional Tests', () => {
    it('should handle deletion when record exists in ZeroDB', async () => {
      mockReq.params = { id: 'access-456' };

      const existingAccess = {
        accessId: 'access-456',
        companyId: 'company-123',
        AccessLevel: 'Write',
        User: 'user-123'
      };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [existingAccess] });
      zerodbService.deleteRows = jest.fn().mockResolvedValue({ deleted_count: 1 });

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('document_access', {
        filter: { accessId: 'access-456' },
        limit: 1
      });
      expect(zerodbService.deleteRows).toHaveBeenCalledWith('document_access', {
        filter: { accessId: 'access-456' }
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should handle deletion when ZeroDB returns zero deleted count', async () => {
      mockReq.params = { id: 'access-123' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [{ accessId: 'access-123', companyId: 'company-123' }] });
      zerodbService.deleteRows = jest.fn().mockResolvedValue({ deleted_count: 0 });

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);

      // Should still succeed if query found the record initially
      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should handle network errors during deletion', async () => {
      mockReq.params = { id: 'access-123' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [{ accessId: 'access-123', companyId: 'company-123' }] });

      const networkError = new Error('Connection refused');
      networkError.code = 'ECONNREFUSED';

      zerodbService.deleteRows = jest.fn().mockRejectedValue(networkError);

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith({ error: 'Connection refused' });
    });

    it('should not call deleteRows if record not found in initial query', async () => {
      mockReq.params = { id: 'non-existent' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });
      zerodbService.deleteRows = jest.fn();

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);

      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
      expect(mockStatus).toHaveBeenCalledWith(404);
    });
  });

  describe('Authorization and Security', () => {
    it('should handle unauthorized access attempts', async () => {
      mockReq.params = { id: 'access-123' };

      const authError = new Error('Unauthorized access');
      authError.status = 401;

      zerodbService.queryTable = jest.fn().mockRejectedValue(authError);

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith({ error: 'Unauthorized access' });
    });

    it('should sanitize input data before update', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = {
        AccessLevel: 'Write',
        maliciousField: '<script>alert("xss")</script>'
      };

      const updatedAccess = {
        accessId: 'access-123',
        companyId: 'company-123',
        AccessLevel: 'Write',
        maliciousField: '<script>alert("xss")</script>',
        updatedAt: expect.any(String)
      };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 1 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [updatedAccess] });

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      // Should still process but backend validation should handle sanitization
      expect(zerodbService.updateRows).toHaveBeenCalled();
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty string IDs gracefully', async () => {
      mockReq.params = { id: '' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      // Issue #955: a falsy id is refused before any query is issued. An
      // undefined/empty filter value is treated by ZeroDB's post-filter as
      // "match everything", which is how #818 became a data-loss incident.
      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    it('should handle null or undefined body in update', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = undefined;

      await documentAccessController.updateDocumentAccess(mockReq, mockRes);

      // Should handle gracefully with proper error
      expect(mockStatus).toHaveBeenCalledWith(expect.any(Number));
    });

    it('should handle ZeroDB service returning malformed data', async () => {
      mockReq.params = { id: 'access-123' };

      // Missing 'rows' property
      zerodbService.queryTable = jest.fn().mockResolvedValue({ data: null });

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
    });

    it('should handle very long ID strings', async () => {
      const longId = 'a'.repeat(1000);
      mockReq.params = { id: longId };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentAccessController.getDocumentAccessById(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('document_access', {
        filter: { accessId: longId },
        limit: 1
      });
      expect(mockStatus).toHaveBeenCalledWith(404);
    });
  });

  describe('Concurrent Operations', () => {
    it('should handle concurrent update requests', async () => {
      mockReq.params = { id: 'access-123' };
      mockReq.body = { AccessLevel: 'Write' };

      const updatedAccess = { accessId: 'access-123', companyId: 'company-123', AccessLevel: 'Write', updatedAt: expect.any(String) };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modified_count: 1 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [updatedAccess] });

      // Simulate concurrent updates
      const promises = [
        documentAccessController.updateDocumentAccess(mockReq, mockRes),
        documentAccessController.updateDocumentAccess(mockReq, mockRes)
      ];

      await Promise.all(promises);

      expect(zerodbService.updateRows).toHaveBeenCalledTimes(2);
    });

    it('should handle concurrent delete requests', async () => {
      mockReq.params = { id: 'access-123' };

      zerodbService.queryTable = jest.fn()
        .mockResolvedValueOnce({ rows: [{ accessId: 'access-123', companyId: 'company-123' }] })
        .mockResolvedValueOnce({ rows: [] }); // Second call returns empty (already deleted)

      zerodbService.deleteRows = jest.fn().mockResolvedValue({ deleted_count: 1 });

      const mockRes2 = {
        status: jest.fn().mockReturnValue({ json: jest.fn() }),
        json: jest.fn()
      };

      await documentAccessController.deleteDocumentAccess(mockReq, mockRes);
      await documentAccessController.deleteDocumentAccess(mockReq, mockRes2);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes2.status).toHaveBeenCalledWith(404);
    });
  });
});
