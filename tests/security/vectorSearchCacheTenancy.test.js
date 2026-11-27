'use strict';

/**
 * Issue #2110 — the two vector-search siblings #1982/#2022 did not reach.
 *
 * `services/semanticSearchService.js` was hardened by #2022: deny-by-default on
 * a missing scope, per-tenant namespaces, companyId post-filter kept as defence
 * in depth. Two sibling files repeat the PRE-fix shape:
 *
 *   A. `services/documentEmbeddingService.js:414` — `if (filters.companyId)`,
 *      a CONDITIONAL filter rather than a deny-by-default, over a shared
 *      `'documents'` namespace.
 *   B. `services/vectorSearchOptimizer.js` — no tenant concept at all,
 *      INCLUDING in its query cache key.
 *
 * ## Why B needed its own issue, and its own test file
 *
 * Every other member of this family is fixable by a guard above it. A cache
 * keyed without a tenant discriminator is not, because the leak happens AFTER
 * any guard has already passed:
 *
 *   - tenant A searches "Series A SPA", passes its scope check, results cached
 *     under `documents:Series A SPA:{}`
 *   - tenant B searches the identical text, passes ITS OWN scope check
 *     legitimately, and is served A's cached rows
 *
 * Both requests are correctly authorised; the guard sees nothing wrong. Shared
 * query text across tenants is not exotic for a cap-table product, where
 * everyone searches for the same document types.
 *
 * ## Measured: the cold path leaks too, which the filed issue did not claim
 *
 * `searchWithCache` returns `searchResults.vectors` raw — no companyId
 * predicate anywhere, cached or not. So fixing only the key would leave a
 * guard-fixable leak looking fixed. Both paths are driven below.
 *
 * ## THE RISK THIS FIX CARRIES, and how the tests are shaped around it
 *
 * Adding a tenant to a cache key is a cache-CORRECTNESS change, and the failure
 * mode to avoid is the mirror of the leak: a key so specific that nothing ever
 * hits, turning a cache into pure overhead while honestly reporting
 * `cached: false` forever. A test suite that only asserts "different tenants
 * miss" passes perfectly for a cache that never hits at all.
 *
 * So every miss assertion below is paired with a HIT assertion of equal weight:
 * same tenant + same query must be served from cache, and the embedding must
 * not be regenerated.
 *
 * ## What is CORRECT here and must not be "fixed"
 *
 * `getCachedEmbedding`/`setCachedEmbedding` key on the query text alone. That
 * is right: an embedding of a given string is identical for every tenant and
 * carries no tenant data, so adding a tenant there would multiply the cache by
 * the tenant count and destroy the only thing it exists for. Pinned below so a
 * later sweep for "unscoped cache key" does not regress it.
 */

jest.unmock('../../services/zerodbService');

jest.mock('../../services/vectorService', () => {
  const actual = jest.requireActual('../../services/vectorService');
  return {
    ...actual,
    generateEmbedding: jest.fn(async () => [0.1, 0.2, 0.3])
  };
});

const zerodbService = require('../../services/zerodbService');
const vectorService = require('../../services/vectorService');
const VectorSearchOptimizer = require('../../services/vectorSearchOptimizer');

const COMPANY_A = 'COMP-AAA';
const COMPANY_B = 'COMP-BBB';
const QUERY = 'Series A SPA';

/** A vector belonging to one company, in the metadata shape vectorService writes. */
const vectorFor = (companyId, id) => ({
  vector_id: id,
  vector_metadata: { company_id: companyId, documentId: id },
  score: 0.9
});

describe('Issue #2110 — vectorSearchOptimizer query cache must be per-tenant', () => {
  let optimizer;

  beforeEach(() => {
    jest.clearAllMocks();
    optimizer = new VectorSearchOptimizer();
  });

  afterEach(() => {
    if (optimizer && optimizer.destroy) optimizer.destroy();
  });

  describe('the cross-tenant cache hit (the defect)', () => {
    /**
     * MEASURED, and the reason the sibling test below is NOT the red one.
     *
     * `options` is JSON-stringified into the key, so a caller that threads
     * `companyId` through `options` in that exact spelling discriminates
     * INCIDENTALLY — the "doubly incidental" closure #1982 criticised:
     *
     *     {companyId:'COMP-AAA'} -> documents:Series A SPA:{"companyId":"COMP-AAA"}
     *     {companyId:'COMP-BBB'} -> documents:Series A SPA:{"companyId":"COMP-BBB"}
     *     {company_id:'COMP-AAA'} -> documents:Series A SPA:{"company_id":"COMP-AAA"}
     *     {}                      -> documents:Series A SPA:{}
     *                                                        ^^ every unscoped
     *                                                           caller shares ONE entry
     *
     * So the cross-tenant hit is reachable through the DEFAULT path, not the
     * scoped one — and a suite that only drove the scoped path would have
     * passed green against the unfixed code. This test drives the default.
     */
    it('does not serve one unscoped caller the results cached for another', async () => {
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [vectorFor(COMPANY_A, 'doc-a1')],
        search_time_ms: 1
      }));

      // Before the fix both of these share the key `documents:<query>:{}`, so
      // the second is served the first's rows. After the fix, an unscoped
      // search is refused outright and there is no shared entry to collide on.
      const first = optimizer.searchWithCache(QUERY, 'documents');
      await expect(first).rejects.toThrow(/companyId/i);

      // Nothing was cached under a tenant-blind key, so nothing can be served
      // from one. Asserted on the cache's own contents rather than on a second
      // call's return value, so a fix that merely threw twice would not pass.
      const anyTenantBlindEntry = optimizer.queryCache.get(
        `documents:${QUERY}:{}`
      );
      expect(anyTenantBlindEntry).toBeFalsy();
    });

    it('does not serve company B the results cached for company A', async () => {
      // A searches, and the store answers with A's rows.
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [vectorFor(COMPANY_A, 'doc-a1')],
        search_time_ms: 1
      }));

      const aResults = await optimizer.searchWithCache(QUERY, 'documents', {
        companyId: COMPANY_A
      });
      expect(aResults.results.map((r) => r.vector_id)).toEqual(['doc-a1']);

      // B issues the IDENTICAL query text. The store would answer with B's
      // rows; the question is whether B is even asked, or served A's cache.
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [vectorFor(COMPANY_B, 'doc-b1')],
        search_time_ms: 1
      }));

      const bResults = await optimizer.searchWithCache(QUERY, 'documents', {
        companyId: COMPANY_B
      });

      // The decisive assertion: A's document must not appear in B's results.
      const bIds = bResults.results.map((r) => r.vector_id);
      expect(bIds).not.toContain('doc-a1');
      expect(bResults.cached).toBe(false);
      // And B's request must actually have reached the store, rather than
      // being short-circuited by a key collision.
      expect(zerodbService.searchVectors).toHaveBeenCalled();
    });

    it('serves the SAME tenant from cache (the paired availability guarantee)', async () => {
      // Without this, a key so specific that nothing ever hits would pass
      // every assertion above while removing the cache entirely.
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [vectorFor(COMPANY_A, 'doc-a1')],
        search_time_ms: 1
      }));

      const first = await optimizer.searchWithCache(QUERY, 'documents', {
        companyId: COMPANY_A
      });
      const second = await optimizer.searchWithCache(QUERY, 'documents', {
        companyId: COMPANY_A
      });

      expect(first.cached).toBe(false);
      expect(second.cached).toBe(true);
      // One store round trip, not two — the point of the cache.
      expect(zerodbService.searchVectors).toHaveBeenCalledTimes(1);
    });

    it('generates the cache key from the tenant, not merely from stringified options', async () => {
      // `options` is JSON-stringified into the key today, so a caller that
      // happens to thread `companyId` through `options` discriminates
      // INCIDENTALLY. That is not a defence: it is unenforced and silently
      // lost the moment a caller omits it, or passes the other spelling, or
      // passes keys in a different order. Asserted on the key itself so the
      // tenant is a named component rather than a side effect.
      const keyA = optimizer._generateQueryCacheKey(QUERY, 'documents', {
        companyId: COMPANY_A
      });
      const keyB = optimizer._generateQueryCacheKey(QUERY, 'documents', {
        companyId: COMPANY_B
      });
      expect(keyA).not.toBe(keyB);

      // Both spellings of the company key must reach the same cache entry, or
      // the cache silently halves its hit rate per caller convention — and
      // #1982 defect 3 was precisely two spellings of this key disagreeing.
      const keySnake = optimizer._generateQueryCacheKey(QUERY, 'documents', {
        company_id: COMPANY_A
      });
      expect(keySnake).toBe(keyA);

      // And key order in `options` must not change the entry.
      //
      // Needs MORE THAN TWO remaining keys to be a real test: with one key left
      // after the company is stripped there is nothing to reorder, and a
      // `stableStringify` that did not sort at all would still pass. Mutation
      // testing caught exactly that — removing the `.sort()` survived a green
      // run against the two-key version of this assertion.
      const keyReordered = optimizer._generateQueryCacheKey(QUERY, 'documents', {
        topK: 3, limit: 10, companyId: COMPANY_A, minScore: 0.5
      });
      const keyOriginalOrder = optimizer._generateQueryCacheKey(QUERY, 'documents', {
        companyId: COMPANY_A, minScore: 0.5, limit: 10, topK: 3
      });
      expect(keyReordered).toBe(keyOriginalOrder);

      // Nested objects too: a `filters` sub-object has the same problem, and
      // recursing was a deliberate choice in `stableStringify` rather than an
      // accident worth leaving untested.
      const nestedA = optimizer._generateQueryCacheKey(QUERY, 'documents', {
        companyId: COMPANY_A,
        filters: { category: 'spa', year: 2026, status: 'signed' }
      });
      const nestedB = optimizer._generateQueryCacheKey(QUERY, 'documents', {
        companyId: COMPANY_A,
        filters: { status: 'signed', year: 2026, category: 'spa' }
      });
      expect(nestedB).toBe(nestedA);
    });
  });

  describe('the COLD path leaks too (measured, beyond the filed issue)', () => {
    it('does not return another tenant\'s vectors on a cache miss', async () => {
      // The store is made to answer with a mixed batch, which is what a shared
      // namespace produces. A guard above this function cannot help: the rows
      // are already in hand.
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [
          vectorFor(COMPANY_B, 'doc-b1'),
          vectorFor(COMPANY_A, 'doc-a1'),
          vectorFor(COMPANY_B, 'doc-b2')
        ],
        search_time_ms: 1
      }));

      const results = await optimizer.searchWithCache(QUERY, 'documents', {
        companyId: COMPANY_A
      });

      const ids = results.results.map((r) => r.vector_id);
      expect(ids).toEqual(['doc-a1']);
    });

    it('refuses an unscoped search rather than returning every tenant', async () => {
      // Deny-by-default, mirroring semanticSearchService:123-131. A caller
      // that omits the scope must not get a cross-tenant result set.
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [vectorFor(COMPANY_A, 'doc-a1'), vectorFor(COMPANY_B, 'doc-b1')],
        search_time_ms: 1
      }));

      await expect(
        optimizer.searchWithCache(QUERY, 'documents', {})
      ).rejects.toThrow(/companyId/i);

      // And it must refuse BEFORE spending a store round trip on rows it
      // cannot return.
      expect(zerodbService.searchVectors).not.toHaveBeenCalled();
    });
  });

  describe('invalidation must be per-tenant too', () => {
    it('invalidating A\'s query does not evict B\'s identical query', async () => {
      // Otherwise one tenant's re-index silently costs every other tenant
      // their cache for the same query text — a performance leak in the
      // opposite direction, and the kind of thing a tenant-blind key makes
      // invisible.
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [vectorFor(COMPANY_A, 'doc-a1')], search_time_ms: 1
      }));
      await optimizer.searchWithCache(QUERY, 'documents', { companyId: COMPANY_A });

      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [vectorFor(COMPANY_B, 'doc-b1')], search_time_ms: 1
      }));
      await optimizer.searchWithCache(QUERY, 'documents', { companyId: COMPANY_B });

      optimizer.invalidateQueryCache(QUERY, 'documents', { companyId: COMPANY_A });

      // B's entry survives.
      const bAgain = await optimizer.searchWithCache(QUERY, 'documents', {
        companyId: COMPANY_B
      });
      expect(bAgain.cached).toBe(true);
    });
  });

  describe('the EMBEDDING cache is correctly tenant-agnostic — do not "fix" it', () => {
    it('reuses one embedding across tenants for the same query text', async () => {
      /*
       * An embedding of a given string is identical for every tenant and
       * carries no tenant data. Keying it per tenant would multiply the cache
       * by the tenant count and destroy the only thing it exists for.
       *
       * Pinned because this sits two screens from the defective key and reads
       * like the same shape, so a later sweep for "unscoped cache key" would
       * otherwise regress it with a plausible-sounding justification.
       */
      zerodbService.searchVectors = jest.fn(async () => ({
        vectors: [], search_time_ms: 1
      }));

      await optimizer.searchWithCache(QUERY, 'documents', { companyId: COMPANY_A });
      await optimizer.searchWithCache(QUERY, 'documents', { companyId: COMPANY_B });

      // Two tenants, two distinct query-cache entries, but ONE embedding.
      expect(vectorService.generateEmbedding).toHaveBeenCalledTimes(1);
    });
  });
});

describe('Issue #2110 Landmine A — documentEmbeddingService.searchSimilarDocuments', () => {
  /*
   * `if (filters.companyId)` is a conditional filter, not a deny-by-default, so
   * a caller that omits `companyId` gets every tenant's rows. It also reads
   * `vector_metadata?.companyId` while vectorService writes `company_id` — a
   * third spelling of the same key, which is why it fails CLOSED today rather
   * than open.
   *
   * That accident is load-bearing by accident, and stops being so the moment
   * someone fixes the spelling alone. Both halves are driven here so the
   * spelling cannot be fixed without the deny-by-default coming with it.
   */
  let service;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    service = require('../../services/documentEmbeddingService');
  });

  it('refuses an unscoped similarity search', async () => {
    zerodbService.searchVectors = jest.fn(async () => ({
      vectors: [vectorFor(COMPANY_A, 'doc-a1'), vectorFor(COMPANY_B, 'doc-b1')]
    }));

    await expect(
      service.searchSimilarDocuments(QUERY, {})
    ).rejects.toThrow(/companyId/i);
  });

  it('returns only the scoped tenant\'s documents, on EITHER metadata spelling', async () => {
    // The two spellings in one batch: a fix that only renames the comparison
    // would pass with one of these and fail with the other.
    zerodbService.searchVectors = jest.fn(async () => ({
      vectors: [
        { vector_id: 'snake-a', vector_metadata: { company_id: COMPANY_A } },
        { vector_id: 'camel-a', vector_metadata: { companyId: COMPANY_A } },
        { vector_id: 'snake-b', vector_metadata: { company_id: COMPANY_B } },
        { vector_id: 'camel-b', vector_metadata: { companyId: COMPANY_B } }
      ]
    }));

    const results = await service.searchSimilarDocuments(QUERY, {
      filters: { companyId: COMPANY_A }
    });

    const ids = (results.results || results || []).map((r) => r.vector_id || r.documentId);
    expect(ids).toEqual(expect.arrayContaining(['snake-a', 'camel-a']));
    expect(ids).not.toContain('snake-b');
    expect(ids).not.toContain('camel-b');
  });
});
