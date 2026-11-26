/**
 * Employee Self-Service Controller Tests
 *
 * Phase 3: Employee self-service equity API
 *
 * TDD: Tests written before implementation (Red phase)
 *
 * Every /me/* endpoint returns ONLY the caller's own records, within the
 * caller's own company.
 *
 * Issue #1380 corrected the sentence that used to be here — "All /me/*
 * endpoints MUST filter by req.user.userId" — along with the assertions that
 * enforced it. Neither model involved has a `userId` field:
 *
 *   EquityGrant (33 fields) keys the holder as `employeeId`, and `employeeId`
 *     holds a STAKEHOLDER id — equityGrantController.js:38-39 resolves it via
 *     `find('Stakeholder', { stakeholderId: savedGrant.employeeId })`.
 *   Document (26 fields) keys the owner as `uploadedBy`.
 *
 * So "filter by userId" was not a loose phrasing of the right rule; it named a
 * query that could never match. These tests asserted the controller issued
 * exactly that call, which is a large part of why the dead lookups survived
 * review — a test demanding a broken query keeps it broken.
 *
 * The identity rule itself is unchanged; only the field expressing it is
 * corrected. Cross-company scoping is covered separately by
 * tests/security/employeeSelfServiceTenancy.test.js (#1173).
 */

const httpMocks = require('node-mocks-http');

jest.mock('../../../services/databaseAdapter');
jest.mock('../../../models/Valuation409A');
jest.mock('../../../services/equityGrantService');

const databaseAdapter = require('../../../services/databaseAdapter');
const Valuation409A = require('../../../models/Valuation409A');
const equityGrantService = require('../../../services/equityGrantService');

const employeeSelfServiceController = require('../../../controllers/employeeSelfServiceController');

describe('EmployeeSelfServiceController', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();

    req.user = {
      userId: 'user_emp_001',
      role: 'employee',
      companyId: 'company_abc',
      // Issue #1380: equity grants are reached through the caller's own
      // stakeholder record (resolved by email), because EquityGrant keys the
      // holder as `employeeId` — a stakeholder id — and declares no `userId`.
      // A token without an email can resolve no grants at all.
      email: 'emp@example.com'
    };
  });

  // -------------------------------------------------------------------------
  describe('getMyEquity', () => {
    it('should return equity grants for the authenticated user only', async () => {
      // Issue #1380: the grant is keyed by `employeeId` (a stakeholder id) and
      // reached through the caller's own stakeholder record, because
      // EquityGrant declares no `userId`. The mock therefore has to answer the
      // Stakeholder lookup as well as the grant lookup.
      databaseAdapter.find = jest.fn().mockImplementation(async (model, filter = {}) => {
        if (model === 'Stakeholder') {
          return [{ stakeholderId: 'stk_001', email: 'emp@example.com', companyId: 'company_abc' }];
        }
        if (model === 'EquityGrant' && filter.employeeId === 'stk_001') {
          return [{
            grantId: 'grant_001',
            employeeId: 'stk_001',
            companyId: 'company_abc',
            numberOfShares: 1000,
            vestingSchedule: { cliffMonths: 12, durationMonths: 48 }
          }];
        }
        return [];
      });
      equityGrantService.calculateVestedShares = jest.fn().mockReturnValue({
        vestedShares: 250,
        unvestedShares: 750
      });

      await employeeSelfServiceController.getMyEquity(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(Array.isArray(data)).toBe(true);
      expect(data[0].grantId).toBe('grant_001');

      // Verify it queried by the holder field the model actually declares, and
      // never by `userId` — the assertion that used to be here demanded the
      // dead query, which is how it survived.
      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'EquityGrant',
        expect.objectContaining({ employeeId: 'stk_001' })
      );
      for (const [model, filter] of databaseAdapter.find.mock.calls) {
        if (model === 'EquityGrant') expect(filter).not.toHaveProperty('userId');
      }
    });

    it('should return empty array when no grants found', async () => {
      databaseAdapter.find = jest.fn().mockResolvedValue([]);

      await employeeSelfServiceController.getMyEquity(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data).toEqual([]);
    });

    it('should attach vesting schedule info to each grant', async () => {
      // Issue #1380: keyed by `employeeId` and reached via the caller's own
      // stakeholder record. See the file header.
      databaseAdapter.find = jest.fn().mockImplementation(async (model, filter = {}) => {
        if (model === 'Stakeholder') {
          return [{ stakeholderId: 'stk_001', email: 'emp@example.com', companyId: 'company_abc' }];
        }
        if (model === 'EquityGrant' && filter.employeeId === 'stk_001') {
          return [{
            grantId: 'grant_001',
            employeeId: 'stk_001',
            companyId: 'company_abc',
            numberOfShares: 1000
          }];
        }
        return [];
      });
      equityGrantService.calculateVestedShares = jest.fn().mockReturnValue({
        vestedShares: 250,
        unvestedShares: 750
      });

      await employeeSelfServiceController.getMyEquity(req, res);

      const data = res._getJSONData();
      expect(data[0].vestedShares).toBe(250);
      expect(data[0].unvestedShares).toBe(750);
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.find = jest.fn().mockRejectedValue(new Error('DB failure'));

      await employeeSelfServiceController.getMyEquity(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  // -------------------------------------------------------------------------
  describe('getMyDocuments', () => {
    it('should return only documents belonging to the authenticated user', async () => {
      // Issue #1380: `Document` declares `uploadedBy`, not `userId`, so the
      // fixture carries the field the schema actually has.
      const documents = [
        {
          documentId: 'doc_001',
          uploadedBy: 'user_emp_001',
          companyId: 'company_abc',
          documentType: 'offer_letter',
          title: 'Offer Letter'
        }
      ];

      databaseAdapter.find = jest.fn().mockResolvedValue(documents);

      await employeeSelfServiceController.getMyDocuments(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(Array.isArray(data)).toBe(true);
      expect(data[0].documentId).toBe('doc_001');

      // Must query by the owner field Document declares. The previous
      // assertion required `userId`, i.e. required the query that returned
      // nothing in production.
      expect(databaseAdapter.find).toHaveBeenCalledWith(
        expect.stringMatching(/[Dd]ocument/),
        expect.objectContaining({ uploadedBy: 'user_emp_001' })
      );
      for (const [, filter] of databaseAdapter.find.mock.calls) {
        expect(filter || {}).not.toHaveProperty('userId');
        expect(filter || {}).not.toHaveProperty('stakeholderId');
      }
    });

    it('should return empty array when no documents found', async () => {
      databaseAdapter.find = jest.fn().mockResolvedValue([]);

      await employeeSelfServiceController.getMyDocuments(req, res);

      expect(res.statusCode).toBe(200);
      expect(res._getJSONData()).toEqual([]);
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.find = jest.fn().mockRejectedValue(new Error('DB failure'));

      await employeeSelfServiceController.getMyDocuments(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  // -------------------------------------------------------------------------
  describe('getMyValuation', () => {
    it('should return company valuation with employee share value', async () => {
      const latestValuation = {
        valuationId: 'val_001',
        companyId: 'company_abc',
        fairMarketValue: 10000000,
        pricePerShare: 10.50,
        effectiveDate: '2026-01-01',
        totalShares: 1000000
      };

      Valuation409A.findOne = jest.fn().mockResolvedValue(latestValuation);
      // Issue #1380: grants reached via the caller's own stakeholder record,
      // keyed by `employeeId`. This handler is the one where the dead `userId`
      // query mattered most: its result is SUMMED into totalVestedShares and
      // multiplied by price-per-share, so a suppressed stakeholder lookup
      // understated the employee's own share value rather than just
      // shortening a list.
      databaseAdapter.find = jest.fn().mockImplementation(async (model, filter = {}) => {
        if (model === 'Stakeholder') {
          return [{ stakeholderId: 'stk_001', email: 'emp@example.com', companyId: 'company_abc' }];
        }
        if (model === 'EquityGrant' && filter.employeeId === 'stk_001') {
          return [{
            grantId: 'grant_001',
            employeeId: 'stk_001',
            companyId: 'company_abc',
            numberOfShares: 1000
          }];
        }
        return [];
      });
      equityGrantService.calculateVestedShares = jest.fn().mockReturnValue({
        vestedShares: 250,
        unvestedShares: 750
      });

      await employeeSelfServiceController.getMyValuation(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.pricePerShare).toBe(10.50);
      expect(data.valuationDate).toBe('2026-01-01');
      expect(data.totalShares).toBe(1000000);
      expect(typeof data.employeeShareValue).toBe('number');
      // 250 vested shares * 10.50 = 2625
      expect(data.employeeShareValue).toBeCloseTo(2625, 1);
    });

    it('should return 404 when no valuation exists for the company', async () => {
      Valuation409A.findOne = jest.fn().mockResolvedValue(null);

      await employeeSelfServiceController.getMyValuation(req, res);

      expect(res.statusCode).toBe(404);
    });

    it('should scope valuation query to the user\'s companyId', async () => {
      const latestValuation = {
        valuationId: 'val_001',
        companyId: 'company_abc',
        pricePerShare: 5.00,
        effectiveDate: '2026-01-01',
        totalShares: 500000
      };

      Valuation409A.findOne = jest.fn().mockResolvedValue(latestValuation);
      databaseAdapter.find = jest.fn().mockResolvedValue([]);
      equityGrantService.calculateVestedShares = jest.fn().mockReturnValue({ vestedShares: 0 });

      await employeeSelfServiceController.getMyValuation(req, res);

      // findOne is called with (query, options) — verify the query arg contains companyId
      const [[firstArg]] = Valuation409A.findOne.mock.calls;
      expect(firstArg).toMatchObject({ companyId: 'company_abc' });
    });

    it('should return 500 on database error', async () => {
      Valuation409A.findOne = jest.fn().mockRejectedValue(new Error('DB failure'));

      await employeeSelfServiceController.getMyValuation(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  // -------------------------------------------------------------------------
  describe('getMyProfile', () => {
    it('should return the authenticated user\'s own profile', async () => {
      const userProfile = {
        userId: 'user_emp_001',
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@acme.com',
        role: 'employee',
        companyId: 'company_abc',
        profile: { bio: 'Software Engineer', phoneNumber: '555-0100' }
      };

      databaseAdapter.findOne = jest.fn().mockResolvedValue(userProfile);

      await employeeSelfServiceController.getMyProfile(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.userId).toBe('user_emp_001');
      expect(data.email).toBe('jane@acme.com');
      // Password must not be exposed
      expect(data.password).toBeUndefined();
    });

    it('should not expose password in the response', async () => {
      const userProfile = {
        userId: 'user_emp_001',
        email: 'jane@acme.com',
        password: '$2b$10$hashed_password_value',
        role: 'employee'
      };

      databaseAdapter.findOne = jest.fn().mockResolvedValue(userProfile);

      await employeeSelfServiceController.getMyProfile(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.password).toBeUndefined();
    });

    it('should return 404 when user is not found', async () => {
      databaseAdapter.findOne = jest.fn().mockResolvedValue(null);

      await employeeSelfServiceController.getMyProfile(req, res);

      expect(res.statusCode).toBe(404);
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.findOne = jest.fn().mockRejectedValue(new Error('DB failure'));

      await employeeSelfServiceController.getMyProfile(req, res);

      expect(res.statusCode).toBe(500);
    });
  });
});
