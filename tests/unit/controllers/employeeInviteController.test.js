/**
 * Employee Invite Controller Tests
 *
 * Phase 3: Employee invite flow and employee self-service equity API
 *
 * TDD: Tests written before implementation (Red phase)
 */

const httpMocks = require('node-mocks-http');

// Mock all external dependencies before requiring the controller
jest.mock('../../../models/User');
jest.mock('../../../services/databaseAdapter');
// Issue #1180: `jest.mock('crypto')` used to be harmless here because
// jsonwebtoken was auto-mocked too. Now that accept-invite signs a real token,
// an auto-mocked crypto breaks jsonwebtoken's internals ("Cannot read
// properties of undefined (reading 'type')"). Only crypto.randomBytes is
// actually stubbed, and the two tests that need it reassign it themselves, so
// the blanket module mock is dropped in favour of those targeted stubs.

const User = require('../../../models/User');
const databaseAdapter = require('../../../services/databaseAdapter');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const employeeInviteController = require('../../../controllers/employeeInviteController');

// Issue #1180: the controller no longer signs with a 'default_secret' fallback,
// so a real JWT_SECRET must be present for the accept-invite path to mint a
// token at all. jsonwebtoken is deliberately NOT mocked here any more — the
// assertions below verify a genuinely signed, verifiable token.
const TEST_JWT_SECRET = 'employee-invite-test-secret-at-least-32-chars';

// crypto.randomBytes is now stubbed on the real module, so it must be restored
// or the stub leaks into every later suite in this worker.
const realRandomBytes = crypto.randomBytes;

describe('EmployeeInviteController', () => {
  let req, res;
  const originalJwtSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    crypto.randomBytes = realRandomBytes;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();

    // Default authenticated user (admin sending invite)
    req.user = {
      userId: 'user_admin_123',
      role: 'admin',
      companyId: 'company_abc'
    };
  });

  afterAll(() => {
    crypto.randomBytes = realRandomBytes;
    if (originalJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalJwtSecret;
    }
  });

  // -------------------------------------------------------------------------
  describe('inviteEmployee', () => {
    it('should create a pending user and return inviteToken and userId', async () => {
      req.body = {
        email: 'jane@acme.com',
        firstName: 'Jane',
        lastName: 'Doe'
      };

      const fakeToken = 'abc123invitetoken';
      crypto.randomBytes = jest.fn().mockReturnValue({
        toString: jest.fn().mockReturnValue(fakeToken)
      });

      const createdUser = {
        userId: 'user_new_456',
        email: 'jane@acme.com',
        firstName: 'Jane',
        lastName: 'Doe',
        role: 'employee',
        status: 'pending',
        companyId: 'company_abc',
        inviteToken: fakeToken
      };

      User.findByEmail = jest.fn().mockResolvedValue(null);
      User.create = jest.fn().mockResolvedValue(createdUser);

      await employeeInviteController.inviteEmployee(req, res);

      expect(res.statusCode).toBe(201);
      const data = res._getJSONData();
      expect(data.success).toBe(true);
      expect(data.userId).toBe('user_new_456');
      expect(data.inviteToken).toBe(fakeToken);
    });

    it('should return 400 when email is missing', async () => {
      req.body = { firstName: 'Jane', lastName: 'Doe' };

      await employeeInviteController.inviteEmployee(req, res);

      expect(res.statusCode).toBe(400);
      const data = res._getJSONData();
      expect(data.error).toBeTruthy();
    });

    it('should return 409 when email already exists', async () => {
      req.body = { email: 'existing@acme.com', firstName: 'Jane', lastName: 'Doe' };

      User.findByEmail = jest.fn().mockResolvedValue({
        userId: 'user_existing',
        email: 'existing@acme.com'
      });

      await employeeInviteController.inviteEmployee(req, res);

      expect(res.statusCode).toBe(409);
      const data = res._getJSONData();
      expect(data.error).toMatch(/already exists/i);
    });

    it('should return 400 when firstName is missing', async () => {
      req.body = { email: 'jane@acme.com', lastName: 'Doe' };

      await employeeInviteController.inviteEmployee(req, res);

      expect(res.statusCode).toBe(400);
    });

    it('should attach the equityGrantId to the user record when provided', async () => {
      req.body = {
        email: 'grant@acme.com',
        firstName: 'Grant',
        lastName: 'User',
        equityGrantId: 'grant_789'
      };

      crypto.randomBytes = jest.fn().mockReturnValue({
        toString: jest.fn().mockReturnValue('token123')
      });

      User.findByEmail = jest.fn().mockResolvedValue(null);
      User.create = jest.fn().mockResolvedValue({
        userId: 'user_grant',
        email: 'grant@acme.com',
        firstName: 'Grant',
        lastName: 'User',
        role: 'employee',
        status: 'pending',
        companyId: 'company_abc',
        equityGrantId: 'grant_789',
        inviteToken: 'token123'
      });

      await employeeInviteController.inviteEmployee(req, res);

      expect(res.statusCode).toBe(201);
      expect(User.create).toHaveBeenCalledWith(
        expect.objectContaining({ equityGrantId: 'grant_789' })
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('acceptInvite', () => {
    it('should activate user and return a JWT when token and password are valid', async () => {
      req.body = { inviteToken: 'validtoken123', password: 'SecurePass123!' };

      const pendingUser = {
        userId: 'user_pending_789',
        email: 'jane@acme.com',
        firstName: 'Jane',
        lastName: 'Doe',
        role: 'employee',
        status: 'pending',
        companyId: 'company_abc',
        inviteToken: 'validtoken123',
        inviteTokenExpires: new Date(Date.now() + 86400000).toISOString()
      };

      /**
       * Issue #1546: redemption is a version-asserted write through
       * `guardedTransition` now, not `findOneAndUpdate`. These stubs model the
       * real sequence (read, conditional write, read back). Every assertion in
       * this test is unchanged — only the transport moved.
       */
      pendingUser.__v = 0;
      const activated = { ...pendingUser, status: 'active', inviteToken: null, inviteTokenExpires: null, __v: 1 };
      let written = false;
      User.findOne = jest.fn().mockImplementation(async () => (written ? activated : pendingUser));
      User.updateOne = jest.fn().mockImplementation(async (_f, _u, opts) => {
        if (opts && opts.expectedVersion !== 0) {
          const e = new Error('version conflict');
          e.code = 'VERSION_CONFLICT';
          throw e;
        }
        written = true;
        return { modifiedCount: 1 };
      });
      await employeeInviteController.acceptInvite(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.token).toBeDefined();
      expect(data.user).toBeDefined();

      // Issue #1180: the returned token must verify under the configured
      // JWT_SECRET and NOT under the removed 'default_secret' literal.
      const decoded = jwt.verify(data.token, TEST_JWT_SECRET);
      expect(decoded.userId).toBe('user_pending_789');
      expect(decoded.companyId).toBe('company_abc');
      expect(decoded.role).toBe('employee');
      expect(() => jwt.verify(data.token, 'default_secret')).toThrow();
    });

    it('Issue #1180: refuses to mint a token when JWT_SECRET is unset, instead of signing with a public literal', async () => {
      delete process.env.JWT_SECRET;
      req.body = { inviteToken: 'validtoken123', password: 'SecurePass123!' };

      const pendingUser = {
        userId: 'user_pending_789',
        email: 'jane@acme.com',
        role: 'employee',
        status: 'pending',
        companyId: 'company_abc',
        inviteToken: 'validtoken123',
        inviteTokenExpires: new Date(Date.now() + 86400000).toISOString()
      };
      // #1546: same new write path; this test only cares that no token is minted.
      pendingUser.__v = 0;
      let written2 = false;
      User.findOne = jest.fn().mockImplementation(async () =>
        (written2 ? { ...pendingUser, status: 'active', inviteToken: null, __v: 1 } : pendingUser));
      User.updateOne = jest.fn().mockImplementation(async () => { written2 = true; return { modifiedCount: 1 }; });

      await employeeInviteController.acceptInvite(req, res);

      expect(res.statusCode).not.toBe(200);
      const body = res._getJSONData();
      expect(JSON.stringify(body)).not.toContain('default_secret');
      expect(body.token).toBeUndefined();
    });

    it('should return 400 when inviteToken is missing', async () => {
      req.body = { password: 'SecurePass123!' };

      await employeeInviteController.acceptInvite(req, res);

      expect(res.statusCode).toBe(400);
    });

    it('should return 400 when password is missing', async () => {
      req.body = { inviteToken: 'sometoken' };

      await employeeInviteController.acceptInvite(req, res);

      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when invite token does not match any user', async () => {
      req.body = { inviteToken: 'badtoken', password: 'SecurePass123!' };

      User.findOne = jest.fn().mockResolvedValue(null);

      await employeeInviteController.acceptInvite(req, res);

      expect(res.statusCode).toBe(404);
    });

    it('should return 400 when invite token is expired', async () => {
      req.body = { inviteToken: 'expiredtoken', password: 'SecurePass123!' };

      User.findOne = jest.fn().mockResolvedValue({
        userId: 'user_789',
        status: 'pending',
        // #1546 added a role check, and `inviteEmployee` creates these rows
        // with role 'employee'. Stated explicitly so this fixture matches what
        // the invite flow actually writes, rather than relying on the role
        // check being absent.
        role: 'employee',
        inviteToken: 'expiredtoken',
        inviteTokenExpires: new Date(Date.now() - 1000).toISOString() // expired
      });

      await employeeInviteController.acceptInvite(req, res);

      expect(res.statusCode).toBe(400);
      const data = res._getJSONData();
      expect(data.error).toMatch(/expired/i);
    });
  });

  // -------------------------------------------------------------------------
  describe('listEmployees', () => {
    it('should return all employees for the authenticated company', async () => {
      const employees = [
        { userId: 'u1', role: 'employee', companyId: 'company_abc', status: 'active' },
        { userId: 'u2', role: 'employee', companyId: 'company_abc', status: 'pending' }
      ];

      User.find = jest.fn().mockResolvedValue(employees);

      await employeeInviteController.listEmployees(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(Array.isArray(data)).toBe(true);
      expect(data).toHaveLength(2);
    });

    it('should return 500 on database error', async () => {
      User.find = jest.fn().mockRejectedValue(new Error('DB error'));

      await employeeInviteController.listEmployees(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  // -------------------------------------------------------------------------
  describe('getEmployee', () => {
    it('should return a single employee when admin requests it', async () => {
      req.params = { userId: 'user_emp_001' };

      const employee = {
        userId: 'user_emp_001',
        email: 'emp@acme.com',
        role: 'employee',
        companyId: 'company_abc',
        status: 'active'
      };

      User.findOne = jest.fn().mockResolvedValue(employee);

      await employeeInviteController.getEmployee(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.userId).toBe('user_emp_001');
    });

    it('should allow an employee to view their own record', async () => {
      req.user = { userId: 'user_self_001', role: 'employee', companyId: 'company_abc' };
      req.params = { userId: 'user_self_001' };

      const employee = {
        userId: 'user_self_001',
        email: 'self@acme.com',
        role: 'employee',
        companyId: 'company_abc',
        status: 'active'
      };

      User.findOne = jest.fn().mockResolvedValue(employee);

      await employeeInviteController.getEmployee(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('should return 403 when employee tries to view another user', async () => {
      req.user = { userId: 'user_self_001', role: 'employee', companyId: 'company_abc' };
      req.params = { userId: 'user_other_002' };

      const employee = {
        userId: 'user_other_002',
        role: 'employee',
        companyId: 'company_abc'
      };

      User.findOne = jest.fn().mockResolvedValue(employee);

      await employeeInviteController.getEmployee(req, res);

      expect(res.statusCode).toBe(403);
    });

    it('should return 404 when employee is not found', async () => {
      req.params = { userId: 'user_nonexistent' };

      User.findOne = jest.fn().mockResolvedValue(null);

      await employeeInviteController.getEmployee(req, res);

      expect(res.statusCode).toBe(404);
    });
  });
});
