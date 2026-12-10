/**
 * Invitation Service Tests (Issue #2259)
 *
 * TDD: cover the employee-invite provisioning that POST /api/v1/invites
 * delegates to — create a pending scoped User carrying a single-use token, send
 * the accept-invite email, and keep email failure non-fatal.
 */

jest.mock('../../../models/User', () => ({
  findByEmail: jest.fn(),
  create: jest.fn(),
  find: jest.fn(),
}));
jest.mock('../../../services/emailService', () => ({
  sendEmployeeInvite: jest.fn(),
}));

const User = require('../../../models/User');
const emailService = require('../../../services/emailService');
const invitationService = require('../../../services/invitationService');

describe('invitationService.provisionEmployeeInvite (#2259)', () => {
  const base = {
    email: 'Emp@Example.com',
    firstName: 'Ed',
    lastName: 'Employee',
    companyId: 'company_123',
    companyName: 'Acme',
    invitedBy: 'admin_1',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    User.findByEmail.mockResolvedValue(null);
    User.create.mockImplementation(async (data) => ({ userId: 'user_new', ...data }));
    emailService.sendEmployeeInvite.mockResolvedValue(undefined);
  });

  it('creates a pending employee user scoped to the company, with a token', async () => {
    const result = await invitationService.provisionEmployeeInvite(base);

    expect(User.create).toHaveBeenCalledTimes(1);
    const created = User.create.mock.calls[0][0];
    expect(created.role).toBe('employee');
    expect(created.status).toBe('pending');
    expect(created.companyId).toBe('company_123');
    expect(created.email).toBe('emp@example.com'); // normalized
    expect(created.invitedBy).toBe('admin_1');
    expect(created.inviteToken).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof created.inviteTokenExpires).toBe('string');
    // The placeholder password must not be empty (account unusable until accept).
    expect(created.password).toBeTruthy();

    expect(result).toEqual(
      expect.objectContaining({
        userId: 'user_new',
        email: 'emp@example.com',
        role: 'employee',
        status: 'pending',
        companyId: 'company_123',
        emailSent: true,
      })
    );
    expect(result.inviteToken).toMatch(/^[0-9a-f]{64}$/);
    expect(result.inviteLink).toContain(`token=${result.inviteToken}`);
  });

  it('sends the accept-invite email with the same token', async () => {
    const result = await invitationService.provisionEmployeeInvite(base);

    expect(emailService.sendEmployeeInvite).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'emp@example.com',
        firstName: 'Ed',
        companyName: 'Acme',
        inviteToken: result.inviteToken,
      })
    );
  });

  it('keeps email failure NON-fatal — the invite record and link still return', async () => {
    emailService.sendEmployeeInvite.mockRejectedValue(new Error('SMTP down'));

    const result = await invitationService.provisionEmployeeInvite(base);

    expect(User.create).toHaveBeenCalledTimes(1);
    expect(result.emailSent).toBe(false);
    expect(result.inviteLink).toContain('/accept-invite?token=');
  });

  it('rejects a duplicate email with a 409 before creating anything', async () => {
    User.findByEmail.mockResolvedValue({ userId: 'existing' });

    await expect(invitationService.provisionEmployeeInvite(base)).rejects.toMatchObject({
      status: 409,
    });
    expect(User.create).not.toHaveBeenCalled();
    expect(emailService.sendEmployeeInvite).not.toHaveBeenCalled();
  });

  it.each([
    ['email', { ...base, email: undefined }],
    ['firstName', { ...base, firstName: undefined }],
    ['lastName', { ...base, lastName: undefined }],
  ])('rejects a missing %s with a 400', async (_field, input) => {
    await expect(invitationService.provisionEmployeeInvite(input)).rejects.toMatchObject({
      status: 400,
    });
    expect(User.create).not.toHaveBeenCalled();
  });

  it('rejects a missing companyId with a 403 (scope must be resolved server-side)', async () => {
    await expect(
      invitationService.provisionEmployeeInvite({ ...base, companyId: undefined })
    ).rejects.toMatchObject({ status: 403 });
    expect(User.create).not.toHaveBeenCalled();
  });

  it('builds the invite link against FRONTEND_URL when set', () => {
    const prev = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://app.example.test';
    try {
      expect(invitationService.buildInviteLink('abc')).toBe(
        'https://app.example.test/accept-invite?token=abc'
      );
    } finally {
      if (prev === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = prev;
    }
  });
});

describe('invitationService.listCompanyInvites (#2267)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const pendingUser = {
    userId: 'user_new',
    email: 'marko@example.com',
    firstName: 'Marko',
    lastName: 'M',
    role: 'employee',
    status: 'pending',
    companyId: 'company_123',
    invitedBy: 'admin_1',
    createdAt: '2026-12-10T00:00:00.000Z',
    // Secrets that must NOT escape in the list (#922/#937).
    password: '$2b$10$hashed',
    inviteToken: 'a'.repeat(64),
    inviteTokenExpires: '2026-12-13T00:00:00.000Z',
  };

  it('returns the company pending users as invite-shaped records', async () => {
    User.find.mockResolvedValue([pendingUser]);

    const invites = await invitationService.listCompanyInvites('company_123');

    // Company-scoped query against pending users only.
    expect(User.find).toHaveBeenCalledWith({ companyId: 'company_123', status: 'pending' });
    expect(invites).toHaveLength(1);
    expect(invites[0]).toEqual(
      expect.objectContaining({
        id: 'user_new',
        userId: 'user_new',
        email: 'marko@example.com',
        role: 'employee',
        status: 'pending',
        companyId: 'company_123',
        invitedBy: 'admin_1',
        invitedAt: '2026-12-10T00:00:00.000Z',
        source: 'user',
      })
    );
  });

  it('strips the single-use invite token and password from each record', async () => {
    User.find.mockResolvedValue([pendingUser]);

    const [invite] = await invitationService.listCompanyInvites('company_123');

    expect(invite).not.toHaveProperty('inviteToken');
    expect(invite).not.toHaveProperty('inviteTokenExpires');
    expect(invite).not.toHaveProperty('password');
  });

  it('falls back to createdAt when no explicit invitedAt exists', async () => {
    User.find.mockResolvedValue([pendingUser]);

    const [invite] = await invitationService.listCompanyInvites('company_123');

    expect(invite.invitedAt).toBe('2026-12-10T00:00:00.000Z');
  });

  it('returns [] and does not query when no companyId is given (no cross-tenant read)', async () => {
    const invites = await invitationService.listCompanyInvites(undefined);

    expect(invites).toEqual([]);
    expect(User.find).not.toHaveBeenCalled();
  });

  it('returns [] when the company has no pending users', async () => {
    User.find.mockResolvedValue([]);

    const invites = await invitationService.listCompanyInvites('company_123');

    expect(invites).toEqual([]);
  });

  it('tolerates a non-array result from the store', async () => {
    User.find.mockResolvedValue(null);

    const invites = await invitationService.listCompanyInvites('company_123');

    expect(invites).toEqual([]);
  });
});
