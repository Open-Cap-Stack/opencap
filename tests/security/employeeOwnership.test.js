'use strict';

/**
 * Issue #1065 — employee by-ID handlers had no company check
 *
 * getEmployees was scoped by earlier work; the four by-ID and create handlers
 * were left open. getEmployeeById resolved `findById('Employee', id)` and
 * returned the record outright — employee rows carry PII and compensation, so
 * this is a direct disclosure rather than a metadata leak.
 *
 * deleteEmployee was the #985 shape: it called findByIdAndDelete FIRST and
 * only then checked whether the row existed, so the record was already gone
 * before anything could refuse. Hence the delete assertion checks the
 * destructive call was never made, not merely that a 404 came back.
 *
 * createEmployee had the #950 override shape in its most permissive form:
 *
 *     req.body.companyId = req.user?.companyId || req.body.companyId;
 *
 * A scopeless caller's BODY value won, so an employee could be created inside
 * another company.
 *
 * TWO THINGS VERIFIED BEFORE WRITING THE FIX, BOTH OF WHICH COULD HAVE MADE IT
 * WRONG RATHER THAN INCOMPLETE
 *
 * 1. #1023 table drift. models/employeeModel.js declares createModel('employees')
 *    while the adapter resolves 'Employee' -> 'employee', and employeeModel is
 *    in #1024's ledger. A correct ownership check pointed at the wrong table is
 *    worse than none, because it looks done. It is safe here: nothing imports
 *    employeeModel.js, and this controller is the ONLY module reaching
 *    'Employee' via the adapter — so all its reads and writes hit one table.
 *    Opposite of #1026's ShareClass, where the split made a fix unverifiable.
 *
 * 2. Self-access. An employee reading their OWN record goes through
 *    employeeSelfServiceController, a separate module. So a company-only check
 *    here does not remove a legitimate path — the #1074/#1007 trap where a
 *    correct-looking narrowing broke real users.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/employeeController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

// A valid ObjectId shape, since every handler validates the id format first —
// an invalid id 400s before reaching the ownership check, which would make
// these tests assert the validator instead of the guard (the #1085 lesson).
const VICTIM_ID = '507f1f77bcf86cd799439011';

const VICTIM_EMPLOYEE = {
  _id: VICTIM_ID,
  EmployeeID: 'EMP-001',
  Name: 'VICTIM_EMPLOYEE_MARKER',
  Email: 'victim@spacetime.example',
  companyId: VICTIM_CO,
  EquityOverview: { TotalEquity: 50000 },
};

const ATTACKER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SCOPELESS = { userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  databaseAdapter.findById.mockResolvedValue(VICTIM_EMPLOYEE);
  databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...VICTIM_EMPLOYEE });
  databaseAdapter.findByIdAndDelete.mockResolvedValue({ ...VICTIM_EMPLOYEE });
  databaseAdapter.create.mockResolvedValue({ _id: 'new', EmployeeID: 'EMP-NEW' });
  databaseAdapter.find.mockResolvedValue([]);
  // createEmployee runs duplicate checks on EmployeeID and Email before
  // creating. Without these mocks it rejects before reaching create, and the
  // test would assert the duplicate check rather than the companyId pinning.
  databaseAdapter.findOne.mockResolvedValue(null);
});

describe('Issue #1065 — employee company ownership', () => {
  describe('getEmployeeById discloses nothing cross-company', () => {
    it('refuses and leaks neither name nor email', async () => {
      const res = await call('getEmployeeById', ATTACKER, { params: { id: VICTIM_ID } });

      // 404 not 403: employee ids must not be enumerable.
      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_EMPLOYEE_MARKER');
      expect(JSON.stringify(res.body)).not.toContain('victim@spacetime.example');
    });

    it('serves the owning company its own record', async () => {
      const res = await call('getEmployeeById', OWNER, { params: { id: VICTIM_ID } });

      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.body)).toContain('VICTIM_EMPLOYEE_MARKER');
    });

    it('allows a platform operator across companies', async () => {
      const res = await call('getEmployeeById', PLATFORM, { params: { id: VICTIM_ID } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('destructive and mutating handlers change nothing when refused', () => {
    it('deleteEmployee DESTROYS NOTHING', async () => {
      const res = await call('deleteEmployee', ATTACKER, { params: { id: VICTIM_ID } });

      expect(res.statusCode).toBe(404);
      // The #985 shape: this used to delete first and check existence after,
      // so a 404 arrived with the record already gone.
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('updateEmployee MUTATES NOTHING', async () => {
      const res = await call('updateEmployee', ATTACKER, {
        params: { id: VICTIM_ID },
        body: { Name: 'tampered' },
      });

      expect(res.statusCode).toBe(404);
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('updateEmployee strips companyId for non-platform callers', async () => {
      // Reassigning tenancy through an update body would defeat the read-side
      // check entirely.
      await call('updateEmployee', OWNER, {
        params: { id: VICTIM_ID },
        body: { Name: 'legit', companyId: ATTACKER_CO },
      });

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
      const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(payload).not.toHaveProperty('companyId');
      expect(payload.Name).toBe('legit');
    });

    it('still lets the owning company update its own record', async () => {
      const res = await call('updateEmployee', OWNER, {
        params: { id: VICTIM_ID },
        body: { Name: 'renamed' },
      });

      expect(res.statusCode).toBe(200);
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
    });
  });

  describe('createEmployee: the client body must not win', () => {
    it('ignores a body companyId even when the caller is scopeless', async () => {
      // The old `req.user?.companyId || req.body.companyId` let a scopeless
      // caller's body value through — the override shape at its most
      // permissive, on a create path.
      const res = await call('createEmployee', SCOPELESS, {
        body: { EmployeeID: 'EMP-X', Name: 'Planted', Email: 'x@y.example', companyId: VICTIM_CO },
      });

      expect(res.statusCode).toBe(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('pins the caller company over a body-supplied one', async () => {
      await call('createEmployee', ATTACKER, {
        body: { EmployeeID: 'EMP-X', Name: 'N', Email: 'x@y.example', companyId: VICTIM_CO },
      });

      expect(databaseAdapter.create).toHaveBeenCalled();
      const [, record] = databaseAdapter.create.mock.calls[0];
      expect(record.companyId).toBe(ATTACKER_CO);
      expect(record.companyId).not.toBe(VICTIM_CO);
    });
  });

  describe('untenanted rows (#970)', () => {
    it('refuses an employee whose company cannot be determined', async () => {
      databaseAdapter.findById.mockResolvedValue({
        _id: VICTIM_ID, EmployeeID: 'EMP-ORPHAN', Name: 'ORPHAN_MARKER',
      });

      const res = await call('getEmployeeById', OWNER, { params: { id: VICTIM_ID } });

      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('ORPHAN_MARKER');
    });
  });

  describe('unchanged behaviour', () => {
    it('an invalid id still 400s before any lookup', async () => {
      // Validation precedes ownership, so this must not become a 404 — and the
      // ownership check must not be the thing rejecting it.
      const res = await call('getEmployeeById', OWNER, { params: { id: 'not-an-id' } });

      expect(res.statusCode).toBe(400);
      expect(databaseAdapter.findById).not.toHaveBeenCalled();
    });

    it('a genuinely missing employee is still 404', async () => {
      databaseAdapter.findById.mockResolvedValue(null);

      const res = await call('getEmployeeById', OWNER, { params: { id: VICTIM_ID } });

      expect(res.statusCode).toBe(404);
    });
  });
});
