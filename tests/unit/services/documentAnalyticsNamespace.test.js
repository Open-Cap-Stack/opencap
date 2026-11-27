/**
 * Issue #2056 — GET /documents/:id/analytics passed a document id into a
 * parameter that is a vector NAMESPACE, so every document reported all-zero
 * analytics.
 *
 * These are the RED-BEFORE-GREEN controls. Each one fails on the pre-fix code
 * for the stated reason, not incidentally:
 *
 *   - the service half: `getDocumentAnalytics(id)` put `doc-abc123` in the
 *     namespace slot, so `listVectors` was called with a namespace no writer
 *     populates and the analytics came back structurally empty.
 *   - the scoping half: #1982 moved document vectors to
 *     `tenantNamespace(documentNamespace, companyId)`. Repairing the call
 *     shape WITHOUT scoping the read would have left a bare-`documents` read
 *     — a confident empty answer against a namespace the writer abandoned.
 *     So a missing companyId must THROW, matching #1982/#2023's fail-closed
 *     choice rather than falling back to the shared namespace.
 *   - the per-document half: the route is `/:id/analytics`, so the answer has
 *     to be about THAT document. The aggregate is still reported for context,
 *     but the document's own vector must be located by
 *     `vector_metadata.document_id` — the same key #2023 uses.
 *
 * Fixtures are DB-shaped: the rows are what zerodbService.listVectors actually
 * returns for post-#1982 document vectors.
 */

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  upsertVector: jest.fn(),
  searchVectors: jest.fn(),
  listVectors: jest.fn(),
  projectId: 'mock-project-id'
}));

const zerodbService = require('../../../services/zerodbService');
const vectorService = require('../../../services/vectorService');

// Post-#1982 document vectors as the writer stores them, for company comp-1.
const COMP1_VECTORS = [
  {
    vector_metadata: { type: 'contract', document_id: 'doc-abc123' },
    created_at: '2026-11-01T10:00:00Z',
    vector_embedding: new Array(1536).fill(0.1)
  },
  {
    vector_metadata: { type: 'safe', document_id: 'doc-other' },
    created_at: '2026-11-02T10:00:00Z',
    vector_embedding: new Array(1536).fill(0.2)
  }
];

describe('#2056 getDocumentAnalytics namespace vs document id', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Only the tenant namespace has rows. Anything else — a bare `documents`,
    // or a document id used as a namespace — returns empty, exactly as ZeroDB
    // would for a namespace nobody ever wrote to.
    zerodbService.listVectors.mockImplementation(async (namespace) => {
      if (namespace === 'documents:comp-1') return COMP1_VECTORS;
      return [];
    });
  });

  describe('the namespace is derived from the tenant, never from the document id', () => {
    it('reads the tenant namespace documents:<companyId>, not the document id', async () => {
      await vectorService.getDocumentAnalytics({
        documentId: 'doc-abc123',
        companyId: 'comp-1'
      });

      expect(zerodbService.listVectors).toHaveBeenCalledWith('documents:comp-1', 0, 1000);
      // The pre-fix call shape. If this ever passes again the bug is back.
      expect(zerodbService.listVectors).not.toHaveBeenCalledWith('doc-abc123', 0, 1000);
    });

    it('returns the tenant corpus totals rather than a confident zero', async () => {
      const analytics = await vectorService.getDocumentAnalytics({
        documentId: 'doc-abc123',
        companyId: 'comp-1'
      });

      // The precise pre-fix symptom was total_documents: 0 for a company with
      // indexed documents. Assert the real count, so a zero cannot pass.
      expect(analytics.total_documents).toBe(2);
      expect(analytics.document_types).toEqual({ contract: 1, safe: 1 });
      expect(analytics.average_embedding_dimension).toBe(1536);
      expect(analytics.indexed_over_time['2026-11-01']).toBe(1);
      expect(analytics.indexed_over_time['2026-11-02']).toBe(1);
    });

    it('does not read the bare pre-#1982 documents namespace', async () => {
      await vectorService.getDocumentAnalytics({
        documentId: 'doc-abc123',
        companyId: 'comp-1'
      });

      expect(zerodbService.listVectors).not.toHaveBeenCalledWith('documents', 0, 1000);
    });

    it('normalises a companyId carrying namespace-unsafe characters', async () => {
      await vectorService.getDocumentAnalytics({
        documentId: 'doc-abc123',
        companyId: 'comp/1 x'
      });

      // tenantNamespace replaces non-conforming characters; the reader must
      // derive the identical name the writer did.
      expect(zerodbService.listVectors).toHaveBeenCalledWith('documents:comp_1_x', 0, 1000);
    });

    it('accepts the company_id spelling as well as companyId (#1982 defect 3)', async () => {
      await vectorService.getDocumentAnalytics({
        documentId: 'doc-abc123',
        company_id: 'comp-1'
      });

      expect(zerodbService.listVectors).toHaveBeenCalledWith('documents:comp-1', 0, 1000);
    });
  });

  describe('fails closed without a tenant, rather than reading the shared namespace', () => {
    it('throws when no companyId is supplied', async () => {
      await expect(
        vectorService.getDocumentAnalytics({ documentId: 'doc-abc123' })
      ).rejects.toThrow(/companyId is required/i);

      expect(zerodbService.listVectors).not.toHaveBeenCalled();
    });

    it('throws when called with no arguments at all', async () => {
      // The pre-fix signature defaulted to the bare `documents` namespace and
      // happily returned zeros. A bare call must now be an error.
      await expect(vectorService.getDocumentAnalytics()).rejects.toThrow(
        /companyId is required/i
      );

      expect(zerodbService.listVectors).not.toHaveBeenCalled();
    });

    it('throws when a bare document id is passed positionally (the pre-fix call)', async () => {
      // This is literally what controllers/documentController.js did. It must
      // now fail loudly instead of resolving to an empty namespace read.
      await expect(vectorService.getDocumentAnalytics('doc-abc123')).rejects.toThrow(
        /companyId is required/i
      );

      expect(zerodbService.listVectors).not.toHaveBeenCalled();
    });

    it('throws on an empty-string companyId rather than building "documents:"', async () => {
      await expect(
        vectorService.getDocumentAnalytics({ documentId: 'doc-abc123', companyId: '   ' })
      ).rejects.toThrow(/companyId is required/i);

      expect(zerodbService.listVectors).not.toHaveBeenCalled();
    });
  });

  describe('answers about the requested document, since the route is /:id/analytics', () => {
    it('reports the requested document as indexed, with its own facts', async () => {
      const analytics = await vectorService.getDocumentAnalytics({
        documentId: 'doc-abc123',
        companyId: 'comp-1'
      });

      expect(analytics.document).toEqual({
        document_id: 'doc-abc123',
        indexed: true,
        type: 'contract',
        indexed_at: '2026-11-01T10:00:00Z',
        embedding_dimension: 1536
      });
    });

    it('distinguishes a DIFFERENT document in the same tenant', async () => {
      const analytics = await vectorService.getDocumentAnalytics({
        documentId: 'doc-other',
        companyId: 'comp-1'
      });

      // Same corpus, different subject. If the per-document half were ignored
      // both calls would return an identical object and this would fail.
      expect(analytics.document.document_id).toBe('doc-other');
      expect(analytics.document.type).toBe('safe');
      expect(analytics.document.indexed_at).toBe('2026-11-02T10:00:00Z');
      expect(analytics.total_documents).toBe(2);
    });

    it('reports indexed:false for a document with no vector, and does NOT claim an empty corpus', async () => {
      const analytics = await vectorService.getDocumentAnalytics({
        documentId: 'doc-never-indexed',
        companyId: 'comp-1'
      });

      expect(analytics.document).toEqual({ document_id: 'doc-never-indexed', indexed: false });
      // The distinction the pre-fix code destroyed: "this document is not
      // indexed" is not the same claim as "this company has no documents".
      expect(analytics.total_documents).toBe(2);
    });

    it('omits the per-document block when no document was asked about', async () => {
      const analytics = await vectorService.getDocumentAnalytics({ companyId: 'comp-1' });

      expect(analytics.document).toBeUndefined();
      expect(analytics.total_documents).toBe(2);
    });

    it('reports a genuinely empty tenant corpus as zero WITHOUT pretending the document is indexed', async () => {
      const analytics = await vectorService.getDocumentAnalytics({
        documentId: 'doc-abc123',
        companyId: 'comp-empty'
      });

      // A real zero is still allowed to be zero — the fix must not invent data.
      expect(analytics.total_documents).toBe(0);
      expect(analytics.document.indexed).toBe(false);
      expect(zerodbService.listVectors).toHaveBeenCalledWith('documents:comp-empty', 0, 1000);
    });
  });
});
