/**
 * Agent Memory Controller
 *
 * [Feature] Issue #27: Implement agent memory for AI features
 * Handles HTTP requests for agent memory operations
 */

const agentMemoryService = require('../services/agentMemoryService');
const { isValidObjectId } = require('../utils/inputSanitizer');
const {
  resolveTargetCompanyId,
  isPlatformRole,
  stripTenancyFields,
} = require('../middleware/companyScope');

/**
 * Issue #1040: agent memory IS tenant data, and `companyId` selects which
 * tenant's store you touch.
 *
 * I checked whether a company check was even the right control here before
 * adding one — agent memory could plausibly be keyed per-agent or per-user, in
 * which case a company filter would be the wrong axis entirely (the mistake
 * avoided on Mercury's userId-scoped reads, and on the accountant marketplace
 * queue in #1089). It is not. agentMemoryService.buildNamespace reads:
 *
 *     if (companyId) namespace = DEFAULT_NAMESPACE + '_' + companyId;
 *
 * so a client-supplied companyId picks the NAMESPACE the memory is read from or
 * written into. Passing another tenant's id reads their agent memory, and
 * WRITING with it plants content inside their namespace — which an AI feature
 * then recalls as its own context. That is worse than a read leak: it is
 * context injection into another tenant's agent.
 *
 * All 14 routes are gated hasRole(['super_admin','admin']), which mattered
 * before #1007 and does not now: `admin` is company-scoped as of d29647d, so a
 * plain admin at any company could reach every company's store. A role gate
 * proves the caller is an admin SOMEWHERE, never HERE.
 *
 * resolveTargetCompanyId honours a client-supplied target for platform callers
 * only; everyone else is pinned to their JWT company. A caller with no company
 * resolves to null, which buildNamespace treats as "fall back to the user or
 * agent namespace" — correct, since that is a genuinely non-company-scoped
 * store rather than an unfiltered one.
 *
 * ---------------------------------------------------------------------------
 * Issue #1040, remaining half. The pass above reached four handlers —
 * storeMemory, getMemories, getCorpusMemories, getCorpusStats — and stopped.
 * These nine were left exactly as reported:
 *
 *   pinMemory, unpinMemory, addTags, removeTags, updateMemory
 *       by-ID mutators on a bare memoryId
 *   searchMemories, getMemoryAnalytics, getPinnedMemories
 *       keyed on agentId, which is NOT a tenancy boundary — several companies
 *       can share one agent
 *   deleteMemories
 *       the bulk delete, filtered on agentId/type only
 *   storeMemoriesBatch
 *       honoured a client-supplied per-item companyId, because only the
 *       single-item storeMemory was pinned
 *
 * The enforcement point is the SERVICE, not this file. getMemoryById and
 * deleteMemories both call `listMemory(null, null, 'system', …)` — a global
 * list across every tenant — then select by id. A check here on top of that
 * would still have performed the cross-tenant read before refusing. So the
 * expected company is threaded INTO those service methods (#1063's
 * _assertWebhookCompany shape), and a mismatch returns null so each caller's
 * existing "Memory not found" branch becomes the refusal — which also gives
 * 404-not-403 for free, the right answer when memoryIds are uuids.
 *
 * A scoped caller is REQUIRED on the destructive and write paths rather than
 * falling through with null: null means "no company filter", and on
 * deleteMemories that is the difference between deleting your own corpus and
 * deleting everyone's (#1033/#1146).
 */

/**
 * The company a non-platform caller is confined to, or null for a platform
 * role (meaning "no filter" — deliberately cross-tenant).
 *
 * Returns undefined when the caller has no usable scope at all, which callers
 * on write/destructive paths must refuse rather than treat as "no filter".
 */
const scopeFor = (req) => {
  if (isPlatformRole(req.user?.role)) return null;
  return resolveTargetCompanyId(req) || undefined;
};

const SCOPE_DENIED = { error: 'Access denied: no company scope for this request' };

const storeMemory = async (req, res) => {
  try {
    const { agentId, content, type, tags, ttl, sessionId, category } = req.body;
    if (!agentId) return res.status(400).json({ error: 'Agent ID is required' });
    if (!content) return res.status(400).json({ error: 'Content is required' });

    // Validation first, so a malformed body still answers 400 rather than 403.
    // The company is resolved server-side: a client value here would choose
    // which tenant's namespace the memory is PLANTED in.
    const companyId = resolveTargetCompanyId(req);

    const memoryData = { agentId, content, type, tags, companyId, ttl, sessionId, category, userId: req.user?.userId };
    const result = await agentMemoryService.storeMemory(memoryData);
    return res.status(201).json(result);
  } catch (error) {
    console.error('Store memory error:', error);
    return res.status(500).json({ error: 'Failed to store memory: ' + error.message });
  }
};

const getMemories = async (req, res) => {
  try {
    const { agentId, userId, type, tags, page, pageSize, pinnedFirst } = req.query;
    if (!agentId) return res.status(400).json({ error: 'Agent ID is required' });

    // Resolved server-side: a client companyId here selects which tenant's
    // namespace is read. `userId` stays client-supplied on purpose — it
    // narrows WITHIN the resolved namespace rather than selecting one, so it
    // cannot cross a tenant boundary once the namespace is pinned.
    const companyId = resolveTargetCompanyId(req);

    const options = {
      agentId, userId, companyId, type,
      page: page ? parseInt(page, 10) : 1,
      pageSize: pageSize ? parseInt(pageSize, 10) : 20,
      pinnedFirst: pinnedFirst === 'true'
    };
    if (tags) options.tags = tags.split(',').map(t => t.trim());

    const result = await agentMemoryService.getMemories(options);
    res.set('X-Total-Count', String(result.totalCount || 0));
    return res.status(200).json(result);
  } catch (error) {
    console.error('Get memories error:', error);
    return res.status(500).json({ error: 'Failed to retrieve memories: ' + error.message });
  }
};

const searchMemories = async (req, res) => {
  try {
    const { query, agentId, type, limit, minRelevance } = req.body;
    if (!query || query.trim().length === 0) return res.status(400).json({ error: 'Query is required' });
    if (!agentId) return res.status(400).json({ error: 'Agent ID is required' });

    // The search namespace is built from agentId alone, and agentId is not a
    // tenancy boundary, so the vector search spanned every tenant that shares
    // the agent — returning their memory CONTENT inline, ordered by relevance.
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const options = { agentId, companyId: scope, type, limit: limit ? parseInt(limit, 10) : 10, minRelevance: minRelevance || 0 };
    const result = await agentMemoryService.searchMemories(query, options);
    res.set('X-Search-Time-Ms', String(result.searchTimeMs || 0));
    return res.status(200).json(result);
  } catch (error) {
    console.error('Search memories error:', error);
    return res.status(500).json({ error: 'Failed to search memories: ' + error.message });
  }
};

const pinMemory = async (req, res) => {
  try {
    const { memoryId } = req.params;
    if (!memoryId) return res.status(400).json({ error: 'Memory ID is required' });
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await agentMemoryService.pinMemory(memoryId, scope);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Pin memory error:', error);
    if (error.message.includes('not found')) return res.status(404).json({ error: 'Memory not found' });
    return res.status(500).json({ error: 'Failed to pin memory: ' + error.message });
  }
};

const unpinMemory = async (req, res) => {
  try {
    const { memoryId } = req.params;
    if (!memoryId) return res.status(400).json({ error: 'Memory ID is required' });
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await agentMemoryService.unpinMemory(memoryId, scope);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Unpin memory error:', error);
    if (error.message.includes('not found')) return res.status(404).json({ error: 'Memory not found' });
    return res.status(500).json({ error: 'Failed to unpin memory: ' + error.message });
  }
};

const addTags = async (req, res) => {
  try {
    const { memoryId } = req.params;
    const { tags } = req.body;
    if (!memoryId) return res.status(400).json({ error: 'Memory ID is required' });
    if (!Array.isArray(tags)) return res.status(400).json({ error: 'Tags must be an array' });
    if (tags.length === 0) return res.status(400).json({ error: 'At least one tag is required' });
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await agentMemoryService.addTags(memoryId, tags, scope);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Add tags error:', error);
    if (error.message.includes('not found')) return res.status(404).json({ error: 'Memory not found' });
    return res.status(500).json({ error: 'Failed to add tags: ' + error.message });
  }
};

const removeTags = async (req, res) => {
  try {
    const { memoryId } = req.params;
    const { tags } = req.body;
    if (!memoryId) return res.status(400).json({ error: 'Memory ID is required' });
    if (!Array.isArray(tags) || tags.length === 0) return res.status(400).json({ error: 'Tags array is required' });
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await agentMemoryService.removeTags(memoryId, tags, scope);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Remove tags error:', error);
    if (error.message.includes('not found')) return res.status(404).json({ error: 'Memory not found' });
    return res.status(500).json({ error: 'Failed to remove tags: ' + error.message });
  }
};

const getMemoryAnalytics = async (req, res) => {
  try {
    const { agentId, startDate, endDate } = req.query;
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    // Aggregate but not anonymous: topTags returns the actual tag strings,
    // which are user-authored and routinely name projects, customers and deals.
    const options = { agentId, companyId: scope };
    if (startDate && endDate) options.dateRange = { start: new Date(startDate), end: new Date(endDate) };
    const result = await agentMemoryService.getMemoryAnalytics(options);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Get memory analytics error:', error);
    return res.status(500).json({ error: 'Failed to get memory analytics: ' + error.message });
  }
};

const getCorpusMemories = async (req, res) => {
  try {
    const { companyId } = req.params;
    if (!isValidObjectId(companyId)) return res.status(400).json({ error: 'Invalid company ID format' });

    // Issue #1040: the company arrived as a PATH PARAM, which the global gate
    // cannot read at all — req.params is empty when app.use('/api/v1') runs
    // (#1050) — so there was no mitigating control. isValidObjectId checks the
    // SHAPE of the id, never the caller's right to it: a well-formed id for
    // another tenant passed cleanly.
    //
    // resolveTargetCompanyId is not used here because it does not read params;
    // on a path-param route it returns null for a platform caller with no
    // company of their own, which would refuse the one role meant to cross
    // companies (the bug my #1093 fix had, caught by its test).
    if (!isPlatformRole(req.user?.role)) {
      const callerCompanyId = req.user?.companyId;
      if (!callerCompanyId || String(companyId) !== String(callerCompanyId)) {
        // 404 rather than 403, so a foreign company id is indistinguishable
        // from one with no corpus.
        return res.status(404).json({ error: 'Corpus not found' });
      }
    }

    const result = await agentMemoryService.getCorpusMemories(companyId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Get corpus memories error:', error);
    return res.status(500).json({ error: 'Failed to get corpus memories: ' + error.message });
  }
};

const getCorpusStats = async (req, res) => {
  try {
    const { companyId } = req.params;
    if (!isValidObjectId(companyId)) return res.status(400).json({ error: 'Invalid company ID format' });

    // Issue #1040: the company arrived as a PATH PARAM, which the global gate
    // cannot read at all — req.params is empty when app.use('/api/v1') runs
    // (#1050) — so there was no mitigating control. isValidObjectId checks the
    // SHAPE of the id, never the caller's right to it: a well-formed id for
    // another tenant passed cleanly.
    //
    // resolveTargetCompanyId is not used here because it does not read params;
    // on a path-param route it returns null for a platform caller with no
    // company of their own, which would refuse the one role meant to cross
    // companies (the bug my #1093 fix had, caught by its test).
    if (!isPlatformRole(req.user?.role)) {
      const callerCompanyId = req.user?.companyId;
      if (!callerCompanyId || String(companyId) !== String(callerCompanyId)) {
        // 404 rather than 403, so a foreign company id is indistinguishable
        // from one with no corpus.
        return res.status(404).json({ error: 'Corpus not found' });
      }
    }

    const result = await agentMemoryService.getCorpusStats(companyId);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Get corpus stats error:', error);
    return res.status(500).json({ error: 'Failed to get corpus stats: ' + error.message });
  }
};

const getPinnedMemories = async (req, res) => {
  try {
    const { agentId } = req.query;
    if (!agentId) return res.status(400).json({ error: 'Agent ID is required' });
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await agentMemoryService.getPinnedMemories(agentId, scope);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Get pinned memories error:', error);
    return res.status(500).json({ error: 'Failed to get pinned memories: ' + error.message });
  }
};

const updateMemory = async (req, res) => {
  try {
    const { memoryId } = req.params;
    const { content, metadata } = req.body;
    if (!memoryId) return res.status(400).json({ error: 'Memory ID is required' });
    if (!content && !metadata) return res.status(400).json({ error: 'At least content or metadata must be provided' });
    const updates = {};
    if (content) updates.content = content;
    // Issue #1627: `metadata` went into the write verbatim, and
    // agentMemoryService.updateMemoryMetadata merges it over the stored
    // `memory_metadata` — which is exactly where getMemoryById reads
    // `company_id` from (agentMemoryService.js:340). So a caller acting on
    // their OWN memory, with the ownership check passing honestly, could
    // rewrite that field and MOVE the memory into another tenant's corpus.
    // Self-legitimising like #1207: afterwards every scope check agrees the
    // mover owns it and the rightful owner is refused.
    //
    // The strip has to be applied to the INNER object, not the request body.
    // stripTenancyFields is depth-1 only, so stripping `req.body` is a
    // complete no-op for a nested payload — measured. That is the same root
    // cause as #1596 (file tenancy at metadata.metadata.companyId), whose fix
    // was endpoint-local and did not change the primitive. This follows
    // documentAuditController.js:550, which already does it the right way.
    //
    // `company_id` (snake_case) is the spelling that actually retenants, since
    // the read path keys on it; it is in COMPANY_ID_ALIASES, so the shared
    // helper covers it once pointed at the right object. Passing req.user
    // keeps a platform caller able to move a memory deliberately.
    if (metadata) updates.metadata = stripTenancyFields(metadata, req.user);
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);
    const result = await agentMemoryService.updateMemory(memoryId, updates, scope);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Update memory error:', error);
    if (error.message.includes('not found')) return res.status(404).json({ error: 'Memory not found' });
    return res.status(500).json({ error: 'Failed to update memory: ' + error.message });
  }
};

const storeMemoriesBatch = async (req, res) => {
  try {
    const { memories } = req.body;
    if (!Array.isArray(memories)) return res.status(400).json({ error: 'Memories must be an array' });
    if (memories.length === 0) return res.status(400).json({ error: 'At least one memory is required' });
    // Only the single-item storeMemory was pinned, so each batch ENTRY still
    // carried a client-supplied companyId that the service trusted verbatim —
    // and companyId selects the namespace a memory is planted in, so a batch
    // was a bulk context-injection primitive into any tenant's agent.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(403).json(SCOPE_DENIED);

    const memoriesWithUser = memories.map(m => ({
      // Strip every tenancy alias so no second company field survives (#1161).
      ...stripTenancyFields(m),
      companyId,
      userId: req.user?.userId,
    }));
    const results = await agentMemoryService.storeMemoriesBatch(memoriesWithUser);
    return res.status(201).json(results);
  } catch (error) {
    console.error('Store memories batch error:', error);
    return res.status(500).json({ error: 'Failed to store memories: ' + error.message });
  }
};

const deleteMemories = async (req, res) => {
  try {
    const { agentId, type } = req.body;
    if (!agentId && !type) return res.status(400).json({ error: 'At least agentId or type filter is required' });
    // The destructive one. A null companyId means "no filter" in the service,
    // which here is the difference between deleting your own corpus and
    // deleting every tenant's — so a scopeless caller is refused outright
    // rather than falling through (#1033/#1146).
    const scope = scopeFor(req);
    if (scope === undefined) return res.status(403).json(SCOPE_DENIED);

    const filter = {};
    if (agentId) filter.agentId = agentId;
    if (type) filter.type = type;
    if (scope) filter.companyId = scope;
    const result = await agentMemoryService.deleteMemories(filter);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Delete memories error:', error);
    return res.status(500).json({ error: 'Failed to delete memories: ' + error.message });
  }
};

module.exports = {
  storeMemory, getMemories, searchMemories, pinMemory, unpinMemory,
  addTags, removeTags, getMemoryAnalytics, getCorpusMemories, getCorpusStats,
  getPinnedMemories, updateMemory, storeMemoriesBatch, deleteMemories
};
