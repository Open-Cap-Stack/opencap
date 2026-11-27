/**
 * Regression tests for issue #828
 *
 * GET /data-rooms/:id/documents, GET /data-rooms/:id/investors and
 * POST /data-rooms/:id/invite all 404'd in production: the routes were never
 * defined and the controller had no handlers for them. The data rooms UI calls
 * all three, wrapping the GETs in `.catch(() => ({ data: [] }))`, so a room
 * with real content rendered as an empty room instead of erroring.
 *
 * The UI consumes a bare JSON array from both GETs, reads `name` on each
 * document and `email`/`accessLevel` on each investor.
 */

const dataRoomController = require('../../../controllers/dataRoomController');
const DataRoom = require('../../../models/DataRoom');
const zerodbService = require('../../../services/zerodbService');

jest.mock('../../../models/DataRoom');
jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

DataRoom.permissionLevels = ['view', 'download', 'upload', 'admin'];

const ROOM_ID = 'dr_727ec002-6900-44e1-b16e-512c2f4176b3';
const COMPANY = 'company-456';

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

const makeReq = (overrides = {}) => ({
  body: {},
  params: { id: ROOM_ID },
  query: {},
  user: { userId: 'user-123', companyId: COMPANY, role: 'founder' },
  ...overrides,
});

const room = (overrides = {}) => ({
  dataRoomId: ROOM_ID,
  ownerCompany: COMPANY,
  createdBy: 'user-123',
  documents: [],
  permissions: [],
  ...overrides,
});

/**
 * Issue #1876: a `documents` row as the real create path stores it — carrying
 * a `companyId`.
 *
 * These fixtures previously had no tenancy at all, which made them model a row
 * that `documentController.getDocuments` would not return either: that handler
 * pins `filter.companyId = resolvedCompanyId` (`documentController.js:364`)
 * and refuses outright when no scope resolves, so a document with no company
 * is ALREADY invisible to the main documents list. Hydration here now applies
 * the same rule, so the fixtures are corrected to real rows rather than the
 * labelling assertions being weakened to accept untenanted ones.
 *
 * These tests are about LABELLING (#828's finding: generated documents carry
 * `title`/`fileName` and no `name`, so the UI showed raw UUIDs). Tenancy is
 * covered separately in
 * tests/security/dataRoomDocumentHydrationScope.test.js.
 */
const doc = (rowId, fields) => ({
  row_id: rowId,
  row_data: { id: rowId, companyId: COMPANY, ...fields },
});

describe('issue #828 — data room sub-resource endpoints', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    DataRoom.hasPermission = jest.fn().mockReturnValue(false);
    DataRoom.logActivity = jest.fn().mockResolvedValue({});
    DataRoom.addPermission = jest.fn().mockResolvedValue({});
    zerodbService.queryTable.mockResolvedValue({ data: [] });
  });

  describe('getDataRoomDocuments', () => {
    it('is exported as a handler', () => {
      expect(typeof dataRoomController.getDataRoomDocuments).toBe('function');
    });

    it('returns a bare array of the room documents, hydrated with real names', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        documents: [{ documentId: 'doc-1', addedBy: 'user-123', addedAt: '2026-11-25' }],
      }));
      zerodbService.queryTable.mockResolvedValue({
        data: [doc('doc-1', { name: 'Term Sheet.pdf', category: 'legal' })],
      });

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = res.json.mock.calls[0][0];
      expect(Array.isArray(payload)).toBe(true);
      expect(payload).toHaveLength(1);
      expect(payload[0].name).toBe('Term Sheet.pdf');
      expect(payload[0].id).toBe('doc-1');
    });

    // Real production shape: generated documents carry `title` + `fileName`
    // and no `name`, so a name-only fallback chain showed the raw UUID.
    it.each([
      ['title', { title: 'Restated Certificate of Incorporation' }, 'Restated Certificate of Incorporation'],
      ['fileName', { fileName: 'cert.pdf' }, 'cert.pdf'],
      ['documentName', { documentName: 'Board Consent' }, 'Board Consent'],
      ['originalFilename', { originalFilename: 'upload.docx' }, 'upload.docx'],
      ['name over title', { name: 'Preferred', title: 'Ignored' }, 'Preferred'],
    ])('labels a document by its %s', async (_label, fields, expected) => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        documents: [{ documentId: 'doc-1' }],
      }));
      zerodbService.queryTable.mockResolvedValue({
        data: [doc('doc-1', fields)],
      });

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.json.mock.calls[0][0][0].name).toBe(expected);
    });

    it('falls back to the document id only when the row carries no label at all', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        documents: [{ documentId: 'doc-1' }],
      }));
      zerodbService.queryTable.mockResolvedValue({
        data: [doc('doc-1', { status: 'active' })],
      });

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.json.mock.calls[0][0][0].name).toBe('doc-1');
    });

    it('matches a document addressable only by its ZeroDB row_id', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        documents: [{ documentId: 'row-abc' }],
      }));
      zerodbService.queryTable.mockResolvedValue({
        // No `id` inside row_data on purpose — addressable ONLY by row_id is
        // the point of this case, so the `doc()` helper is not used here.
        // `companyId` is #1876's addition: a raw-inserted row still carries
        // tenancy, and a row without it is correctly unhydratable now.
        data: [{ row_id: 'row-abc', row_data: { name: 'Cap Table.xlsx', companyId: COMPANY } }],
      });

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.json.mock.calls[0][0][0].name).toBe('Cap Table.xlsx');
    });

    it('keeps a reference whose document no longer resolves instead of dropping it', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        documents: [{ documentId: 'missing-doc' }],
      }));
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      const payload = res.json.mock.calls[0][0];
      expect(payload).toHaveLength(1);
      expect(payload[0].documentId).toBe('missing-doc');
    });

    it('still returns the references when document hydration throws', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        documents: [{ documentId: 'doc-1' }],
      }));
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB down'));

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0]).toHaveLength(1);
    });

    it('returns an empty array for a room with no documents', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room());

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it('404s for an unknown room', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(null);

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('403s for a caller from another company with no explicit permission', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({ ownerCompany: 'other-company' }));

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(403);
    });

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to the platform roles rather than deleted, so the legitimate
    // platform-override path stays covered.
    it.each(['super_admin', 'superadmin'])('allows cross-company role %s', async (role) => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({ ownerCompany: 'other-company' }));

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(
        makeReq({ user: { userId: 'u', companyId: COMPANY, role } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
    });

    // Issue #1007/#1008: the inverted half — a plain `admin` from another
    // company gets the same 403 as any other company-scoped role.
    it('does NOT allow a plain admin from another company', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({ ownerCompany: 'other-company' }));

      const res = makeRes();
      await dataRoomController.getDataRoomDocuments(
        makeReq({ user: { userId: 'u', companyId: COMPANY, role: 'admin' } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  describe('getDataRoomInvestors', () => {
    it('is exported as a handler', () => {
      expect(typeof dataRoomController.getDataRoomInvestors).toBe('function');
    });

    it('returns a bare array shaped with email and accessLevel', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        permissions: [
          { userId: 'u-1', email: 'lp@fund.com', level: 'download', grantedAt: '2026-11-25' },
        ],
      }));

      const res = makeRes();
      await dataRoomController.getDataRoomInvestors(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = res.json.mock.calls[0][0];
      expect(Array.isArray(payload)).toBe(true);
      expect(payload[0].email).toBe('lp@fund.com');
      expect(payload[0].accessLevel).toBe('download');
    });

    it('defaults accessLevel to view when the permission has no level', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({
        permissions: [{ email: 'lp@fund.com' }],
      }));

      const res = makeRes();
      await dataRoomController.getDataRoomInvestors(makeReq(), res);

      expect(res.json.mock.calls[0][0][0].accessLevel).toBe('view');
    });

    it('returns an empty array for a room with no investors', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room());

      const res = makeRes();
      await dataRoomController.getDataRoomInvestors(makeReq(), res);

      expect(res.json).toHaveBeenCalledWith([]);
    });

    it('404s for an unknown room', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(null);

      const res = makeRes();
      await dataRoomController.getDataRoomInvestors(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('403s for a caller from another company with no explicit permission', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room({ ownerCompany: 'other-company' }));

      const res = makeRes();
      await dataRoomController.getDataRoomInvestors(makeReq(), res);

      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  describe('inviteInvestor', () => {
    it('is exported as a handler', () => {
      expect(typeof dataRoomController.inviteInvestor).toBe('function');
    });

    it('grants a permission and returns the created investor', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room());
      DataRoom.hasPermission.mockReturnValue(true);

      const res = makeRes();
      await dataRoomController.inviteInvestor(
        makeReq({ body: { email: 'lp@fund.com', accessLevel: 'download' } }),
        res
      );

      expect(DataRoom.addPermission).toHaveBeenCalledWith(
        ROOM_ID,
        { email: 'lp@fund.com', level: 'download' },
        'user-123'
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json.mock.calls[0][0]).toMatchObject({
        email: 'lp@fund.com',
        accessLevel: 'download',
      });
    });

    it('defaults accessLevel to view', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room());
      DataRoom.hasPermission.mockReturnValue(true);

      const res = makeRes();
      await dataRoomController.inviteInvestor(makeReq({ body: { email: 'lp@fund.com' } }), res);

      expect(DataRoom.addPermission.mock.calls[0][1].level).toBe('view');
    });

    it('400s when email is missing', async () => {
      const res = makeRes();
      await dataRoomController.inviteInvestor(makeReq({ body: {} }), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(DataRoom.addPermission).not.toHaveBeenCalled();
    });

    it('400s on an invalid access level', async () => {
      const res = makeRes();
      await dataRoomController.inviteInvestor(
        makeReq({ body: { email: 'lp@fund.com', accessLevel: 'superuser' } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(DataRoom.addPermission).not.toHaveBeenCalled();
    });

    it('404s for an unknown room', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(null);

      const res = makeRes();
      await dataRoomController.inviteInvestor(makeReq({ body: { email: 'lp@fund.com' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('403s for a caller without room admin permission', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room());
      DataRoom.hasPermission.mockReturnValue(false);

      const res = makeRes();
      await dataRoomController.inviteInvestor(makeReq({ body: { email: 'lp@fund.com' } }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(DataRoom.addPermission).not.toHaveBeenCalled();
    });

    it('still succeeds when activity logging fails', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue(room());
      DataRoom.hasPermission.mockReturnValue(true);
      DataRoom.logActivity.mockRejectedValue(new Error('log unavailable'));

      const res = makeRes();
      await dataRoomController.inviteInvestor(makeReq({ body: { email: 'lp@fund.com' } }), res);

      expect(res.status).toHaveBeenCalledWith(201);
    });
  });
});
