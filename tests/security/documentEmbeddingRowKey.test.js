/**
 * Regression tests for #1709 — documentEmbeddingService keys every embedding
 * on an id that adapter rows do not carry.
 *
 * `processDocument` resolved its id as:
 *
 *     const documentId = document._id?.toString() || document.id;
 *
 * `databaseAdapter._findInZeroDB` unwraps a row as `{ ...row_data, row_id }`
 * (databaseAdapter.js:1094-1099). An adapter-created Document row carries
 * neither `_id` nor `id`, so `documentId` was `undefined` — and it is not
 * merely reported, it is written into the vector's metadata (:616) and passed
 * to `storeEmbedding` (:623) as the embedding's retrieval key.
 *
 * The result would be an embedding that is searchable by content and
 * impossible to trace back to its document: the "written but unreadable"
 * shape of #1379, and worse than a throw, because nothing fails and the batch
 * reports `success: true` for every document.
 *
 * LATENT, NOT LIVE — and the tests must not imply otherwise. Nothing imports
 * this module (the only repo-wide reference is a filename string in
 * scripts/validate-zerodb-migration.js:570), so no production embedding is
 * corrupt today. This is fixed rather than deleted so that the module is
 * correct whenever someone wires it up; see the issue for that argument.
 *
 * WHY THE EXISTING SUITE IS GREEN AGAINST THIS
 *
 * tests/unit/services/documentEmbeddingService.test.js hand-writes `id` (and
 * elsewhere `_id`) into its fixtures — e.g. `{ id: 'doc-1', … }` — so the
 * `|| document.id` arm always caught it. That is the same harness failure
 * #1650 documents for this whole family, and the reason the fixtures BELOW
 * carry `row_id` and a business `documentId` instead: that is what the adapter
 * actually returns.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  upsertVector: jest.fn().mockResolvedValue({ id: 'vec-1' }),
  storeVector: jest.fn().mockResolvedValue({ id: 'vec-1' }),
  initialize: jest.fn().mockResolvedValue(true)
}));

const documentEmbeddingService = require('../../services/documentEmbeddingService');

const CONTENT = 'A capital contribution agreement for the SPV, with terms.';

/** Capture what the embedding was actually keyed on. */
const captureMetadata = () => {
  const seen = [];
  jest
    .spyOn(documentEmbeddingService, 'storeEmbedding')
    .mockImplementation(async (_embedding, metadata) => {
      seen.push(metadata);
      return { vectorId: 'vec-1' };
    });
  return seen;
};

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(documentEmbeddingService, 'generateEmbedding').mockResolvedValue({
    embedding: [0.1, 0.2, 0.3],
    dimensions: 3,
    model: 'test-model'
  });
});

describe('#1709 an adapter-shaped Document row is keyed by a real id', () => {
  // What databaseAdapter returns: row_data spread, plus row_id. No `_id`, no
  // `id`. The fixture carries BOTH a `row_id` and the Document model's own
  // business id (`documentId`, models/Document.js:37) so the ordering is
  // observable: `rowKey` resolves `row_id` first and uses the business id
  // only as a fallback. Either is resolvable by `_resolveById`; row_id is the
  // real column, which is why it wins.
  const ADAPTER_ROW = {
    row_id: 'row-doc-1',
    documentId: 'DOC-ABC123',
    name: 'Subscription Agreement',
    ownerCompany: 'COMP-OWN',
    category: 'Deal documents',
    content: CONTENT
  };

  it('does not store an embedding keyed on undefined', async () => {
    // The headline assertion. Pre-fix this was `undefined`, written straight
    // into the vector metadata as the retrieval key.
    const seen = captureMetadata();

    const result = await documentEmbeddingService.processDocument({ ...ADAPTER_ROW });

    expect(seen).toHaveLength(1);
    expect(seen[0].documentId).toBeDefined();
    expect(seen[0].documentId).not.toBeUndefined();
    expect(result.documentId).toBeDefined();
  });

  it('keys the embedding on row_id, which findById resolves', async () => {
    // Definedness alone is not enough: the stored key has to be one a caller
    // could actually resolve back to a document. Asserting the VALUE, not
    // just its presence, is the #1550/#1603 lesson this repo keeps relearning.
    //
    // `row_id` rather than the business `documentId`, per rowKey's documented
    // order (utils/rowKey.js:38-44): row_id is the real ZeroDB column and the
    // key `_resolveById` tries FIRST, so an embedding keyed on it is directly
    // resolvable. The business id is the fallback for rows that lack one.
    //
    // I initially wrote this expecting DOC-ABC123 and the fix proved me
    // wrong — recorded here so the next reader does not "correct" the order.
    const seen = captureMetadata();

    const result = await documentEmbeddingService.processDocument({ ...ADAPTER_ROW });

    expect(seen[0].documentId).toBe('row-doc-1');
    expect(result.documentId).toBe('row-doc-1');
  });

  it('falls back to row_id when the row carries no business documentId', async () => {
    // Still traceable — row_id is the real ZeroDB column — rather than
    // silently undefined.
    const seen = captureMetadata();
    const { documentId, ...noBusinessId } = ADAPTER_ROW;

    const result = await documentEmbeddingService.processDocument(noBusinessId);

    expect(seen[0].documentId).toBe('row-doc-1');
    expect(result.documentId).toBe('row-doc-1');
  });

  it('reports a real id on the empty-content early return too', async () => {
    // :593-603 returns before any embedding work. It still reports
    // `documentId`, and a caller reconciling failures against its input needs
    // that to identify WHICH document was empty.
    const result = await documentEmbeddingService.processDocument({
      ...ADAPTER_ROW,
      content: '   '
    });

    expect(result.success).toBe(false);
    expect(result.documentId).toBe('row-doc-1');
  });

  it('reports a real id on the error path', async () => {
    // Same reasoning for the catch block (:641-649): an error result naming
    // `undefined` cannot be acted on.
    documentEmbeddingService.generateEmbedding.mockRejectedValue(new Error('model down'));

    const result = await documentEmbeddingService.processDocument({ ...ADAPTER_ROW });

    expect(result.success).toBe(false);
    expect(result.documentId).toBe('row-doc-1');
  });
});

describe('#1709 the batch loop can say WHICH document it is on', () => {
  // Two sibling sites in processDocumentsBatch read `doc.id` directly (:486
  // progress, :492 errors). Same defect, same module, found while fixing the
  // reported one — an adapter row has no `id`, so a progress callback could
  // not name the current document and a partial failure could not be
  // reconciled against the input batch.
  const rows = [
    { row_id: 'row-1', documentId: 'DOC-1', name: 'A', ownerCompany: 'C', content: CONTENT },
    { row_id: 'row-2', documentId: 'DOC-2', name: 'B', ownerCompany: 'C', content: CONTENT }
  ];

  it('names a real document in the progress callback', async () => {
    captureMetadata();
    const seenProgress = [];

    await documentEmbeddingService.processDocumentsBatch(rows.map((r) => ({ ...r })), {
      onProgress: (p) => seenProgress.push(p.current)
    });

    expect(seenProgress.length).toBeGreaterThan(0);
    expect(seenProgress).not.toContain(undefined);
    expect(seenProgress).toEqual(['row-1', 'row-2']);
  });
});

describe('#1709 model-created and legacy shapes keep working', () => {
  // ZeroDBModel.create DOES write an `_id` into row_data
  // (models/base/ZeroDBModel.js:407), and the existing suite's fixtures use a
  // bare `id`. Both populations must keep resolving, or this fix trades one
  // broken shape for another.
  it('resolves a model-created row by its _id', async () => {
    const seen = captureMetadata();

    await documentEmbeddingService.processDocument({
      _id: 'mongo-style-id',
      name: 'Bylaws',
      ownerCompany: 'COMP-OWN',
      content: CONTENT
    });

    expect(seen[0].documentId).toBe('mongo-style-id');
  });

  it('resolves a plain `id` row, as the existing suite fixtures use', async () => {
    const seen = captureMetadata();

    await documentEmbeddingService.processDocument({
      id: 'doc-1',
      name: 'Doc 1',
      ownerCompany: 'COMP-OWN',
      content: CONTENT
    });

    expect(seen[0].documentId).toBe('doc-1');
  });

  it('prefers row_id over a stale _id when a row carries both', async () => {
    // rowKey's documented order: row_id is the real ZeroDB column and the key
    // `_resolveById` tries first.
    const seen = captureMetadata();

    await documentEmbeddingService.processDocument({
      row_id: 'row-doc-9',
      _id: 'stale',
      name: 'Doc',
      ownerCompany: 'COMP-OWN',
      content: CONTENT
    });

    expect(seen[0].documentId).toBe('row-doc-9');
  });
});
