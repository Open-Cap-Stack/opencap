/**
 * Document Controller Test Suite
 *
 * Tests for Document controller migrated to ZeroDB
 * Covers all CRUD operations and vector search functionality
 */

const zerodbService = require('../../../services/zerodbService');
const vectorService = require('../../../services/vectorService');
const websocketService = require('../../../services/websocketService');

// Mock all dependencies
jest.mock('../../../services/zerodbService');
jest.mock('../../../services/vectorService');
jest.mock('../../../services/websocketService');

// Import controller after mocks are set up
const documentController = require('../../../controllers/documentController');

describe('Document Controller - ZeroDB Migration', () => {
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

    mockReq = {
      body: {},
      params: {},
      query: {},
      user: {
        userId: 'user-123',
        companyId: 'company-456',
        role: 'employee'
      }
    };

    // Default mock implementations
    websocketService.broadcastDocumentEvent = jest.fn();
    websocketService.broadcastNotification = jest.fn();
    vectorService.indexDocument = jest.fn().mockResolvedValue({});
    vectorService.searchSimilarDocuments = jest.fn().mockResolvedValue([]);
    vectorService.deleteDocument = jest.fn().mockResolvedValue({});
    vectorService.findSimilarDocuments = jest.fn().mockResolvedValue([]);
    vectorService.getDocumentAnalytics = jest.fn().mockResolvedValue({});
  });

  describe('createDocument', () => {
    it('should create a document using ZeroDB insertRow', async () => {
      const documentData = {
        documentId: 'doc-001',
        name: 'Test Document',
        title: 'Test Title',
        content: 'Test content for vector indexing',
        DocumentType: 'Legal',
        FileType: 'PDF',
        path: '/documents/test.pdf',
        metadata: { key: 'value' }
      };

      mockReq.body = documentData;

      const insertedDocument = {
        id: 'zerodb-id-123',
        ...documentData,
        uploadedBy: 'user-123',
        uploadedAt: expect.any(String),
        createdAt: expect.any(String),
        updatedAt: expect.any(String)
      };

      zerodbService.insertRow = jest.fn().mockResolvedValue({ rows: [insertedDocument] });

      await documentController.createDocument(mockReq, mockRes);

      expect(zerodbService.insertRow).toHaveBeenCalledWith('documents', expect.objectContaining({
        documentId: 'doc-001',
        name: 'Test Document',
        title: 'Test Title',
        content: 'Test content for vector indexing',
        DocumentType: 'Legal',
        FileType: 'PDF',
        uploadedBy: 'user-123'
      }));
      expect(mockStatus).toHaveBeenCalledWith(201);
      expect(vectorService.indexDocument).toHaveBeenCalled();
      expect(websocketService.broadcastDocumentEvent).toHaveBeenCalledWith('created', expect.any(Object));
    });

    it('should handle document creation errors', async () => {
      mockReq.body = { title: 'Test' };

      zerodbService.insertRow = jest.fn().mockRejectedValue(new Error('ZeroDB insertion failed'));

      await documentController.createDocument(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'ZeroDB insertion failed' })
      }));
    });

    it('should still create document if vector indexing fails', async () => {
      const documentData = {
        documentId: 'doc-002',
        name: 'Test Document',
        title: 'Test Title',
        content: 'Content',
        DocumentType: 'Legal',
        FileType: 'PDF',
        path: '/test.pdf'
      };

      mockReq.body = documentData;

      const insertedDocument = { id: 'zerodb-id-456', ...documentData };
      zerodbService.insertRow = jest.fn().mockResolvedValue({ rows: [insertedDocument] });
      vectorService.indexDocument = jest.fn().mockRejectedValue(new Error('Vector indexing failed'));

      await documentController.createDocument(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(201);
    });
  });

  describe('getDocuments', () => {
    it('should get all documents using ZeroDB queryTable', async () => {
      const mockDocuments = [
        { id: '1', title: 'Doc 1', status: 'active' },
        { id: '2', title: 'Doc 2', status: 'active' }
      ];

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: mockDocuments });
      zerodbService.countRows = jest.fn().mockResolvedValue(2);

      await documentController.getDocuments(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', expect.objectContaining({
        filter: expect.any(Object),
        limit: expect.any(Number)
      }));
      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should apply company filter for non-admin users', async () => {
      mockReq.user = { userId: 'user-123', companyId: 'company-456', role: 'employee' };
      mockReq.query = { companyId: 'company-456' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });
      zerodbService.countRows = jest.fn().mockResolvedValue(0);

      await documentController.getDocuments(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', expect.objectContaining({
        filter: expect.objectContaining({
          companyId: 'company-456'
        })
      }));
    });

    it('should use vector search when search query is provided', async () => {
      mockReq.query = { search: 'test query', limit: '10' };

      const searchResults = [
        { metadata: { id: 'doc-1' }, score: 0.95 },
        { metadata: { id: 'doc-2' }, score: 0.85 }
      ];

      vectorService.searchSimilarDocuments = jest.fn().mockResolvedValue(searchResults);
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        rows: [
          { id: 'doc-1', title: 'Result 1', status: 'active' },
          { id: 'doc-2', title: 'Result 2', status: 'active' }
        ]
      });

      await documentController.getDocuments(mockReq, mockRes);

      // Controller calls queryTable to get all docs, then filters in JS
      expect(zerodbService.queryTable).toHaveBeenCalled();
      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should support pagination parameters', async () => {
      mockReq.query = { page: '2', limit: '5', sortBy: 'title', sortOrder: 'asc' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.getDocuments(mockReq, mockRes);

      // Controller fetches all docs with limit 1000 and paginates in JS
      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', expect.objectContaining({
        filter: expect.any(Object),
        limit: 1000
      }));
      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should filter by category when provided', async () => {
      mockReq.query = { category: 'Legal' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });
      zerodbService.countRows = jest.fn().mockResolvedValue(0);

      await documentController.getDocuments(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', expect.objectContaining({
        filter: expect.objectContaining({
          category: 'Legal'
        })
      }));
    });

    it('should handle query errors gracefully', async () => {
      zerodbService.queryTable = jest.fn().mockRejectedValue(new Error('Query failed'));

      await documentController.getDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Query failed' })
      }));
    });
  });

  describe('getDocumentById', () => {
    it('should get a document by ID using ZeroDB queryTable', async () => {
      mockReq.params = { id: 'doc-123' };

      // Issue #970: tenancy must be determinable for the ownership check.
      const mockDocument = { id: 'doc-123', title: 'Test Document', companyId: 'company-456' };
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [mockDocument] });

      await documentController.getDocumentById(mockReq, mockRes);

      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', {
        filter: { id: 'doc-123' },
        limit: 1
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(mockDocument);
    });

    it('should return 404 if document not found', async () => {
      mockReq.params = { id: 'non-existent' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.getDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Document not found' })
      }));
    });

    it('should handle query errors', async () => {
      mockReq.params = { id: 'doc-123' };

      zerodbService.queryTable = jest.fn().mockRejectedValue(new Error('Database error'));

      await documentController.getDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Database error' })
      }));
    });
  });

  describe('updateDocumentById', () => {
    it('should update a document using ZeroDB updateRows', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.body = { title: 'Updated Title', content: 'Updated content' };

      // Issue #970: tenancy must be determinable for the ownership check.
      const updatedDocument = { id: 'doc-123', title: 'Updated Title', content: 'Updated content', companyId: 'company-456' };
      zerodbService.updateRows = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [updatedDocument] });

      await documentController.updateDocumentById(mockReq, mockRes);

      expect(zerodbService.updateRows).toHaveBeenCalledWith('documents',
        expect.objectContaining({
          filter: { id: 'doc-123' },
          update: expect.objectContaining({ title: 'Updated Title', content: 'Updated content' })
        })
      );
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(vectorService.indexDocument).toHaveBeenCalled();
      expect(websocketService.broadcastDocumentEvent).toHaveBeenCalledWith('updated', expect.any(Object));
    });

    it('should return 404 if document to update not found', async () => {
      mockReq.params = { id: 'non-existent' };
      mockReq.body = { title: 'Updated' };

      zerodbService.updateRows = jest.fn().mockResolvedValue({ modifiedCount: 0 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.updateDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Document not found' })
      }));
    });

    it('should not re-index if content fields unchanged', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.body = { status: 'archived' };

      // Issue #970: tenancy must be determinable for the ownership check.
      const updatedDocument = { id: 'doc-123', status: 'archived', companyId: 'company-456' };
      zerodbService.updateRows = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [updatedDocument] });

      await documentController.updateDocumentById(mockReq, mockRes);

      expect(vectorService.indexDocument).not.toHaveBeenCalled();
    });

    it('should handle update errors', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.body = { title: 'Updated' };

      zerodbService.updateRows = jest.fn().mockRejectedValue(new Error('Update failed'));

      await documentController.updateDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Update failed' })
      }));
    });
  });

  describe('deleteDocumentById', () => {
    it('should delete a document using ZeroDB deleteRows', async () => {
      mockReq.params = { id: 'doc-123' };

      // Issue #970: tenancy must be determinable for the ownership check.
      const deletedDocument = { id: 'doc-123', title: 'Deleted Document', companyId: 'company-456' };
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [deletedDocument] });
      zerodbService.deleteRows = jest.fn().mockResolvedValue({ deletedCount: 1 });

      await documentController.deleteDocumentById(mockReq, mockRes);

      expect(zerodbService.deleteRows).toHaveBeenCalledWith('documents', expect.objectContaining({ filter: { id: 'doc-123' } }));
      expect(vectorService.deleteDocument).toHaveBeenCalledWith('doc-123');
      expect(websocketService.broadcastDocumentEvent).toHaveBeenCalledWith('deleted', expect.any(Object));
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith({ message: 'Document deleted' });
    });

    it('should return 404 if document to delete not found', async () => {
      mockReq.params = { id: 'non-existent' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.deleteDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Document not found' })
      }));
    });

    it('should handle delete errors', async () => {
      mockReq.params = { id: 'doc-123' };

      // Issue #970: tenancy must be determinable for the ownership check.
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [{ id: 'doc-123', companyId: 'company-456' }] });
      zerodbService.deleteRows = jest.fn().mockRejectedValue(new Error('Delete failed'));

      await documentController.deleteDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Delete failed' })
      }));
    });

    it('should continue if vector deletion fails', async () => {
      mockReq.params = { id: 'doc-123' };

      // Issue #970: tenancy must be determinable for the ownership check.
      const deletedDocument = { id: 'doc-123', title: 'Test', companyId: 'company-456' };
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [deletedDocument] });
      zerodbService.deleteRows = jest.fn().mockResolvedValue({ deletedCount: 1 });
      vectorService.deleteDocument = jest.fn().mockRejectedValue(new Error('Vector deletion failed'));

      await documentController.deleteDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
    });
  });

  describe('searchDocuments', () => {
    it('should perform semantic search using vector service', async () => {
      mockReq.body = { query: 'financial reports', limit: 10, threshold: 0.5 };
      mockReq.user = { userId: 'user-123', companyId: 'company-456', role: 'employee' };

      const searchResults = [
        { metadata: { id: 'doc-1' }, score: 0.95 },
        { metadata: { id: 'doc-2' }, score: 0.85 }
      ];

      vectorService.searchSimilarDocuments = jest.fn().mockResolvedValue(searchResults);
      zerodbService.queryTable = jest.fn().mockResolvedValue({
        rows: [
          { id: 'doc-1', title: 'Financial Report Q1', accessLevel: 'public' },
          { id: 'doc-2', title: 'Financial Report Q2', accessLevel: 'public' }
        ]
      });

      await documentController.searchDocuments(mockReq, mockRes);

      expect(vectorService.searchSimilarDocuments).toHaveBeenCalledWith('financial reports', {
        limit: 10,
        threshold: 0.5,
        namespace: 'documents'
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        results: expect.any(Array),
        count: expect.any(Number),
        query: 'financial reports'
      }));
    });

    it('should require search query', async () => {
      mockReq.body = { limit: 10 };

      await documentController.searchDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(400);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Search query is required' })
      }));
    });

    it('should handle empty search results', async () => {
      mockReq.body = { query: 'nonexistent content' };

      vectorService.searchSimilarDocuments = jest.fn().mockResolvedValue([]);

      await documentController.searchDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith({
        results: [],
        count: 0,
        query: 'nonexistent content'
      });
    });

    it('should apply access control filters', async () => {
      mockReq.body = { query: 'test' };
      mockReq.user = { userId: 'user-123', companyId: 'company-456', role: 'employee' };

      const searchResults = [{ metadata: { id: 'doc-1' }, score: 0.9 }];
      vectorService.searchSimilarDocuments = jest.fn().mockResolvedValue(searchResults);
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.searchDocuments(mockReq, mockRes);

      // Controller fetches all docs and filters in JS by companyId
      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', expect.objectContaining({
        filter: expect.any(Object)
      }));
    });
  });

  describe('findSimilarDocuments', () => {
    it('should find similar documents using vector service', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.query = { limit: '5', threshold: '0.5' };
      // Issue #1167: this fixture previously gave neither the caller nor the
      // documents a companyId, a shape production never produces — every
      // document row is written with resolveTargetCompanyId's value. The
      // handler's check was `role !== 'admin'`, so the test passed on tenancy
      // it never supplied. Tenancy is now a precondition (#1087/#970): a
      // resource whose company cannot be established is denied, not assumed.
      mockReq.user = { userId: 'user-123', role: 'admin', companyId: 'company-123' };

      const referenceDoc = {
        id: 'doc-123',
        title: 'Reference Document',
        content: 'Some content',
        companyId: 'company-123',
        accessLevel: 'public'
      };

      const similarDocs = [
        { metadata: { id: 'doc-456' }, score: 0.85 },
        { metadata: { id: 'doc-789' }, score: 0.75 }
      ];

      zerodbService.queryTable = jest.fn()
        .mockResolvedValueOnce({ rows: [referenceDoc] })
        .mockResolvedValueOnce({ rows: [
          { id: 'doc-456', title: 'Similar Doc 1', companyId: 'company-123', accessLevel: 'company' },
          { id: 'doc-789', title: 'Similar Doc 2', companyId: 'company-123', accessLevel: 'company' }
        ]});

      vectorService.findSimilarDocuments = jest.fn().mockResolvedValue(similarDocs);

      await documentController.findSimilarDocuments(mockReq, mockRes);

      // Issue #2023: `companyId` added. The service now REQUIRES it so the
      // vector read lands in #1982's per-tenant namespace instead of the bare
      // one the writer no longer populates — without it the endpoint would
      // answer a confident empty list rather than erroring.
      //
      // Note what this mocked assertion can and cannot prove. It pins the
      // ARGUMENTS the controller sends. It cannot see the RETURN-shape
      // disagreement that made this endpoint throw on every call, because the
      // mock below resolves the array shape the controller WANTS while the
      // real method returned an object. That gap is the whole of #2023, and it
      // is covered in tests/security/similarDocumentsContract.test.js by
      // wiring the real service to the real controller and mocking only the
      // transport.
      expect(vectorService.findSimilarDocuments).toHaveBeenCalledWith('doc-123', expect.objectContaining({
        companyId: 'company-123',
        limit: 5,
        threshold: 0.5,
        excludeIds: ['doc-123']
      }));
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        referenceDocument: referenceDoc,
        similarDocuments: expect.any(Array),
        count: expect.any(Number)
      }));
    });

    it('should return 404 if reference document not found', async () => {
      mockReq.params = { id: 'non-existent' };
      mockReq.user = { userId: 'user-123', role: 'admin' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.findSimilarDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Reference document not found' })
      }));
    });

    it('should deny access to unauthorized users', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'other-user', role: 'employee' };

      const privateDoc = {
        id: 'doc-123',
        title: 'Private Document',
        accessLevel: 'private',
        uploadedBy: 'different-user'
      };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [privateDoc] });

      await documentController.findSimilarDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(403);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Access denied to reference document' })
      }));
    });
  });

  describe('getDocumentAnalytics', () => {
    it('should get document analytics using vector service', async () => {
      mockReq.params = { id: 'doc-123' };
      // Issue #1167: companyId added for the same reason as findSimilarDocuments
      // above — the old fixture supplied no tenancy at all and relied on the
      // `role !== 'admin'` bypass to reach a 200.
      mockReq.user = { userId: 'user-123', role: 'admin', companyId: 'company-123' };

      const mockDocument = {
        id: 'doc-123',
        title: 'Test Document',
        category: 'Legal',
        companyId: 'company-123',
        accessLevel: 'public'
      };

      const mockAnalytics = {
        viewCount: 100,
        downloadCount: 50,
        similarityScore: 0.75
      };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [mockDocument] });
      vectorService.getDocumentAnalytics = jest.fn().mockResolvedValue(mockAnalytics);

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      // Issue #2056: this asserted `toHaveBeenCalledWith('doc-123')` — a bare
      // document id, which the service read as a vector NAMESPACE. The test
      // was pinning the defect in place, so it had to be rewritten rather
      // than just extended. The id is now the subject document and the tenant
      // is derived from the document row via resourceCompanyId.
      expect(vectorService.getDocumentAnalytics).toHaveBeenCalledWith({
        documentId: 'doc-123',
        companyId: 'company-123'
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        document: expect.objectContaining({
          id: 'doc-123',
          title: 'Test Document',
          category: 'Legal'
        }),
        analytics: mockAnalytics
      }));
    });

    it('#2056: derives the tenant from ownerCompany when that is the spelling on the row', async () => {
      // This controller writes document tenancy as `companyId` on the
      // create/generate paths and as `ownerCompany` on the upload path. Reading
      // only `companyId` would send companyId: undefined for every uploaded
      // document, and the service fails closed — converting #2056's wrong
      // answer into a 500 for a whole class of real documents.
      // A super_admin is the one caller who legitimately crosses companies, so
      // it is the only fixture where the row's tenant and the JWT's tenant
      // genuinely differ. That difference is what makes this test non-vacuous:
      // with the caller and the document in the SAME company, reading
      // `document.companyId` (undefined) and falling back to
      // `req.user.companyId` yields the right answer by accident, and the
      // assertion cannot tell the two implementations apart.
      mockReq.params = { id: 'doc-upload' };
      mockReq.user = { userId: 'user-123', role: 'super_admin', companyId: 'company-123' };

      // Tenancy is carried ONLY as `ownerCompany` — no `companyId` key at all,
      // which is the real shape of a document written by the upload path.
      const uploadedDocument = {
        id: 'doc-upload',
        title: 'Uploaded Document',
        category: 'Legal',
        ownerCompany: 'company-999',
        accessLevel: 'public'
      };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [uploadedDocument] });
      vectorService.getDocumentAnalytics = jest.fn().mockResolvedValue({ total_documents: 3 });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      // company-999, the document's own tenant — because that is the namespace
      // its vector was written to (#1982). Reading `document.companyId` alone
      // would fall back to the JWT's company-123 and read a DIFFERENT tenant's
      // vectors: wrong data rather than no data.
      expect(vectorService.getDocumentAnalytics).toHaveBeenCalledWith({
        documentId: 'doc-upload',
        companyId: 'company-999'
      });
      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should return 404 if document not found', async () => {
      mockReq.params = { id: 'non-existent' };
      mockReq.user = { userId: 'user-123', role: 'admin' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(404);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Document not found' })
      }));
    });

    it('should deny access to unauthorized users', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'other-user', role: 'employee' };

      const privateDoc = {
        id: 'doc-123',
        accessLevel: 'private',
        uploadedBy: 'different-user'
      };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [privateDoc] });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(403);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Access denied' })
      }));
    });
  });

  describe('bulkIndexDocuments', () => {
    // #1310: these assertions encoded #1206's PRE-FIX behaviour as the expected
    // contract — a bare `role !== 'admin'` string check and an UNFILTERED
    // `filter: {}` query that fetched every tenant's documents and sent their
    // content to the embedding service. PR #1307 fixed the handler and left
    // these behind, so the suite went red while asserting the vulnerability.
    //
    // The root cause of all four failures was one omission in the fixtures,
    // not four separate stale expectations: every mock user here had a role but
    // NO companyId. Under the corrected handler a token with no resolvable
    // company is scopeless and refused (#970 — tenancy that cannot be
    // established is denied, not assumed), so three tests that meant to
    // exercise the happy path never reached it. Each user below now carries an
    // explicit companyId, and the documents carry a matching one, because the
    // handler re-checks exact equality after the fetch (ZeroDB
    // substring-matches string fields, #875).
    const COMPANY = 'company-abc';

    it('should bulk index documents for admin users', async () => {
      mockReq.user = { userId: 'admin-123', role: 'admin', companyId: COMPANY };
      mockReq.query = { force: 'false' };

      const documents = [
        { id: 'doc-1', companyId: COMPANY, title: 'Doc 1', content: 'Content 1', status: 'active' },
        { id: 'doc-2', companyId: COMPANY, title: 'Doc 2', description: 'Description 2', status: 'active' }
      ];

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: documents });
      zerodbService.updateRows = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      vectorService.indexDocument = jest.fn().mockResolvedValue({});

      await documentController.bulkIndexDocuments(mockReq, mockRes);

      expect(vectorService.indexDocument).toHaveBeenCalledTimes(2);
      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        message: 'Bulk indexing completed',
        summary: expect.objectContaining({
          total: 2,
          indexed: 2,
          failed: 0
        })
      }));
    });

    it('should deny a scopeless token rather than indexing unscoped', async () => {
      // Was "should deny access to non-admin users", expecting the old
      // 'Admin access required' message. That message is gone because the
      // check it came from was the bug: post-#1007/#1008 `admin` is
      // COMPANY-scoped, so a bare `role !== 'admin'` admitted every tenant's
      // own admin and refused super_admin, the one role that may cross
      // tenants. What is actually worth asserting is the refusal this handler
      // now makes: no resolvable company scope, no bulk write.
      mockReq.user = { userId: 'user-123', role: 'employee' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });
      vectorService.indexDocument = jest.fn().mockResolvedValue({});

      await documentController.bulkIndexDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(403);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Access denied: no company scope' })
      }));
      // The point of the refusal: nothing was read and nothing was embedded.
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
      expect(vectorService.indexDocument).not.toHaveBeenCalled();
    });

    it('should handle partial indexing failures', async () => {
      mockReq.user = { userId: 'admin-123', role: 'admin', companyId: COMPANY };
      mockReq.query = {};

      const documents = [
        { id: 'doc-1', companyId: COMPANY, title: 'Doc 1', content: 'Content 1', status: 'active' },
        { id: 'doc-2', companyId: COMPANY, title: 'Doc 2', content: 'Content 2', status: 'active' }
      ];

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: documents });
      zerodbService.updateRows = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      vectorService.indexDocument = jest.fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('Indexing failed'));

      await documentController.bulkIndexDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        summary: expect.objectContaining({
          total: 2,
          indexed: 1,
          failed: 1
        })
      }));
    });

    it('should force re-index when force flag is true, still scoped to the caller', async () => {
      mockReq.user = { userId: 'admin-123', role: 'admin', companyId: COMPANY };
      mockReq.query = { force: 'true' };

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [] });

      await documentController.bulkIndexDocuments(mockReq, mockRes);

      // This assertion previously required `filter: {}` — literally the #1206
      // vulnerability, written down as the expected contract. `force=true`
      // means "re-index already-indexed documents", never "ignore tenancy",
      // and the constraint must be in the QUERY: filtering after the fetch
      // would still pull other tenants' content into this process, which is
      // most of the harm.
      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', expect.objectContaining({
        filter: { companyId: COMPANY },
        limit: 1000
      }));
    });

    it('should let a scopeless platform role index across tenants', async () => {
      // The legitimate platform-wide maintenance job, and the one caller for
      // whom an absent companyId is an instruction rather than a failure.
      // Asserted so the fail-closed guard above cannot be "fixed" into
      // refusing super_admin too — the exact mistake the old bare-string
      // check made in the other direction.
      mockReq.user = { userId: 'root-1', role: 'super_admin' };
      mockReq.query = { force: 'true' };

      const documents = [
        { id: 'doc-1', companyId: COMPANY, title: 'Ours', content: 'x', status: 'active' },
        { id: 'doc-2', companyId: 'company-other', title: 'Theirs', content: 'y', status: 'active' }
      ];

      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: documents });
      zerodbService.updateRows = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      vectorService.indexDocument = jest.fn().mockResolvedValue({});

      await documentController.bulkIndexDocuments(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
      expect(zerodbService.queryTable).toHaveBeenCalledWith('documents', expect.objectContaining({
        filter: {},
        limit: 1000
      }));
      expect(vectorService.indexDocument).toHaveBeenCalledTimes(2);
    });
  });

  describe('Error Handling', () => {
    it('should handle ZeroDB connection errors gracefully', async () => {
      mockReq.params = { id: 'doc-123' };

      const connectionError = new Error('Connection refused');
      connectionError.code = 'ECONNREFUSED';

      zerodbService.queryTable = jest.fn().mockRejectedValue(connectionError);

      await documentController.getDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
      expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        error: expect.objectContaining({ message: 'Connection refused' })
      }));
    });

    it('should handle ZeroDB timeout errors', async () => {
      mockReq.params = { id: 'doc-123' };

      const timeoutError = new Error('Request timeout');
      timeoutError.code = 'ETIMEDOUT';

      zerodbService.queryTable = jest.fn().mockRejectedValue(timeoutError);

      await documentController.getDocumentById(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(500);
    });
  });

  describe('Access Control', () => {
    /**
     * Issue #1167: this block used to assert the vulnerability itself.
     *
     * "should allow admin users to access any document" put an `admin` caller
     * on a private document belonging to someone else and expected 200 — and
     * it passed, because getDocumentAnalytics' gate was `role !== 'admin'`.
     * `admin` is company-scoped as of #1007/#1008, so "any document" means any
     * other company's document. That is the bug, written down as the expected
     * behaviour.
     *
     * The owner and sharedWith cases were real rules but supplied no companyId
     * on either side, so they exercised a shape production never produces (the
     * same fixture correction #1087 made to documentDownloadPreview). Those
     * rules are preserved here WITHIN a tenant, which is where they mean
     * something: a per-document grant must not carry a document across
     * companies (#1087's third cross-tenant path).
     */
    const CO = 'company-123';
    const OTHER_CO = 'company-999';

    const armAnalytics = (doc) => {
      zerodbService.queryTable = jest.fn().mockResolvedValue({ rows: [doc] });
      vectorService.getDocumentAnalytics = jest.fn().mockResolvedValue({});
    };

    it('should deny a company-scoped admin access to another company\'s document', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'admin-123', role: 'admin', companyId: CO };

      armAnalytics({
        id: 'doc-123',
        companyId: OTHER_CO,
        accessLevel: 'private',
        uploadedBy: 'different-user'
      });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(403);
      expect(vectorService.getDocumentAnalytics).not.toHaveBeenCalled();
    });

    it('should allow an admin access to a private document of its OWN company', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'admin-123', role: 'admin', companyId: CO };

      armAnalytics({
        id: 'doc-123',
        companyId: CO,
        accessLevel: 'private',
        uploadedBy: 'different-user'
      });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      // #1007's lesson: narrowing a role out of the platform tier must not
      // remove the company-tier access it legitimately had.
      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should allow a platform role access across companies', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'sa-1', role: 'super_admin', companyId: CO };

      armAnalytics({
        id: 'doc-123',
        companyId: OTHER_CO,
        accessLevel: 'private',
        uploadedBy: 'different-user'
      });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should allow document owners to access their documents', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'user-123', role: 'employee', companyId: CO };

      armAnalytics({
        id: 'doc-123',
        companyId: CO,
        accessLevel: 'private',
        uploadedBy: 'user-123'
      });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should NOT let document ownership carry a document across companies', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'user-123', role: 'employee', companyId: CO };

      armAnalytics({
        id: 'doc-123',
        companyId: OTHER_CO,
        accessLevel: 'private',
        uploadedBy: 'user-123'
      });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(403);
    });

    it('should allow shared users to access shared documents', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'shared-user', role: 'employee', companyId: CO };

      armAnalytics({
        id: 'doc-123',
        companyId: CO,
        accessLevel: 'private',
        uploadedBy: 'owner-user',
        sharedWith: ['shared-user', 'another-user']
      });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(200);
    });

    it('should NOT let a sharedWith grant carry a document across companies', async () => {
      mockReq.params = { id: 'doc-123' };
      mockReq.user = { userId: 'shared-user', role: 'employee', companyId: CO };

      armAnalytics({
        id: 'doc-123',
        companyId: OTHER_CO,
        accessLevel: 'private',
        uploadedBy: 'owner-user',
        sharedWith: ['shared-user']
      });

      await documentController.getDocumentAnalytics(mockReq, mockRes);

      expect(mockStatus).toHaveBeenCalledWith(403);
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #806 — download 404s for documents whose bytes live in `content`
// ---------------------------------------------------------------------------

/**
 * downloadDocument only looked for embedded bytes under `fileContentBase64`.
 * Real production records also carry the payload in `content` — those hit the
 * "File not available" 404 branch despite having their bytes present.
 *
 * `content` is also used for plain-text and description payloads elsewhere in
 * this controller, so it only counts as file bytes when it is a plausible
 * base64 string of real size — otherwise a short note would be served as a
 * corrupt file.
 */
describe('downloadDocument embedded content resolution (#806)', () => {
  // A real captured prefix: base64 of a ReportLab-generated PDF.
  const REAL_PDF_B64 =
    'JVBERi0xLjQKJZOMi54gUmVwb3J0TGFiIEdlbmVyYXRlZCBQREYgZG9jdW1lbnQgKG9wZW5zb3VyY2Up' +
    'CjEgMCBvYmoKPDwKL0YxIDIgMCBSIC9GMiAzIDAgUiAvRjMgNCAwIFIgL0Y0IDEwIDAgUgo+PgplbmRv';

  const resolveBase64Content = (() => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../../controllers/documentController.js'),
      'utf8'
    );
    const match = src.match(/function resolveBase64Content[\s\S]*?\n}/);
    // eslint-disable-next-line no-eval
    return eval(`(${match[0].replace('function resolveBase64Content', 'function')})`);
  })();

  it('recognises bytes stored under content, the real production shape', () => {
    const resolved = resolveBase64Content({ content: REAL_PDF_B64 });

    expect(resolved).toBeTruthy();
    // Decodes to a genuine PDF header rather than garbage.
    expect(Buffer.from(resolved, 'base64').slice(0, 5).toString()).toBe('%PDF-');
  });

  it('prefers fileContentBase64 when both are present', () => {
    expect(
      resolveBase64Content({ fileContentBase64: 'QUJDRA==', content: REAL_PDF_B64 })
    ).toBe('QUJDRA==');
  });

  it('does not treat a short text note as file bytes', () => {
    expect(resolveBase64Content({ content: 'Some notes about this document' })).toBeNull();
  });

  it('does not treat long prose as file bytes', () => {
    const prose = 'This document describes the terms and conditions. '.repeat(10);
    expect(resolveBase64Content({ content: prose })).toBeNull();
  });

  it('returns null when there is no embedded content at all', () => {
    expect(resolveBase64Content({ fileName: 'x.pdf' })).toBeNull();
    expect(resolveBase64Content(null)).toBeNull();
  });

  it('rejects a base64-alphabet string whose length cannot decode cleanly', () => {
    expect(resolveBase64Content({ content: 'A'.repeat(101) })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #806 (delete half) — create returned an id no read path resolves
// ---------------------------------------------------------------------------

/**
 * createDocument returned `id`/`_id` as the pre-generated documentData.id,
 * but unwrapZeroDBResponse — and therefore every list and get response —
 * resolves `id` to ZeroDB's row_id. Those are different values, so a client
 * deleting by the id it had just been handed got a 404 and the document was
 * never removed.
 *
 * Reproduced live: create returned 6a06aca1-…, the stored record's real id was
 * dee89989-…, DELETE on the former 404'd, DELETE on the latter succeeded.
 */
describe('createDocument returns a resolvable id (#806 delete half)', () => {
  const realRowId = 'dee89989-9948-465d-90ef-d7f185f1dd18';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const runCreate = async (insertResult) => {
    zerodbService.insertRow.mockResolvedValue(insertResult);
    zerodbService.queryTable.mockResolvedValue({ data: [] });
    const req = {
      body: { name: 'Doc', title: 'Doc', category: 'other' },
      params: {},
      query: {},
      user: { userId: 'u1', companyId: 'comp-1', role: 'admin' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    await documentController.createDocument(req, res);
    return res;
  };

  it('reports the ZeroDB row_id as the id, matching what reads resolve', async () => {
    const res = await runCreate({ data: [{ row_id: realRowId, row_data: {} }] });

    const payload = res.json.mock.calls[0][0];
    const doc = payload.data || payload.document || payload;
    expect(doc.id).toBe(realRowId);
    expect(doc._id).toBe(realRowId);
  });

  it('keeps the generated id available as documentId rather than dropping it', async () => {
    const res = await runCreate({ data: [{ row_id: realRowId, row_data: {} }] });

    const payload = res.json.mock.calls[0][0];
    const doc = payload.data || payload.document || payload;
    expect(doc.documentId).toBeTruthy();
    expect(doc.documentId).not.toBe(realRowId);
  });

  it('falls back to the generated id when the backend supplies no row_id', async () => {
    const res = await runCreate({ data: [{ row_data: {} }] });

    const payload = res.json.mock.calls[0][0];
    const doc = payload.data || payload.document || payload;
    expect(doc.id).toBeTruthy();
    expect(doc.id).toBe(doc.documentId);
  });
});
