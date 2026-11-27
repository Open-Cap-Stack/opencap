/**
 * Issue #1982 — semantic document search returned zero results for every
 * tenant, because three defects stacked on one path:
 *
 *   1. documentController called `indexDocument` with a single OBJECT, but the
 *      signature is positional. The object bound to `documentId` and `content`
 *      was `undefined` — and `generateEmbedding(undefined)` THROWS in
 *      `simpleHash` (`.length` of undefined). The controller's
 *      `catch (vectorError) { console.warn(...) }` swallowed it, so the three
 *      document call sites indexed NOTHING, invisibly.
 *   2. dataProcessing called it with four positional args, so its `metadata`
 *      object landed in the `type` slot — which selects the namespace.
 *   3. No writer stored a company key, but the reader filters on
 *      `metadata.company_id`, so the filter matched no row at all.
 *
 * The tests below are deliberately a WRITER-AGAINST-READER round trip rather
 * than two per-file unit suites. Each half was individually "correct" against
 * its own mock; the defect lived only in the seam, so only a test that drives
 * the real writer and the real reader over one shared store can see it.
 *
 * zerodbService is faked as a store with ZeroDB's real vector-search response
 * shape ({ vectors: [{ vector_metadata, document, similarity_score }] }) and
 * real namespace semantics (search returns only the searched namespace), so
 * the fixtures match what the datastore actually hands back.
 */

const NAMESPACE_DEFAULT = 'documents';

// A store keyed by namespace, so namespace isolation is a real property of the
// fake rather than something the test asserts about a call argument.
let store;

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn(),
  projectId: 'mock-project',
  upsertVector: jest.fn(),
  searchVectors: jest.fn(),
  getVector: jest.fn(),
  listVectors: jest.fn()
}));

const zerodbService = require('../../services/zerodbService');
const vectorService = require('../../services/vectorService');
const semanticSearchService = require('../../services/semanticSearchService');

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';

beforeEach(() => {
  jest.clearAllMocks();
  store = new Map();

  zerodbService.upsertVector.mockImplementation(
    async (embedding, namespace, metadata, document, source) => {
      if (!store.has(namespace)) store.set(namespace, []);
      store.get(namespace).push({
        vector_embedding: embedding,
        vector_metadata: metadata,
        document,
        source,
        similarity_score: 0.9
      });
      return { id: source };
    }
  );

  // Real ZeroDB semantics: the server returns rows from the requested
  // namespace only, ranked and truncated to `limit`.
  zerodbService.searchVectors.mockImplementation(
    async (queryVector, limit = 10, namespace = 'default') => ({
      vectors: (store.get(namespace) || []).slice(0, limit),
      search_time_ms: 3
    })
  );
});

/** The exact object literal documentController.js:275/:606/:1052 passes. */
const controllerCallShape = (companyId, overrides = {}) => ({
  id: 'doc-1',
  title: 'Series A Stock Purchase Agreement',
  content: 'Series A preferred stock purchase agreement, confidential',
  category: 'legal',
  tags: ['series-a'],
  metadata: {
    uploadedBy: 'user-1',
    companyId,
    accessLevel: 'private'
  },
  ...overrides
});

describe('#1982 defect 1 — the object call shape documentController actually uses', () => {
  it('does not throw (it used to die in simpleHash on undefined content)', async () => {
    // Regression anchor for the strongest part of the bug: this call THREW,
    // and the controller's catch made the throw invisible. If this ever
    // regresses the assertion below fails loudly instead of silently.
    await expect(
      vectorService.indexDocument(controllerCallShape(OWN))
    ).resolves.toBeDefined();
  });

  it('stores a vector at all', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));
    expect(zerodbService.upsertVector).toHaveBeenCalledTimes(1);
  });

  it('embeds the document CONTENT, not undefined', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));

    const [, , , document] = zerodbService.upsertVector.mock.calls[0];
    expect(document).toBe(
      'Series A preferred stock purchase agreement, confidential'
    );

    // And the embedding has to be the embedding OF that content. Comparing
    // against an independently generated one is what distinguishes "a vector
    // was stored" from "the right vector was stored" — the original bug
    // stored (or would have stored) an embedding of `undefined`.
    const [embedding] = zerodbService.upsertVector.mock.calls[0];
    const expected = await vectorService.generateEmbedding(
      'Series A preferred stock purchase agreement, confidential'
    );
    expect(embedding).toEqual(expected);
  });

  it('resolves the document id from the object rather than storing the object', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));

    const metadata = zerodbService.upsertVector.mock.calls[0][2];
    expect(metadata.document_id).toBe('doc-1');
    expect(typeof metadata.document_id).toBe('string');
    expect(metadata.title).toBe('Series A Stock Purchase Agreement');
  });

  it('keeps the positional signature working for existing callers', async () => {
    await vectorService.indexDocument('doc-9', 'Title', 'Body text', 'generic', {
      companyId: OWN
    });

    const [, namespace, metadata, document] =
      zerodbService.upsertVector.mock.calls[0];
    expect(metadata.document_id).toBe('doc-9');
    expect(metadata.title).toBe('Title');
    expect(metadata.type).toBe('generic');
    expect(document).toBe('Body text');
    expect(namespace).toContain(NAMESPACE_DEFAULT);
  });
});

describe('#1982 defect 2 — type must not be an object (it selects the namespace)', () => {
  it('routes compliance_document to the compliance namespace', async () => {
    await vectorService.indexDocument('d', 'T', 'Body', 'compliance_document', {
      companyId: OWN
    });
    const namespace = zerodbService.upsertVector.mock.calls[0][1];
    expect(namespace).toContain('compliance');
  });

  it('refuses a non-string type rather than silently falling through', async () => {
    // dataProcessing.js passed `processedData.metadata` into the `type` slot.
    // Falling through to the `documents` namespace is exactly the silent
    // mis-routing this guard exists to stop.
    await expect(
      vectorService.indexDocument('d', 'T', 'Body', { companyId: OWN }, {})
    ).rejects.toThrow(/type/i);
  });
});

describe('#1982 defect 3 — the writer must store the key the reader compares', () => {
  it('promotes metadata.companyId to the company_id the reader reads', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));

    const metadata = zerodbService.upsertVector.mock.calls[0][2];
    expect(metadata.company_id).toBe(OWN);
  });

  it('accepts the snake_case spelling too', async () => {
    await vectorService.indexDocument('d', 'T', 'Body', 'generic', {
      company_id: OWN
    });
    expect(zerodbService.upsertVector.mock.calls[0][2].company_id).toBe(OWN);
  });

  it('refuses to index a document with no resolvable company', async () => {
    // Writing an unscoped vector is what created an un-backfillable corpus in
    // the first place: a row with no company key is invisible to every tenant
    // AND unrelabellable. Failing the write is the only outcome that does not
    // quietly grow that corpus.
    await expect(
      vectorService.indexDocument('d', 'T', 'Body', 'generic', {})
    ).rejects.toThrow(/compan/i);
  });
});

describe('#1982 round trip — a tenant finds its OWN document', () => {
  it('returns the document that was just indexed', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));

    const res = await semanticSearchService.search('Series A', {
      filters: { companyId: OWN }
    });

    expect(res.totalCount).toBe(1);
    expect(res.results[0].title).toBe('Series A Stock Purchase Agreement');
    expect(res.results[0].documentId).toBe('doc-1');
    expect(res.results[0].companyId).toBe(OWN);
  });

  it('is a real round trip: the same search found nothing before the write', async () => {
    // Anti-vacuity. If `search` returned [] for an unrelated reason the test
    // above would pass for the wrong reason, so pin the transition.
    const before = await semanticSearchService.search('Series A', {
      filters: { companyId: OWN }
    });
    expect(before.totalCount).toBe(0);

    await vectorService.indexDocument(controllerCallShape(OWN));

    const after = await semanticSearchService.search('Series A', {
      filters: { companyId: OWN }
    });
    expect(after.totalCount).toBe(1);
  });
});

describe('#1982 ordering constraint — fixing indexing must not leak across tenants', () => {
  it("does not return another tenant's document", async () => {
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'victim-doc', title: 'Their Series A' })
    );

    const res = await semanticSearchService.search('Series A', {
      filters: { companyId: OWN }
    });

    expect(res.results.map((r) => r.documentId)).not.toContain('victim-doc');
    expect(res.totalCount).toBe(0);
  });

  it('constrains retrieval itself, so a tenant cannot be crowded out of the LIMIT', async () => {
    // The issue's main ordering point. `searchVectors` ranks and truncates to
    // `limit` BEFORE any post-filter, so with one shared namespace a tenant's
    // own documents compete for 100 slots against every other tenant's
    // corpus. Post-filtering cannot fix that: the rows are already gone.
    //
    // Seed far more victim documents than the limit, plus one of our own
    // indexed LAST so a shared-namespace truncation would drop it.
    for (let i = 0; i < 150; i += 1) {
      await vectorService.indexDocument(
        controllerCallShape(VICTIM, { id: `victim-${i}`, title: `Their doc ${i}` })
      );
    }
    await vectorService.indexDocument(
      controllerCallShape(OWN, { id: 'ours', title: 'Our Series A' })
    );

    const res = await semanticSearchService.search('Series A', {
      filters: { companyId: OWN }
    });

    expect(res.totalCount).toBe(1);
    expect(res.results[0].documentId).toBe('ours');

    // The constraint has to be in the retrieval call, not after it.
    const namespacesSearched = zerodbService.searchVectors.mock.calls.map(
      (c) => c[2]
    );
    expect(namespacesSearched.every((ns) => ns !== NAMESPACE_DEFAULT)).toBe(true);
  });

  it('never retrieves from a namespace shared with another tenant', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'victim-doc' })
    );

    // Two tenants, two write namespaces.
    expect(store.size).toBe(2);

    await semanticSearchService.search('Series A', {
      filters: { companyId: OWN }
    });

    const searched = zerodbService.searchVectors.mock.calls[0][2];
    const rowsVisible = store.get(searched) || [];
    expect(rowsVisible).toHaveLength(1);
    expect(rowsVisible[0].vector_metadata.company_id).toBe(OWN);
  });
});

describe('#1982 — an unscoped search must be refused, not silently emptied', () => {
  // Before the fix the tenant closure was doubly incidental: a CONDITIONAL
  // `if (filters.companyId)` sitting on top of a comparison that never
  // matched. Both halves need fixing, or a future caller that forgets to
  // scope gets every tenant's documents.
  //
  // Refusing is chosen over returning an empty page deliberately. An empty
  // result is indistinguishable from "your query matched nothing", so an
  // unscoped caller would look like it worked — which is the same class of
  // silent-wrong-answer this issue is about. A throw cannot be misread.

  // NOTE on message specificity: `tenantNamespace` ALSO refuses a missing
  // company, so a loose `/compan/i` matcher cannot tell the search-level guard
  // from that backstop — mutation-testing the search guard away still passed
  // such an assertion. The guard under test is therefore pinned by its own
  // message, so each layer is verified independently rather than one masking
  // the other.
  const SEARCH_GUARD = /required to perform a semantic search/;

  it('refuses an unscoped search even though rows exist', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'victim-doc' })
    );

    await expect(
      semanticSearchService.search('Series A', { filters: {} })
    ).rejects.toThrow(SEARCH_GUARD);
  });

  it('does not reach retrieval at all when unscoped', async () => {
    // The refusal has to happen before the untenanted searchVectors call, not
    // after it: retrieving first would pull other tenants' content into this
    // process even if the result were then discarded (#1190's lesson).
    await vectorService.indexDocument(controllerCallShape(VICTIM));
    zerodbService.searchVectors.mockClear();

    await expect(
      semanticSearchService.search('Series A', { filters: {} })
    ).rejects.toThrow(SEARCH_GUARD);

    expect(zerodbService.searchVectors).not.toHaveBeenCalled();
  });

  it('still refuses when companyId is present but empty', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));

    await expect(
      semanticSearchService.search('Series A', { filters: { companyId: '' } })
    ).rejects.toThrow(SEARCH_GUARD);
  });

  it('still refuses when companyId is whitespace only', async () => {
    await expect(
      semanticSearchService.search('Series A', { filters: { companyId: '   ' } })
    ).rejects.toThrow(SEARCH_GUARD);
  });

  it('tenantNamespace independently refuses a missing company', async () => {
    // The backstop that masked the guard above, asserted on its own so both
    // layers are pinned rather than only their union.
    expect(() => vectorService.tenantNamespace('documents', null)).toThrow(
      /required to resolve a vector namespace/
    );
    expect(() => vectorService.tenantNamespace('documents', '')).toThrow(
      /required to resolve a vector namespace/
    );
  });
});

describe('#1982 platform tier — unscoped must not mean "every tenant"', () => {
  // The issue thread corrected an earlier claim that both live callers always
  // pass companyId: `semanticSearchController` intentionally omits it for a
  // super_admin with no resolvable company, and that platform search is a real
  // capability. A plain deny-by-default filter would have broken it, and a
  // plain conditional filter would have made "platform-tier" and "resolution
  // failed" indistinguishable. The namespace fan-out keeps them distinct.

  it('searches exactly the companies named in platformScope', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN, { id: 'ours' }));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'theirs' })
    );

    const res = await semanticSearchService.search('Series A', {
      filters: {},
      platformScope: [OWN, VICTIM]
    });

    expect(res.results.map((r) => r.documentId).sort()).toEqual([
      'ours',
      'theirs'
    ]);
  });

  it('gives each named company its own retrieval budget', async () => {
    // The crowd-out property, for the fan-out path: one namespace per company,
    // each with the full limit, rather than one shared LIMIT across tenants.
    await vectorService.indexDocument(controllerCallShape(OWN, { id: 'ours' }));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'theirs' })
    );

    await semanticSearchService.search('Series A', {
      filters: {},
      platformScope: [OWN, VICTIM]
    });

    const calls = zerodbService.searchVectors.mock.calls;
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((c) => c[2])).size).toBe(2);

    // Each namespace gets the FULL limit, not limit/N. Comparing the two calls
    // to each other is not enough — halving both equally would still satisfy
    // that, as mutation-testing confirmed — so pin the absolute value against
    // what a single-tenant search of the same shape asks for.
    zerodbService.searchVectors.mockClear();
    await semanticSearchService.search('Series A', {
      filters: { companyId: OWN }
    });
    const singleTenantLimit = zerodbService.searchVectors.mock.calls[0][1];

    expect(calls[0][1]).toBe(singleTenantLimit);
    expect(calls[1][1]).toBe(singleTenantLimit);
  });

  it('still excludes a company that was not named', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN, { id: 'ours' }));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'theirs' })
    );

    const res = await semanticSearchService.search('Series A', {
      filters: {},
      platformScope: [OWN]
    });

    expect(res.results.map((r) => r.documentId)).toEqual(['ours']);
  });

  it('refuses an empty platformScope rather than treating it as "all"', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'theirs' })
    );

    // An unnamed scope must never widen to every tenant — the #1033 shape,
    // where an absent value serialises away and matches everything.
    await expect(
      semanticSearchService.search('Series A', {
        filters: {},
        platformScope: []
      })
    ).rejects.toThrow(/required to perform a semantic search/);
  });

  it('ignores a platformScope of unusable values', async () => {
    await expect(
      semanticSearchService.search('Series A', {
        filters: {},
        platformScope: [null, '', '   ']
      })
    ).rejects.toThrow(/required to perform a semantic search/);
  });

  it('a single companyId still wins over platformScope', async () => {
    // Discriminating only if the scoped company is NOT in platformScope.
    // With OWN in both lists either precedence gives the same answer, so the
    // assertion passed under a mutation that reversed it.
    await vectorService.indexDocument(controllerCallShape(OWN, { id: 'ours' }));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'theirs' })
    );

    const res = await semanticSearchService.search('Series A', {
      filters: { companyId: OWN },
      platformScope: [VICTIM]
    });

    expect(res.results.map((r) => r.documentId)).toEqual(['ours']);

    // And the fan-out namespace was never even consulted: an explicitly
    // scoped caller must not reach another tenant's namespace, whatever a
    // stray platformScope says.
    const namespacesSearched = zerodbService.searchVectors.mock.calls.map(
      (c) => c[2]
    );
    expect(namespacesSearched).toEqual([
      vectorService.tenantNamespace('documents', OWN)
    ]);
  });
});

describe('#1982 — findSimilar shares the path and must share the scoping', () => {
  it('scopes findSimilar to the caller company', async () => {
    await vectorService.indexDocument(controllerCallShape(OWN));
    await vectorService.indexDocument(
      controllerCallShape(VICTIM, { id: 'victim-doc', title: 'Their Series A' })
    );

    zerodbService.getVector.mockImplementation(async (source, namespace) => {
      const rows = store.get(namespace) || [];
      return rows.find((r) => r.source === source) || null;
    });

    const res = await semanticSearchService.findSimilar('doc-1', {
      companyId: OWN
    });

    expect(res.similarDocuments.map((d) => d.documentId)).not.toContain(
      'victim-doc'
    );
  });

  it('refuses findSimilar with no company scope', async () => {
    await expect(
      semanticSearchService.findSimilar('doc-1', {})
    ).rejects.toThrow(/compan/i);
  });
});
