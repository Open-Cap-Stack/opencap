/**
 * Invite Management Controller ZeroDB Migration Tests
 * Issue #20 - Batch 3 Controllers
 */

const databaseAdapter = require('../../../services/databaseAdapter');

// Mock the databaseAdapter
jest.mock('../../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn().mockResolvedValue(0),
  findOne: jest.fn().mockResolvedValue(null),
}));

// Mock User model
jest.mock('../../../models/User', () => ({
  countDocuments: jest.fn().mockResolvedValue(0),
  findOne: jest.fn(),
}));

// Issue #2259: the employee branch of createInvite delegates provisioning to
// invitationService. Mock it so these controller tests assert the DELEGATION and
// the HTTP shape, not the service internals (those are covered by the service's
// own suite, invitationService.test.js).
jest.mock('../../../services/invitationService', () => ({
  provisionEmployeeInvite: jest.fn(),
  // Issue #2267: getAllInvites merges pending User-backed invites from the
  // service with the invite_management rows. Default to none so the existing
  // suite keeps asserting the invite_management side in isolation.
  listCompanyInvites: jest.fn().mockResolvedValue([]),
}));
const invitationService = require('../../../services/invitationService');

// Import controller after mocking
const {
  createInvite,
  getAllInvites,
  getInviteById,
  updateInvite,
  deleteInvite,
} = require('../../../controllers/inviteManagementController');

describe('Invite Management Controller - ZeroDB Migration', () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      body: {},
      params: {},
      query: {},
      user: { userId: 'user_123', companyId: 'company_123', role: 'employee' },
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      send: jest.fn(),
    };
  });

  describe('createInvite', () => {
    it('should create an invite successfully', async () => {
      // Issue #2273: the role must now be one the User model admits (an invite
      // mints a User). 'service_provider' is a valid non-employee role, so it
      // still exercises the generic row-create path. The capitalised
      // 'Stakeholder' this fixture used before is NOT a User role and is now a
      // 400 — covered explicitly below.
      const inviteData = {
        email: 'test@example.com',
        role: 'service_provider',
        invitedBy: 'admin@company.com',
        status: 'pending',
      };
      req.body = { ...inviteData };

      const mockCreatedInvite = {
        _id: 'invite123',
        ...inviteData,
        companyId: 'company_123',
      };

      databaseAdapter.create.mockResolvedValue(mockCreatedInvite);

      await createInvite(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'InviteManagement',
        expect.objectContaining({ ...inviteData, companyId: 'company_123' })
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(mockCreatedInvite);
    });

    it('should return 500 on database error', async () => {
      req.body = { email: 'test@example.com', role: 'service_provider' };
      databaseAdapter.create.mockRejectedValue(new Error('Database error'));

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Internal Server Error' });
    });
  });

  // Issue #2273: an empty or malformed body must be a 400 that creates NO
  // record — the contract POST /digital-signatures already honours. Before the
  // fix, POST /invites with `{}` returned 201 and persisted an orphan invite
  // (null email/role) that could not be deleted through /invites/:id.
  describe('createInvite — required-field validation (#2273)', () => {
    beforeEach(() => {
      req.user = { userId: 'admin_1', companyId: 'company_123', role: 'founder' };
    });

    it('returns 400 and creates nothing for an empty body', async () => {
      req.body = {};

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
      expect(invitationService.provisionEmployeeInvite).not.toHaveBeenCalled();
    });

    it('returns 400 when email is missing', async () => {
      req.body = { role: 'service_provider' };

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/email/i) })
      );
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('returns 400 for a malformed email', async () => {
      req.body = { email: 'not-an-email', role: 'service_provider' };

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/valid email/i) })
      );
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('returns 400 when role is missing', async () => {
      req.body = { email: 'test@example.com' };

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/role is required/i) })
      );
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('returns 400 for a role outside the enum', async () => {
      req.body = { email: 'test@example.com', role: 'overlord' };

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/role must be one of/i) })
      );
      expect(databaseAdapter.create).not.toHaveBeenCalled();
      expect(invitationService.provisionEmployeeInvite).not.toHaveBeenCalled();
    });

    it('validates BEFORE the employee-provisioning path (invalid email + role=employee)', async () => {
      req.body = { email: 'bad', role: 'employee', firstName: 'Ed', lastName: 'E' };

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(invitationService.provisionEmployeeInvite).not.toHaveBeenCalled();
    });

    it('accepts a valid email + valid role (201)', async () => {
      req.body = { email: 'valid@example.com', role: 'service_provider' };
      databaseAdapter.create.mockResolvedValue({ _id: 'inv1' });

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(databaseAdapter.create).toHaveBeenCalled();
    });

    it('accepts role case-insensitively (Service_Provider)', async () => {
      req.body = { email: 'valid@example.com', role: 'Service_Provider' };
      databaseAdapter.create.mockResolvedValue({ _id: 'inv1' });

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  // Issue #2259: POST /invites with role:'employee' must PROVISION a login
  // (create a pending user + send the accept-invite email), not just persist a
  // bare row. These assert the controller delegates to invitationService with
  // the server-resolved companyId (never the body's) and surfaces its result.
  describe('createInvite — employee provisioning (#2259)', () => {
    it('provisions an employee invite via invitationService for role=employee', async () => {
      req.user = { userId: 'admin_1', companyId: 'company_123', role: 'founder', companyName: 'Acme' };
      req.body = {
        email: 'emp@example.com',
        role: 'employee',
        firstName: 'Ed',
        lastName: 'Employee',
      };

      const provisioned = {
        userId: 'user_new',
        email: 'emp@example.com',
        role: 'employee',
        status: 'pending',
        companyId: 'company_123',
        inviteToken: 'tok',
        inviteLink: 'https://opencapstack.com/accept-invite?token=tok',
        emailSent: true,
      };
      invitationService.provisionEmployeeInvite.mockResolvedValue(provisioned);

      await createInvite(req, res);

      // companyId comes from auth context, never the request body (#1145).
      expect(invitationService.provisionEmployeeInvite).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'emp@example.com',
          firstName: 'Ed',
          lastName: 'Employee',
          companyId: 'company_123',
          invitedBy: 'admin_1',
        })
      );
      // The generic row-create path is NOT used for an employee invite.
      expect(databaseAdapter.create).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(provisioned);
    });

    it('ignores a body companyId and pins provisioning to the caller company', async () => {
      req.user = { userId: 'admin_1', companyId: 'company_123', role: 'founder' };
      req.body = {
        email: 'emp@example.com',
        role: 'employee',
        firstName: 'Ed',
        lastName: 'Employee',
        companyId: 'VICTIM-CO',
      };
      invitationService.provisionEmployeeInvite.mockResolvedValue({ userId: 'u' });

      await createInvite(req, res);

      expect(invitationService.provisionEmployeeInvite).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'company_123' })
      );
      expect(invitationService.provisionEmployeeInvite).not.toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'VICTIM-CO' })
      );
    });

    it('surfaces a 409 from the service (duplicate email) rather than a 500', async () => {
      req.user = { userId: 'admin_1', companyId: 'company_123', role: 'founder' };
      req.body = { email: 'dup@example.com', role: 'employee', firstName: 'Ed', lastName: 'E' };

      const err = new Error('A user with that email already exists');
      err.status = 409;
      invitationService.provisionEmployeeInvite.mockRejectedValue(err);

      await createInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({ message: 'A user with that email already exists' });
    });

    it('matches role case-insensitively (Employee -> provisioning path)', async () => {
      req.user = { userId: 'admin_1', companyId: 'company_123', role: 'founder' };
      req.body = { email: 'emp@example.com', role: 'Employee', firstName: 'Ed', lastName: 'E' };
      invitationService.provisionEmployeeInvite.mockResolvedValue({ userId: 'u' });

      await createInvite(req, res);

      expect(invitationService.provisionEmployeeInvite).toHaveBeenCalled();
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('a non-employee role still takes the generic row-create path', async () => {
      req.user = { userId: 'admin_1', companyId: 'company_123', role: 'founder' };
      req.body = { email: 'sp@example.com', role: 'service_provider' };
      databaseAdapter.create.mockResolvedValue({ _id: 'inv1' });

      await createInvite(req, res);

      expect(invitationService.provisionEmployeeInvite).not.toHaveBeenCalled();
      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'InviteManagement',
        expect.objectContaining({ companyId: 'company_123' })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe('getAllInvites', () => {
    beforeEach(() => {
      // Default: no pending User-backed invites, so these assert the
      // invite_management side in isolation (#2267).
      invitationService.listCompanyInvites.mockResolvedValue([]);
    });

    it('should return all invites', async () => {
      const mockInvites = [
        { _id: '1', email: 'user1@example.com', role: 'Stakeholder' },
        { _id: '2', email: 'user2@example.com', role: 'Investor' },
      ];

      databaseAdapter.find.mockResolvedValue(mockInvites);

      await getAllInvites(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('InviteManagement', { companyId: 'company_123' });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(mockInvites);
    });

    it('should return empty array when no invites exist', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await getAllInvites(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await getAllInvites(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Internal Server Error' });
    });

    // Issue #2267: the Team UI list was empty after POST /invites because the
    // employee-invite path records the pending state on a User row, not an
    // invite_management row. GET must return those pending User-backed invites.
    it('returns pending User-backed invites (the employee-invite path) in the list', async () => {
      databaseAdapter.find.mockResolvedValue([]); // no invite_management rows
      const pendingInvite = {
        id: 'user_new',
        userId: 'user_new',
        email: 'marko@example.com',
        role: 'employee',
        status: 'pending',
        companyId: 'company_123',
        invitedAt: '2026-12-10T00:00:00.000Z',
        source: 'user',
      };
      invitationService.listCompanyInvites.mockResolvedValue([pendingInvite]);

      await getAllInvites(req, res);

      // Company-scoped server-side: the service is asked for THIS company only.
      expect(invitationService.listCompanyInvites).toHaveBeenCalledWith('company_123');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([pendingInvite]);
    });

    it('merges invite_management rows with pending User-backed invites', async () => {
      const mgmtRow = { _id: 'inv1', email: 'sp@example.com', role: 'service_provider', companyId: 'company_123' };
      const userInvite = {
        id: 'user_new', userId: 'user_new', email: 'marko@example.com',
        role: 'employee', status: 'pending', companyId: 'company_123', source: 'user',
      };
      databaseAdapter.find.mockResolvedValue([mgmtRow]);
      invitationService.listCompanyInvites.mockResolvedValue([userInvite]);

      await getAllInvites(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([mgmtRow, userInvite]);
    });

    it('does not call the service for a caller with no company scope (no cross-tenant leak)', async () => {
      req.user = { userId: 'rogue', role: 'manager' }; // no companyId

      await getAllInvites(req, res);

      expect(invitationService.listCompanyInvites).not.toHaveBeenCalled();
      expect(databaseAdapter.find).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
    });
  });

  describe('getInviteById', () => {
    it('should return an invite by ID', async () => {
      const mockInvite = {
        _id: 'invite123',
        companyId: 'company_123',
        email: 'test@example.com',
        role: 'Stakeholder',
      };
      req.params.id = 'invite123';

      databaseAdapter.findById.mockResolvedValue(mockInvite);

      await getInviteById(req, res);

      expect(databaseAdapter.findById).toHaveBeenCalledWith('InviteManagement', 'invite123');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(mockInvite);
    });

    it('should return 404 when invite not found', async () => {
      req.params.id = 'nonexistent';
      databaseAdapter.findById.mockResolvedValue(null);

      await getInviteById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: 'Invite not found' });
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'invite123';
      databaseAdapter.findById.mockRejectedValue(new Error('Database error'));

      await getInviteById(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Internal Server Error' });
    });
  });

  describe('updateInvite', () => {
    it('should update an invite successfully', async () => {
      const updateData = { status: 'accepted' };
      req.params.id = 'invite123';
      req.body = updateData;

      const mockUpdatedInvite = {
        _id: 'invite123',
        companyId: 'company_123',
        email: 'test@example.com',
        role: 'Stakeholder',
        status: 'accepted',
      };

      // Issue #923: the by-ID handlers now resolve-then-authorize, so the
      // resolution read has to be stubbed and the fixture needs the companyId a
      // real row carries. These records previously had no company at all — a
      // shape production never produces, since createInvite writes one.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'invite123', companyId: 'company_123', email: 'test@example.com',
      });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedInvite);

      await updateInvite(req, res);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'InviteManagement',
        'invite123',
        updateData,
        { new: true }
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(mockUpdatedInvite);
    });

    it('should return 404 when invite not found', async () => {
      req.params.id = 'nonexistent';
      req.body = { status: 'accepted' };
      // The 404 now comes from the resolve step, before any write is attempted.
      databaseAdapter.findById.mockResolvedValue(null);
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await updateInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: 'Invite not found' });
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'invite123';
      req.body = { status: 'accepted' };
      // The handler resolves and authorizes first now, so an owned record has
      // to exist for the write — and its failure — to be reached at all.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'invite123', companyId: 'company_123', email: 'test@example.com',
      });
      databaseAdapter.findByIdAndUpdate.mockRejectedValue(new Error('Database error'));

      await updateInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Internal Server Error' });
    });
  });

  describe('deleteInvite', () => {
    it('should delete an invite successfully', async () => {
      req.params.id = 'invite123';
      const mockDeletedInvite = {
        _id: 'invite123', companyId: 'company_123', email: 'test@example.com',
      };

      // Issue #923: the by-ID handlers now resolve-then-authorize, so the
      // resolution read has to be stubbed and the fixture needs the companyId a
      // real row carries. These records previously had no company at all — a
      // shape production never produces, since createInvite writes one.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'invite123', companyId: 'company_123', email: 'test@example.com',
      });
      databaseAdapter.findByIdAndDelete.mockResolvedValue(mockDeletedInvite);

      await deleteInvite(req, res);

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('InviteManagement', 'invite123');
      expect(res.status).toHaveBeenCalledWith(204);
      expect(res.send).toHaveBeenCalled();
    });

    it('should return 404 when invite not found', async () => {
      req.params.id = 'nonexistent';
      databaseAdapter.findById.mockResolvedValue(null);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(null);

      await deleteInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: 'Invite not found' });
    });

    it('should return 500 on database error', async () => {
      req.params.id = 'invite123';
      // The handler resolves and authorizes first now, so an owned record has
      // to exist for the write — and its failure — to be reached at all.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'invite123', companyId: 'company_123', email: 'test@example.com',
      });
      databaseAdapter.findByIdAndDelete.mockRejectedValue(new Error('Database error'));

      await deleteInvite(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ message: 'Internal Server Error' });
    });
  });
});
