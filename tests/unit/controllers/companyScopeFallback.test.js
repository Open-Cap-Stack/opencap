/**
 * Regression tests for issue #834 — unsafe companyId fallback.
 *
 * These list handlers built their DB filter as `if (companyId) query.companyId`
 * or `companyId ? { companyId } : {}`. When companyId was falsy the filter
 * stayed `{}` — an UNCONSTRAINED read returning every company's rows.
 *
 * This was reachable by a real, authenticated user, not just in theory:
 * POST /api/v1/auth/register accepts `role` from the request body (including
 * 'founder', which satisfies these routes' hasRole() gates) and issues a token
 * with `companyId: user.companyId || null`. A self-registered account with no
 * company therefore passed the role gate and hit the unconstrained branch.
 * Confirmed live against production — a brand-new account read other
 * companies' equity grants, SAFEs, employees, fundraising rounds and access
 * groups before this fix.
 *
 * The invariant: a falsy companyId must mean "return nothing", never
 * "query unconstrained".
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  count: jest.fn(),
}));

jest.mock('../../../models/SAFE', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
}));

jest.mock('../../../models/User', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  toJSON: jest.fn((u) => u),
}));

jest.mock('../../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const SAFE = require('../../../models/SAFE');
const zerodbService = require('../../../services/zerodbService');

const equityGrantController = require('../../../controllers/equityGrantController');
const safeController = require('../../../controllers/safeController');
const employeeController = require('../../../controllers/employeeController');
const fundraisingRoundController = require('../../../controllers/fundraisingRoundController');
const accessGroupController = require('../../../controllers/accessGroupController');
const employeeInviteController = require('../../../controllers/employeeInviteController');
const User = require('../../../models/User');

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
  send: jest.fn().mockReturnThis(),
});

// The shapes a caller with no company scope can actually arrive in.
const UNSCOPED_USERS = [
  ['self-registered user with companyId null', { userId: 'u1', role: 'founder', companyId: null }],
  ['user with undefined companyId', { userId: 'u1', role: 'founder' }],
  ['user with empty-string companyId', { userId: 'u1', role: 'founder', companyId: '' }],
  ['no user object at all', undefined],
];

describe('issue #834 — a falsy companyId must never produce an unconstrained query', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.find.mockResolvedValue([]);
    SAFE.find.mockResolvedValue([]);
    zerodbService.queryTable.mockResolvedValue({ data: [] });
    User.find.mockResolvedValue([]);
  });

  describe('getEquityGrants', () => {
    it.each(UNSCOPED_USERS)('returns nothing and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await equityGrantController.getEquityGrants({ query: {}, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('scopes the query for a caller that has a company', async () => {
      const res = makeRes();
      await equityGrantController.getEquityGrants(
        { query: {}, params: {}, user: { userId: 'u1', role: 'founder', companyId: 'comp-1' } },
        res
      );

      expect(databaseAdapter.find).toHaveBeenCalled();
      expect(databaseAdapter.find.mock.calls[0][1]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });
  });

  describe('getEmployees', () => {
    it.each(UNSCOPED_USERS)('returns nothing and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await employeeController.getEmployees({ query: {}, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('scopes the query for a caller that has a company', async () => {
      const res = makeRes();
      await employeeController.getEmployees(
        { query: {}, params: {}, user: { userId: 'u1', companyId: 'comp-1' } },
        res
      );

      expect(databaseAdapter.find.mock.calls[0][1]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });
  });

  describe('getFundraisingRounds', () => {
    it.each(UNSCOPED_USERS)('returns nothing and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await fundraisingRoundController.getFundraisingRounds({ query: {}, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('scopes the query for a caller that has a company', async () => {
      const res = makeRes();
      await fundraisingRoundController.getFundraisingRounds(
        { query: {}, params: {}, user: { userId: 'u1', companyId: 'comp-1' } },
        res
      );

      expect(databaseAdapter.find.mock.calls[0][1]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });
  });

  describe('getCompanySAFEs', () => {
    it.each(UNSCOPED_USERS)('returns an empty page and issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await safeController.getCompanySAFEs({ query: {}, params: {}, user }, res);

      const payload = res.json.mock.calls[0][0];
      expect(payload.data).toEqual([]);
      expect(payload.pagination.total).toBe(0);
      expect(SAFE.find).not.toHaveBeenCalled();
    });

    it('scopes the query for a caller that has a company', async () => {
      const res = makeRes();
      await safeController.getCompanySAFEs(
        { query: {}, params: {}, user: { userId: 'u1', role: 'founder', companyId: 'comp-1' } },
        res
      );

      expect(SAFE.find).toHaveBeenCalled();
      expect(SAFE.find.mock.calls[0][0]).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });
  });

  describe('getAllAccessGroups', () => {
    it.each(UNSCOPED_USERS)('issues no query for a %s', async (_l, user) => {
      const res = makeRes();
      await accessGroupController.getAllAccessGroups({ query: {}, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      // Falls back to the predefined defaults rather than reading the table.
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    it('scopes the query for a caller that has a company', async () => {
      const res = makeRes();
      await accessGroupController.getAllAccessGroups(
        { query: {}, params: {}, user: { userId: 'u1', companyId: 'comp-1' } },
        res
      );

      expect(zerodbService.queryTable).toHaveBeenCalled();
      expect(zerodbService.queryTable.mock.calls[0][1].filter).toEqual(
        expect.objectContaining({ companyId: 'comp-1' })
      );
    });
  });
});

// ---------------------------------------------------------------------------
// searchController — the highest-blast-radius instance of this bug class
// ---------------------------------------------------------------------------

/**
 * globalSearch and getSearchSuggestions fan out across seven entity types,
 * each building `if (companyId) filter.companyId = companyId`. With a falsy
 * companyId every one of those searches ran unconstrained.
 *
 * Their route carries a nine-role hasRole() gate (including investor, employee
 * and client), so this was the widest-reaching site. Confirmed live before the
 * fix: a newly self-registered account with no company searched "krishnan" and
 * got back another tenant's founder record including their email address.
 *
 * Both handlers resolve companyId at a single point, so the guard goes there
 * rather than at all eight downstream filters.
 */
describe('issue #834 — searchController', () => {
  const searchController = require('../../../controllers/searchController');
  const Stakeholder = require('../../../models/Stakeholder');

  beforeEach(() => {
    jest.clearAllMocks();
    if (Stakeholder.find?.mockResolvedValue) Stakeholder.find.mockResolvedValue([]);
  });

  describe('globalSearch', () => {
    it.each(UNSCOPED_USERS)('returns zero results for a %s', async (_l, user) => {
      const res = makeRes();
      await searchController.globalSearch({ query: { q: 'krishnan' }, params: {}, user }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = res.json.mock.calls[0][0];
      expect(payload.totalResults).toBe(0);
      // Every entity bucket must be empty — none of the per-type searches ran
      // against an unconstrained filter.
      for (const bucket of Object.values(payload.results)) {
        expect(bucket).toEqual([]);
      }
    });
  });

  describe('getSearchSuggestions', () => {
    it.each(UNSCOPED_USERS)('returns no suggestions for a %s', async (_l, user) => {
      const res = makeRes();
      await searchController.getSearchSuggestions(
        { query: { q: 'krishnan' }, params: {}, user },
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0].suggestions).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// employeeInviteController.listEmployees
// ---------------------------------------------------------------------------

/**
 * GET /api/v1/employees is served by employeeInviteController, NOT
 * employeeController — app.js deliberately does not mount employeeRoutes.
 * Fixing employeeController alone left this endpoint still leaking: live
 * verification after that deploy still returned 14 other-company employee
 * User rows, including email addresses, to a scopeless account.
 *
 * Its query was `{ role: 'employee' }` plus companyId only when truthy, so a
 * falsy companyId returned every company's employees.
 */
describe('issue #834 — employeeInviteController.listEmployees', () => {
  it.each(UNSCOPED_USERS)('returns nothing and issues no query for a %s', async (_l, user) => {
    const res = makeRes();
    await employeeInviteController.listEmployees({ query: {}, params: {}, user }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith([]);
    expect(User.find).not.toHaveBeenCalled();
  });

  it('scopes the query for a caller that has a company', async () => {
    const res = makeRes();
    await employeeInviteController.listEmployees(
      { query: {}, params: {}, user: { userId: 'u1', companyId: 'comp-1' } },
      res
    );

    expect(User.find).toHaveBeenCalledWith({ role: 'employee', companyId: 'comp-1' });
  });
});
