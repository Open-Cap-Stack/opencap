/**
 * Issue #2259: employee self-service privacy on the equity-grants LIST read.
 *
 * getEquityGrantById already refuses a plain `employee` any grant that is not
 * their own, but getEquityGrants (the LIST) was scoped only by companyId — so an
 * invited employee received every grant in the company (the whole ESOP). That is
 * the cross-employee exposure the Gcore "employee-level data privacy"
 * requirement forbids. These tests pin the narrowing to the caller's own grants,
 * and that no other role's view changes.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn(),
}));

const httpMocks = require('node-mocks-http');
const equityGrantController = require('../../../controllers/equityGrantController');
const databaseAdapter = require('../../../services/databaseAdapter');

// Grants for a company, owned by two different users (by userId) plus one
// legacy grant that links its owner via employeeId, plus one unassigned.
const GRANTS = [
  { grantId: 'G1', companyId: 'COMP-001', userId: 'user_self', numberOfShares: 100 },
  { grantId: 'G2', companyId: 'COMP-001', userId: 'user_other', numberOfShares: 200 },
  { grantId: 'G3', companyId: 'COMP-001', employeeId: 'user_self', numberOfShares: 300 },
  { grantId: 'G4', companyId: 'COMP-001', numberOfShares: 400 }, // no owner field
];

function mockFind() {
  databaseAdapter.find.mockImplementation(async (model) => {
    if (model === 'EquityGrant') return GRANTS;
    if (model === 'Stakeholder') return []; // withEmployeeNames lookup
    return [];
  });
}

describe('getEquityGrants — employee self-scope (#2259)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFind();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
  });

  it('returns ONLY the employee\'s own grants (by userId or employeeId)', async () => {
    req.user = { userId: 'user_self', companyId: 'COMP-001', role: 'employee' };

    await equityGrantController.getEquityGrants(req, res);

    expect(res.statusCode).toBe(200);
    const body = res._getJSONData();
    const ids = body.map((g) => g.grantId).sort();
    expect(ids).toEqual(['G1', 'G3']); // own grant via userId AND via employeeId
    // Must NOT include another employee's grant or the unassigned one.
    expect(ids).not.toContain('G2');
    expect(ids).not.toContain('G4');
  });

  it('withholds an unassigned grant from an employee (deny on indeterminate owner)', async () => {
    req.user = { userId: 'user_nobody', companyId: 'COMP-001', role: 'employee' };

    await equityGrantController.getEquityGrants(req, res);

    expect(res._getJSONData()).toEqual([]);
  });

  it('does NOT narrow the list for a founder — they still see the whole company', async () => {
    req.user = { userId: 'founder_1', companyId: 'COMP-001', role: 'founder' };

    await equityGrantController.getEquityGrants(req, res);

    const ids = res._getJSONData().map((g) => g.grantId).sort();
    expect(ids).toEqual(['G1', 'G2', 'G3', 'G4']);
  });

  it('does NOT narrow the list for an admin', async () => {
    req.user = { userId: 'admin_1', companyId: 'COMP-001', role: 'admin' };

    await equityGrantController.getEquityGrants(req, res);

    expect(res._getJSONData()).toHaveLength(4);
  });
});
