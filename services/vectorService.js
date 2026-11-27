/**
 * Vector Service Layer
 * 
 * Provides vector search and embedding functionality for OpenCap
 * using ZeroDB for document search, compliance checking, and analytics
 */

const zerodbService = require('./zerodbService');
const { v4: uuidv4 } = require('uuid');

/**
 * Issue #1982: derive a per-tenant vector namespace.
 *
 * Retrieval (`zerodbService.searchVectors`) ranks and truncates to `limit`
 * server-side and takes NO tenant parameter, so a post-filter cannot restore a
 * row the LIMIT already dropped. Namespace is the only scoping dimension the
 * search call actually has, so tenancy has to live there: with one shared
 * `documents` namespace, a tenant's own documents compete for 100 slots
 * against every other tenant's corpus and get silently crowded out as the
 * shared corpus grows.
 *
 * Suffixing the base namespace makes that cross-tenant competition
 * structurally impossible rather than filter-dependent. The companyId is
 * normalised (and non-conforming characters replaced) because it reaches a
 * ZeroDB namespace string; the raw value is still stored in metadata, so the
 * namespace is a routing key, never the authoritative company of a row.
 *
 * Exported so the reader derives the identical name from the identical input —
 * the writer/reader key mismatch is what made this bug invisible, and two
 * independent spellings would reintroduce it.
 */
function tenantNamespace(baseNamespace, companyId) {
  const resolved = resolveCompanyId(companyId);
  if (!resolved) {
    throw new Error(
      'vectorService: a companyId is required to resolve a vector namespace'
    );
  }
  // Keep the namespace a stable, filesystem-and-URL-safe token.
  const slug = String(resolved).trim().replace(/[^A-Za-z0-9_-]/g, '_');
  return `${baseNamespace}:${slug}`;
}

/**
 * Accept either spelling of the company key.
 *
 * #1982 defect 3 was exactly this: `documentController` supplied `companyId`,
 * `semanticSearchService` read `company_id`, and the mismatch made the tenant
 * filter exclude every row. Resolving both spellings in one place is what
 * stops a third spelling appearing later.
 */
function resolveCompanyId(source) {
  if (source === null || source === undefined) return null;
  if (typeof source === 'string' || typeof source === 'number') {
    const s = String(source).trim();
    return s === '' ? null : s;
  }
  if (typeof source !== 'object') return null;
  for (const key of ['company_id', 'companyId']) {
    const value = source[key];
    if (value === null || value === undefined) continue;
    const s = String(value).trim();
    if (s !== '') return s;
  }
  return null;
}

/**
 * Read a similarity score off a vector row, under either spelling.
 *
 * Issue #2023, and this is a FOURTH shape disagreement on the same path, found
 * by measurement rather than reading: `searchVectors` passes the remote
 * response straight through, and the rest of this repo reads
 * `similarity_score` — `vectorService.calculateComplianceScore:506`,
 * `semanticSearchService:227/596/605` — while `documentController`'s similar-
 * documents handler reads `.score`. Both spellings are live.
 *
 * So a threshold or sort written against only one of them silently sees
 * `undefined` for every real row: the sort becomes a no-op and the threshold
 * either drops everything or passes everything. Resolving both in one helper
 * is the same remedy #1982 applied to the `companyId`/`company_id` split, for
 * the same reason — two independent spellings is how the original bug became
 * invisible.
 *
 * Returns `null` rather than 0 for a missing score, because "no score" and
 * "zero similarity" must stay distinguishable at the threshold check.
 */
function vectorScore(vector) {
  if (!vector || typeof vector !== 'object') return null;
  for (const key of ['score', 'similarity_score', 'similarityScore']) {
    const raw = vector[key];
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

class VectorService {
  constructor() {
    this.documentNamespace = 'documents';
    this.complianceNamespace = 'compliance';
    this.financialNamespace = 'financial';
    this.userNamespace = 'users';
  }

  /**
   * Initialize vector service
   * @param {string} token - JWT token for authentication
   */
  async initialize(token) {
    try {
      await zerodbService.initialize(token);
      console.log('Vector service initialized successfully');
    } catch (error) {
      console.error('Failed to initialize vector service:', error);
      throw error;
    }
  }
  
  /**
   * Generate embedding for text (placeholder - would integrate with actual embedding service)
   * @param {string} text - Text to embed
   * @returns {Array} Vector embedding
   */
  async generateEmbedding(text) {
    // Placeholder implementation - in production would use OpenAI, Cohere, etc.
    // For now, generate a simple hash-based vector
    const hash = this.simpleHash(text);
    const embedding = [];
    
    // Generate 768-dimensional vector (common for sentence transformers)
    for (let i = 0; i < 768; i++) {
      embedding.push(Math.sin(hash * (i + 1)) * 0.1);
    }
    
    return embedding;
  }
  
  /**
   * Simple hash function for demo purposes
   * @param {string} str - Input string
   * @returns {number} Hash value
   */
  simpleHash(str) {
    let hash = 0;
    if (str.length === 0) return hash;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return hash;
  }
  
  /**
   * Index a document with vector embedding.
   *
   * Issue #1982 — accepts TWO call shapes, because the repo already had two:
   *
   *   indexDocument(documentId, title, content, type, metadata)   // positional
   *   indexDocument({ id, title, content, category, tags, metadata })  // object
   *
   * `documentController.js` (3 sites) used the object form against this
   * positional signature, so the whole object bound to `documentId` and
   * `content` was `undefined`. That is not a degraded embedding — it THREW, in
   * `simpleHash`, on `.length` of undefined, and the controller's
   * `catch (vectorError) { console.warn(...) }` swallowed the throw. Those
   * three sites therefore indexed nothing at all, invisibly, which is why
   * semantic search returned zero results for every tenant.
   *
   * Normalising here rather than rewriting the three call sites is deliberate.
   * `tests/security/bulkAndRawBodyTenancy.test.js` observes the #1190-family
   * tenancy property through `indexDocument.mock.calls[n][0].title`; making the
   * controller positional would turn `[0]` into the id, `.title` into
   * `undefined`, and `expect(titles).not.toContain('theirs')` into a check that
   * passes because it compares nothing. Keeping the object shape at the call
   * site keeps that assertion load-bearing (#1635's vacuity lesson).
   *
   * @param {string|Object} documentIdOrDoc - Document identifier, or a
   *   document object ({ id, title, content, category, tags, metadata }).
   * @param {string} [title] - Document title
   * @param {string} [content] - Document content
   * @param {string} [type] - Document type (financial_report, compliance_document, ...)
   * @param {Object} [metadata] - Additional metadata; must carry a company key
   * @returns {Object} Indexed document details
   */
  async indexDocument(documentIdOrDoc, title, content, type, metadata = {}) {
    let documentId = documentIdOrDoc;
    let resolvedTitle = title;
    let resolvedContent = content;
    let resolvedType = type;
    let resolvedMetadata = metadata;

    // Object call shape: everything comes from the one argument, and the
    // trailing positional parameters are all undefined.
    if (documentIdOrDoc && typeof documentIdOrDoc === 'object') {
      const doc = documentIdOrDoc;
      documentId = doc.id ?? doc._id ?? doc.document_id ?? doc.documentId;
      resolvedTitle = doc.title;
      resolvedContent = doc.content ?? doc.description;
      resolvedType = doc.category ?? doc.type;
      resolvedMetadata = {
        ...(doc.metadata || {}),
        ...(doc.tags ? { tags: doc.tags } : {})
      };
    }

    // Arity/shape guards. Nothing validated these before, which is how two
    // callers ended up with two different wrong shapes against one signature.
    if (documentId === null || documentId === undefined || documentId === '') {
      throw new Error('vectorService.indexDocument: a document id is required');
    }
    if (typeof documentId === 'object') {
      throw new Error(
        'vectorService.indexDocument: document id resolved to an object'
      );
    }
    if (typeof resolvedContent !== 'string' || resolvedContent.trim() === '') {
      // The original failure mode. Surfacing it as a clear error beats dying
      // inside simpleHash, and beats embedding the string "undefined".
      throw new Error(
        `vectorService.indexDocument: content is required to embed document ${documentId}`
      );
    }
    if (resolvedType !== null && resolvedType !== undefined &&
        typeof resolvedType !== 'string') {
      // `services/dataProcessing.js` passed a metadata OBJECT into this slot,
      // and `type` is what selects the namespace — an object is neither
      // 'compliance_document' nor 'financial_report', so it fell through to
      // the generic namespace silently. Refusing is the only way that
      // mis-routing stays visible.
      throw new Error(
        'vectorService.indexDocument: type must be a string (it selects the vector namespace)'
      );
    }

    // Issue #1982 defect 3: the writer must store the key the reader compares.
    // `semanticSearchService` reads `metadata.company_id`; no writer set it, so
    // the tenant filter excluded every row. Resolving both spellings and
    // storing the canonical one closes the mismatch at its source.
    const companyId = resolveCompanyId(resolvedMetadata);
    if (!companyId) {
      // Refusing an unscoped write is the load-bearing choice. A vector with
      // no company key is invisible to every tenant AND un-relabellable (its
      // source content is not recoverable from the vector), so permitting the
      // write would keep growing a corpus that can only ever be fixed by a
      // full re-index. Callers already have the company in hand.
      throw new Error(
        `vectorService.indexDocument: a companyId is required to index document ${documentId}`
      );
    }

    try {
      // Generate embedding for document content
      const embedding = await this.generateEmbedding(resolvedContent);

      // Prepare metadata. `company_id` is written AFTER the caller spread so a
      // caller cannot overwrite the resolved value with a different spelling.
      const vectorMetadata = {
        document_id: documentId,
        title: resolvedTitle,
        type: resolvedType,
        indexed_at: new Date().toISOString(),
        ...resolvedMetadata,
        company_id: companyId
      };

      // Store in appropriate namespace based on type
      let baseNamespace = this.documentNamespace;
      if (resolvedType === 'compliance_document') {
        baseNamespace = this.complianceNamespace;
      } else if (resolvedType === 'financial_report') {
        baseNamespace = this.financialNamespace;
      }

      // Per-tenant namespace, so retrieval's server-side LIMIT ranks within
      // one tenant only. See tenantNamespace() above for why the post-filter
      // alone cannot provide this.
      const namespace = tenantNamespace(baseNamespace, companyId);

      const result = await zerodbService.upsertVector(
        embedding,
        namespace,
        vectorMetadata,
        resolvedContent,
        `document:${documentId}`
      );

      console.log(`Document indexed successfully: ${documentId}`);
      return result;
    } catch (error) {
      console.error('Error indexing document:', error);
      throw error;
    }
  }
  
  /**
   * Search for similar documents
   * @param {string} queryText - Search query
   * @param {string} namespace - Search namespace
   * @param {number} limit - Maximum results
   * @param {Object} filters - Additional filters
   * @returns {Object} Search results
   */
  async searchDocuments(queryText, namespace = this.documentNamespace, limit = 10, filters = {}) {
    try {
      // Generate embedding for query
      const queryEmbedding = await this.generateEmbedding(queryText);
      
      // Search vectors
      const results = await zerodbService.searchVectors(queryEmbedding, limit, namespace);
      
      // Filter results based on additional criteria
      let filteredResults = results.vectors || [];
      
      if (filters.type) {
        filteredResults = filteredResults.filter(v => 
          v.vector_metadata?.type === filters.type
        );
      }
      
      if (filters.dateRange) {
        filteredResults = filteredResults.filter(v => {
          const indexedAt = new Date(v.vector_metadata?.indexed_at);
          return indexedAt >= filters.dateRange.start && indexedAt <= filters.dateRange.end;
        });
      }
      
      return {
        query: queryText,
        results: filteredResults,
        total_count: filteredResults.length,
        search_time_ms: results.search_time_ms || 0
      };
    } catch (error) {
      console.error('Error searching documents:', error);
      throw error;
    }
  }
  
  /**
   * Search financial documents
   * @param {string} queryText - Search query
   * @param {number} limit - Maximum results
   * @param {Object} filters - Additional filters
   * @returns {Object} Search results
   */
  async searchFinancialDocuments(queryText, limit = 10, filters = {}) {
    return this.searchDocuments(queryText, this.financialNamespace, limit, filters);
  }
  
  /**
   * Search compliance documents
   * @param {string} queryText - Search query
   * @param {number} limit - Maximum results
   * @param {Object} filters - Additional filters
   * @returns {Object} Search results
   */
  async searchComplianceDocuments(queryText, limit = 10, filters = {}) {
    return this.searchDocuments(queryText, this.complianceNamespace, limit, filters);
  }
  
  /**
   * Find documents similar to a given document, within one tenant.
   *
   * Issue #2023. `GET /api/v1/documents/:id/similar` threw a TypeError on
   * EVERY call. Three defects on one path, all reproduced before fixing:
   *
   *   1. OBJECT INTO A POSITIONAL PARAMETER. `documentController` called this
   *      as `findSimilarDocuments(id, { limit, threshold, excludeIds })`
   *      against `(documentId, limit = 5)`, so the options object bound to
   *      `limit`. It then reached arithmetic: `limit + 1` evaluated to the
   *      STRING `"[object Object]1"`, which went to `searchVectors` as its
   *      result limit. Measured, and worth stating because the issue did not
   *      name it — neither the object binding nor the string concatenation
   *      threw, so the damage was silent right up to the `.map`.
   *
   *   2. RETURN SHAPE. It returned
   *      `{ source_document_id, similar_documents, total_count }` and the
   *      controller immediately called `.map()` on it. An object has no
   *      `.map`, which is the TypeError users actually saw.
   *
   *   3. FIELD PATH. The controller reads `result.metadata.id` and
   *      `result.score`, while the elements carry
   *      `vector_metadata.document_id`. Fixing (2) alone would have produced
   *      a list of `undefined` ids matching no document — a 200 with an empty
   *      result, which by #1873/#1902's standard is worse than the 500.
   *
   * THE SCOPING IS PART OF THE FIX, NOT AN ADJACENT CLEANUP.
   *
   * #1982 moved document vectors to `tenantNamespace(documentNamespace,
   * companyId)`, and this method read the BARE `documentNamespace`. Repairing
   * the call shape without scoping the read would have converted a loud 500
   * into a confident empty answer against a namespace the writer no longer
   * populates — the exact downgrade the issue warned about. So `companyId` is
   * now REQUIRED and `tenantNamespace` throws without it rather than falling
   * back to the shared namespace: fail closed, matching #1982's own choice.
   *
   * Tenancy of the SEED document is still established one level up by
   * `checkDocumentAccess(referenceDoc, req.user)` (#1007/#1008/#1167). This
   * scoping is the second half — it stops the similarity search itself from
   * ranking across tenants, which a post-filter cannot do because
   * `searchVectors` truncates to `limit` server-side (#1982's reasoning).
   *
   * @param {string} documentId - Source document ID
   * @param {Object|number} options - Options, or a bare limit (legacy)
   * @param {string|Object} options.companyId - REQUIRED tenant key
   * @param {number} [options.limit=5] - Maximum results
   * @param {number} [options.threshold] - Minimum similarity score
   * @param {string[]} [options.excludeIds] - Document ids to omit
   * @returns {Promise<Array>} `{ metadata: { id }, score, vector_metadata }`,
   *   highest score first
   */
  async findSimilarDocuments(documentId, options = {}) {
    try {
      // Accept a bare number so the pre-#2023 positional call
      // (`findSimilarDocuments(id, 5)`) is read as a limit rather than
      // silently becoming a companyId. Every caller in the repo passes an
      // object; this exists so an old call fails on the MISSING COMPANYID
      // below — an immediate, named error — instead of being reinterpreted
      // into something that looks like it worked.
      const opts = (typeof options === 'number') ? { limit: options } : (options || {});

      const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
        ? Math.floor(Number(opts.limit))
        : 5;
      const threshold = Number.isFinite(Number(opts.threshold))
        ? Number(opts.threshold)
        : null;
      const excludeIds = Array.isArray(opts.excludeIds) ? opts.excludeIds : [];

      // Throws without a companyId. See the docblock: a fallback to the
      // shared namespace is the one outcome worse than an error here.
      const namespace = tenantNamespace(this.documentNamespace, opts.companyId);

      // Locate the seed document's embedding within this tenant's namespace.
      const allVectors = await zerodbService.listVectors(namespace, 0, 1000);

      const sourceDoc = (allVectors || []).find(v =>
        v.vector_metadata?.document_id === documentId
      );

      if (!sourceDoc) {
        throw new Error(`Document ${documentId} not found in vector database`);
      }

      // `+ 1` because the seed is its own nearest neighbour and is filtered
      // out below; `+ excludeIds.length` so explicitly-omitted documents
      // cannot consume the caller's quota. `limit` is a validated integer
      // above, so this is arithmetic rather than string concatenation.
      const results = await zerodbService.searchVectors(
        sourceDoc.vector_embedding,
        limit + 1 + excludeIds.length,
        namespace
      );

      const omit = new Set([documentId, ...excludeIds]);

      let similarDocs = (results.vectors || []).filter(v =>
        !omit.has(v.vector_metadata?.document_id)
      );

      if (threshold !== null) {
        // A document with no score is NOT treated as passing. An absent score
        // is unknown similarity, and admitting it would let the threshold read
        // as applied while silently passing everything.
        similarDocs = similarDocs.filter((v) => {
          const s = vectorScore(v);
          return s !== null && s >= threshold;
        });
      }

      // Defect 3: present the shape the caller reads. `metadata.id` is mapped
      // from `vector_metadata.document_id` HERE, at the boundary, so the
      // controller and this method cannot disagree about it again. The raw
      // `vector_metadata` is passed through for callers that want it.
      return similarDocs
        .sort((a, b) => (vectorScore(b) ?? 0) - (vectorScore(a) ?? 0))
        .slice(0, limit)
        .map(v => ({
          metadata: { id: v.vector_metadata?.document_id },
          score: vectorScore(v) ?? 0,
          vector_metadata: v.vector_metadata,
        }));
    } catch (error) {
      console.error('Error finding similar documents:', error);
      throw error;
    }
  }
  
  /**
   * Check document compliance using vector similarity
   * @param {string} documentContent - Document content to check
   * @param {Array} complianceRules - Compliance rules to check against
   * @returns {Object} Compliance check results
   */
  async checkCompliance(documentContent, complianceRules = []) {
    try {
      const complianceResults = [];
      
      for (const rule of complianceRules) {
        const searchResult = await this.searchComplianceDocuments(
          rule.query,
          5,
          { type: rule.type }
        );
        
        complianceResults.push({
          rule_id: rule.id,
          rule_name: rule.name,
          matches: searchResult.results.length,
          top_matches: searchResult.results.slice(0, 3),
          compliance_score: this.calculateComplianceScore(searchResult.results)
        });
      }
      
      return {
        document_content: documentContent.substring(0, 200) + '...',
        compliance_checks: complianceResults,
        overall_compliance_score: this.calculateOverallComplianceScore(complianceResults)
      };
    } catch (error) {
      console.error('Error checking compliance:', error);
      throw error;
    }
  }
  
  /**
   * Calculate compliance score based on search results
   * @param {Array} results - Search results
   * @returns {number} Compliance score (0-1)
   */
  calculateComplianceScore(results) {
    if (results.length === 0) return 0;
    
    // Simple scoring based on number of matches and their relevance
    const scoreSum = results.reduce((sum, result) => {
      // Assume higher similarity means better compliance
      return sum + (result.similarity_score || 0.5);
    }, 0);
    
    return Math.min(scoreSum / results.length, 1);
  }
  
  /**
   * Calculate overall compliance score
   * @param {Array} complianceResults - Compliance check results
   * @returns {number} Overall compliance score (0-1)
   */
  calculateOverallComplianceScore(complianceResults) {
    if (complianceResults.length === 0) return 0;
    
    const scoreSum = complianceResults.reduce((sum, result) => {
      return sum + result.compliance_score;
    }, 0);
    
    return scoreSum / complianceResults.length;
  }
  
  /**
   * Get document analytics for one tenant's indexed corpus.
   *
   * #2056: this took a NAMESPACE, and `documentController` called it with a
   * document id — so `doc-abc123` became the namespace, no writer had ever
   * populated it, and every document reported a confident all-zero analytics
   * object beside its correct title and category. It did not throw; it
   * answered 200 with structurally empty data, the #1873/#1902 shape where a
   * real empty corpus and a misrouted read are indistinguishable.
   *
   * The parameter is now the TENANT plus an optional subject document, and the
   * namespace is derived here via `tenantNamespace` — the same direction
   * #2023 took for `findSimilarDocuments` in this file. Three reasons it is
   * derived rather than accepted:
   *
   *   1. #1982 moved document vectors to `tenantNamespace(documentNamespace,
   *      companyId)`. Fixing only the call shape would have left a read of the
   *      bare `documents` namespace the writer abandoned — turning a wrong
   *      answer into a differently wrong answer.
   *   2. A caller that can name the namespace can name another tenant's.
   *      Deriving it from a server-resolved companyId makes cross-tenant reads
   *      structurally impossible rather than filter-dependent (#1596).
   *   3. `tenantNamespace` THROWS without a companyId. That is deliberate and
   *      is the fail-closed choice #1982 and #2023 both made: for an analytics
   *      read, a shared-namespace fallback is the one outcome worse than an
   *      error, because nobody can see it happened.
   *
   * The route is `GET /documents/:id/analytics`, so the answer has to be about
   * that document. `documentId` is matched against `vector_metadata.document_id`
   * — the key #2023 already uses to locate a single document's embedding — and
   * reported in a `document` block. The corpus aggregate is kept alongside it
   * for context, and `indexed: false` for an unindexed document stays a
   * distinct claim from a corpus of zero.
   *
   * @param {Object} options - Options
   * @param {string|Object} options.companyId - REQUIRED tenant key; the
   *   `company_id` spelling is accepted too (#1982 defect 3)
   * @param {string} [options.documentId] - Subject document; when given, the
   *   result carries a per-document `document` block
   * @returns {Promise<Object>} Analytics data
   */
  async getDocumentAnalytics(options = {}) {
    try {
      // A bare string was the pre-#2056 call (`getDocumentAnalytics(id)`).
      // It is NOT reinterpreted as a companyId — that would silently turn a
      // document id into a tenant key and read a namespace belonging to
      // nothing. Leaving it as an unusable value makes `tenantNamespace`
      // throw on the missing companyId below: an immediate, named error
      // instead of something that looks like it worked (#2023's reasoning).
      const opts = (options && typeof options === 'object') ? options : {};

      const documentId = opts.documentId;

      // Throws without a companyId. See the docblock: no shared-namespace
      // fallback.
      const namespace = tenantNamespace(this.documentNamespace, opts);

      const vectors = (await zerodbService.listVectors(namespace, 0, 1000)) || [];

      const analytics = {
        total_documents: vectors.length,
        document_types: {},
        indexed_over_time: {},
        average_embedding_dimension: 0
      };

      vectors.forEach(vector => {
        // Count by type
        const type = vector.vector_metadata?.type || 'unknown';
        analytics.document_types[type] = (analytics.document_types[type] || 0) + 1;
        
        // Count by date
        const indexedDate = new Date(vector.created_at).toISOString().split('T')[0];
        analytics.indexed_over_time[indexedDate] = (analytics.indexed_over_time[indexedDate] || 0) + 1;
        
        // Calculate average embedding dimension
        if (vector.vector_embedding) {
          analytics.average_embedding_dimension = vector.vector_embedding.length;
        }
      });

      // The route is `/documents/:id/analytics`, so when a subject document is
      // named the answer has to say something about THAT document. Located by
      // `vector_metadata.document_id`, the same key findSimilarDocuments uses.
      //
      // `indexed: false` is deliberately a separate claim from
      // `total_documents: 0`. Collapsing those two was the whole harm in
      // #2056: a caller could not tell "this document has no embedding" from
      // "this company has no documents".
      if (documentId !== undefined && documentId !== null && documentId !== '') {
        const own = vectors.find(
          v => v.vector_metadata?.document_id === documentId
        );

        analytics.document = own
          ? {
            document_id: documentId,
            indexed: true,
            type: own.vector_metadata?.type || 'unknown',
            indexed_at: own.created_at,
            embedding_dimension: Array.isArray(own.vector_embedding)
              ? own.vector_embedding.length
              : 0
          }
          : { document_id: documentId, indexed: false };
      }

      return analytics;
    } catch (error) {
      console.error('Error getting document analytics:', error);
      throw error;
    }
  }
  
  /**
   * Delete document from vector database
   * @param {string} documentId - Document identifier
   * @returns {boolean} Success status
   */
  async deleteDocument(documentId) {
    try {
      // Note: ZeroDB API doesn't have direct delete endpoint in the documentation
      // This would need to be implemented when the delete functionality is available
      console.warn('Document deletion not implemented in ZeroDB API yet');
      return false;
    } catch (error) {
      console.error('Error deleting document:', error);
      throw error;
    }
  }
}

// Export singleton instance
const instance = new VectorService();

// Issue #1982: the reader must derive the tenant namespace from the SAME
// function as the writer. A second, independently written spelling is exactly
// the writer/reader mismatch that made this bug silent and total.
instance.tenantNamespace = tenantNamespace;
instance.resolveCompanyId = resolveCompanyId;

module.exports = instance;