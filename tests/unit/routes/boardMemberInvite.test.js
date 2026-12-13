/**
 * POST /api/v1/board-members/invite
 *
 * The frontend called this route before it existed, fell back to a plain
 * create, and told the founder an email had been sent when none had.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../../../services/emailService', () => ({ sendBoardMemberAdded: jest.fn() }));
jest.mock('../../../services/activityLogService', () => ({ logActivityFromReq: jest.fn() }));
jest.mock('../../../models/Company', () => ({ findByCompanyId: jest.fn(), findById: jest.fn() }));
let mockUser;
jest.mock('../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => { req.user = mockUser; next(); },
}));

const express = require('express');
const request = require('supertest');
const databaseAdapter = require('../../../services/databaseAdapter');
const emailService = require('../../../services/emailService');
const Company = require('../../../models/Company');
const router = require('../../../routes/v1/boardMemberRoutes');

const app = express();
app.use(express.json());
app.use('/api/v1/board-members', router);

const invite = (body) => request(app).post('/api/v1/board-members/invite').send(body);
const BODY = { firstName: 'Jane', lastName: 'Doe', email: 'Jane@Example.com', role: 'Observer' };

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { userId: 'u1', companyId: 'c1', role: 'founder' };
  databaseAdapter.find.mockResolvedValue([]);
  databaseAdapter.create.mockImplementation(async (model, data) => ({ _id: 'm1', ...data }));
  emailService.sendBoardMemberAdded.mockResolvedValue({});
  Company.findByCompanyId.mockResolvedValue({ CompanyName: 'Acme Inc' });
});

describe('POST /board-members/invite', () => {
  it('creates the member in the caller company and emails them', async () => {
    const res = await invite(BODY);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Jane Doe', email: 'jane@example.com', role: 'Observer', companyId: 'c1', emailSent: true });
    expect(emailService.sendBoardMemberAdded).toHaveBeenCalledWith({
      to: 'jane@example.com', firstName: 'Jane', companyName: 'Acme Inc', boardRole: 'Observer',
    });
  });

  it('ignores tenancy and link fields supplied in the body', async () => {
    await invite({ ...BODY, companyId: 'other', company_id: 'other', linkedUserId: 'x' });

    const saved = databaseAdapter.create.mock.calls[0][1];
    expect(saved.companyId).toBe('c1');
    expect(saved).not.toHaveProperty('company_id');
    expect(saved).not.toHaveProperty('linkedUserId');
  });

  it('reports emailSent false, keeping the member, when the send fails', async () => {
    emailService.sendBoardMemberAdded.mockRejectedValue(new Error('smtp down'));

    const res = await invite(BODY);

    expect(res.status).toBe(201);
    expect(res.body.emailSent).toBe(false);
    expect(databaseAdapter.create).toHaveBeenCalledTimes(1);
  });

  it('rejects someone already on the board without emailing them', async () => {
    databaseAdapter.find.mockResolvedValue([{ email: 'jane@example.com' }]);

    const res = await invite(BODY);

    expect(res.status).toBe(409);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
    expect(emailService.sendBoardMemberAdded).not.toHaveBeenCalled();
  });

  it.each([
    ['firstName', { firstName: '' }],
    ['lastName', { lastName: '  ' }],
    ['email', { email: '' }],
    ['email format', { email: 'not-an-email' }],
    ['multiple recipients', { email: 'a@b.com,c@d.com' }],
  ])('400s on a bad %s', async (_label, override) => {
    const res = await invite({ ...BODY, ...override });

    expect(res.status).toBe(400);
    expect(emailService.sendBoardMemberAdded).not.toHaveBeenCalled();
  });

  it('refuses a caller with no company', async () => {
    mockUser = { userId: 'u1', role: 'founder' };

    const res = await invite(BODY);

    expect(res.status).toBe(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('refuses a role that cannot manage the board', async () => {
    mockUser = { userId: 'u1', companyId: 'c1', role: 'employee' };

    const res = await invite(BODY);

    expect(res.status).toBe(403);
    expect(emailService.sendBoardMemberAdded).not.toHaveBeenCalled();
  });
});
