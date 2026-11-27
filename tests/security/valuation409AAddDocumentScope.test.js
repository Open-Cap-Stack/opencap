'use strict';

/**
 * Issue #1852 — 409A `addDocument` guarded `valuationId` and stored an
 * unvalidated caller-supplied `documentId` onto the compliance record.
 *
 * `POST /api/v1/valuations/:valuationId/documents` takes two identifiers. #897
 * guarded one, thoroughly. The other reached
 * `Valuation409A.addDocument(valuationId, { documentId, type, name }, ...)`
 * verbatim, which pushes it onto the valuation's `documents` array — the array
 * `services/valuationAuditService.js` builds a 409A compliance timeline from.
 *
 * Route is live and open to ordinary customers: `valuation409ARoutes.js:489`
 * gates it on `super_admin, admin, founder, accountant`.
 *
 * ## Severity, measured and bounded
 *
 * NOT a cross-tenant document read. Every consumer of `valuation.documents`
 * (valuationAuditService:75 and :136) reads `type`, `name`, `uploadedAt` and
 * `uploadedBy` — none reads `documentId`, so a foreign id fetched nothing. What
 * it corrupted is the 409A audit trail: a compliance record citing a supporting
 * document that may not exist or may belong to another company, with nothing
 * reconciling it. #1026/#1533/#1064 are three live examples of the same class
 * in this product.
 *
 * ## THE RISK THIS FIX CARRIES, which is larger than the bug
 *
 * The obvious guard — `Document.findByDocumentId(documentId)` — rejects EVERY
 * legitimate document and does so fail-closed, which reads as a working
 * control. #1764/#1798 established why: `documentController.js:229-244` stores
 * the generated id under `id` and `_id` and NEVER under a `documentId` key, so
 * no API-created row has the column that lookup filters on. A client holds
 * `id` (= `row_id || row_data.id`).
 *
 * That makes the resolution cases below at least as load-bearing as the refusal
 * cases, and `resolves a document by the id a client actually holds` is the
 * single most important test in this file. #1798 fixed exactly this mistake in
 * websocketService; this is the same trap one controller over.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/Valuation409A', () => ({
  findOne: jest.fn(),
  addDocument: jest.fn(),
}));
jest.mock('../../models/Document', () => ({
  findOne: jest.fn(),
  findByDocumentId: jest.fn(),
}));
jest.mock('../../services/valuationAuditService', () => ({}));

const Valuation409A = require('../../models/Valuation409A');
const Document = require('../../models/Document');
const controller = require('../../controllers/valuation409AController');

const OWNER_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const FOUNDER = { _id: 'u-f', userId: 'u-f', role: 'founder', companyId: OWNER_CO };
const ACCOUNTANT = { _id: 'u-a', userId: 'u-a', role: 'accountant', companyId: OWNER_CO };
const PLATFORM = { _id: 'u-s', userId: 'u-s', role: 'super_admin', companyId: OWNER_CO };

const VALUATION = { valuationId: 'VAL-1', companyId: OWNER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

/**
 * `valuation: null` models "findOne found nothing", so the path param must
 * still carry an id — otherwise the helper dereferences null and the test fails
 * inside ITSELF, before the controller is ever entered. That reads as a real
 * 404 in the summary while proving nothing about the handler.
 */
const addDoc = async (user, body, valuation = VALUATION) => {
  Valuation409A.findOne.mockResolvedValue(valuation);
  const res = mkRes();
  await controller.addDocument({
    params: { valuationId: valuation ? valuation.valuationId : 'VAL-ABSENT' },
    query: {}, body, user,
    resolvedCompanyId: user ? user.companyId : null,
  }, res);
  return res;
};

/**
 * Documents keyed by the field they are addressable under, so each resolution
 * path can be exercised independently. `byKey` says which filter key finds it.
 */
const makeDocStore = (docs) => {
  Document.findOne.mockImplementation(async (filter) => {
    const [key, value] = Object.entries(filter)[0];
    const hit = docs.find((d) => d.byKey === key && d.value === value);
    return hit ? hit.row : null;
  });
  Document.findByDocumentId.mockImplementation(async (id) => {
    const hit = docs.find((d) => d.byKey === 'documentId' && d.value === id);
    return hit ? hit.row : null;
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  Valuation409A.addDocument.mockResolvedValue({ valuationId: 'VAL-1', documents: [] });
  makeDocStore([]);
});

describe('#1852 — addDocument validates documentId against the valuation\'s company', () => {
  describe('resolution: a document is found by the id a client actually holds', () => {
    /**
     * These are the fail-closed cases. A guard that cannot find a legitimate
     * document refuses every real attachment while looking like a security
     * control — #1798's exact finding, which is why resolution is tested before
     * refusal here.
     */
    it('resolves by `id` — the field the create path writes and reads expose', async () => {
      makeDocStore([{ byKey: 'id', value: 'DOC-1', row: { id: 'DOC-1', companyId: OWNER_CO } }]);

      const res = await addDoc(FOUNDER, { documentId: 'DOC-1', type: 'report', name: 'r.pdf' });

      expect(Valuation409A.addDocument).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(404);
    });

    it('resolves by `row_id` for a raw-inserted row', async () => {
      // mercuryImportController.js:106 inserts rows directly, so `id` is absent
      // and only `row_id` addresses them. `Document.findById` would miss these:
      // it tries `_id` only.
      makeDocStore([{ byKey: 'row_id', value: 'zr_9', row: { row_id: 'zr_9', companyId: OWNER_CO } }]);

      const res = await addDoc(FOUNDER, { documentId: 'zr_9', type: 'report', name: 'r.pdf' });

      expect(Valuation409A.addDocument).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(404);
    });

    it('resolves by `_id` for a model-created row', async () => {
      makeDocStore([{ byKey: '_id', value: 'DOC-2', row: { _id: 'DOC-2', companyId: OWNER_CO } }]);

      const res = await addDoc(FOUNDER, { documentId: 'DOC-2', type: 'report', name: 'r.pdf' });

      expect(Valuation409A.addDocument).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(404);
    });

    it('still resolves a legacy row that DOES carry a documentId', async () => {
      // The legacy lookup is kept LAST rather than dropped, so such a row does
      // not become newly inaccessible.
      makeDocStore([{ byKey: 'documentId', value: 'legacy-1', row: { documentId: 'legacy-1', companyId: OWNER_CO } }]);

      const res = await addDoc(FOUNDER, { documentId: 'legacy-1', type: 'report', name: 'r.pdf' });

      expect(Valuation409A.addDocument).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(404);
    });

    it('accepts a document tenanted under `ownerCompany`, the schema spelling', async () => {
      // models/Document.js:47 declares `ownerCompany`; the create path writes
      // `companyId`. A literal comparison against either alone is wrong for
      // half the rows, so BOTH spellings are asserted — this one and the
      // `companyId` cases above.
      makeDocStore([{ byKey: 'id', value: 'DOC-3', row: { id: 'DOC-3', ownerCompany: OWNER_CO } }]);

      const res = await addDoc(FOUNDER, { documentId: 'DOC-3', type: 'report', name: 'r.pdf' });

      expect(Valuation409A.addDocument).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(404);
    });

    it('passes the ids through unchanged — the guard authorizes, it does not rewrite', async () => {
      makeDocStore([{ byKey: 'id', value: 'DOC-1', row: { id: 'DOC-1', companyId: OWNER_CO } }]);

      await addDoc(FOUNDER, { documentId: 'DOC-1', type: 'report', name: 'r.pdf' });

      expect(Valuation409A.addDocument).toHaveBeenCalledWith(
        'VAL-1',
        { documentId: 'DOC-1', type: 'report', name: 'r.pdf' },
        'u-f'
      );
    });
  });

  describe('a foreign or missing document is refused, and nothing is written', () => {
    it.each([
      ['founder', FOUNDER],
      ['accountant', ACCOUNTANT],
    ])('%s cannot attach another company\'s document', async (_n, user) => {
      makeDocStore([{ byKey: 'id', value: 'DOC-V', row: { id: 'DOC-V', companyId: VICTIM_CO } }]);

      const res = await addDoc(user, { documentId: 'DOC-V', type: 'report', name: 'v.pdf' });

      // The decisive assertion: the compliance record is never mutated.
      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('refuses a foreign document tenanted under `ownerCompany`', async () => {
      makeDocStore([{ byKey: 'id', value: 'DOC-V', row: { id: 'DOC-V', ownerCompany: VICTIM_CO } }]);

      const res = await addDoc(FOUNDER, { documentId: 'DOC-V', type: 'report', name: 'v.pdf' });

      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('refuses a document with NO tenancy under any spelling', async () => {
      // #970: tenancy that cannot be established is denied, never assumed.
      makeDocStore([{ byKey: 'id', value: 'DOC-N', row: { id: 'DOC-N', title: 'orphan' } }]);

      const res = await addDoc(FOUNDER, { documentId: 'DOC-N', type: 'report', name: 'n.pdf' });

      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('refuses a documentId that resolves to nothing', async () => {
      const res = await addDoc(FOUNDER, { documentId: 'DOC-NOPE', type: 'report', name: 'x.pdf' });

      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('refuses a missing documentId rather than storing undefined', async () => {
      const res = await addDoc(FOUNDER, { type: 'report', name: 'x.pdf' });

      // The refusal is what this test is for, and it is unchanged.
      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      // Issue #1863: was 404 "Document not found", which sent a caller who
      // named NO document looking for a document. Now names the field,
      // matching what dataRoomController.addDocument already answers for the
      // identical field. No allow/deny outcome changed.
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toBe('documentId is required');
    });

    it('a foreign document is INDISTINGUISHABLE from a nonexistent one', async () => {
      // Anti-enumeration: if these differed, the endpoint would confirm which
      // document ids exist at other companies.
      makeDocStore([{ byKey: 'id', value: 'DOC-V', row: { id: 'DOC-V', companyId: VICTIM_CO } }]);
      const foreign = await addDoc(FOUNDER, { documentId: 'DOC-V', type: 't', name: 'n' });

      makeDocStore([]);
      const absent = await addDoc(FOUNDER, { documentId: 'DOC-ABSENT', type: 't', name: 'n' });

      expect(foreign.statusCode).toBe(absent.statusCode);
      expect(foreign.body).toEqual(absent.body);
    });

    it('a throwing Document lookup fails CLOSED', async () => {
      // The dangerous direction. "Could not disprove ownership, so allow" would
      // turn an outage in the documents table into an unvalidated write on a
      // compliance record.
      Document.findOne.mockImplementation(async () => { throw new Error('zerodb down'); });
      Document.findByDocumentId.mockImplementation(async () => { throw new Error('zerodb down'); });

      const res = await addDoc(FOUNDER, { documentId: 'DOC-1', type: 'report', name: 'r.pdf' });

      // Fails closed — the assertion this test exists for, unchanged.
      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      // Issue #1863: was 404 "Document not found", which reported a transport
      // failure as a verdict about the data — the conflation #1082 exists to
      // prevent ("an empty result here means the request did not reach a
      // table, NOT that the table is empty"). A caller told "not found"
      // retries with a DIFFERENT id; one told the lookup failed retries the
      // SAME request. Still a deny, now with the right reason.
      expect(res.statusCode).toBe(503);
      expect(res.body.error).not.toMatch(/not found/i);
    });
  });

  describe('the check is against the VALUATION\'s company, not the caller\'s', () => {
    it('super_admin may attach to another company\'s valuation', async () => {
      // assertValuationOwnership short-circuits for a platform role (#1007), so
      // the access decision is unchanged by this fix.
      makeDocStore([{ byKey: 'id', value: 'DOC-V', row: { id: 'DOC-V', companyId: VICTIM_CO } }]);

      const res = await addDoc(PLATFORM, { documentId: 'DOC-V', type: 't', name: 'n' },
        { valuationId: 'VAL-2', companyId: VICTIM_CO });

      expect(Valuation409A.addDocument).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(404);
    });

    it('super_admin still cannot MIX companies on one compliance record', async () => {
      // THE CASE A REVIEWER SHOULD CHECK. The comparison deliberately uses the
      // valuation's company rather than `req.user`, so this is refused: a 409A
      // record for company X citing company Y's document is inconsistent
      // whoever creates it. Passing `req.user` instead would short-circuit to
      // true for a platform role and silently allow it — a one-argument change
      // that looks like a correction.
      makeDocStore([{ byKey: 'id', value: 'DOC-MINE', row: { id: 'DOC-MINE', companyId: OWNER_CO } }]);

      const res = await addDoc(PLATFORM, { documentId: 'DOC-MINE', type: 't', name: 'n' },
        { valuationId: 'VAL-2', companyId: VICTIM_CO });

      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('refuses when the valuation itself has no determinable company', async () => {
      makeDocStore([{ byKey: 'id', value: 'DOC-1', row: { id: 'DOC-1', companyId: OWNER_CO } }]);

      const res = await addDoc(PLATFORM, { documentId: 'DOC-1', type: 't', name: 'n' },
        { valuationId: 'VAL-3' });

      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });
  });

  describe('#897 is still in force', () => {
    it('a founder at another company is refused before the document is even looked up', async () => {
      // This fix touches the same handler, so one case pins the pre-existing
      // valuation-ownership check; nothing else here would catch its removal.
      makeDocStore([{ byKey: 'id', value: 'DOC-1', row: { id: 'DOC-1', companyId: VICTIM_CO } }]);

      const res = await addDoc(FOUNDER, { documentId: 'DOC-1', type: 't', name: 'n' },
        { valuationId: 'VAL-9', companyId: VICTIM_CO });

      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
      expect(Document.findOne).not.toHaveBeenCalled();
    });

    it('a nonexistent valuation is still a 404', async () => {
      const res = await addDoc(FOUNDER, { documentId: 'DOC-1', type: 't', name: 'n' }, null);

      expect(Valuation409A.addDocument).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });
  });
});
