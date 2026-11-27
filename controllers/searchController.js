/**
 * Global Search Controller
 *
 * Issue #190 - Add Global Multi-Entity Search Endpoint
 *
 * Provides unified search functionality across multiple entity types:
 * - Stakeholders (name, email, company)
 * - Documents (semantic search using existing service)
 * - Tasks (title, description, assignee)
 * - Companies (name, description)
 * - Share Classes (name, description)
 * - 409A Valuations (firm, notes)
 * - Messages (content, sender, recipient)
 */

const Stakeholder = require('../models/Stakeholder');
const Document = require('../models/Document');
const Task = require('../models/Task');
const Company = require('../models/Company');
const ShareClass = require('../models/ShareClass');
const Valuation409A = require('../models/Valuation409A');
const Communication = require('../models/Communication');
const SemanticSearchService = require('../services/semanticSearchService');

const { resolveTargetCompanyId } = require('../middleware/companyScope');
// Issue #1773: these handlers built their response bodies from a bare `._id`
// read off rows, and a ZeroDB row has no `_id`. `JSON.stringify` DELETES an
// undefined-valued key, so each result shipped with no `id` property at all —
// a search hit the client could not open, over a healthy 200.
const { rowKey } = require('../utils/rowKey');

/**
 * Issue #1773: THE ID A SEARCH HIT MUST EXPOSE IS THE ONE ITS OWN BY-ID
 * ENDPOINT ACCEPTS — which is NOT the same key for every entity here.
 *
 * `utils/rowKey` is `row_id`-first, which is right when the id is going to
 * `databaseAdapter.findById` (it resolves `_id` → `row_id` → the business-id
 * map). But only ONE of these seven entities routes through that: the other six
 * use `ZeroDBModel.findById` (which tries `_id` ONLY — it never tries `row_id`
 * and never consults `_businessIdField`) or a hand-rolled `zerodbService`
 * filter on a specific field. And NONE of these seven models is in
 * `databaseAdapter._businessIdField`.
 *
 * So a uniform `rowKey(row)` would hand back ids that 404 on five of the seven
 * detail endpoints — swapping an absent id for a present-but-dead one, which is
 * harder to diagnose, not easier. Each resolver below is therefore keyed to
 * what its endpoint actually resolves, verified by reading each handler:
 *
 *   Stakeholder     stakeholderController.js:233-235  findById(_id) then
 *                   findOne({stakeholderId}) — so stakeholderId is the
 *                   dependable one, since `_id` is absent on any row not
 *                   created through ZeroDBModel.create.
 *   Document        documentController.js:516,530     the stored `id` field,
 *                   then `row_id`. NOT `documentId` — createDocument writes
 *                   `id`/`_id` and no `documentId` at all, so the Document
 *                   MODEL's documentId is not present on API-created rows.
 *   Task            taskController.js:48              `_id` only. No business
 *                   id exists on this model, so `_id` is the only option.
 *   Company         Company.js:363                    `{_id: id}` against
 *                   row_data, plus a separate /by-company-id/:companyId route.
 *                   createCompany inserts raw (no ZeroDBModel.create), so
 *                   row_data has no `_id` and companyId is the dependable key.
 *   ShareClass      shareClassController.js:66,73     shareClassId first (exact
 *                   -matched per #1202), then _id, then row_id. Most permissive.
 *   Valuation409A   valuation409AController.js:206    `findOne({valuationId})`
 *                   ONLY. Zero fallback — an `_id` here 404s every time.
 *   Communication   communicationRoutes.js:55         `findOne({communicationId})`
 *                   ONLY. Same.
 *
 * `rowKey` is still used where its generic keys are the accepted ones, so the
 * shared resolver's `??`-not-`||` falsy handling (#1234) is not re-implemented.
 * Where a business id must come FIRST, that is spelled out rather than
 * expressed through rowKey, because rowKey's ordering is deliberate and
 * inverting it per call site would be worse than not using it.
 *
 * Tracked on #1773. The by-id endpoints' own inconsistencies (Stakeholder GET
 * rejects row_id while DELETE accepts it; Company's list emits an `_id` its
 * detail filter cannot match) are NOT fixed here — that is a separate API
 * contract question, and this change picks the key that works today.
 */
const stakeholderResultId = (s) => s?.stakeholderId ?? rowKey(s);
const documentResultId = (d) => d?.id ?? d?.row_id ?? d?._id;
const taskResultId = (t) => t?._id ?? rowKey(t);
const companyResultId = (c) => c?.companyId ?? rowKey(c);
const shareClassResultId = (sc) => sc?.shareClassId ?? rowKey(sc);
const valuationResultId = (v) => v?.valuationId ?? rowKey(v);
const communicationResultId = (m) => m?.communicationId ?? rowKey(m);
/**
 * Configuration constants
 */
const CONFIG = {
  MIN_QUERY_LENGTH: 2,
  MAX_QUERY_LENGTH: 500,
  DEFAULT_LIMIT: 10,
  MAX_LIMIT: 50,
  DEFAULT_OFFSET: 0,
  SEARCH_TIMEOUT_MS: 5000, // 5 second overall budget
  // Issue #1106: per-category budget. The overall budget alone was the bug —
  // see the note on `settleWithinBudget` below. Deliberately under the overall
  // figure so one slow collection cannot consume the whole request, while
  // still leaving room for a slow-but-finishing collection to return.
  CATEGORY_TIMEOUT_MS: 4000,
  VALID_ENTITY_TYPES: [
    'stakeholders',
    'documents',
    'tasks',
    'companies',
    'share_classes',
    'valuations',
    'messages'
  ]
};

/**
 * Sanitize and normalize query string
 * @param {string} query - The raw query string
 * @returns {string} - Sanitized query
 */
const sanitizeQuery = (query) => {
  if (!query || typeof query !== 'string') return '';
  return query.trim().replace(/\s+/g, ' ');
};

/**
 * Calculate text relevance score using simple string matching
 * @param {string} text - The text to search in
 * @param {string} query - The search query
 * @returns {number} - Relevance score between 0 and 1
 */
const calculateRelevance = (text, query) => {
  if (!text || !query) return 0;

  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const queryWords = lowerQuery.split(/\s+/);

  // Exact match gets highest score
  if (lowerText === lowerQuery) return 1.0;

  // Starts with query gets high score
  if (lowerText.startsWith(lowerQuery)) return 0.9;

  // Contains exact query phrase
  if (lowerText.includes(lowerQuery)) return 0.8;

  // Calculate word match score
  let matchedWords = 0;
  queryWords.forEach(word => {
    if (lowerText.includes(word)) matchedWords++;
  });

  const wordMatchScore = queryWords.length > 0 ? matchedWords / queryWords.length : 0;
  return wordMatchScore * 0.7; // Scale down partial matches
};

/**
 * Calculate combined relevance score from multiple fields
 * @param {Object} entity - Entity to score
 * @param {Array<string>} fields - Field names to check
 * @param {string} query - Search query
 * @returns {number} - Combined relevance score
 */
const calculateCombinedRelevance = (entity, fields, query) => {
  const scores = fields.map(field => {
    const value = entity[field];
    if (!value) return 0;
    return calculateRelevance(String(value), query);
  });

  // Return the highest score among all fields
  return Math.max(...scores, 0);
};

/**
 * Issue #1106: give one category its own time budget, so a slow collection
 * cannot starve the fast ones.
 *
 * THE BUG THIS REPLACES
 *
 * globalSearch raced `Promise.all(searchPromises)` against a single 5s timer.
 * `Promise.all` is all-or-nothing: when the timer won, the race rejected and
 * the handler moved straight to building the response. Categories that had
 * ALREADY resolved had assigned into `results`, but every category still
 * in flight never did — so one slow collection silently blanked the others.
 *
 * That is exactly the reported symptom: `GET /search?q=Toby` returned
 * `stakeholders: []` with `timedOut: true` while a real "Toby Morning"
 * existed, yet `q=Karsten` returned that stakeholder in 2.1s. Nothing is
 * slow about the stakeholders collection; it was collateral.
 *
 * Why "Toby" and not "Karsten": every category here fetches the WHOLE
 * collection and filters in JS (`Stakeholder.find(filter)` then
 * `.map().filter().sort()`), so cost scales with how many rows a term
 * matches, not with how many are returned. A common term matches far more
 * rows in the 13k-row investor-database, and that one category then spent the
 * shared budget on everyone's behalf.
 *
 * Making the underlying searches cheap means real indexed text search across
 * seven collections — a much larger change than this issue scopes, and one
 * that would still leave the starvation bug in place for whatever remained
 * slow. This fixes the starvation directly: each category settles on its own,
 * returning [] only for the category that actually ran out of time.
 *
 * Resolves rather than rejects on timeout, so callers need no catch and a
 * slow category simply contributes no rows.
 *
 * @param {string} name - Category name, for the timeout log line.
 * @param {Promise<Array>} promise - The category search already in flight.
 * @param {number} budgetMs - Milliseconds this category may take.
 * @returns {Promise<{rows: Array, timedOut: boolean}>}
 */
const settleWithinBudget = (name, promise, budgetMs) => {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[search] category '${name}' exceeded ${budgetMs}ms budget`);
      resolve({ rows: [], timedOut: true });
    }, budgetMs);
  });

  return Promise.race([
    promise
      // A category that THROWS must also not take the request down. Before
      // this, a rejection inside Promise.all rejected the race the same way a
      // timeout did, producing the identical silent-blanking behaviour.
      .then((rows) => ({ rows: Array.isArray(rows) ? rows : [], timedOut: false }))
      .catch((error) => {
        console.error(`[search] category '${name}' failed:`, error.message);
        return { rows: [], timedOut: false, failed: true };
      }),
    timeout
  ]).finally(() => clearTimeout(timer));
};

/**
 * Search stakeholders
 * @param {string} query - Search query
 * @param {number} limit - Result limit
 * @returns {Promise<Array>} - Search results with relevance scores
 */
const searchStakeholders = async (query, limit, companyId) => {
  try {
    const filter = {};
    if (companyId) filter.companyId = companyId;
    // Get all stakeholders (in production, this should use database text search)
    const stakeholders = await Stakeholder.find(filter);
    const lowerQuery = query.toLowerCase();

    // Filter and score
    const results = stakeholders
      .map(stakeholder => {
        const relevance = calculateCombinedRelevance(
          stakeholder,
          ['name', 'email', 'role'],
          query
        );
        return { ...stakeholder, relevance };
      })
      .filter(s => s.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map(s => ({
        id: stakeholderResultId(s),
        name: s.name,
        email: s.email,
        role: s.role,
        relevance: parseFloat(s.relevance.toFixed(2)),
        entityType: 'stakeholder'
      }));

    return results;
  } catch (error) {
    console.error('Error searching stakeholders:', error);
    return [];
  }
};

/**
 * Search documents using semantic search service
 * @param {string} query - Search query
 * @param {number} page - Page number
 * @param {number} pageSize - Page size
 * @returns {Promise<Array>} - Search results
 */
const searchDocuments = async (query, page, pageSize, companyId) => {
  try {
    const searchOptions = {
      pagination: {
        page,
        pageSize
      },
      filters: companyId ? { companyId } : {},
      minRelevance: 0,
      highlight: false,
      includeContent: false
    };

    const result = await SemanticSearchService.search(query, searchOptions);

    return result.results.map(doc => ({
      // Issue #1773: this site was already defensive, but preferred
      // `documentId` — the ONE key findDocumentById cannot resolve
      // (documentController.js:516,530 accept the stored `id` or `row_id`, and
      // createDocument writes no documentId at all). So it handed out a
      // present-but-dead id. Reordered to the keys the endpoint accepts.
      id: documentResultId(doc),
      name: doc.name,
      title: doc.title || doc.name,
      type: doc.category || doc.type,
      relevance: doc.relevance || doc.score || 0.5,
      entityType: 'document'
    }));
  } catch (error) {
    console.error('Error searching documents:', error);
    return [];
  }
};

/**
 * Search tasks
 * @param {string} query - Search query
 * @param {number} limit - Result limit
 * @returns {Promise<Array>} - Search results with relevance scores
 */
const searchTasks = async (query, limit, companyId) => {
  try {
    const filter = {};
    if (companyId) filter.companyId = companyId;
    const tasks = await Task.find(filter);

    const results = tasks
      .map(task => {
        const relevance = calculateCombinedRelevance(
          task,
          ['title', 'description'],
          query
        );
        return { ...task, relevance };
      })
      .filter(t => t.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map(t => ({
        id: taskResultId(t),
        title: t.title,
        description: t.description,
        status: t.status,
        assignee: t.assigneeId,
        relevance: parseFloat(t.relevance.toFixed(2)),
        entityType: 'task'
      }));

    return results;
  } catch (error) {
    console.error('Error searching tasks:', error);
    return [];
  }
};

/**
 * Search companies
 * @param {string} query - Search query
 * @param {number} limit - Result limit
 * @returns {Promise<Array>} - Search results with relevance scores
 */
const searchCompanies = async (query, limit, companyId) => {
  try {
    const filter = {};
    if (companyId) filter.companyId = companyId;
    const companies = await Company.find(filter);

    const results = companies
      .map(company => {
        const relevance = calculateCombinedRelevance(
          company,
          ['CompanyName', 'CompanyType'],
          query
        );
        return { ...company, relevance };
      })
      .filter(c => c.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map(c => ({
        id: companyResultId(c),
        name: c.CompanyName,
        type: c.CompanyType,
        relevance: parseFloat(c.relevance.toFixed(2)),
        entityType: 'company'
      }));

    return results;
  } catch (error) {
    console.error('Error searching companies:', error);
    return [];
  }
};

/**
 * Search share classes
 * @param {string} query - Search query
 * @param {number} limit - Result limit
 * @returns {Promise<Array>} - Search results with relevance scores
 */
const searchShareClasses = async (query, limit, companyId) => {
  try {
    const filter = {};
    if (companyId) filter.companyId = companyId;
    const shareClasses = await ShareClass.find(filter);

    const results = shareClasses
      .map(sc => {
        const relevance = calculateCombinedRelevance(
          sc,
          ['name', 'description'],
          query
        );
        return { ...sc, relevance };
      })
      .filter(sc => sc.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map(sc => ({
        id: shareClassResultId(sc),
        name: sc.name,
        description: sc.description,
        relevance: parseFloat(sc.relevance.toFixed(2)),
        entityType: 'share_class'
      }));

    return results;
  } catch (error) {
    console.error('Error searching share classes:', error);
    return [];
  }
};

/**
 * Search 409A valuations
 * @param {string} query - Search query
 * @param {number} limit - Result limit
 * @returns {Promise<Array>} - Search results with relevance scores
 */
const searchValuations = async (query, limit, companyId) => {
  try {
    // Check if find method exists (handle both ZeroDB and test mocks)
    if (typeof Valuation409A.find !== 'function') {
      console.warn('Valuation409A.find is not a function');
      return [];
    }

    const filter = {};
    if (companyId) filter.companyId = companyId;
    const valuations = await Valuation409A.find(filter);

    const results = valuations
      .map(val => {
        const firmName = val.valuationFirm?.name || '';
        const relevance = calculateCombinedRelevance(
          { firmName, notes: val.notes, reason: val.reason },
          ['firmName', 'notes', 'reason'],
          query
        );
        return { ...val, relevance };
      })
      .filter(v => v.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map(v => ({
        id: valuationResultId(v),
        valuationId: v.valuationId,
        firm: v.valuationFirm?.name,
        status: v.status,
        fairMarketValue: v.fairMarketValue,
        effectiveDate: v.effectiveDate,
        relevance: parseFloat(v.relevance.toFixed(2)),
        entityType: 'valuation'
      }));

    return results;
  } catch (error) {
    console.error('Error searching valuations:', error);
    return [];
  }
};

/**
 * Search messages/communications
 * @param {string} query - Search query
 * @param {number} limit - Result limit
 * @returns {Promise<Array>} - Search results with relevance scores
 */
const searchMessages = async (query, limit, companyId) => {
  try {
    const filter = {};
    if (companyId) filter.companyId = companyId;
    const messages = await Communication.find(filter);

    const results = messages
      .map(msg => {
        const relevance = calculateCombinedRelevance(
          msg,
          ['Content', 'Sender', 'Recipient'],
          query
        );
        return { ...msg, relevance };
      })
      .filter(m => m.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map(m => ({
        id: communicationResultId(m),
        content: m.Content?.substring(0, 100), // Truncate for preview
        sender: m.Sender,
        recipient: m.Recipient,
        type: m.MessageType,
        timestamp: m.Timestamp,
        relevance: parseFloat(m.relevance.toFixed(2)),
        entityType: 'message'
      }));

    return results;
  } catch (error) {
    console.error('Error searching messages:', error);
    return [];
  }
};

/**
 * Global search across all entity types
 * GET /api/v1/search
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const globalSearch = async (req, res) => {
  const startTime = Date.now();

  try {
    const { q, types, limit, offset } = req.query;
    const companyId = resolveTargetCompanyId(req);

    // Validate query parameter
    if (!q && q !== '') {
      return res.status(400).json({
        success: false,
        error: 'Query parameter "q" is required'
      });
    }

    const sanitizedQuery = sanitizeQuery(q);

    if (!q || sanitizedQuery.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Query parameter "q" cannot be empty'
      });
    }

    if (sanitizedQuery.length < CONFIG.MIN_QUERY_LENGTH) {
      return res.status(400).json({
        success: false,
        error: 'Query must be at least 2 characters long'
      });
    }

    if (sanitizedQuery.length > CONFIG.MAX_QUERY_LENGTH) {
      return res.status(400).json({
        success: false,
        error: 'Query cannot exceed 500 characters'
      });
    }


    // Parse and validate entity types
    let entityTypes = CONFIG.VALID_ENTITY_TYPES;
    if (types) {
      const requestedTypes = types.split(',').map(t => t.trim());
      const invalidTypes = requestedTypes.filter(t => !CONFIG.VALID_ENTITY_TYPES.includes(t));

      if (invalidTypes.length > 0) {
        return res.status(400).json({
          success: false,
          error: `Invalid entity type: ${invalidTypes[0]}. Valid types are: ${CONFIG.VALID_ENTITY_TYPES.join(', ')}`
        });
      }

      entityTypes = requestedTypes;
    }

    // Parse pagination parameters
    const resultLimit = Math.min(
      parseInt(limit, 10) || CONFIG.DEFAULT_LIMIT,
      CONFIG.MAX_LIMIT
    );
    const resultOffset = parseInt(offset, 10) || CONFIG.DEFAULT_OFFSET;

    // A caller with no company scope must match nothing. Each per-entity search
    // below builds its filter as `if (companyId) filter.companyId = companyId`,
    // so a falsy companyId there produced an UNCONSTRAINED search across every
    // company — confirmed live returning another tenant's stakeholders and
    // their email addresses to a newly self-registered account (see #834).
    // Placed after request validation so malformed requests still get their
    // 400, and the response mirrors the normal empty-result shape.
    if (!companyId) {
      return res.status(200).json({
        success: true,
        query: sanitizedQuery,
        results: entityTypes.reduce((acc, t) => ({ ...acc, [t]: [] }), {}),
        totalResults: 0,
        metadata: {
          limit: resultLimit,
          offset: resultOffset,
          searchTimeMs: Date.now() - startTime,
          timedOut: false,
          // #1106: keep the metadata shape identical on every path, so a
          // caller reading `timedOutCategories` never finds it undefined.
          timedOutCategories: []
        }
      });
    }

    // Perform searches for each entity type.
    //
    // Issue #1106: each category now gets its OWN budget via
    // settleWithinBudget, instead of all seven racing one shared 5s timer
    // through Promise.all. See that helper for why the shared timer silently
    // blanked the fast categories.
    const results = {};
    const timedOutCategories = [];

    const page = Math.floor(resultOffset / resultLimit) + 1;

    // One table: the category name, and how to start its search. Replaces
    // seven near-identical if/push blocks, so the budget cannot be applied to
    // six of them and forgotten on the seventh — the drift #984 documents.
    const CATEGORY_SEARCHES = {
      stakeholders: () => searchStakeholders(sanitizedQuery, resultLimit, companyId),
      documents: () => searchDocuments(sanitizedQuery, page, resultLimit, companyId),
      tasks: () => searchTasks(sanitizedQuery, resultLimit, companyId),
      companies: () => searchCompanies(sanitizedQuery, resultLimit, companyId),
      share_classes: () => searchShareClasses(sanitizedQuery, resultLimit, companyId),
      valuations: () => searchValuations(sanitizedQuery, resultLimit, companyId),
      messages: () => searchMessages(sanitizedQuery, resultLimit, companyId)
    };

    const requested = entityTypes.filter((t) => CATEGORY_SEARCHES[t]);

    // Still started concurrently — the fix is to the WAITING, not the issuing.
    const settled = await Promise.all(
      requested.map((name) =>
        settleWithinBudget(name, CATEGORY_SEARCHES[name](), CONFIG.CATEGORY_TIMEOUT_MS)
          .then((outcome) => ({ name, ...outcome }))
      )
    );

    for (const { name, rows, timedOut } of settled) {
      results[name] = rows;
      if (timedOut) timedOutCategories.push(name);
    }

    // Calculate total results
    const totalResults = Object.values(results).reduce(
      (sum, arr) => sum + (arr?.length || 0),
      0
    );

    // Calculate search time
    const searchTimeMs = Date.now() - startTime;

    // Set response headers
    res.set('X-Search-Time-Ms', searchTimeMs.toString());
    res.set('X-Total-Count', totalResults.toString());

    return res.status(200).json({
      success: true,
      query: sanitizedQuery,
      results,
      totalResults,
      metadata: {
        limit: resultLimit,
        offset: resultOffset,
        searchTimeMs,
        // Issue #1106: derived from what ACTUALLY timed out, not from elapsed
        // wall time. The old `searchTimeMs >= SEARCH_TIMEOUT_MS` was both
        // over- and under-inclusive: a request finishing in 5001ms with every
        // category complete was flagged as timed out, while a request where a
        // category was starved but the whole thing came back in 4.9s was not.
        timedOut: timedOutCategories.length > 0,
        // Which ones, so a caller can say "documents may be incomplete"
        // rather than distrusting the whole result set. The frontend banner
        // this issue mentions can now name the affected category.
        timedOutCategories
      }
    });

  } catch (error) {
    console.error('Global search error:', error);

    // Don't expose internal error details in production
    const errorMessage = process.env.NODE_ENV === 'production'
      ? 'An error occurred while processing your search request'
      : error.message;

    return res.status(500).json({
      success: false,
      error: errorMessage
    });
  }
};

/**
 * Get search suggestions for autocomplete
 * GET /api/v1/search/suggestions
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getSearchSuggestions = async (req, res) => {
  try {
    const { q } = req.query;

    // Validate query parameter
    if (!q) {
      return res.status(400).json({
        success: false,
        error: 'Query parameter "q" is required'
      });
    }

    const sanitizedQuery = sanitizeQuery(q);
    const companyId = resolveTargetCompanyId(req);
    const limit = 10; // Fixed limit for suggestions

    // A caller with no company scope must match nothing — an empty filter here
    // searched every company and leaked other tenants' stakeholder names (#834).
    if (!companyId) {
      return res.status(200).json({ success: true, suggestions: [] });
    }

    const companyFilter = { companyId };

    // Get suggestions from multiple sources
    const [stakeholders, companies, tasks, documents] = await Promise.all([
      Stakeholder.find(companyFilter).then(all =>
        all.filter(s =>
          s.name?.toLowerCase().includes(sanitizedQuery.toLowerCase())
        ).slice(0, 3)
      ).catch(() => []),

      Company.find(companyFilter).then(all =>
        all.filter(c =>
          c.CompanyName?.toLowerCase().includes(sanitizedQuery.toLowerCase())
        ).slice(0, 3)
      ).catch(() => []),

      Task.find(companyFilter).then(all =>
        all.filter(t =>
          t.title?.toLowerCase().includes(sanitizedQuery.toLowerCase())
        ).slice(0, 2)
      ).catch(() => []),

      Document.find(companyFilter).then(all =>
        all.filter(d =>
          d.name?.toLowerCase().includes(sanitizedQuery.toLowerCase())
        ).slice(0, 2)
      ).catch(() => [])
    ]);

    // Build suggestions array
    const suggestions = [
      ...stakeholders.map(s => ({
        text: s.name,
        type: 'stakeholder',
        entityType: 'stakeholder',
        id: stakeholderResultId(s)
      })),
      ...companies.map(c => ({
        text: c.CompanyName,
        type: 'company',
        entityType: 'company',
        id: companyResultId(c)
      })),
      ...tasks.map(t => ({
        text: t.title,
        type: 'task',
        entityType: 'task',
        id: taskResultId(t)
      })),
      ...documents.map(d => ({
        text: d.name,
        type: 'document',
        entityType: 'document',
        id: documentResultId(d)
      }))
    ].slice(0, limit);

    return res.status(200).json({
      success: true,
      suggestions
    });

  } catch (error) {
    console.error('Get suggestions error:', error);

    return res.status(500).json({
      success: false,
      error: 'Failed to get search suggestions'
    });
  }
};

module.exports = {
  globalSearch,
  getSearchSuggestions
};
