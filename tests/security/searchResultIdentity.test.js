'use strict';

/**
 * Issue #1773 — global search built its response bodies from a bare `._id` read
 * off rows at 11 sites, so every result object shipped with NO `id` key at all.
 *
 * WHY THESE TESTS ASSERT OVER THE SERIALISED BODY.
 *
 * `JSON.stringify` DELETES an undefined-valued key. So the client did not
 * receive `{"id": null, …}` — it received an object with no `id` property,
 * which reads as "this result type has no id" rather than as an error.
 * Demonstrated:
 *
 *     JSON.stringify({ id: row._id, name: row.name })
 *       -> {"name":"Acme Holdings"}        // the key is gone
 *
 * That is why the natural assertions all pass against the defect:
 * `status === 200`, `Array.isArray(body.results)`, even
 * `body.results[0].name === 'Acme'`. Asserting on the in-memory object would
 * miss the deletion too — the mistake #1703 called out for this same
 * read-side sub-shape. So every identity assertion here goes through
 * `JSON.parse(JSON.stringify(...))`.
 *
 * WHY THE ROW FIXTURES ARE BUILT, NOT HAND-WRITTEN.
 *
 * `adapterRow()` mimics `databaseAdapter.create`'s unwrap
 * (`{ ...row_data, row_id }`, databaseAdapter.js:204) and `modelRow()` mimics
 * `ZeroDBModel.create`, which DOES mint an `_id` (ZeroDBModel.js:429 —
 * verified, since the whole severity assessment rests on it). A future author
 * cannot hand-write an `_id` onto an adapter row and silently re-pin the bug,
 * which is how this family's suites kept passing (#1650, #1666, #1696).
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Stakeholder', () => ({ find: jest.fn() }));
jest.mock('../../models/Document', () => ({ find: jest.fn() }));
jest.mock('../../models/Task', () => ({ find: jest.fn() }));
jest.mock('../../models/Company', () => ({ find: jest.fn() }));
jest.mock('../../models/ShareClass', () => ({ find: jest.fn() }));
jest.mock('../../models/Valuation409A', () => ({ find: jest.fn() }));
jest.mock('../../models/Communication', () => ({ find: jest.fn() }));
jest.mock('../../services/semanticSearchService', () => ({
  search: jest.fn(),
}));
jest.mock('../../middleware/companyScope', () => ({
  resolveTargetCompanyId: jest.fn(() => 'COMP-OWN'),
}));

const Stakeholder = require('../../models/Stakeholder');
const DocumentModel = require('../../models/Document');
const Task = require('../../models/Task');
const Company = require('../../models/Company');
const ShareClass = require('../../models/ShareClass');
const Valuation409A = require('../../models/Valuation409A');
const Communication = require('../../models/Communication');
const SemanticSearchService = require('../../services/semanticSearchService');
const searchController = require('../../controllers/searchController');

let rowCounter = 0;

/** A row as `databaseAdapter.create`/`find` hands it back: row_id, never _id. */
const adapterRow = (fields) => ({ ...fields, row_id: `row-${++rowCounter}` });

/** A row as `ZeroDBModel.create` hands it back: it DOES mint an `_id`. */
const modelRow = (fields) => ({
  ...fields,
  _id: `mid-${++rowCounter}`,
  row_id: `row-${rowCounter}`,
});

const runSearch = async (query = 'acme') => {
  const req = {
    query: { q: query, limit: '10', page: '1' },
    user: { userId: 'u1', role: 'founder', companyId: 'COMP-OWN' },
  };
  const captured = {};
  const res = {
    status(code) { captured.status = code; return this; },
    json(payload) { captured.payload = payload; return this; },
    // The handler sets cache headers; a stub missing `set` makes it 500 and
    // every assertion below would fail for the wrong reason.
    set() { return this; },
    setHeader() { return this; },
  };
  await searchController.globalSearch(req, res);
  // Over the WIRE. An undefined-valued key does not survive this, which is the
  // entire point of the issue.
  return {
    status: captured.status,
    body: JSON.parse(JSON.stringify(captured.payload ?? {})),
  };
};

const runSuggestions = async (query = 'acme') => {
  const req = {
    query: { q: query, limit: '10' },
    user: { userId: 'u1', role: 'founder', companyId: 'COMP-OWN' },
  };
  const captured = {};
  const res = {
    status(code) { captured.status = code; return this; },
    json(payload) { captured.payload = payload; return this; },
    set() { return this; },
    setHeader() { return this; },
  };
  await searchController.getSearchSuggestions(req, res);
  return {
    status: captured.status,
    body: JSON.parse(JSON.stringify(captured.payload ?? {})),
  };
};

/** Every result object anywhere in a search response, flattened. */
const allResultObjects = (body) => {
  const out = [];
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === 'object') {
      if ('entityType' in node || 'type' in node) out.push(node);
      Object.values(node).forEach(walk);
    }
  };
  walk(body);
  return out;
};

const seedAll = (make) => {
  Stakeholder.find.mockResolvedValue([
    make({ name: 'Acme Holdings', email: 'a@acme.test', role: 'investor', companyId: 'COMP-OWN', stakeholderId: 'STK-1' }),
  ]);
  Task.find.mockResolvedValue([
    make({ title: 'Acme diligence', description: 'd', status: 'open', companyId: 'COMP-OWN', taskId: 'TASK-1' }),
  ]);
  Company.find.mockResolvedValue([
    make({ CompanyName: 'Acme Inc', companyId: 'COMP-OWN' }),
  ]);
  ShareClass.find.mockResolvedValue([
    make({ name: 'Acme Series A', companyId: 'COMP-OWN', shareClassId: 'SC-1' }),
  ]);
  Valuation409A.find.mockResolvedValue([
    // searchController.js:457 scores valuationFirm.name / notes / reason. A
    // fixture keyed on anything else never matches, which would silently drop
    // valuations out of every sweep below — a weaker suite that still looks full.
    make({ valuationFirm: { name: 'Acme Valuations LLC' }, companyId: 'COMP-OWN', valuationId: 'VAL-1' }),
  ]);
  Communication.find.mockResolvedValue([
    make({ Content: 'Acme update', Sender: 's', Recipient: 'r', MessageType: 'email', companyId: 'COMP-OWN', communicationId: 'INVCOM-1' }),
  ]);
  SemanticSearchService.search.mockResolvedValue({
    results: [make({ name: 'Acme bylaws', title: 'Acme bylaws', companyId: 'COMP-OWN', documentId: 'DOC-1' })],
  });
  DocumentModel.find.mockResolvedValue([
    make({ name: 'Acme bylaws', companyId: 'COMP-OWN', documentId: 'DOC-1' }),
  ]);
};

describe('#1773 every search result carries a usable id', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rowCounter = 0;
  });

  // -------------------------------------------------------------------------
  // The premise. If `JSON.stringify` ever stopped deleting undefined keys, or
  // if the fixtures stopped reflecting the real row shapes, every assertion
  // below would be testing something other than this bug.
  // -------------------------------------------------------------------------
  describe('the premise this bug depends on', () => {
    it('an undefined-valued key does not survive serialisation', () => {
      const row = adapterRow({ name: 'Acme' });
      const wire = JSON.parse(JSON.stringify({ id: row._id, name: row.name }));
      expect(Object.prototype.hasOwnProperty.call(wire, 'id')).toBe(false);
      expect(wire.name).toBe('Acme');
    });

    it('an adapter row has row_id and no _id', () => {
      const row = adapterRow({ name: 'Acme' });
      expect(row.row_id).toBeDefined();
      expect(row._id).toBeUndefined();
    });

    it('a model-created row DOES have an _id (why 9 of 11 were accident-dependent)', () => {
      // ZeroDBModel.create mints `_id: this._generateId()` (ZeroDBModel.js:429).
      // This is the premise behind "only 2 of the 11 sites are live defects":
      // the other 9 happen to read tables with no non-model writer today.
      const row = modelRow({ name: 'Acme' });
      expect(row._id).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // The main property, on ADAPTER-shaped rows — the rows that break.
  // -------------------------------------------------------------------------
  describe('on adapter-created rows (row_id, no _id)', () => {
    beforeEach(() => seedAll(adapterRow));

    it('every result object has an id key that survives serialisation', async () => {
      const { status, body } = await runSearch();
      expect(status).toBe(200);

      const objects = allResultObjects(body);
      expect(objects.length).toBeGreaterThan(0);   // anti-vacuity
      for (const obj of objects) {
        expect(Object.prototype.hasOwnProperty.call(obj, 'id')).toBe(true);
        expect(obj.id).toBeTruthy();
      }
    });

    it('every suggestion has an id key that survives serialisation', async () => {
      const { body } = await runSuggestions();
      const objects = allResultObjects(body);
      expect(objects.length).toBeGreaterThan(0);
      for (const obj of objects) {
        expect(Object.prototype.hasOwnProperty.call(obj, 'id')).toBe(true);
        expect(obj.id).toBeTruthy();
      }
    });

    it('no result carries the literal string "undefined" as its id', async () => {
      // The other way this family hides: a template-interpolated id.
      const { body } = await runSearch();
      for (const obj of allResultObjects(body)) {
        expect(String(obj.id)).not.toBe('undefined');
        expect(String(obj.id)).not.toContain('undefined');
      }
    });
  });

  // -------------------------------------------------------------------------
  // The two sites confirmed broken on rows that exist in production, named
  // individually rather than absorbed into the sweep above — these are the
  // ones a user hits today.
  // -------------------------------------------------------------------------
  describe('the two confirmed-live cases', () => {
    it('a Document written by databaseAdapter.create still gets an id (line 727)', async () => {
      // controllers/equityGrantController.js:66 creates the auto-generated
      // stock-option agreement this way; mercuryImportController.js:106 inserts
      // documents raw. Neither payload has an `_id`.
      seedAll(adapterRow);
      const docRow = adapterRow({ name: 'Option agreement — acme', companyId: 'COMP-OWN' });
      expect(docRow._id).toBeUndefined();
      DocumentModel.find.mockResolvedValue([docRow]);
      SemanticSearchService.search.mockResolvedValue({ results: [docRow] });

      const { body } = await runSuggestions();
      const docs = allResultObjects(body).filter(
        (o) => o.entityType === 'document' || o.type === 'document'
      );
      expect(docs.length).toBeGreaterThan(0);
      for (const d of docs) {
        expect(Object.prototype.hasOwnProperty.call(d, 'id')).toBe(true);
        expect(d.id).toBeTruthy();
      }
    });

    it('a Communication written by databaseAdapter.create still gets an id (line 445)', async () => {
      // controllers/Communication.js:69 creates these via the adapter; the
      // payload carries `communicationId` but no `_id`.
      seedAll(adapterRow);
      const commRow = adapterRow({
        Content: 'acme update', Sender: 's', Recipient: 'r',
        MessageType: 'email', companyId: 'COMP-OWN', communicationId: 'INVCOM-77',
      });
      expect(commRow._id).toBeUndefined();
      Communication.find.mockResolvedValue([commRow]);

      const { body } = await runSearch();
      const comms = allResultObjects(body).filter(
        (o) => o.entityType === 'communication' || o.entityType === 'message'
      );
      expect(comms.length).toBeGreaterThan(0);
      for (const c of comms) {
        expect(Object.prototype.hasOwnProperty.call(c, 'id')).toBe(true);
        expect(c.id).toBeTruthy();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Model-created rows must keep working. A fix that only handled adapter rows
  // and broke the rows that DO carry an `_id` would be a net regression.
  // -------------------------------------------------------------------------
  describe('on model-created rows (_id present) nothing regresses', () => {
    beforeEach(() => seedAll(modelRow));

    it('every result still has a usable id', async () => {
      const { status, body } = await runSearch();
      expect(status).toBe(200);
      const objects = allResultObjects(body);
      expect(objects.length).toBeGreaterThan(0);
      for (const obj of objects) {
        expect(obj.id).toBeTruthy();
      }
    });
  });

  // -------------------------------------------------------------------------
  // The non-identity parts of the response must be untouched. An id fix that
  // reshaped the payload would break the frontend in a new way.
  // -------------------------------------------------------------------------
  describe('the rest of the response shape is unchanged', () => {
    beforeEach(() => seedAll(adapterRow));

    it('keeps the display fields each result type carried', async () => {
      const { body } = await runSearch();
      const objects = allResultObjects(body);
      const stakeholder = objects.find((o) => o.entityType === 'stakeholder');
      expect(stakeholder).toBeDefined();
      expect(stakeholder.name).toBe('Acme Holdings');
      expect(stakeholder.email).toBe('a@acme.test');
      expect(stakeholder.relevance).toBeGreaterThan(0);
    });

    it('still answers 200 with a results container', async () => {
      const { status, body } = await runSearch();
      expect(status).toBe(200);
      expect(body).toBeTruthy();
    });
  });

  // -------------------------------------------------------------------------
  // Anti-vacuity (#1635).
  // -------------------------------------------------------------------------
  describe('anti-vacuity', () => {
    it('the models are actually consulted', async () => {
      seedAll(adapterRow);
      await runSearch();
      expect(Stakeholder.find).toHaveBeenCalled();
    });

    it('a query matching nothing drops the relevance-filtered entities', async () => {
      // If seedAll stopped producing matches, every "for (const obj of ...)"
      // loop above would pass over an empty array. The length assertions guard
      // that; this proves the matching is real rather than unconditional.
      //
      // Documents are deliberately EXCLUDED from this count: searchDocuments
      // delegates filtering to SemanticSearchService (`minRelevance: 0`) rather
      // than scoring locally, so a stubbed service legitimately returns its row
      // for any query. Asserting zero overall would be asserting something
      // about the mock, not the controller.
      seedAll(adapterRow);
      const { body } = await runSearch('zzzznomatch');
      const locallyScored = allResultObjects(body).filter(
        (o) => o.entityType !== 'document'
      );
      expect(locallyScored.length).toBe(0);
    });

    it('the documents site no longer PREFERS documentId, the one key that cannot resolve', () => {
      // This site was already defensive (`doc.documentId || doc._id`) and was
      // therefore NOT one of the 11 broken ones — but it preferred
      // `documentId`, which `findDocumentById` (documentController.js:516,530)
      // cannot resolve: it accepts the stored `id` or `row_id`, and
      // `createDocument` writes no `documentId` at all. So a present-but-DEAD
      // id, which is harder to diagnose than an absent one.
      //
      // Pinned as source because on a row carrying both keys the behaviour is
      // indistinguishable, so only the ordering is observable.
      const src = require('fs').readFileSync(
        require('path').join(__dirname, '..', '..', 'controllers', 'searchController.js'),
        'utf8'
      );
      expect(src).not.toMatch(/id: doc\.documentId \|\|/);
      expect(src).toMatch(/documentResultId/);
    });

    it('each entity exposes the id ITS OWN by-id endpoint accepts, not a uniform key', async () => {
      // The load-bearing property of this fix, and the reason a uniform
      // rowKey() would have been wrong: five of the seven detail endpoints
      // resolve ONLY by a business id (Valuation409A and Communication have no
      // fallback at all), so a row_id-first answer would 404 on them.
      //
      // The fixture carries BOTH a row_id and a business id with distinct
      // values, so the assertion can only pass if the right one was chosen.
      Stakeholder.find.mockResolvedValue([adapterRow({
        name: 'Acme Holdings', email: 'a@acme.test', role: 'investor',
        companyId: 'COMP-OWN', stakeholderId: 'stakeholder_abc',
      })]);
      Valuation409A.find.mockResolvedValue([adapterRow({
        // Scored on valuationFirm.name / notes / reason (searchController.js:457)
        // — NOT on a `valuationName`, which this handler never reads.
        valuationFirm: { name: 'Acme Valuations LLC' },
        companyId: 'COMP-OWN', valuationId: 'val_abc',
      })]);
      Communication.find.mockResolvedValue([adapterRow({
        Content: 'Acme update', Sender: 's', Recipient: 'r', MessageType: 'email',
        companyId: 'COMP-OWN', communicationId: 'comm_abc',
      })]);
      ShareClass.find.mockResolvedValue([adapterRow({
        name: 'Acme Series A', companyId: 'COMP-OWN', shareClassId: 'sc_abc',
      })]);
      Company.find.mockResolvedValue([adapterRow({
        CompanyName: 'Acme Inc', companyId: 'COMP-ACME',
      })]);
      Task.find.mockResolvedValue([adapterRow({
        title: 'Acme diligence', description: 'd', status: 'open', companyId: 'COMP-OWN',
      })]);
      SemanticSearchService.search.mockResolvedValue({ results: [] });
      DocumentModel.find.mockResolvedValue([]);

      const { body } = await runSearch();
      const byType = {};
      for (const o of allResultObjects(body)) byType[o.entityType] = o;

      // Endpoints that accept ONLY a business id.
      expect(byType.valuation?.id).toBe('val_abc');
      expect(byType.message?.id ?? byType.communication?.id).toBe('comm_abc');
      // Endpoints where the business id is accepted and the generic key is not
      // dependable on a non-model-created row.
      expect(byType.stakeholder?.id).toBe('stakeholder_abc');
      expect(byType.share_class?.id ?? byType.shareClass?.id).toBe('sc_abc');
      expect(byType.company?.id).toBe('COMP-ACME');
      // Task has no business id at all, so a generic key is the only option —
      // and on an adapter row that means row_id.
      expect(byType.task?.id).toMatch(/^row-/);
    });
  });
});
