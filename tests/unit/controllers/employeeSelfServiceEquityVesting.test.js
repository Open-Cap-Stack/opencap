/**
 * Issue #2270: GET /api/v1/me/equity must return ACTUAL vested amounts.
 *
 * Unlike employeeSelfServiceController.test.js (which mocks equityGrantService),
 * this suite mocks ONLY the database and runs the REAL equityGrantService +
 * grantVestingService, so it proves the end-to-end computation the live API
 * exposes: a 36/48-month grant past its 12-month cliff reports ~75% / 6000 of
 * 8000, with no null fields.
 */
process.env.SKIP_DB_SETUP = 'true';

const httpMocks = require('node-mocks-http');

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn()
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const controller = require('../../../controllers/employeeSelfServiceController');

const COMPANY = 'COMP-1796881564875';
const EMAIL = 'emp@example.com';
const STAKEHOLDER_ID = 'stk-elena';

function makeReqRes() {
  const req = httpMocks.createRequest();
  const res = httpMocks.createResponse();
  req.user = { userId: 'u1', role: 'employee', companyId: COMPANY, email: EMAIL };
  return { req, res };
}

// Route the two reads the handler makes: Stakeholder (by email) then EquityGrant
// (by employeeId). The grant mirrors the live row shape measured on prod.
function wireDb(grants) {
  databaseAdapter.find.mockImplementation((model) => {
    if (model === 'Stakeholder') {
      return Promise.resolve([{ _id: STAKEHOLDER_ID, email: EMAIL, companyId: COMPANY }]);
    }
    if (model === 'EquityGrant') {
      return Promise.resolve(grants);
    }
    return Promise.resolve([]);
  });
}

describe('GET /me/equity — actual vesting (#2270)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('populates vestedShares/vestedPercentage/unvestedShares/monthsElapsed (36/48)', async () => {
    wireDb([{
      grantId: 'GRANT-ELENA', companyId: COMPANY, employeeId: STAKEHOLDER_ID,
      numberOfShares: 8000, grantDate: '2023-12-01', cliff: 12, vestingDuration: 48,
      vestingSchedule: '4yr-1yr-cliff'
    }]);

    const { req, res } = makeReqRes();
    await controller.getMyEquity(req, res);

    expect(res.statusCode).toBe(200);
    const [grant] = JSON.parse(res._getData());
    expect(grant.monthsElapsed).toBeGreaterThanOrEqual(36);
    expect(grant.vestedPercentage).toBeGreaterThanOrEqual(75);
    expect(grant.vestedShares).toBeGreaterThanOrEqual(6000);
    expect(grant.unvestedShares).toBe(8000 - grant.vestedShares);
    for (const k of ['vestedShares', 'vestedPercentage', 'unvestedShares', 'monthsElapsed']) {
      expect(grant[k]).not.toBeNull();
      expect(Number.isNaN(grant[k])).toBe(false);
    }
  });

  it('handles the nested-object vestingSchedule shape too', async () => {
    wireDb([{
      grantId: 'GRANT-OBJ', companyId: COMPANY, employeeId: STAKEHOLDER_ID,
      numberOfShares: 48000, grantDate: '2024-01-01',
      vestingSchedule: { type: '4yr-1yr-cliff', cliffMonths: 12, durationMonths: 48 }
    }]);

    const { req, res } = makeReqRes();
    await controller.getMyEquity(req, res);

    const [grant] = JSON.parse(res._getData());
    expect(grant.vestedShares).toBeGreaterThan(0);
    expect(grant.vestedPercentage).toBeGreaterThan(0);
    expect(grant.vestedPercentage).not.toBeNull();
  });
});
