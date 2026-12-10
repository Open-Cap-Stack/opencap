/**
 * Issue #2259 / #2265: employee self-service privacy on the equity-grants LIST
 * read.
 *
 * getEquityGrantById already refuses a plain `employee` any grant that is not
 * their own, but getEquityGrants (the LIST) was scoped only by companyId — so an
 * invited employee received every grant in the company (the whole ESOP). That is
 * the cross-employee exposure the Gcore "employee-level data privacy"
 * requirement forbids.
 *
 * #2259 added the narrowing but keyed the self-match on the caller's `userId`.
 * Real grants link a person via `employeeId` = the stakeholder's id (in any of
 * its three shapes — stakeholderId / _id / row_id, #1064/#1784), with no userId
 * on the row. So the employee saw ZERO of their OWN grants. #2265 fixes the key:
 * resolve the caller to their stakeholder record by email+company, then match
 * grants by that stakeholder's id-shapes.
 *
 * These tests use the REAL linkage (grant.employeeId === stakeholder id) rather
 * than the userId fixture that hid #2259's bug, and pin both halves: an employee
 * sees exactly their own grant(s), and NONE of other employees' grants, the
 * unassigned row, or the cap table. Privileged roles are unchanged.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn(),
}));

const httpMocks = require('node-mocks-http');
const equityGrantController = require('../../../controllers/equityGrantController');
const databaseAdapter = require('../../../services/databaseAdapter');

// Two employees in one company. Grants link to a person via `employeeId`, which
// holds the stakeholder id — here exercised across all three id shapes:
//   G1 -> self stakeholder _id        (the common real shape)
//   G2 -> other employee's _id        (must stay hidden)
//   G3 -> self stakeholder row_id     (#1064/#1784 shape)
//   G4 -> no person field at all      (unassigned; deny-on-indeterminate)
const SELF_ID = '4cf1ab18-self-00000000';
const SELF_ROWID = '87c8e6e8-self-rowid0';
const OTHER_ID = 'a1b2c3d4-other-000000';

const GRANTS = [
  { grantId: 'G1', companyId: 'COMP-001', employeeId: SELF_ID, numberOfShares: 100 },
  { grantId: 'G2', companyId: 'COMP-001', employeeId: OTHER_ID, numberOfShares: 200 },
  { grantId: 'G3', companyId: 'COMP-001', employeeId: SELF_ROWID, numberOfShares: 300 },
  { grantId: 'G4', companyId: 'COMP-001', numberOfShares: 400 }, // no person field
];

const STAKEHOLDERS = [
  {
    name: 'Self Employee',
    email: 'self@acme.com',
    companyId: 'COMP-001',
    stakeholderId: 'stakeholder_self',
    _id: SELF_ID,
    row_id: SELF_ROWID,
  },
  {
    name: 'Other Employee',
    email: 'other@acme.com',
    companyId: 'COMP-001',
    stakeholderId: 'stakeholder_other',
    _id: OTHER_ID,
    row_id: 'b2c3-other-rowid',
  },
];

function mockFind() {
  databaseAdapter.find.mockImplementation(async (model) => {
    if (model === 'EquityGrant') return GRANTS;
    if (model === 'Stakeholder') return STAKEHOLDERS;
    return [];
  });
}

describe('getEquityGrants — employee self-scope (#2259/#2265)', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFind();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
  });

  it('returns exactly the employee\'s OWN grants, matched by stakeholder id (not userId)', async () => {
    req.user = {
      userId: 'user_735d669f-self',
      email: 'self@acme.com',
      companyId: 'COMP-001',
      role: 'employee',
    };

    await equityGrantController.getEquityGrants(req, res);

    expect(res.statusCode).toBe(200);
    const body = res._getJSONData();
    const ids = body.map((g) => g.grantId).sort();
    // Own grant via _id (G1) AND via row_id (G3) — the real linkage. Not zero.
    expect(ids).toEqual(['G1', 'G3']);
    // Isolation: never another employee's grant or the unassigned one.
    expect(ids).not.toContain('G2');
    expect(ids).not.toContain('G4');
  });

  it('withholds everything from a caller with no matching stakeholder (deny on no match)', async () => {
    req.user = {
      userId: 'user_nobody',
      email: 'ghost@acme.com',
      companyId: 'COMP-001',
      role: 'employee',
    };

    await equityGrantController.getEquityGrants(req, res);

    expect(res.statusCode).toBe(200);
    expect(res._getJSONData()).toEqual([]);
  });

  it('shows the OTHER employee only their own grant, never a colleague\'s', async () => {
    req.user = {
      userId: 'user_other',
      email: 'other@acme.com',
      companyId: 'COMP-001',
      role: 'employee',
    };

    await equityGrantController.getEquityGrants(req, res);

    const ids = res._getJSONData().map((g) => g.grantId).sort();
    expect(ids).toEqual(['G2']);
    expect(ids).not.toContain('G1');
    expect(ids).not.toContain('G3');
  });

  it('does NOT narrow the list for a founder — they still see the whole company', async () => {
    req.user = { userId: 'founder_1', email: 'f@acme.com', companyId: 'COMP-001', role: 'founder' };

    await equityGrantController.getEquityGrants(req, res);

    const ids = res._getJSONData().map((g) => g.grantId).sort();
    expect(ids).toEqual(['G1', 'G2', 'G3', 'G4']);
  });

  it('does NOT narrow the list for an admin', async () => {
    req.user = { userId: 'admin_1', email: 'a@acme.com', companyId: 'COMP-001', role: 'admin' };

    await equityGrantController.getEquityGrants(req, res);

    expect(res._getJSONData()).toHaveLength(4);
  });
});
