/**
 * Issue #1040, remaining half. #1129/PR #1144 scoped four handlers —
 * storeMemory, getMemories, getCorpusMemories, getCorpusStats — and the rest of
 * the file was left as reported. These are the handlers that fix did not reach:
 *
 *   pinMemory, unpinMemory, addTags, removeTags, updateMemory
 *       by-ID mutators, keyed off a bare memoryId
 *   searchMemories, getMemoryAnalytics, getPinnedMemories
 *       keyed off agentId only, no company axis at all
 *   deleteMemories
 *       the bulk delete this issue's title names; filtered on agentId/type only
 *   storeMemoriesBatch
 *       honours a client-supplied per-item companyId, because only the
 *       single-item storeMemory was pinned
 *
 * WHY THE FIX HAS TO REACH THE SERVICE, NOT JUST THE CONTROLLER
 *
 * agentMemoryService.getMemoryById runs
 *
 *     zerodbService.listMemory(null, null, 'system', 0, 1000)
 *
 * — a global list across every tenant — then finds by memoryId alone.
 * deleteMemories does the same. So a controller-level check added on top would
 * still leave a cross-tenant READ underneath it: the victim's row is fetched,
 * and only then refused. The expected company is therefore threaded INTO the
 * service, the way #1063's _assertWebhookCompany did for webhooks, so the
 * boundary is enforced where the data is selected.
 *
 * WHY companyId IS THE RIGHT AXIS HERE
 *
 * Established by #1129 and unchanged: buildNamespace reads
 * `if (companyId) namespace = DEFAULT_NAMESPACE + '_' + companyId`, so
 * companyId picks the NAMESPACE memory is read from and written into. A
 * cross-tenant write plants content inside another tenant's namespace which an
 * AI feature then recalls as its own context — context injection, not merely a
 * read leak.
 *
 * Every mutation case asserts the WRITE DID NOT HAPPEN, not just the status
 * code: a handler that 404s after the row was already overwritten has still
 * overwritten it.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService');
jest.mock('../../services/vectorService');

const zerodbService = require('../../services/zerodbService');
const vectorService = require('../../services/vectorService');
const controller = require('../../controllers/agentMemoryController');
const agentMemoryService = require('../../services/agentMemoryService');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';
const AGENT = 'agent-shared';
const MEM_OWN = 'mem-own-1';
const MEM_VICTIM = 'mem-victim-1';

const admin = { userId: 'u-admin', role: 'admin', companyId: OWN };
const platform = { userId: 'u-super', role: 'super_admin', companyId: OWN };
const scopeless = { userId: 'u-nos', role: 'admin', companyId: null };

/** A raw ZeroDB memory row, in the shape listMemory returns. */
const row = (memoryId, companyId, extra = {}) => ({
  id: memoryId,
  content: JSON.stringify({ content: `content of ${memoryId}`, type: 'general', tags: ['t1'] }),
  created_at: '2026-01-01T00:00:00.000Z',
  memory_metadata: {
    memory_id: memoryId,
    company_id: companyId,
    agent_id: AGENT,
    user_id: 'someone',
    type: 'general',
    tags: ['t1'],
    pinned: false,
    created_at: '2026-01-01T00:00:00.000Z',
    ...extra,
  },
});

const OWN_ROW = () => row(MEM_OWN, OWN);
const VICTIM_ROW = () => row(MEM_VICTIM, VICTIM);

function build(user, { params = {}, body = {}, query = {} } = {}) {
  const req = { user, params, body, query };
  const res = {
    statusCode: null,
    payload: null,
    headers: {},
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
    set(k, v) { this.headers[k] = v; return this; },
  };
  return { req, res };
}

/** Nothing was written back to the store. */
function expectNoWrite() {
  expect(zerodbService.storeMemory).not.toHaveBeenCalled();
  expect(zerodbService.upsertVector).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  // The store holds one row per tenant, both on the same agent — the realistic
  // case, since agentId is not a tenancy boundary.
  zerodbService.listMemory = jest.fn().mockResolvedValue([OWN_ROW(), VICTIM_ROW()]);
  zerodbService.storeMemory = jest.fn().mockResolvedValue({});
  zerodbService.upsertVector = jest.fn().mockResolvedValue({});
  zerodbService.searchVectors = jest.fn().mockResolvedValue({ vectors: [] });
  vectorService.generateEmbedding = jest.fn().mockResolvedValue([0.1, 0.2]);
});

describe('#1040 by-ID mutators refuse another tenant\'s memory', () => {
  const mutators = [
    ['pinMemory', {}],
    ['unpinMemory', {}],
    ['addTags', { tags: ['injected'] }],
    ['removeTags', { tags: ['t1'] }],
    ['updateMemory', { content: 'overwritten by an outsider' }],
  ];

  describe.each(mutators)('%s', (handler, body) => {
    it('refuses the victim\'s memory, and writes nothing', async () => {
      const { req, res } = build(admin, { params: { memoryId: MEM_VICTIM }, body });

      await controller[handler](req, res);

      expect([403, 404]).toContain(res.statusCode);
      expectNoWrite();
    });

    it('still acts on the caller\'s own memory', async () => {
      const { req, res } = build(admin, { params: { memoryId: MEM_OWN }, body });

      await controller[handler](req, res);

      expect(res.statusCode).toBe(200);
      expect(zerodbService.storeMemory).toHaveBeenCalled();
    });

    it('404s for a memory that does not exist at all', async () => {
      const { req, res } = build(admin, { params: { memoryId: 'mem-nope' }, body });

      await controller[handler](req, res);

      expect(res.statusCode).toBe(404);
      expectNoWrite();
    });

    it('lets a platform role act across tenants', async () => {
      const { req, res } = build(platform, { params: { memoryId: MEM_VICTIM }, body });

      await controller[handler](req, res);

      expect(res.statusCode).toBe(200);
    });

    it('refuses a scopeless caller (#970)', async () => {
      const { req, res } = build(scopeless, { params: { memoryId: MEM_VICTIM }, body });

      await controller[handler](req, res);

      expect([403, 404]).toContain(res.statusCode);
      expectNoWrite();
    });
  });

  it('updateMemory does not plant a vector in the victim\'s namespace', async () => {
    const { req, res } = build(admin, {
      params: { memoryId: MEM_VICTIM },
      body: { content: 'injected context' },
    });

    await controller.updateMemory(req, res);

    // The namespace is derived from the memory's OWN companyId, so an
    // unrefused update would upsert a vector into VICTIM's namespace — the
    // context-injection path, not just a metadata write.
    expect(zerodbService.upsertVector).not.toHaveBeenCalled();
  });
});

describe('#1040 deleteMemories is company-scoped (the bulk delete in the title)', () => {
  it('does not soft-delete another tenant\'s rows', async () => {
    const { req, res } = build(admin, { body: { agentId: AGENT } });

    await controller.deleteMemories(req, res);

    // Whatever it deleted, none of it may be the victim's row.
    for (const call of zerodbService.storeMemory.mock.calls) {
      const [, id, , , metadata] = call;
      expect(id).not.toBe(MEM_VICTIM);
      if (metadata) expect(metadata.company_id).not.toBe(VICTIM);
    }
  });

  it('still deletes the caller\'s own rows', async () => {
    const { req, res } = build(admin, { body: { agentId: AGENT } });

    await controller.deleteMemories(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.deletedCount).toBe(1);
  });

  it('refuses a scopeless caller rather than deleting every tenant\'s corpus', async () => {
    const { req, res } = build(scopeless, { body: { agentId: AGENT } });

    await controller.deleteMemories(req, res);

    expect(res.statusCode).toBe(403);
    expect(zerodbService.storeMemory).not.toHaveBeenCalled();
  });

  it('lets a platform role delete across tenants', async () => {
    const { req, res } = build(platform, { body: { agentId: AGENT } });

    await controller.deleteMemories(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.deletedCount).toBe(2);
  });

  it('still honours the type filter within the caller\'s company', async () => {
    zerodbService.listMemory.mockResolvedValue([
      row('m1', OWN, { type: 'episodic' }),
      row('m2', OWN, { type: 'general' }),
      row('m3', VICTIM, { type: 'episodic' }),
    ]);
    const { req, res } = build(admin, { body: { agentId: AGENT, type: 'episodic' } });

    await controller.deleteMemories(req, res);

    expect(res.payload.deletedCount).toBe(1);
  });

  it('still requires at least one filter', async () => {
    const { req, res } = build(admin, { body: {} });

    await controller.deleteMemories(req, res);

    expect(res.statusCode).toBe(400);
    expect(zerodbService.storeMemory).not.toHaveBeenCalled();
  });
});

describe('#1040 agentId-only reads gain a company axis', () => {
  it('getMemoryAnalytics does not count another tenant\'s memories', async () => {
    const { req, res } = build(admin, { query: { agentId: AGENT } });

    await controller.getMemoryAnalytics(req, res);

    expect(res.statusCode).toBe(200);
    // Two rows exist on this agent, one per tenant. Only the caller's counts.
    expect(res.payload.totalMemories).toBe(1);
  });

  it('getMemoryAnalytics does not leak another tenant\'s tags', async () => {
    zerodbService.listMemory.mockResolvedValue([
      row('m1', OWN, { tags: ['mine'] }),
      row('m2', VICTIM, { tags: ['confidential-project-name'] }),
    ]);
    const { req, res } = build(admin, { query: { agentId: AGENT } });

    await controller.getMemoryAnalytics(req, res);

    const tags = res.payload.topTags.map(t => t.tag);
    expect(tags).toContain('mine');
    expect(tags).not.toContain('confidential-project-name');
  });

  it('getPinnedMemories does not return another tenant\'s pinned memories', async () => {
    zerodbService.listMemory.mockResolvedValue([
      row('m1', OWN, { pinned: true }),
      row('m2', VICTIM, { pinned: true }),
    ]);
    const { req, res } = build(admin, { query: { agentId: AGENT } });

    await controller.getPinnedMemories(req, res);

    expect(res.statusCode).toBe(200);
    for (const m of res.payload.memories) {
      expect(m.companyId).toBe(OWN);
    }
    expect(res.payload.memories).toHaveLength(1);
  });

  it('searchMemories does not return another tenant\'s semantic matches', async () => {
    zerodbService.searchVectors.mockResolvedValue({
      vectors: [
        { vector_metadata: { memory_id: 'm1', company_id: OWN, agent_id: AGENT }, document: 'mine', similarity_score: 0.9 },
        { vector_metadata: { memory_id: 'm2', company_id: VICTIM, agent_id: AGENT }, document: 'theirs', similarity_score: 0.95 },
      ],
    });
    const { req, res } = build(admin, { body: { query: 'anything', agentId: AGENT } });

    await controller.searchMemories(req, res);

    expect(res.statusCode).toBe(200);
    for (const m of res.payload.memories) {
      expect(m.companyId).toBe(OWN);
    }
    // The victim's row scored HIGHER, so a relevance-ordered result without a
    // company filter would have returned it first.
    expect(res.payload.memories.map(m => m.content)).not.toContain('theirs');
  });

  it('searchMemories still returns the caller\'s own matches', async () => {
    zerodbService.searchVectors.mockResolvedValue({
      vectors: [
        { vector_metadata: { memory_id: 'm1', company_id: OWN, agent_id: AGENT }, document: 'mine', similarity_score: 0.9 },
      ],
    });
    const { req, res } = build(admin, { body: { query: 'anything', agentId: AGENT } });

    await controller.searchMemories(req, res);

    expect(res.payload.memories).toHaveLength(1);
  });

  it('a platform role still sees across tenants on analytics', async () => {
    const { req, res } = build(platform, { query: { agentId: AGENT } });

    await controller.getMemoryAnalytics(req, res);

    expect(res.payload.totalMemories).toBe(2);
  });

  it('keeps the existing 400 on getPinnedMemories without an agentId', async () => {
    const { req, res } = build(admin, { query: {} });

    await controller.getPinnedMemories(req, res);

    expect(res.statusCode).toBe(400);
  });
});

describe('#1040 storeMemoriesBatch pins tenancy per item', () => {
  it('ignores a client-supplied companyId on each batch entry', async () => {
    const { req, res } = build(admin, {
      body: {
        memories: [
          { agentId: AGENT, content: 'a', companyId: VICTIM },
          { agentId: AGENT, content: 'b', companyId: VICTIM },
        ],
      },
    });

    await controller.storeMemoriesBatch(req, res);

    expect(zerodbService.storeMemory).toHaveBeenCalledTimes(2);
    for (const [namespace, , , , metadata] of zerodbService.storeMemory.mock.calls) {
      // buildNamespace is keyed on companyId, so the namespace is the real
      // assertion: a victim companyId would have written into their namespace.
      expect(String(namespace)).not.toContain(VICTIM);
      if (metadata) expect(metadata.company_id).not.toBe(VICTIM);
    }
  });

  it('refuses a scopeless caller rather than honouring the body', async () => {
    const { req, res } = build(scopeless, {
      body: { memories: [{ agentId: AGENT, content: 'a', companyId: VICTIM }] },
    });

    await controller.storeMemoriesBatch(req, res);

    expect(res.statusCode).toBe(403);
    expect(zerodbService.storeMemory).not.toHaveBeenCalled();
  });

  it('strips tenancy aliases too (#1161)', async () => {
    const { req, res } = build(admin, {
      body: {
        memories: [{
          agentId: AGENT, content: 'a',
          companyId: VICTIM, company_id: VICTIM, ownerCompany: VICTIM,
          ownerCompanyId: VICTIM, parentCompanyId: VICTIM, ParentCompanyID: VICTIM,
        }],
      },
    });

    await controller.storeMemoriesBatch(req, res);

    const [namespace] = zerodbService.storeMemory.mock.calls[0];
    expect(String(namespace)).not.toContain(VICTIM);
  });

  it('still stores a legitimate batch', async () => {
    const { req, res } = build(admin, {
      body: { memories: [{ agentId: AGENT, content: 'a' }, { agentId: AGENT, content: 'b' }] },
    });

    await controller.storeMemoriesBatch(req, res);

    expect(res.statusCode).toBe(201);
    expect(zerodbService.storeMemory).toHaveBeenCalledTimes(2);
  });

  it('keeps the existing array validation', async () => {
    const { req, res } = build(admin, { body: { memories: 'nope' } });

    await controller.storeMemoriesBatch(req, res);

    expect(res.statusCode).toBe(400);
  });
});

describe('#1040 the service enforces the boundary, not only the controller', () => {
  it('getMemoryById refuses a cross-tenant memory when an expected company is given', async () => {
    const found = await agentMemoryService.getMemoryById(MEM_VICTIM, OWN);
    expect(found).toBeNull();
  });

  it('getMemoryById still returns the caller\'s own memory', async () => {
    const found = await agentMemoryService.getMemoryById(MEM_OWN, OWN);
    expect(found).not.toBeNull();
    expect(found.companyId).toBe(OWN);
  });

  it('getMemoryById with no expected company keeps its platform-wide behaviour', async () => {
    // A platform caller, and any internal caller that has already authorised.
    const found = await agentMemoryService.getMemoryById(MEM_VICTIM, null);
    expect(found).not.toBeNull();
  });

  it('a memory with no company_id is refused to a scoped caller (#970)', async () => {
    zerodbService.listMemory.mockResolvedValue([row('m-orphan', undefined)]);
    const found = await agentMemoryService.getMemoryById('m-orphan', OWN);
    expect(found).toBeNull();
  });
});

describe('#1040 the four handlers #1129 already fixed are not regressed', () => {
  it('storeMemory still pins the company server-side', async () => {
    const { req, res } = build(admin, {
      body: { agentId: AGENT, content: 'x', companyId: VICTIM },
    });

    await controller.storeMemory(req, res);

    const [namespace] = zerodbService.storeMemory.mock.calls[0];
    expect(String(namespace)).not.toContain(VICTIM);
  });

  it('getMemories still pins the company server-side', async () => {
    const { req, res } = build(admin, { query: { agentId: AGENT, companyId: VICTIM } });

    await controller.getMemories(req, res);

    for (const m of res.payload.memories) {
      expect(m.companyId).toBe(OWN);
    }
  });

  it('getCorpusMemories still 404s another company', async () => {
    const { req, res } = build(admin, { params: { companyId: '507f1f77bcf86cd799439011' } });

    await controller.getCorpusMemories(req, res);

    expect([400, 404]).toContain(res.statusCode);
  });

  it('getCorpusStats still 404s another company', async () => {
    const { req, res } = build(admin, { params: { companyId: '507f1f77bcf86cd799439011' } });

    await controller.getCorpusStats(req, res);

    expect([400, 404]).toContain(res.statusCode);
  });
});

describe('#1040 anti-vacuity — the victim fixture is really reachable', () => {
  it('the unfiltered store genuinely contains both tenants\' rows', async () => {
    const rows = await zerodbService.listMemory(null, null, 'system', 0, 1000);
    const companies = rows.map(r => r.memory_metadata.company_id);
    expect(companies).toContain(OWN);
    expect(companies).toContain(VICTIM);
  });

  it('a platform caller can genuinely reach the victim row through the service', async () => {
    const found = await agentMemoryService.getMemoryById(MEM_VICTIM, null);
    expect(found.companyId).toBe(VICTIM);
  });
});

/**
 * Issue #1627: the #1040 mutator cases above all probe a caller reaching
 * ANOTHER tenant's memory, which is correctly refused. None of them probes the
 * case that was actually open: a caller acting on their OWN memory — so the
 * ownership check passes honestly — while naming another company in the
 * payload.
 *
 * `updateMemory` read `metadata` straight off the body with no strip, and
 * `agentMemoryService.updateMemoryMetadata` merges it over the stored
 * `memory_metadata` — which is exactly where `getMemoryById` reads
 * `company_id` from. So the memory MOVED to the named company, and from then
 * on every scope check agreed the mover owned it and the rightful owner was
 * refused. Self-legitimising, like #1207.
 *
 * Two things these assert that a status-code test cannot:
 *
 *  1. The WRITTEN metadata, not the response. The broken handler returned 200
 *     with a success body — the #1550 lesson, where the failure is
 *     success-shaped.
 *  2. The `company_id` SPELLING. Only snake_case retenants, because the read
 *     path keys on `company_id`; writing `companyId` merely adds an ignored
 *     sibling. A fix that stripped only the camelCase alias would do nothing,
 *     and a test that only probed camelCase would pass against the bug.
 */
describe('#1627 updateMemory cannot retenant the caller\'s own memory', () => {
  /** The metadata actually handed to the store. */
  const writtenMetadata = () => {
    expect(zerodbService.storeMemory).toHaveBeenCalled();
    // storeMemory(namespace, id, role, content, metadata)
    return zerodbService.storeMemory.mock.calls[0][4];
  };

  it('ignores a nested snake_case company_id (the live spelling)', async () => {
    const { req, res } = build(admin, {
      params: { memoryId: MEM_OWN },
      body: { metadata: { company_id: VICTIM } },
    });

    await controller.updateMemory(req, res);

    expect(res.statusCode).toBe(200);
    expect(writtenMetadata().company_id).toBe(OWN);
  });

  it('ignores a nested camelCase companyId too', async () => {
    const { req, res } = build(admin, {
      params: { memoryId: MEM_OWN },
      body: { metadata: { companyId: VICTIM } },
    });

    await controller.updateMemory(req, res);

    expect(res.statusCode).toBe(200);
    const written = writtenMetadata();
    expect(written.company_id).toBe(OWN);
    expect(written.companyId).toBeUndefined();
  });

  it('preserves company_id on a benign partial metadata update', async () => {
    const { req, res } = build(admin, {
      params: { memoryId: MEM_OWN },
      body: { metadata: { note: 'just a note' } },
    });

    await controller.updateMemory(req, res);

    expect(res.statusCode).toBe(200);
    const written = writtenMetadata();
    expect(written.company_id).toBe(OWN);
    expect(written.note).toBe('just a note');
  });

  it('a platform caller may still move a memory deliberately', async () => {
    const { req, res } = build(platform, {
      params: { memoryId: MEM_OWN },
      body: { metadata: { company_id: VICTIM } },
    });

    await controller.updateMemory(req, res);

    expect(res.statusCode).toBe(200);
    expect(writtenMetadata().company_id).toBe(VICTIM);
  });

  // Anti-vacuity: prove the fixture's own company really is distinguishable
  // from the one the payload names, so an assertion on OWN is meaningful.
  it('anti-vacuity: OWN and VICTIM are different companies', () => {
    expect(OWN).not.toBe(VICTIM);
  });
});
