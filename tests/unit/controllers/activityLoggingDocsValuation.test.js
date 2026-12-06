/**
 * Activity logging — docs + valuation group (Issue #2229, wave-2 wiring)
 *
 * The activity audit trail (GET /activities) was always empty because the
 * entity-mutation controllers never WROTE an activity record. Issue #2237
 * landed the shared write path (services/activityLogService.logActivityFromReq);
 * this wave wires it into the valuation, data-room and document controllers.
 *
 * These tests mock the shared service and assert that each SUCCESSFUL mutation
 * calls it with the agreed activityType, and — crucially — that an ERROR path
 * does NOT, since logging is a success-path-only concern.
 */

// Mock the shared activity-log service so we assert the wiring, not the write.
jest.mock('../../../services/activityLogService', () => ({
  logActivityFromReq: jest.fn().mockResolvedValue(null),
  logActivity: jest.fn().mockResolvedValue(null),
}));
const { logActivityFromReq } = require('../../../services/activityLogService');

// --- data-room controller deps ---
jest.mock('../../../models/DataRoom');
jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
}));
jest.mock('../../../models/Document', () => ({
  findOne: jest.fn(),
  findByDocumentId: jest.fn(),
}));

// --- valuation controller deps ---
jest.mock('../../../models/Valuation409A');

const dataRoomController = require('../../../controllers/dataRoomController');
const documentController = require('../../../controllers/documentController');
const valuationController = require('../../../controllers/valuation409AController');

const DataRoom = require('../../../models/DataRoom');
const Document = require('../../../models/Document');
const Valuation409A = require('../../../models/Valuation409A');
const zerodbService = require('../../../services/zerodbService');

DataRoom.permissionLevels = ['view', 'download', 'upload', 'admin'];
DataRoom.dataRoomStatuses = ['active', 'archived', 'deleted'];

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
  setHeader: jest.fn(),
});

// An admin JWT so the various resolveTargetCompanyId / ownership gates pass
// without us having to reproduce every scoping rule here. The activity wiring
// is the unit under test.
const adminUser = { userId: 'u-1', _id: 'u-1', companyId: 'co-1', role: 'admin' };

describe('Activity logging — docs + valuation group (#2229)', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('dataRoomController.createDataRoom', () => {
    it('emits a DataRoomUpdate activity on success', async () => {
      const req = { body: { name: 'Series B Diligence' }, params: {}, query: {}, user: adminUser };
      const res = makeRes();
      DataRoom.create.mockResolvedValue({ dataRoomId: 'dr-9', name: 'Series B Diligence', createdBy: 'u-1' });
      DataRoom.logActivity = jest.fn().mockResolvedValue({});

      await dataRoomController.createDataRoom(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      const [, payload] = logActivityFromReq.mock.calls[0];
      expect(payload.activityType).toBe('DataRoomUpdate');
      expect(payload.changesMade).toContain('Series B Diligence');
      expect(payload.relatedObjects).toContain('dr-9');
    });

    it('does NOT emit an activity when the request fails validation (missing name)', async () => {
      const req = { body: {}, params: {}, query: {}, user: adminUser };
      const res = makeRes();

      await dataRoomController.createDataRoom(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });

    it('does NOT emit an activity when the underlying create throws', async () => {
      const req = { body: { name: 'Boom' }, params: {}, query: {}, user: adminUser };
      const res = makeRes();
      DataRoom.create.mockRejectedValue(new Error('zerodb down'));

      await dataRoomController.createDataRoom(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });

  describe('documentController.createDocument', () => {
    it('emits a DocumentUpload activity on success', async () => {
      const req = {
        body: { name: 'Cap Table.pdf', title: 'Cap Table.pdf' },
        params: {},
        query: {},
        user: adminUser,
      };
      const res = makeRes();
      zerodbService.insertRow.mockResolvedValue({ data: [{ row_id: 'row-77', row_data: {} }] });

      await documentController.createDocument(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      const [, payload] = logActivityFromReq.mock.calls[0];
      expect(payload.activityType).toBe('DocumentUpload');
      expect(payload.changesMade).toContain('Cap Table.pdf');
      expect(payload.relatedObjects).toContain('row-77');
    });

    it('does NOT emit an activity when the insert throws', async () => {
      const req = { body: { name: 'bad' }, params: {}, query: {}, user: adminUser };
      const res = makeRes();
      zerodbService.insertRow.mockRejectedValue(new Error('insert failed'));

      await documentController.createDocument(req, res);

      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });

  describe('documentController.deleteDocumentById', () => {
    it('emits a DocumentDeleted activity on success', async () => {
      const req = { body: {}, params: { id: 'row-77' }, query: {}, user: adminUser };
      const res = makeRes();
      // findDocumentById resolves via queryTable; return a matching row.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_id: 'row-77', row_data: { id: 'row-77', companyId: 'co-1', title: 'Cap Table.pdf' } }],
      });
      zerodbService.deleteRowById.mockResolvedValue({});

      await documentController.deleteDocumentById(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      const [, payload] = logActivityFromReq.mock.calls[0];
      expect(payload.activityType).toBe('DocumentDeleted');
      expect(payload.changesMade).toContain('row-77');
    });

    it('does NOT emit an activity when the document is not found (404)', async () => {
      const req = { body: {}, params: { id: 'missing' }, query: {}, user: adminUser };
      const res = makeRes();
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      await documentController.deleteDocumentById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });

  describe('valuation409AController.createValuationRequest', () => {
    it('emits a ValuationRequested activity on success', async () => {
      const req = {
        body: { name: 'FY26 409A', reason: 'other' },
        params: {},
        query: {},
        user: adminUser,
      };
      const res = makeRes();
      Valuation409A.create.mockResolvedValue({ valuationId: 'val-5', reasonDetails: 'FY26 409A' });

      await valuationController.createValuationRequest(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(logActivityFromReq).toHaveBeenCalledTimes(1);
      const [, payload] = logActivityFromReq.mock.calls[0];
      expect(payload.activityType).toBe('ValuationRequested');
      expect(payload.changesMade).toContain('FY26 409A');
      expect(payload.relatedObjects).toContain('val-5');
    });

    it('does NOT emit an activity when the create throws', async () => {
      const req = { body: { name: 'x' }, params: {}, query: {}, user: adminUser };
      const res = makeRes();
      Valuation409A.create.mockRejectedValue(new Error('bad data'));

      await valuationController.createValuationRequest(req, res);

      expect(logActivityFromReq).not.toHaveBeenCalled();
    });
  });
});
