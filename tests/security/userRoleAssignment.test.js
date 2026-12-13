/**
 * POST /api/v1/users took the new account's role from the body and admitted
 * every signed-in role, so a self-registered investor could create a
 * super_admin. Only company administrators may create users, and only the
 * platform tier may grant a platform role.
 */
const express = require('express');
const request = require('supertest');

jest.mock('../../middleware/authMiddleware', () => ({
  authenticate: (req, res, next) => {
    req.user = { userId: 'caller', companyId: 'COMP-A', role: req.headers['x-role'] };
    next();
  },
  authenticateToken: (req, res, next) => next(),
}));
jest.mock('../../models/User', () => ({
  findOne: jest.fn().mockResolvedValue(null),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  countDocuments: jest.fn().mockResolvedValue(0),
  find: jest.fn().mockResolvedValue([]),
  create: jest.fn(async (data) => data),
}));

const User = require('../../models/User');

const app = express();
app.use(express.json());
app.use('/users', require('../../routes/v1/userRoutes'));

const create = (callerRole, newRole) => request(app)
  .post('/users')
  .set('x-role', callerRole)
  .send({ userId: 'u1', name: 'New', username: 'new', email: 'n@example.com', password: 'Passw0rd!23', role: newRole });

describe('who may create a user, and with which role', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['investor', 'employee', 'client', 'manager', 'accountant', 'service_provider'])(
    '%s cannot create any account', async (caller) => {
      const res = await create(caller, 'employee');
      expect(res.status).toBe(403);
      expect(User.create).not.toHaveBeenCalled();
    }
  );

  it.each(['admin', 'founder'])('%s cannot create a super_admin, in any casing', async (caller) => {
    for (const role of ['super_admin', 'SUPER_ADMIN', 'superadmin']) {
      expect((await create(caller, role)).status).toBe(403);
    }
    expect(User.create).not.toHaveBeenCalled();
  });

  it.each(['admin', 'founder'])('%s can still create an ordinary account', async (caller) => {
    expect((await create(caller, 'employee')).status).toBe(201);
  });

  it('a super_admin can create a super_admin', async () => {
    expect((await create('super_admin', 'super_admin')).status).toBe(201);
  });

  it('an admin cannot promote a colleague to super_admin', async () => {
    User.findById.mockResolvedValue({ _id: 'u2', userId: 'u2', companyId: 'COMP-A', role: 'employee' });
    User.findOne.mockResolvedValue({ _id: 'u2', userId: 'u2', companyId: 'COMP-A', role: 'employee' });
    const res = await request(app).put('/users/u2').set('x-role', 'admin').send({ role: 'super_admin' });
    expect(res.status).toBe(403);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
