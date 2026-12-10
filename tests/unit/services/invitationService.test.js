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
