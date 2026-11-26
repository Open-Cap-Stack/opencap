'use strict';

/**
 * Issue #944 — tax documents: a guard that existed and was not called,
 * and that was itself broken
 *
 * controllers/taxDocumentController.js had a correct-looking
 * hasDocumentAccess(user, document) helper, called by exactly 2 of 6 handlers.
 * listTaxDocuments, createTaxDocument, updateTaxDocument and deleteTaxDocument
 * never called it. A guard that exists and is not called is worse than no
 * guard, because the file reads as protected.
 *
 * Two further problems, neither in the original report:
 *
 *   A. The helper itself was broken in BOTH directions.
 *      - `user.role === 'admin'` did not match `super_admin` (the #881 bug
 *        class), so the platform role was denied its own company's documents.
 *      - The same-company role list was ['accountant','finance','cfo','ceo'],
 *        and 'finance'/'cfo'/'ceo' are NOT roles this system has
 *        (rbacMiddleware defines super_admin, admin, founder, accountant,
 *        investor, manager, employee, service_provider, client). So it matched
 *        three nonexistent roles while missing `founder`, which the routes
 *        admit.
 *      Applying the helper to four more handlers without fixing it would have
 *      403'd founders on their own tax documents — a functional break hiding
 *      behind the security fix.
 *
 *   B. listTaxDocuments had `if (req.user.role !== 'admin') query.stakeholderId
 *      = userId`. That does not match 'super_admin', so a super_admin fell
 *      through to an ENTIRELY UNFILTERED query and received every company's
 *      tax documents. Same bare-equality bug as A, but failing OPEN on a bulk
 *      read rather than closed on a single record.
 *
 * These records carry SSNs/TINs and distribution amounts, so the tests are
 * explicit about what a refused caller can and cannot see.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));
jest.mock('../../services/fileStorageService', () => ({
  getFileStream: jest.fn(),
  downloadFile: jest.fn(),
  deleteFile: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/taxDocumentController');

const OWNER_CO = 'ainative-studio';
const OTHER_CO = 'spacetime-industries';

const VICTIM_DOC = {
  id: 'tax-victim',
  _id: 'tax-victim',
  name: 'K-1 2026',
  fileName: 'k1.pdf',
  type: 'K-1',
  taxYear: 2026,
  stakeholderId: 'victim-user',
  companyId: OWNER_CO,
  taxpayerId: 'SSN_MARKER_123456789',
  fileId: 'file-1',
};

const OUTSIDER_ACCOUNTANT = { userId: 'acc-1', role: 'accountant', companyId: OTHER_CO };
const OWNER_FOUNDER = { userId: 'f-1', role: 'founder', companyId: OWNER_CO };
const OWNER_ACCOUNTANT = { userId: 'acc-2', role: 'accountant', companyId: OWNER_CO };
const SUPER_ADMIN = { userId: 'sa', role: 'super_admin', companyId: OTHER_CO };
const THE_STAKEHOLDER = { userId: 'victim-user', role: 'employee', companyId: OWNER_CO };
const UNRELATED_EMPLOYEE = { userId: 'emp-9', role: 'employee', companyId: OWNER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  databaseAdapter.findById.mockResolvedValue(VICTIM_DOC);
  databaseAdapter.find.mockResolvedValue([]);
});

describe('Issue #944 — tax document ownership', () => {
  describe('problem A: the helper denied legitimate privileged roles', () => {
    it('a super_admin can read a document (role === "admin" did not match it)', async () => {
      const res = await call('getTaxDocument', SUPER_ADMIN, { params: { id: 'tax-victim' } });

      expect(res.statusCode).toBe(200);
    });

    it('a founder of the OWNING company can read it', async () => {
      // 'founder' was absent from the old same-company list, so this was 403.
      const res = await call('getTaxDocument', OWNER_FOUNDER, { params: { id: 'tax-victim' } });

      expect(res.statusCode).toBe(200);
    });

    it('an accountant of the owning company can read it', async () => {
      const res = await call('getTaxDocument', OWNER_ACCOUNTANT, { params: { id: 'tax-victim' } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('the self-access path stays intact', () => {
    it('the stakeholder reads their own tax document without a privileged role', async () => {
      // Load-bearing: removing this branch locks employees out of their own
      // K-1/1099 forms.
      const res = await call('getTaxDocument', THE_STAKEHOLDER, { params: { id: 'tax-victim' } });

      expect(res.statusCode).toBe(200);
    });

    it('an unrelated employee at the same company is still refused', async () => {
      // Same company, but 'employee' is not a privileged tax role and this is
      // not their document.
      const res = await call('getTaxDocument', UNRELATED_EMPLOYEE, { params: { id: 'tax-victim' } });

      // #1037: 404 now. Note this case is SAME-company — the refusal is about
      // the role and the document not being theirs, not about tenancy — and it
      // still answers identically to a missing document, which is the point:
      // an insider must not be able to enumerate colleagues' tax forms either.
      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('SSN_MARKER_123456789');
    });
  });

  describe('cross-company access is refused without disclosing the record', () => {
    it.each(['getTaxDocument', 'downloadTaxDocument'])('%s refuses and leaks no taxpayer id', async (handler) => {
      const res = await call(handler, OUTSIDER_ACCOUNTANT, { params: { id: 'tax-victim' } });

      // Issue #1037: this was 403, and the comment here said 404 "would be
      // stronger anti-enumeration for records carrying SSNs/TINs, but changing
      // an established response contract is out of scope here — filed
      // separately instead." That separate issue was #1037, and it is now
      // resolved: nothing consumes these endpoints (zero `tax-documents` hits
      // across opencap-frontend, packages/ and scripts/), so no client branches
      // on 403-vs-404 and the stronger choice is free to take.
      expect(res.statusCode).toBe(404);
      expect(res.statusCode).not.toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('SSN_MARKER_123456789');
      expect(JSON.stringify(res.body)).not.toContain('K-1 2026');
    });
  });

  describe('the four handlers that never called the guard', () => {
    it('updateTaxDocument MUTATES NOTHING when refused', async () => {
      const res = await call('updateTaxDocument', OUTSIDER_ACCOUNTANT, {
        params: { id: 'tax-victim' },
        body: { name: 'tampered' },
      });

      // #1037: 404 now, see the cross-company block above. The load-bearing
      // half is unchanged — refused means nothing was written.
      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteTaxDocument DESTROYS NOTHING when refused', async () => {
      const res = await call('deleteTaxDocument', OUTSIDER_ACCOUNTANT, {
        params: { id: 'tax-victim' },
      });

      // #1037: 404 now. Refused still means nothing was destroyed.
      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('updateTaxDocument strips companyId and stakeholderId for non-admins', async () => {
      // Reassigning either field would move the document to another tenant or
      // another person, defeating the ownership check entirely.
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...VICTIM_DOC });

      await call('updateTaxDocument', OWNER_ACCOUNTANT, {
        params: { id: 'tax-victim' },
        body: { name: 'legit', companyId: OTHER_CO, stakeholderId: 'someone-else' },
      });

      const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(update).not.toHaveProperty('companyId');
      expect(update).not.toHaveProperty('stakeholderId');
      expect(update.name).toBe('legit');
    });

    it('createTaxDocument ignores a client-supplied companyId', async () => {
      databaseAdapter.create.mockResolvedValue({ id: 'new' });

      await call('createTaxDocument', OUTSIDER_ACCOUNTANT, {
        body: {
          name: 'planted', fileName: 'x.pdf', type: 'K-1', taxYear: 2026,
          stakeholderId: 'victim-user', companyId: OWNER_CO,
        },
      });

      const [, record] = databaseAdapter.create.mock.calls[0];
      expect(record.companyId).toBe(OTHER_CO);
      expect(record.companyId).not.toBe(OWNER_CO);
    });

    it('createTaxDocument refuses a scopeless caller', async () => {
      const res = await call('createTaxDocument', { userId: 'n', role: 'accountant', companyId: null }, {
        body: { name: 'x', fileName: 'x.pdf', type: 'K-1', taxYear: 2026, stakeholderId: 's' },
      });

      expect(res.statusCode).toBe(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });
  });

  describe('problem B: listTaxDocuments failed OPEN for super_admin', () => {
    it('a privileged company role is confined to its own company', async () => {
      await call('listTaxDocuments', OWNER_ACCOUNTANT, {});

      const [, query] = databaseAdapter.find.mock.calls[0];
      expect(query.companyId).toBe(OWNER_CO);
    });

    it('a non-privileged role sees only their own documents', async () => {
      await call('listTaxDocuments', UNRELATED_EMPLOYEE, {});

      const [, query] = databaseAdapter.find.mock.calls[0];
      expect(query.stakeholderId).toBe('emp-9');
    });

    it('a scopeless privileged caller gets nothing rather than everything', async () => {
      const res = await call('listTaxDocuments', { userId: 'n', role: 'accountant', companyId: null }, {});

      expect(res.body).toEqual({ taxDocuments: [], count: 0 });
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('an admin tier may still read platform-wide, deliberately', async () => {
      await call('listTaxDocuments', SUPER_ADMIN, {});

      const [, query] = databaseAdapter.find.mock.calls[0];
      // Unscoped is correct HERE and only here — it is what the old code did
      // for everyone whose role string was not exactly 'admin'.
      expect(query.companyId).toBeUndefined();
      expect(query.stakeholderId).toBeUndefined();
    });
  });

  describe('untenanted documents (#970)', () => {
    it('a document with no companyId is not readable by an arbitrary company role', async () => {
      databaseAdapter.findById.mockResolvedValue({
        id: 'tax-orphan', name: 'ORPHAN_DOC', stakeholderId: 'someone', fileId: 'f',
      });

      const res = await call('getTaxDocument', OWNER_ACCOUNTANT, { params: { id: 'tax-orphan' } });

      // #1037: 404 now. #970's deny-on-indeterminable rule is unchanged — an
      // untenanted document is still refused, just indistinguishably from one
      // that does not exist.
      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('ORPHAN_DOC');
    });

    it('but its own stakeholder can still read it', async () => {
      databaseAdapter.findById.mockResolvedValue({
        id: 'tax-orphan', name: 'ORPHAN_DOC', stakeholderId: 'victim-user', fileId: 'f',
      });

      const res = await call('getTaxDocument', THE_STAKEHOLDER, { params: { id: 'tax-orphan' } });

      expect(res.statusCode).toBe(200);
    });
  });
});
