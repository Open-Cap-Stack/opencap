/**
 * Regression tests for issue #795
 * BUG: companyId query override bypassed company scoping on the documents and
 * data rooms list endpoints.
 *
 * `getDocuments`, `getDataRooms` and `getDataRoomStats` all resolved their DB
 * filter as `req.query.companyId || req.user.companyId` with no role check, so
 * any authenticated caller could read another tenant's rows by supplying that
 * tenant's id in the query string. The override must now only be honoured for
 * admin / super_admin.
 */

const dataRoomController = require('../../../controllers/dataRoomController');
const documentController = require('../../../controllers/documentController');
const DataRoom = require('../../../models/DataRoom');
const zerodbService = require('../../../services/zerodbService');

jest.mock('../../../models/DataRoom');
jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));
jest.mock('../../../services/vectorService', () => ({}));
jest.mock('../../../services/websocketService', () => ({}));
jest.mock('../../../services/fileStorageService', () => ({}));
jest.mock('../../../services/eventStreamingService', () => ({}));
jest.mock('../../../services/documentGeneratorService', () => ({}));
jest.mock('../../../models/DocumentFolder', () => ({}));

const OWN_COMPANY = 'company-own';
const VICTIM_COMPANY = 'company-victim';

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

const makeReq = (role, query = {}) => ({
  body: {},
  params: {},
  query,
  user: { userId: 'user-1', companyId: OWN_COMPANY, role },
});

describe('issue #795 — companyId query override must respect company scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    DataRoom.findByCompany.mockResolvedValue([]);
    zerodbService.queryTable.mockResolvedValue({ data: [] });
  });

  describe('getDocuments', () => {
    it('ignores a cross-company companyId override for a non-admin caller', async () => {
      const req = makeReq('employee', { companyId: VICTIM_COMPANY });
      await documentController.getDocuments(req, makeRes());

      expect(zerodbService.queryTable).toHaveBeenCalled();
      const [, options] = zerodbService.queryTable.mock.calls[0];
      expect(options.filter.companyId).toBe(OWN_COMPANY);
      expect(options.filter.companyId).not.toBe(VICTIM_COMPANY);
    });

    // Issue #1007/#1008: `admin` moved into this list from the "honours the
    // override" list below. It is a company-scoped role now — only
    // super_admin/superadmin may act across companies — so an admin's
    // cross-company override must be ignored just like a founder's.
    it.each(['founder', 'accountant', 'investor', 'stakeholder', 'manager', 'admin'])(
      'ignores the override for role %s',
      async (role) => {
        const req = makeReq(role, { companyId: VICTIM_COMPANY });
        await documentController.getDocuments(req, makeRes());

        const [, options] = zerodbService.queryTable.mock.calls[0];
        expect(options.filter.companyId).toBe(OWN_COMPANY);
      }
    );

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to the platform roles rather than deleted, so the legitimate
    // platform-override path stays covered.
    it.each(['super_admin', 'superadmin'])(
      'honours the override for cross-company role %s',
      async (role) => {
        const req = makeReq(role, { companyId: VICTIM_COMPANY });
        await documentController.getDocuments(req, makeRes());

        const [, options] = zerodbService.queryTable.mock.calls[0];
        expect(options.filter.companyId).toBe(VICTIM_COMPANY);
      }
    );

    it('falls back to the caller company when no override is supplied', async () => {
      const req = makeReq('employee');
      await documentController.getDocuments(req, makeRes());

      const [, options] = zerodbService.queryTable.mock.calls[0];
      expect(options.filter.companyId).toBe(OWN_COMPANY);
    });
  });

  describe('getDataRooms', () => {
    it('ignores a cross-company companyId override for a non-admin caller', async () => {
      const req = makeReq('employee', { companyId: VICTIM_COMPANY });
      await dataRoomController.getDataRooms(req, makeRes());

      expect(DataRoom.findByCompany).toHaveBeenCalled();
      expect(DataRoom.findByCompany.mock.calls[0][0]).toBe(OWN_COMPANY);
    });

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to super_admin rather than deleted, so the legitimate
    // platform-override path stays covered.
    it('honours the override for a super_admin caller', async () => {
      const req = makeReq('super_admin', { companyId: VICTIM_COMPANY });
      await dataRoomController.getDataRooms(req, makeRes());

      expect(DataRoom.findByCompany.mock.calls[0][0]).toBe(VICTIM_COMPANY);
    });

    // Issue #1007/#1008: the inverted half — a plain `admin` override is
    // ignored and the caller is pinned to its own company.
    it('ignores the override for a plain admin caller', async () => {
      const req = makeReq('admin', { companyId: VICTIM_COMPANY });
      await dataRoomController.getDataRooms(req, makeRes());

      expect(DataRoom.findByCompany.mock.calls[0][0]).toBe(OWN_COMPANY);
    });
  });

  describe('getDataRoomStats', () => {
    it('ignores a cross-company companyId override for a non-admin caller', async () => {
      const req = makeReq('employee', { companyId: VICTIM_COMPANY });
      await dataRoomController.getDataRoomStats(req, makeRes());

      expect(DataRoom.findByCompany).toHaveBeenCalled();
      expect(DataRoom.findByCompany.mock.calls[0][0]).toBe(OWN_COMPANY);
    });

    it('honours the override for a super_admin caller', async () => {
      const req = makeReq('super_admin', { companyId: VICTIM_COMPANY });
      await dataRoomController.getDataRoomStats(req, makeRes());

      expect(DataRoom.findByCompany.mock.calls[0][0]).toBe(VICTIM_COMPANY);
    });

    // Issue #1007/#1008: pins the other half here too — a plain `admin` is
    // company-scoped, so its override is ignored on this endpoint as well.
    it('ignores the override for a plain admin caller', async () => {
      const req = makeReq('admin', { companyId: VICTIM_COMPANY });
      await dataRoomController.getDataRoomStats(req, makeRes());

      expect(DataRoom.findByCompany.mock.calls[0][0]).toBe(OWN_COMPANY);
    });
  });

  describe('document accessLevel filtering role list', () => {
    // The non-admin per-document filter previously keyed on role !== 'admin',
    // which wrongly subjected super_admin and founder to per-document filtering
    // even though checkDocumentAccess() grants them full access.
    const privateDoc = {
      row_id: 'doc-1',
      row_data: {
        documentId: 'doc-1',
        companyId: OWN_COMPANY,
        accessLevel: 'private',
        uploadedBy: 'someone-else',
        status: 'active',
      },
    };

    it.each(['admin', 'super_admin', 'founder'])(
      'does not filter out another user\'s private document for role %s',
      async (role) => {
        zerodbService.queryTable.mockResolvedValue({ data: [privateDoc] });
        const res = makeRes();
        await documentController.getDocuments(makeReq(role), res);

        const payload = res.json.mock.calls[0][0];
        expect(payload.data.documents).toHaveLength(1);
      }
    );

    it('still filters out another user\'s private document for a non-admin role', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [privateDoc] });
      const res = makeRes();
      await documentController.getDocuments(makeReq('employee'), res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.data.documents).toHaveLength(0);
    });
  });
});
