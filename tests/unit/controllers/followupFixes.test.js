/**
 * Platform roles on invites, negative report amounts, and profile photos saved
 * under the old dotted keys.
 */
const httpMocks = require('node-mocks-http');

jest.mock('../../../services/databaseAdapter', () => ({
  create: jest.fn(async (model, data) => data),
  count: jest.fn().mockResolvedValue(0),
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const invites = require('../../../controllers/inviteManagementController');
const reports = require('../../../controllers/v1/financialReportController.zerodb');
const { sanitizeUser } = require('../../../utils/sanitizeUser');

const run = async (handler, request) => {
  const req = httpMocks.createRequest(request);
  const res = httpMocks.createResponse();
  await handler(req, res);
  return res;
};

beforeEach(() => jest.clearAllMocks());

describe('invites cannot hand out a platform role', () => {
  it.each(['admin', 'founder', 'manager'])('%s cannot invite a super_admin', async (role) => {
    const res = await run(invites.createInvite, {
      user: { userId: 'u1', role },
      body: { email: 'new@example.com', role: 'Super_Admin' },
    });
    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });
});

describe('financial report amounts', () => {
  const user = { userId: 'u1', companyId: 'c1', role: 'founder' };

  it('rejects a negative line item on create', async () => {
    const res = await run(reports.createFinancialReport, {
      user, body: { reportType: 'annual', revenue: { sales: -5 } },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a negative line item on update', async () => {
    const res = await run(reports.updateFinancialReport, {
      user, params: { id: 'a'.repeat(24) }, body: { expenses: { other: -1 } },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('profile photos saved under dotted keys', () => {
  it('are reported inside profile', () => {
    const user = sanitizeUser({ profile: { avatar: null, bio: 'b' }, 'profile.avatar': 'old.jpg' });
    expect(user.profile).toEqual({ avatar: 'old.jpg', bio: 'b' });
    expect(user).not.toHaveProperty(['profile.avatar']);
  });

  it('never override a newer photo', () => {
    const user = sanitizeUser({ profile: { avatar: 'new.jpg' }, 'profile.avatar': 'old.jpg' });
    expect(user.profile.avatar).toBe('new.jpg');
  });
});
