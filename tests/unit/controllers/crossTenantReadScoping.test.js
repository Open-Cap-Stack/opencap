/**
 * Regression tests for #845, #846, #848 — cross-tenant list leaks
 * and #847 — IDOR on board single-record reads.
 *
 * All four share the precondition established in #834: a self-registered
 * account can choose `role: 'founder'` (which satisfies these routes'
 * hasRole() gates) and receives a token with `companyId: null`. Every leak
 * below was confirmed live against production with such a token:
 *
 *   #845 GET /financial-reports -> 9 rows across 4 distinct companyIds
 *   #846 GET /valuations        -> 4 rows across 3 distinct companyIds,
 *                                  including confidential business profiles
 *   #848 GET /data-rooms        -> 9 real SpaceTime Industries rooms
 *   #847 GET /board-{resolutions,meetings,members}/:id
 *                               -> any record by id, regardless of owner
 *
 * The invariant: a caller with no company scope reads nothing, and a caller
 * never reads a record belonging to another company.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

jest.mock('../../../models/Valuation409A', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../../models/DataRoom', () => ({
  findByCompany: jest.fn(),
  findByDataRoomId: jest.fn(),
  hasPermission: jest.fn(),
  logActivity: jest.fn(),
  addPermission: jest.fn(),
  permissionLevels: ['view', 'download', 'upload', 'admin'],
}));

const zerodbService = require('../../../services/zerodbService');
const Valuation409A = require('../../../models/Valuation409A');
const DataRoom = require('../../../models/DataRoom');

const financialReportController = require('../../../controllers/v1/financialReportController.zerodb');
const valuation409AController = require('../../../controllers/valuation409AController');
const dataRoomController = require('../../../controllers/dataRoomController');
const { assertCompanyOwnership } = require('../../../middleware/companyScope');

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

// A self-registered founder has a role that passes the route gate but no company.
const UNSCOPED_USERS = [
  ['self-registered founder, companyId null', { userId: 'u1', role: 'founder', companyId: null }],
  ['user with undefined companyId', { userId: 'u1', role: 'founder' }],
  ['user with empty-string companyId', { userId: 'u1', role: 'founder', companyId: '' }],
  ['no user object at all', undefined],
];

const scoped = { userId: 'u1', role: 'founder', companyId: 'comp-1' };

describe('cross-tenant read scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.queryTable.mockResolvedValue({ data: [] });
    Valuation409A.find.mockResolvedValue([]);
    DataRoom.findByCompany.mockResolvedValue([]);
  });

  describe('#845 getAllFinancialReports', () => {
    it.each(UNSCOPED_USERS)('returns nothing and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await financialReportController.getAllFinancialReports({ query: {}, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    it('ignores a companyId query override from a non-admin caller', async () => {
      const res = makeRes();
      await financialReportController.getAllFinancialReports(
        { query: { companyId: 'victim-co' }, params: {}, user: scoped },
        res
      );

      expect(zerodbService.queryTable.mock.calls[0][1].filter).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });

    it('scopes the query for a caller that has a company', async () => {
      const res = makeRes();
      await financialReportController.getAllFinancialReports(
        { query: {}, params: {}, user: scoped },
        res
      );

      expect(zerodbService.queryTable.mock.calls[0][1].filter).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });
  });

  describe('#846 getAllValuations', () => {
    it.each(UNSCOPED_USERS)('returns nothing and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await valuation409AController.getAllValuations({ query: {}, params: {}, user }, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.data).toEqual([]);
      expect(Valuation409A.find).not.toHaveBeenCalled();
    });

    it('ignores a companyId query override from a non-admin caller', async () => {
      const res = makeRes();
      await valuation409AController.getAllValuations(
        { query: { companyId: 'victim-co' }, params: {}, user: scoped },
        res
      );

      expect(Valuation409A.find.mock.calls[0][0]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });

    it('always scopes by companyId, never an empty query', async () => {
      const res = makeRes();
      await valuation409AController.getAllValuations({ query: {}, params: {}, user: scoped }, res);

      const query = Valuation409A.find.mock.calls[0][0];
      expect(query.companyId).toBe('comp-1');
      expect(Object.keys(query)).toContain('companyId');
    });
  });

  describe('#848 getDataRooms', () => {
    it.each(UNSCOPED_USERS)('returns nothing and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await dataRoomController.getDataRooms({ query: {}, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
      // Critical: a null must never reach findByCompany, where it matched
      // every room whose own ownerCompany was also null.
      expect(DataRoom.findByCompany).not.toHaveBeenCalled();
    });

    it('never passes a null companyId to findByCompany', async () => {
      const res = makeRes();
      await dataRoomController.getDataRooms({ query: {}, params: {}, user: scoped }, res);

      expect(DataRoom.findByCompany).toHaveBeenCalled();
      expect(DataRoom.findByCompany.mock.calls[0][0]).toBe('comp-1');
    });
  });

  describe('#848 getDataRoomStats', () => {
    it.each(UNSCOPED_USERS)('returns zeroed stats and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await dataRoomController.getDataRoomStats({ query: {}, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0].totalRooms).toBe(0);
      expect(DataRoom.findByCompany).not.toHaveBeenCalled();
    });
  });

  describe('#847 board single-record reads use assertCompanyOwnership', () => {
    // The three board GET /:id handlers are inline in their route files, so
    // this pins the guard they now call: it must refuse a record belonging to
    // another company, and allow one belonging to the caller's.
    it('refuses a record owned by another company', () => {
      const res = makeRes();
      const allowed = assertCompanyOwnership(
        { user: { userId: 'u1', role: 'founder', companyId: null } },
        res,
        { companyId: 'ainative-studio', title: 'Board consent' }
      );

      expect(allowed).toBe(false);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('allows a record owned by the caller company', () => {
      const res = makeRes();
      const allowed = assertCompanyOwnership(
        { user: scoped },
        res,
        { companyId: 'comp-1', title: 'Board consent' }
      );

      expect(allowed).toBe(true);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('404s a missing record rather than leaking its absence as a 403', () => {
      const res = makeRes();
      const allowed = assertCompanyOwnership({ user: scoped }, res, null);

      expect(allowed).toBe(false);
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });
});
