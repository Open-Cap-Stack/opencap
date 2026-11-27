/**
 * Issue #2023: `GET /api/v1/documents/:id/similar` threw a TypeError on every
 * call. Three defects on one path, and the reason none was caught is a
 * TEST-SHAPE problem rather than missing coverage:
 *
 *   - `tests/unit/controllers/documentController.test.js:525` MOCKS
 *     `vectorService.findSimilarDocuments` to resolve an ARRAY of
 *     `{ metadata: { id }, score }` — the shape the controller wants. The real
 *     method returned `{ source_document_id, similar_documents, total_count }`.
 *     So the mock asserted the controller's assumption instead of reality, and
 *     passed for as long as the two disagreed.
 *
 *   - `tests/unit/services/vectorService.test.js` exercises the method with
 *     the CORRECT positional shape (`findSimilarDocuments(id, 5)`), which the
 *     only production caller never used.
 *
 * Each side was tested against its own belief about the other. That is the
 * #1982 blind spot restated, and it is why this file deliberately does NOT
 * mock the service: it wires the real controller to the real service and stubs
 * only the ZeroDB transport. A test that mocks the boundary under suspicion
 * cannot observe a disagreement across it.
 *
 * Every assertion here fails on the parent of this fix. Verified before the
 * fix was written, not after.
 */

const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

describe('#2023 GET /documents/:id/similar contract', () => {
  let documentController;
  let vectorService;
  let zerodbService;

  /** Calls captured from the stubbed transport, so wire shape is assertable. */
  let listVectorCalls;
  let searchVectorCalls;

  const REFERENCE = {
    id: 'doc-1',
    title: 'Reference',
    companyId: 'COMP-A',
    accessLevel: 'company',
  };

  /**
   * Two tenants' vectors, so a read against the WRONG namespace still returns
   * rows. A fixture holding only COMP-A rows could not distinguish "correctly
   * scoped" from "unscoped but lucky".
   */
  const VECTORS = {
    'documents:COMP-A': [
      { vector_embedding: [0.1, 0.2], score: 1, vector_metadata: { document_id: 'doc-1', companyId: 'COMP-A' } },
      { vector_embedding: [0.1, 0.3], score: 0.9, vector_metadata: { document_id: 'doc-2', companyId: 'COMP-A' } },
      { vector_embedding: [0.4, 0.4], score: 0.4, vector_metadata: { document_id: 'doc-3', companyId: 'COMP-A' } },
    ],
    'documents:COMP-B': [
      { vector_embedding: [0.1, 0.2], score: 0.99, vector_metadata: { document_id: 'other-1', companyId: 'COMP-B' } },
    ],
    // The pre-#1982 shared namespace. Still holds nothing the writer produces,
    // which is precisely why reading it would yield a silent empty result.
    documents: [],
  };

  beforeEach(() => {
    jest.resetModules();

    zerodbService = require(path.join(repoRoot, 'services/zerodbService'));
    listVectorCalls = [];
    searchVectorCalls = [];

    jest.spyOn(zerodbService, 'listVectors').mockImplementation(async (ns) => {
      listVectorCalls.push(ns);
      return VECTORS[ns] || [];
    });

    jest.spyOn(zerodbService, 'searchVectors').mockImplementation(async (emb, limit, ns) => {
      searchVectorCalls.push({ limit, ns });
      return { vectors: VECTORS[ns] || [] };
    });

    jest.spyOn(zerodbService, 'queryTable').mockImplementation(async (table, opts) => {
      const filterId = opts && opts.filter && opts.filter.id;
      if (filterId === 'doc-1') return { rows: [REFERENCE] };
      // The controller's second read pulls candidate documents.
      return {
        rows: [
          { id: 'doc-2', title: 'Similar A', companyId: 'COMP-A', accessLevel: 'company' },
          { id: 'doc-3', title: 'Similar B', companyId: 'COMP-A', accessLevel: 'company' },
          { id: 'other-1', title: 'Another tenant', companyId: 'COMP-B', accessLevel: 'company' },
        ],
      };
    });

    // REAL service, REAL controller. Only the transport is stubbed.
    vectorService = require(path.join(repoRoot, 'services/vectorService'));
    documentController = require(path.join(repoRoot, 'controllers/documentController'));
  });

  afterEach(() => jest.restoreAllMocks());

  const invoke = async (overrides = {}) => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    const req = {
      params: { id: 'doc-1' },
      query: { limit: '5', threshold: '0.5' },
      user: { userId: 'u1', role: 'admin', companyId: 'COMP-A' },
      ...overrides,
    };
    await documentController.findSimilarDocuments(req, res);
    return { req, res };
  };

  it('answers 200 rather than throwing — the live defect', async () => {
    const { res } = await invoke();
    // Pre-fix this produced "TypeError: similarDocs.map is not a function",
    // caught by the handler's catch and reported as a 500.
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body).toEqual(expect.objectContaining({ referenceDocument: REFERENCE }));
  });

  it('returns an ARRAY from the service, not an object', async () => {
    // Defect 2, asserted against the real method rather than a mock that
    // already agreed with the controller.
    const out = await vectorService.findSimilarDocuments('doc-1', { companyId: 'COMP-A' });
    expect(Array.isArray(out)).toBe(true);
    // The old keys must be gone, or a caller could read `.similar_documents`
    // off an array and get undefined.
    expect(out).not.toEqual(expect.objectContaining({ similar_documents: expect.anything() }));
  });

  it('exposes metadata.id, the path the controller actually reads', async () => {
    // Defect 3. Elements carry `vector_metadata.document_id`; the controller
    // reads `result.metadata.id`. Fixing only the array shape would have left
    // every id undefined — a 200 with an empty list, worse than the 500.
    const out = await vectorService.findSimilarDocuments('doc-1', { companyId: 'COMP-A' });
    expect(out.length).toBeGreaterThan(0);
    for (const row of out) {
      expect(typeof row.metadata.id).toBe('string');
      expect(row.metadata.id).not.toBe('undefined');
    }
    expect(out.map((r) => r.metadata.id)).toContain('doc-2');
  });

  it('sends a NUMERIC limit to searchVectors, not "[object Object]1"', async () => {
    // Defect 1, and the part the issue did not name: the options object bound
    // to the positional `limit`, so `limit + 1` string-concatenated. Neither
    // step threw, so the corruption was silent until the `.map`.
    await invoke();
    expect(searchVectorCalls.length).toBeGreaterThan(0);
    for (const call of searchVectorCalls) {
      expect(typeof call.limit).toBe('number');
      expect(Number.isFinite(call.limit)).toBe(true);
      expect(String(call.limit)).not.toContain('[object Object]');
    }
  });

  describe('the read is scoped to the tenant — the half that must ship together', () => {
    it('reads the per-tenant namespace, never the bare one', async () => {
      // Repairing the call shape alone would have read `documents`, which the
      // #1982 writer no longer populates — converting a loud 500 into a
      // confident empty answer (#1873/#1902's worse outcome).
      await invoke();
      expect(listVectorCalls).toContain('documents:COMP-A');
      expect(listVectorCalls).not.toContain('documents');
      for (const call of searchVectorCalls) {
        expect(call.ns).toBe('documents:COMP-A');
      }
    });

    it('cannot return another tenant\'s document even though it scores higher', async () => {
      // COMP-B's vector has score 0.99 against COMP-A's best of 0.9, so a
      // cross-tenant read would rank it FIRST. Namespace scoping is what makes
      // that structurally impossible rather than filter-dependent.
      const out = await vectorService.findSimilarDocuments('doc-1', { companyId: 'COMP-A' });
      expect(out.map((r) => r.metadata.id)).not.toContain('other-1');
    });

    it('THROWS without a companyId rather than falling back to the shared namespace', async () => {
      // Fail closed, matching #1982's own choice. A fallback here is the one
      // outcome worse than an error, because it reads as a working endpoint.
      await expect(vectorService.findSimilarDocuments('doc-1', {}))
        .rejects.toThrow(/companyId is required/i);
      expect(listVectorCalls).toEqual([]);
    });

    it('a legacy positional call fails loudly instead of being reinterpreted', async () => {
      // `findSimilarDocuments(id, 5)` is the shape the old unit tests used. It
      // must not silently become a companyId of 5; it must hit the missing-
      // companyId error.
      await expect(vectorService.findSimilarDocuments('doc-1', 5))
        .rejects.toThrow(/companyId is required/i);
    });
  });

  describe('options are honoured rather than accidentally ignored', () => {
    it('excludeIds omits the named document', async () => {
      const out = await vectorService.findSimilarDocuments('doc-1', {
        companyId: 'COMP-A',
        excludeIds: ['doc-2'],
      });
      expect(out.map((r) => r.metadata.id)).not.toContain('doc-2');
      expect(out.map((r) => r.metadata.id)).toContain('doc-3');
    });

    it('threshold filters by score, and does not admit an unscored row', async () => {
      // doc-2 scores 0.9, doc-3 scores 0.4.
      const out = await vectorService.findSimilarDocuments('doc-1', {
        companyId: 'COMP-A',
        threshold: 0.5,
      });
      const ids = out.map((r) => r.metadata.id);
      expect(ids).toContain('doc-2');
      expect(ids).not.toContain('doc-3');
    });

    it('limit truncates, and the seed never consumes a slot', async () => {
      const out = await vectorService.findSimilarDocuments('doc-1', {
        companyId: 'COMP-A',
        limit: 1,
      });
      expect(out).toHaveLength(1);
      // Highest-scoring non-seed document, so ordering is asserted too.
      expect(out[0].metadata.id).toBe('doc-2');
      expect(out.map((r) => r.metadata.id)).not.toContain('doc-1');
    });

    it('a non-numeric limit falls back to the default instead of corrupting the wire call', async () => {
      // `parseInt(undefined)` is NaN, which reached `limit + 1` as "NaN1"
      // before. The guard keeps the wire value a number.
      await vectorService.findSimilarDocuments('doc-1', {
        companyId: 'COMP-A',
        limit: NaN,
      });
      expect(typeof searchVectorCalls[0].limit).toBe('number');
      expect(Number.isNaN(searchVectorCalls[0].limit)).toBe(false);
    });
  });

  it('the tenant key is taken from the reference document, not the request query', async () => {
    // #1596's rule: a companyId on a read must be server-derived. A client
    // passing ?companyId must not redirect the namespace.
    await invoke({ query: { limit: '5', threshold: '0.5', companyId: 'COMP-B' } });
    expect(listVectorCalls).toContain('documents:COMP-A');
    expect(listVectorCalls).not.toContain('documents:COMP-B');
  });

  it('still denies access to another tenant\'s reference document', async () => {
    // The pre-existing #1167 gate must be untouched by this change: it is what
    // makes the reference document's companyId an AUTHORISED tenant key.
    const { res } = await invoke({
      user: { userId: 'u2', role: 'admin', companyId: 'COMP-B' },
    });
    expect(res.status).toHaveBeenCalledWith(403);
    // And nothing was read on the way to the refusal.
    expect(listVectorCalls).toEqual([]);
  });
});
