/**
 * Issue #1555 — clerkyIntegrationController.sync inserted 7 duplicate
 * documents on every call.
 *
 *     for (const docType of CLERKY_DOCUMENT_TYPES) {
 *       const documentId = crypto.randomUUID();
 *       await zerodbService.insertRow(DOCUMENTS_TABLE, docRecord);
 *     }
 *
 * Unconditional insert, no existence check, no dedup key. Two calls create 14
 * documents; N calls create 7N. Reachable by any
 * super_admin/admin/founder with a single POST and no body, and a
 * double-clicked "Sync" button or a frontend retry after a slow response does
 * it — so a company's data room fills with duplicate "Certificate of
 * Incorporation" / "Bylaws" / "SAFE Agreement" rows carrying `size: 0` and no
 * file content.
 *
 * THE SIBLING IS THE PROOF THIS IS THE OUTLIER. clerkIntegrationController's
 * bulk sync calls `upsertClerkUser` — a genuine match-then-update — so
 * re-running it is safe. This endpoint was the only one of the pair that
 * blind-inserted.
 *
 * TWO THINGS CHECKED BEFORE CHOOSING THE DEDUP KEY, because the obvious fix
 * has traps in both directions:
 *
 * 1. WHAT IDENTIFIES ONE DOCUMENT. `documentId` is a fresh randomUUID per
 *    call, so it cannot be the key. All seven CLERKY_DOCUMENT_TYPES names are
 *    distinct, so `(ownerCompany, name)` is sound — and nothing legitimately
 *    needs two Clerky-sourced documents of the same type for one company,
 *    since the list is a fixed hardcoded set. Enforcing uniqueness on a key
 *    that CAN legitimately repeat would turn a duplicate bug into a data-loss
 *    bug, which is why this was verified rather than assumed.
 *
 * 2. WHETHER THE EXISTENCE CHECK CAN BE TRUSTED. #979 found ZeroDB compares
 *    JSON fields by SUBSTRING, so a naive "does a doc named X exist" lookup
 *    could match a neighbour — `'Bylaws'` matching `'Bylaws Amendment'` would
 *    make the dedup silently skip a document that was never synced. Verified
 *    against the real service that `queryTable` applies
 *    `_applyReadExactMatch`, so reads ARE exact:
 *
 *        _rowMatchesFilterExactly({name:'Bylaws Amendment'}, {name:'Bylaws'})
 *          -> false
 *
 *    So no hand-rolled post-filter is needed here. Recorded because the
 *    Mercury webhook fix (#947) did need one, and the difference is that
 *    #979's read-path extension landed since.
 *
 * SCOPED BY COMPANY. The filter carries `ownerCompany`, so one company's
 * synced documents can never suppress another's — the dedup must not become a
 * cross-tenant read, and #979's exact matching is what makes
 * `'ainative-studio'` not match `'ainative-studio-team'`.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

jest.mock('../../../utils/tokenEncryption', () => ({
  encrypt: jest.fn((v) => `enc:${v}`),
  decrypt: jest.fn((v) => String(v).replace(/^enc:/, '')),
}));

const zerodbService = require('../../../services/zerodbService');
const controller = require('../../../controllers/clerkyIntegrationController');

const COMPANY = 'comp_mine';
const OTHER = 'comp_other';

const CONNECTION = {
  companyId: COMPANY,
  clerkyOrgId: 'org_123',
  apiKeyEncrypted: 'enc:key',
  status: 'connected',
};

function mockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  };
}

const CALLER = { userId: 'u1', id: 'u1', role: 'founder', companyId: COMPANY };

/** Document rows handed to insertRow. */
function insertedDocs() {
  return zerodbService.insertRow.mock.calls
    .filter((c) => c[0] !== 'clerky_connections')
    .map((c) => c[1]);
}

/**
 * Drive the connection lookup and the document-existence lookup separately.
 * `existingDocs` is what the data room already holds.
 */
function stubStore({ connection = CONNECTION, existingDocs = [] } = {}) {
  zerodbService.queryTable.mockImplementation((table, options = {}) => {
    const filter = options.filter || {};
    // The connection lookup.
    if (filter.companyId !== undefined || table.includes('clerky')) {
      return Promise.resolve({ data: connection ? [connection] : [] });
    }
    // The document-existence lookup — emulate EXACT matching, which the real
    // queryTable applies via _applyReadExactMatch (#979). Emulating substring
    // matching here would test a service behaviour that no longer exists.
    const matched = existingDocs.filter((d) => Object
      .entries(filter)
      .every(([k, v]) => v === undefined || v === null || String(d[k]) === String(v)));
    return Promise.resolve({ data: matched });
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.insertRow.mockResolvedValue({ ok: true });
  zerodbService.updateRows.mockResolvedValue({ ok: true });
});

describe('#1555 a first sync still creates the full document set', () => {
  it('inserts all seven document types when the data room is empty', async () => {
    // Non-vacuity for every skip assertion below: if the fix simply stopped
    // inserting, all of them would pass and the feature would be dead.
    stubStore({ existingDocs: [] });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    expect(insertedDocs()).toHaveLength(7);
    expect(res.status).not.toHaveBeenCalledWith(500);
  });

  it('pins every inserted document to the caller\'s company', async () => {
    stubStore({ existingDocs: [] });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    for (const doc of insertedDocs()) {
      expect(doc.ownerCompany).toBe(COMPANY);
    }
  });
});

describe('#1555 a repeated sync does not duplicate', () => {
  /** The seven rows a first sync would have produced. */
  const ALREADY_SYNCED = [
    'Certificate of Incorporation', 'Bylaws', 'SAFE Agreement',
    'Option Grant Agreement', 'Board Consent', 'IP Assignment Agreement',
    '83(b) Election',
  ].map((name) => ({ name, ownerCompany: COMPANY, documentId: `d_${name}` }));

  it('inserts NOTHING on a second identical sync', async () => {
    // The headline defect: 7 -> 14 on a double-clicked button.
    stubStore({ existingDocs: ALREADY_SYNCED });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    expect(insertedDocs()).toHaveLength(0);
  });

  it('still answers successfully rather than erroring on a no-op sync', async () => {
    // A user re-triggering sync to check for new documents must not see a
    // failure — the operation genuinely succeeded, it just had nothing to do.
    stubStore({ existingDocs: ALREADY_SYNCED });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('inserts only the MISSING types when the data room is partially synced', async () => {
    // The case a blunt "any documents exist? skip everything" guard would get
    // wrong — a sync interrupted halfway must be completable.
    stubStore({ existingDocs: ALREADY_SYNCED.slice(0, 3) });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    const inserted = insertedDocs();
    expect(inserted).toHaveLength(4);
    const names = inserted.map((d) => d.name);
    expect(names).not.toContain('Bylaws');
    expect(names).toContain('Board Consent');
  });

  it('is idempotent across three consecutive calls', async () => {
    // Convergence, not just a single-repeat guard.
    const store = [...ALREADY_SYNCED.slice(0, 0)];
    zerodbService.queryTable.mockImplementation((table, options = {}) => {
      const filter = options.filter || {};
      if (filter.companyId !== undefined || table.includes('clerky')) {
        return Promise.resolve({ data: [CONNECTION] });
      }
      const matched = store.filter((d) => Object
        .entries(filter)
        .every(([k, v]) => v === undefined || v === null || String(d[k]) === String(v)));
      return Promise.resolve({ data: matched });
    });
    zerodbService.insertRow.mockImplementation((table, row) => {
      if (table !== 'clerky_connections') store.push(row);
      return Promise.resolve({ ok: true });
    });

    for (let i = 0; i < 3; i++) {
      // eslint-disable-next-line no-await-in-loop
      await controller.sync({ user: CALLER, body: {}, params: {}, query: {} }, mockRes());
    }

    expect(store).toHaveLength(7);
  });
});

describe('#1555 the dedup is company-scoped, not global', () => {
  it('does not let another company\'s synced documents suppress this one\'s', async () => {
    /**
     * The dedup must not become a cross-tenant read. If the existence check
     * ignored `ownerCompany`, company B's documents would make company A's
     * first sync a no-op — a data-room that silently never populates, which
     * reads as "the integration does not work" rather than as a bug.
     */
    const OTHERS = ['Bylaws', 'SAFE Agreement'].map((name) => ({
      name, ownerCompany: OTHER, documentId: `d_other_${name}`,
    }));
    stubStore({ existingDocs: OTHERS });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    // All seven still created for THIS company.
    expect(insertedDocs()).toHaveLength(7);
  });

  it('queries the existence check with ownerCompany in the filter', async () => {
    // Asserted on the filter, not just the outcome: the outcome above would
    // also hold if the check happened to miss for an unrelated reason.
    stubStore({ existingDocs: [] });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    const docLookups = zerodbService.queryTable.mock.calls
      .map((c) => (c[1] || {}).filter || {})
      .filter((f) => f.name !== undefined);

    expect(docLookups.length).toBeGreaterThan(0);
    for (const f of docLookups) {
      expect(f.ownerCompany).toBe(COMPANY);
    }
  });
});

describe('#1555 the pre-existing guards still hold', () => {
  it('refuses a caller with no company context', async () => {
    stubStore({ existingDocs: [] });
    const req = { user: { userId: 'u9', role: 'founder' }, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(insertedDocs()).toHaveLength(0);
  });

  it('404s when no Clerky connection exists', async () => {
    stubStore({ connection: null, existingDocs: [] });
    const req = { user: CALLER, body: {}, params: {}, query: {} };
    const res = mockRes();

    await controller.sync(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(insertedDocs()).toHaveLength(0);
  });
});

describe('#1555 the response reports what actually happened', () => {
  /**
   * `synced: documents.length` would report 7 on a repeat sync that created
   * nothing — technically "documents in your data room", but read by any
   * caller as "documents I just synced". A UI showing "Synced 7 documents"
   * having created none is the confidently-wrong-number shape (#1080's
   * `totalRaised: 0` over real investments, inverted).
   */
  const ALL = [
    'Certificate of Incorporation', 'Bylaws', 'SAFE Agreement',
    'Option Grant Agreement', 'Board Consent', 'IP Assignment Agreement',
    '83(b) Election',
  ].map((name) => ({ name, ownerCompany: COMPANY, documentId: `d_${name}` }));

  function body(res) {
    expect(res.json).toHaveBeenCalled();
    return res.json.mock.calls[0][0];
  }

  it('reports 7 created on a first sync', async () => {
    stubStore({ existingDocs: [] });
    const res = mockRes();
    await controller.sync({ user: CALLER, body: {}, params: {}, query: {} }, res);

    expect(body(res).created).toBe(7);
    expect(body(res).skipped).toBe(0);
    expect(body(res).synced).toBe(7);
  });

  it('reports 0 created and 7 skipped on a repeat sync', async () => {
    // The assertion that makes the no-op honest.
    stubStore({ existingDocs: ALL });
    const res = mockRes();
    await controller.sync({ user: CALLER, body: {}, params: {}, query: {} }, res);

    expect(body(res).created).toBe(0);
    expect(body(res).skipped).toBe(7);
    expect(body(res).synced).toBe(0);
  });

  it('reports the split correctly on a partial sync', async () => {
    stubStore({ existingDocs: ALL.slice(0, 3) });
    const res = mockRes();
    await controller.sync({ user: CALLER, body: {}, params: {}, query: {} }, res);

    expect(body(res).created).toBe(4);
    expect(body(res).skipped).toBe(3);
    expect(body(res).skippedNames).toEqual(
      expect.arrayContaining(['Certificate of Incorporation', 'Bylaws'])
    );
  });

  it('still returns the full document list regardless of what was created', async () => {
    // A caller rendering the data room needs all seven, whether this call
    // created them or a previous one did — so `documents` stays complete and
    // only the counts distinguish.
    stubStore({ existingDocs: ALL });
    const res = mockRes();
    await controller.sync({ user: CALLER, body: {}, params: {}, query: {} }, res);

    expect(body(res).documents).toHaveLength(7);
  });

  it('reuses the EXISTING documentId for a skipped document', async () => {
    // Returning a freshly minted uuid for a document that was not created
    // would hand the client an id that matches no row — a dead reference,
    // which is the #902 dead-href problem in a different costume.
    stubStore({ existingDocs: ALL });
    const res = mockRes();
    await controller.sync({ user: CALLER, body: {}, params: {}, query: {} }, res);

    const byName = Object.fromEntries(body(res).documents.map((d) => [d.name, d.documentId]));
    expect(byName.Bylaws).toBe('d_Bylaws');
  });
});
