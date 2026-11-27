/**
 * Issue #2016: the five PROCESSING handlers in documentEmbeddingController
 * fetched a `documents` row by bare `id` and returned its full extracted text,
 * with no tenancy. `classifyDocument` additionally mutates the `documents` row
 * itself (`documentType`, `tags`), making it a cross-tenant WRITE.
 *
 * #1138 hardened this SAME controller — and only its routed handlers. The
 * split was measurable: every `companyId` reference in the file sat between
 * lines 895 and 978 (the five routed CRUD handlers), and the five processing
 * handlers above them had none.
 *
 * STILL UNROUTED. `routes/v1/documentEmbeddingRoutes.js` declares five routes,
 * all five pointing at the CRUD handlers, so none of this was reachable — a
 * landmine rather than a live IDOR, in the sense `models/Company.js:673` uses
 * ("a landmine that detonates the day someone wires a route to it"). The last
 * describe block below asserts it stays unrouted, so this hardening cannot be
 * mistaken for approval to mount it.
 *
 * WHY `batchProcessDocuments` IS THE WORST OF THE FIVE, and why the fix had to
 * change three function signatures rather than add five guards:
 *
 * It takes a client-supplied ARRAY of arbitrary document ids and routes each
 * through `*Internal` helpers that received only a `documentId` — no `req`, no
 * company — so no scope existed at the point of the fetch. One request could
 * name any number of other tenants' documents and get their text,
 * classifications and summaries back, with per-id errors neatly separated so
 * the caller learns exactly which ids exist.
 *
 * Two of those helpers WRITE before returning, so filtering the response here
 * would discard results after the mutation had already landed on another
 * tenant's row — the #1202 shape. The scope is therefore threaded INTO the
 * helpers.
 *
 * WHAT THESE TESTS ASSERT, AND WHY
 *
 * Every cross-tenant case asserts the LEAK DID NOT HAPPEN and, where a write
 * exists, that the WRITE DID NOT HAPPEN — read off the real mock call args,
 * not inferred from a status code. #1997's M3/M4 measured that a guard placed
 * after a write answers the right status and still mutates.
 *
 * `classifyDocument`'s two writes (`document_embeddings` and the `documents`
 * row) are asserted SEPARATELY, because a fix guarding only one leaves the
 * other reachable while a combined assertion still goes green.
 *
 * The mock substring-matches `companyId` the way ZeroDB actually does (#979),
 * not the way a convenient mock would. #1997's M7c was a real gap of exactly
 * that shape: two defences where either alone satisfied a filter-honouring
 * mock, so dropping the real boundary left the suite green.
 */

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

jest.mock('../../services/vectorService', () => ({
  storeEmbedding: jest.fn(),
  generateEmbedding: jest.fn(),
}));

jest.mock('../../services/streamingService', () => ({
  publishEvent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../services/memoryService', () => ({
  store: jest.fn(),
}));

const zerodbService = require('../../services/zerodbService');
const controller = require('../../controllers/documentEmbeddingController');

const OWN = 'ainative-studio';
const RIVAL = 'spacetime-industries';
// The sibling-prefix tenant: a DIFFERENT company whose id CONTAINS the
// caller's. Both are live tenants (#979).
const SIBLING = `${OWN}-team`;

/**
 * DB-shaped `documents` rows. `.txt` so extraction takes the plain-text branch
 * and never reaches the PDF/OCR libraries — the tenancy boundary is what is
 * under test, not the extractors.
 */
const DOCS = {
  doc_own: {
    id: 'doc_own',
    companyId: OWN,
    title: 'Our Board Minutes',
    filename: 'own.txt',
    filePath: '/tmp/own.txt',
    documentType: 'board_minutes',
  },
  doc_rival: {
    id: 'doc_rival',
    companyId: RIVAL,
    title: 'Rival Board Minutes',
    filename: 'rival.txt',
    filePath: '/tmp/rival.txt',
    documentType: 'board_minutes',
  },
  doc_sibling: {
    id: 'doc_sibling',
    companyId: SIBLING,
    title: 'Sibling Tenant Minutes',
    filename: 'sibling.txt',
    filePath: '/tmp/sibling.txt',
    documentType: 'board_minutes',
  },
  // Tenancy indeterminable — #970's rule is DENY, not allow.
  doc_no_company: {
    id: 'doc_no_company',
    companyId: null,
    title: 'Orphan',
    filename: 'orphan.txt',
    filePath: '/tmp/orphan.txt',
  },
};

const RIVAL_SECRET = 'RIVAL CONFIDENTIAL: Series B at $120M pre-money, 18 month runway';

/** `document_embeddings` rows, keyed only by documentId as the real ones are. */
const EMBEDDINGS = {
  doc_own: { documentId: 'doc_own', extractedText: 'our own text' },
  doc_rival: { documentId: 'doc_rival', extractedText: RIVAL_SECRET },
  doc_sibling: { documentId: 'doc_sibling', extractedText: 'sibling text' },
  doc_no_company: { documentId: 'doc_no_company', extractedText: 'orphan text' },
};

/**
 * The `.txt` extraction branch calls `fs.readFile` for real, so the fixture
 * paths must exist on disk or a legitimate request fails with ENOENT and looks
 * exactly like the guard refusing it. Writing the files is what lets the
 * "STILL works" cases distinguish "refused by tenancy" from "could not read
 * the file" — without them a guard that refuses EVERYTHING would satisfy every
 * cross-tenant assertion in this file and the suite would still be green.
 *
 * Each file's contents match the EMBEDDINGS fixture above, so the rival's file
 * on disk carries the confidential marker too — a fix that reads the file
 * while skipping the embedding lookup cannot leak it unnoticed.
 */
const fsSync = require('fs');
const osPath = require('path');
const FIXTURE_DIR = osPath.join(require('os').tmpdir(), 'ocs-2016-fixtures');

const FIXTURE_TEXT = {
  doc_own: 'our own text',
  doc_rival: RIVAL_SECRET,
  doc_sibling: 'sibling text',
  doc_no_company: 'orphan text',
};

beforeAll(() => {
  fsSync.mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const [id, doc] of Object.entries(DOCS)) {
    doc.filePath = osPath.join(FIXTURE_DIR, `${id}.txt`);
    doc.filename = `${id}.txt`;
    fsSync.writeFileSync(doc.filePath, FIXTURE_TEXT[id] ?? 'text', 'utf8');
  }
});

afterAll(() => {
  fsSync.rmSync(FIXTURE_DIR, { recursive: true, force: true });
});

function mockReqRes(user, { params = {}, body = {} } = {}) {
  return {
    req: { params, body, query: {}, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const statusesOf = (res) => res.status.mock.calls.map((c) => c[0]);
const bodyOf = (res) => (res.json.mock.calls.length ? res.json.mock.calls[0][0] : undefined);

/** Writes to `document_embeddings`, read off the real call args. */
const embeddingWrites = () => [
  ...zerodbService.insertRow.mock.calls.filter(([t]) => t === 'document_embeddings'),
  ...zerodbService.updateRows.mock.calls.filter(([t]) => t === 'document_embeddings'),
];

/** Writes to the `documents` table itself — classifyDocument's second write. */
const documentWrites = () => [
  ...zerodbService.updateRows.mock.calls.filter(([t]) => t === 'documents'),
  ...zerodbService.insertRow.mock.calls.filter(([t]) => t === 'documents'),
];

/** Did any response body carry the rival's confidential text? */
const leakedRivalText = (res) => JSON.stringify(bodyOf(res) ?? '').includes('RIVAL CONFIDENTIAL');

const ADMIN_OWN = { userId: 'u_admin', role: 'admin', companyId: OWN };
const MANAGER_OWN = { userId: 'u_mgr', role: 'manager', companyId: OWN };
const SUPER_ADMIN = { userId: 'u_platform', role: 'super_admin', companyId: null };
const NO_COMPANY = { userId: 'u_scopeless', role: 'admin', companyId: null };

beforeEach(() => {
  jest.clearAllMocks();

  zerodbService.queryTable.mockImplementation(async (table, opts) => {
    const filter = (opts && opts.filter) || {};

    if (table === 'documents') {
      const rows = Object.values(DOCS).filter((d) => {
        if (filter.id !== undefined && d.id !== filter.id) return false;
        // ZeroDB SUBSTRING-matches string fields on reads (#979). Honoured
        // here deliberately: a mock that compared companyId exactly would make
        // the sibling-prefix assertions unfalsifiable, and would hide a fix
        // that relied on the filter term instead of an in-memory comparison.
        if (filter.companyId !== undefined
          && !String(d.companyId ?? '').includes(String(filter.companyId))) return false;
        return true;
      });
      return { rows };
    }

    if (table === 'document_embeddings') {
      const rows = Object.values(EMBEDDINGS).filter((e) => {
        if (filter.documentId !== undefined && e.documentId !== filter.documentId) return false;
        if (filter.id !== undefined && e.documentId !== filter.id) return false;
        return true;
      });
      return { rows };
    }

    return { rows: [] };
  });

  zerodbService.insertRow.mockResolvedValue({ rows: [{ id: 'new_row' }] });
  zerodbService.updateRows.mockResolvedValue({ acknowledged: true, modifiedCount: 1 });
});

describe('#2016 the exported tenancy predicate', () => {
  it('admits a row whose companyId matches exactly', () => {
    expect(controller.isDocumentInScope({ companyId: OWN }, OWN)).toBe(true);
  });

  it('refuses a sibling-PREFIX tenant (#979)', () => {
    // `ainative-studio-team` contains `ainative-studio`. A filter term alone
    // would admit it; only the exact comparison refuses it.
    expect(controller.isDocumentInScope({ companyId: SIBLING }, OWN)).toBe(false);
  });

  it('refuses an unrelated tenant', () => {
    expect(controller.isDocumentInScope({ companyId: RIVAL }, OWN)).toBe(false);
  });

  it('refuses a row with no determinable tenancy (#970 fails closed)', () => {
    for (const owner of [null, undefined, '']) {
      expect(controller.isDocumentInScope({ companyId: owner }, OWN)).toBe(false);
    }
  });

  it('refuses an untenanted row even for a MISSING companyId key', () => {
    expect(controller.isDocumentInScope({}, OWN)).toBe(false);
    expect(controller.isDocumentInScope({ companyId: null }, null)).toBe(true); // platform tier
  });

  /**
   * HONEST RESULT, recorded rather than papered over: a mutant that deletes
   * the explicit `owner === undefined || null || ''` line SURVIVES this entire
   * suite, and I could not write a test that kills it without faking the
   * input.
   *
   * The reason is that the line is unreachable defence-in-depth, not live
   * logic. To reach the final comparison with an untenanted ROW you need a
   * scope that is neither `null` (platform, returns true early) nor
   * `undefined` (scopeless, returns false early) — so a real string. And
   * `String(undefined) === String('ainative-studio')` is already false, so the
   * exact comparison refuses it anyway.
   *
   * The ONE input where the explicit check changes the answer is an
   * empty-string scope against an empty-string owner (`'' === ''` is true).
   * That is unreachable from `documentScopeFor`: it returns
   * `resolveTargetCompanyId(req) || undefined`, and
   * `middleware/companyScope.js:525` is
   * `isUsableCompanyId = (value) => typeof value === 'string' && value !== ''`
   * — so an empty string becomes `null`, then `undefined`, and the scopeless
   * branch refuses it before the comparison.
   *
   * Keeping the line regardless, for #970's reason: a row whose tenancy cannot
   * be determined must be denied by this predicate's OWN contract, not by a
   * coincidence of string coercion two lines below and a guarantee made by a
   * different module. If `documentScopeFor` is ever changed, or the predicate
   * reused with a scope from elsewhere, the coincidence stops holding and the
   * line is what still refuses. Asserting the contract directly is the most a
   * test can do here.
   */
  it('refuses an empty-string owner against an empty-string scope — contract, not reachability', () => {
    expect(controller.isDocumentInScope({ companyId: '' }, '')).toBe(false);
  });

  it('refuses a non-object row', () => {
    for (const row of [null, undefined, 'string', 42]) {
      expect(controller.isDocumentInScope(row, OWN)).toBe(false);
    }
  });

  it('admits anything for a null scope — the platform tier (#1007)', () => {
    expect(controller.isDocumentInScope({ companyId: RIVAL }, null)).toBe(true);
  });

  it('refuses everything for an UNDEFINED scope — the scopeless caller', () => {
    // The distinction that matters: `null` is "platform, no filter" and
    // `undefined` is "caller has no usable scope". Collapsing them reinstates
    // the hole.
    expect(controller.isDocumentInScope({ companyId: OWN }, undefined)).toBe(false);
    expect(controller.isDocumentInScope({ companyId: RIVAL }, undefined)).toBe(false);
  });

  it('distinguishes those two in documentScopeFor as well', () => {
    expect(controller.documentScopeFor({ user: SUPER_ADMIN })).toBeNull();
    expect(controller.documentScopeFor({ user: NO_COMPANY })).toBeUndefined();
    expect(controller.documentScopeFor({ user: ADMIN_OWN })).toBe(OWN);
  });
});

describe('#2016 extractDocumentText must not return another tenant\'s text', () => {
  it('refuses the rival\'s document and leaks no text', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_rival' } });
    await controller.extractDocumentText(req, res);

    expect(leakedRivalText(res)).toBe(false);
    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
    expect(embeddingWrites()).toHaveLength(0);
  });

  it('refuses a sibling-PREFIX tenant (#979)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_sibling' } });
    await controller.extractDocumentText(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
    expect(embeddingWrites()).toHaveLength(0);
  });

  it('refuses a document with no determinable tenancy (#970)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_no_company' } });
    await controller.extractDocumentText(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
  });

  it('refuses a scopeless caller rather than serving everything', async () => {
    const { req, res } = mockReqRes(NO_COMPANY, { params: { documentId: 'doc_rival' } });
    await controller.extractDocumentText(req, res);

    expect(statusesOf(res)).toContain(403);
    expect(leakedRivalText(res)).toBe(false);
  });

  it('answers 404, not 403, for a cross-tenant id — no enumeration', async () => {
    // A 403 confirms the id EXISTS and belongs to someone else. Walking ids
    // then maps the platform's document space. 404 makes a cross-company id
    // indistinguishable from a nonexistent one.
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_rival' } });
    await controller.extractDocumentText(req, res);
    const crossTenant = statusesOf(res);

    const fresh = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_does_not_exist' } });
    await controller.extractDocumentText(fresh.req, fresh.res);

    expect(crossTenant).toEqual(statusesOf(fresh.res));
  });

  it('STILL serves the caller\'s OWN document', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_own' } });
    await controller.extractDocumentText(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(false);
  });

  it('STILL lets a platform super_admin read across companies', async () => {
    const { req, res } = mockReqRes(SUPER_ADMIN, { params: { documentId: 'doc_rival' } });
    await controller.extractDocumentText(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(false);
  });
});

describe('#2016 performOCR must not touch another tenant\'s document', () => {
  it('refuses the rival\'s document and writes nothing', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_rival' } });
    await controller.performOCR(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
    expect(embeddingWrites()).toHaveLength(0);
    expect(leakedRivalText(res)).toBe(false);
  });

  it('refuses a sibling-PREFIX tenant (#979)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_sibling' } });
    await controller.performOCR(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
    expect(embeddingWrites()).toHaveLength(0);
  });

  it('refuses a scopeless caller', async () => {
    const { req, res } = mockReqRes(NO_COMPANY, { params: { documentId: 'doc_rival' } });
    await controller.performOCR(req, res);

    expect(statusesOf(res)).toContain(403);
  });
});

describe('#2016 classifyDocument is a cross-tenant WRITE — both writes must be refused', () => {
  it('does not write to document_embeddings for the rival\'s document', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_rival' } });
    await controller.classifyDocument(req, res);

    expect(embeddingWrites()).toHaveLength(0);
    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
  });

  it('does not mutate the rival\'s DOCUMENTS row — asserted separately', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_rival' } });
    await controller.classifyDocument(req, res);

    // Separate from the embedding assertion on purpose: a fix guarding only
    // the embedding write leaves this reachable, and a combined assertion
    // would still pass. This write changes `documentType` and `tags` on
    // another company's document record.
    expect(documentWrites()).toHaveLength(0);
  });

  it('refuses a sibling-PREFIX tenant for both writes (#979)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_sibling' } });
    await controller.classifyDocument(req, res);

    expect(embeddingWrites()).toHaveLength(0);
    expect(documentWrites()).toHaveLength(0);
  });

  it('refuses a document with no determinable tenancy (#970)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_no_company' } });
    await controller.classifyDocument(req, res);

    expect(embeddingWrites()).toHaveLength(0);
    expect(documentWrites()).toHaveLength(0);
  });

  it('refuses a scopeless caller', async () => {
    const { req, res } = mockReqRes(NO_COMPANY, { params: { documentId: 'doc_rival' } });
    await controller.classifyDocument(req, res);

    expect(statusesOf(res)).toContain(403);
    expect(embeddingWrites()).toHaveLength(0);
    expect(documentWrites()).toHaveLength(0);
  });

  it('STILL classifies the caller\'s OWN document', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_own' } });
    await controller.classifyDocument(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(false);
  });
});

describe('#2016 generateDocumentSummary must not summarise another tenant\'s document', () => {
  it('refuses the rival\'s document and leaks no text', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_rival' } });
    await controller.generateDocumentSummary(req, res);

    // A summary of a rival's board minutes is a leak of the minutes.
    expect(leakedRivalText(res)).toBe(false);
    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
    expect(embeddingWrites()).toHaveLength(0);
  });

  it('refuses a sibling-PREFIX tenant (#979)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, { params: { documentId: 'doc_sibling' } });
    await controller.generateDocumentSummary(req, res);

    expect(statusesOf(res).some((s) => s === 403 || s === 404)).toBe(true);
    expect(embeddingWrites()).toHaveLength(0);
  });

  it('refuses a scopeless caller', async () => {
    const { req, res } = mockReqRes(NO_COMPANY, { params: { documentId: 'doc_rival' } });
    await controller.generateDocumentSummary(req, res);

    expect(statusesOf(res)).toContain(403);
  });
});

describe('#2016 batchProcessDocuments — a client-supplied array of arbitrary ids', () => {
  it('returns no rival text and performs no write when the batch names the rival', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_rival'], operations: ['extract', 'classify', 'summarize'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(leakedRivalText(res)).toBe(false);
    expect(embeddingWrites()).toHaveLength(0);
    expect(documentWrites()).toHaveLength(0);
  });

  it('processes only the caller\'s own ids from a MIXED batch', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_own', 'doc_rival', 'doc_sibling'], operations: ['extract'] },
    });
    await controller.batchProcessDocuments(req, res);

    const body = bodyOf(res);
    // The mixed batch is the realistic attack: one legitimate id to make the
    // request look normal, the rest someone else's.
    expect(body.results.map((r) => r.documentId)).toEqual(['doc_own']);
    expect(body.errorCount).toBe(2);
    expect(leakedRivalText(res)).toBe(false);
  });

  it('reports a cross-tenant id with the SAME message as a nonexistent one', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_rival', 'doc_nope'], operations: ['extract'] },
    });
    await controller.batchProcessDocuments(req, res);

    // The per-id error list is returned to the caller, so a distinct message
    // would enumerate other tenants' document ids one request at a time.
    const messages = bodyOf(res).errors.map((e) => e.error);
    expect(new Set(messages).size).toBe(1);
  });

  it('refuses a scopeless caller before processing anything', async () => {
    const { req, res } = mockReqRes(NO_COMPANY, {
      body: { documentIds: ['doc_rival'], operations: ['extract'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(statusesOf(res)).toContain(403);
    expect(embeddingWrites()).toHaveLength(0);
  });

  /**
   * Each operation gets its OWN cross-tenant case, driven in isolation.
   *
   * This exists because two mutants survived without it. The batch runs
   * `extract` → `classify` → `summarize` inside one try/catch per id, so when
   * `extract` refuses a foreign document the loop catches and the other two
   * NEVER EXECUTE. Removing the scope check from `classifyDocumentInternal` or
   * `generateDocumentSummaryInternal` therefore left the suite fully green:
   * the earliest guard was standing in for all three.
   *
   * Running each operation alone is what reaches the later helpers at all. It
   * is the same shape as #1930's "a correct helper that nothing calls" — here
   * a correct guard that nothing reaches, hidden behind a correct one that
   * does.
   */
  it('refuses classify on the rival\'s document when run WITHOUT extract', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_rival'], operations: ['classify'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(bodyOf(res).successCount).toBe(0);
    expect(embeddingWrites()).toHaveLength(0);
    expect(documentWrites()).toHaveLength(0);
    expect(leakedRivalText(res)).toBe(false);
  });

  it('refuses summarize on the rival\'s document when run WITHOUT extract', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_rival'], operations: ['summarize'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(bodyOf(res).successCount).toBe(0);
    expect(embeddingWrites()).toHaveLength(0);
    expect(leakedRivalText(res)).toBe(false);
  });

  it('refuses classify on a sibling-PREFIX tenant run alone (#979)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_sibling'], operations: ['classify'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(bodyOf(res).successCount).toBe(0);
    expect(embeddingWrites()).toHaveLength(0);
  });

  it('refuses summarize on a document with no determinable tenancy run alone (#970)', async () => {
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_no_company'], operations: ['summarize'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(bodyOf(res).successCount).toBe(0);
    expect(embeddingWrites()).toHaveLength(0);
  });

  it('STILL classifies and summarises the caller\'s OWN document run alone', async () => {
    // Both helpers must still work in isolation — otherwise a guard that
    // refuses everything satisfies all four cases above.
    for (const op of ['classify', 'summarize']) {
      jest.clearAllMocks();
      const { req, res } = mockReqRes(ADMIN_OWN, {
        body: { documentIds: ['doc_own'], operations: [op] },
      });
      await controller.batchProcessDocuments(req, res);
      expect(bodyOf(res).successCount).toBe(1);
    }
  });

  it('STILL processes the caller\'s own batch', async () => {
    const { req, res } = mockReqRes(MANAGER_OWN, {
      body: { documentIds: ['doc_own'], operations: ['extract'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(bodyOf(res).successCount).toBe(1);
  });

  it('STILL lets a platform super_admin batch across companies', async () => {
    const { req, res } = mockReqRes(SUPER_ADMIN, {
      body: { documentIds: ['doc_own', 'doc_rival'], operations: ['extract'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(bodyOf(res).successCount).toBe(2);
  });
});

describe('#2016 the internal helpers refuse an OMITTED scope rather than defaulting', () => {
  /**
   * This is the regression this issue is most likely to suffer: a future
   * caller forgets the second argument, the helper defaults to "no filter",
   * and the hole is back while the signature reads as safe. An omitted
   * argument therefore throws.
   *
   * Reached through `batchProcessDocuments` because the helpers are
   * module-private — which is deliberate; exporting them would create a second
   * way to call them unscoped.
   */
  it('batchProcessDocuments passes a scope to every helper it calls', async () => {
    // With a real scope, a legitimate batch succeeds — so the helpers are
    // being called WITH the second argument, not merely failing closed.
    const { req, res } = mockReqRes(ADMIN_OWN, {
      body: { documentIds: ['doc_own'], operations: ['extract', 'classify', 'summarize'] },
    });
    await controller.batchProcessDocuments(req, res);

    expect(bodyOf(res).successCount).toBe(1);
    expect(bodyOf(res).errorCount).toBe(0);
  });

  /**
   * The `requireScope` arity check is asserted on the SOURCE, because the
   * helpers are module-private and exporting them would create a second way to
   * call them unscoped — which is the thing being guarded against.
   *
   * A mutant disabling the check survived every behavioural test: with the
   * only caller always passing the argument, the throw is unreachable today.
   * That is exactly what makes it worth keeping and worth asserting — it
   * exists for the FUTURE caller that forgets, and a guard whose absence no
   * test notices is a guard that will be deleted as dead code.
   *
   * `arguments.length` rather than `=== undefined` for #1779's reason: an
   * explicit `undefined` must stay distinguishable from a missing argument,
   * since `undefined` is the legitimate "caller has no usable scope" value.
   */
  it('each internal helper demands an explicit scope argument', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../controllers/documentEmbeddingController.js'),
      'utf8'
    );

    // The arity check must exist and must be a real comparison, not a literal.
    expect(src).toMatch(/if\s*\(\s*args\.length\s*<\s*2\s*\)/);

    for (const fn of [
      'extractDocumentTextInternal',
      'classifyDocumentInternal',
      'generateDocumentSummaryInternal',
    ]) {
      // Signature takes the scope...
      expect(src).toMatch(new RegExp(`function ${fn}\\(documentId, scopeCompanyId\\)`));
      // ...and demands it was actually passed.
      expect(src).toContain(`requireScope(arguments, '${fn}')`);
      // No default value, which would silently reinstate the unscoped path.
      expect(src).not.toMatch(new RegExp(`function ${fn}\\(documentId, scopeCompanyId\\s*=`));
    }
  });
});

describe('#2016 these handlers stay UNROUTED — hardening is not approval to mount', () => {
  it('documentEmbeddingRoutes mounts only the five CRUD handlers', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../routes/v1/documentEmbeddingRoutes.js'),
      'utf8'
    );

    for (const name of [
      'extractDocumentText',
      'performOCR',
      'classifyDocument',
      'generateDocumentSummary',
      'batchProcessDocuments',
    ]) {
      expect(src).not.toContain(`documentEmbeddingController.${name}`);
    }
  });

  it('no route file or app.js reaches them on this controller', () => {
    const { execSync } = require('child_process');
    const root = require('path').join(__dirname, '../..');

    // Matched against `documentEmbeddingController.<name>` specifically, NOT
    // the bare function name. A bare grep for `classifyDocument` DOES hit
    // routes/v1/aiDocumentRoutes.js:141 — but that is
    // documentClassificationController.classifyDocument, a DIFFERENT
    // controller that shares the name. That near-miss is why this assertion is
    // qualified by the controller, and is recorded so the next person does not
    // read the bare hit as proof these are routed.
    const out = execSync(
      'grep -rn "documentEmbeddingController\\.\\(extractDocumentText\\|performOCR'
      + '\\|classifyDocument\\|generateDocumentSummary\\|batchProcessDocuments\\)" '
      + 'routes/ app.js || true',
      { cwd: root, encoding: 'utf8' }
    ).trim();

    expect(out).toBe('');
  });
});
