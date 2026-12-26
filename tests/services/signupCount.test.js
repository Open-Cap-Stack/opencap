/**
 * core#12459: AINative's admin dashboard shows how many OpenCapStack accounts
 * exist that have no AINative account. Only the number leaves this service.
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../../models/User', () => ({ find: jest.fn() }));

const User = require('../../models/User');
const router = require('../../routes/internalRoutes');

const SECRET = 'test-signup-count-secret';
const app = express().use('/internal', router);
const token = (claims = {}, options = {}) =>
  jwt.sign({ sub: 'core-signup-count', ...claims }, SECRET, {
    algorithm: 'HS256',
    audience: 'ocs-signup-count',
    expiresIn: '60s',
    ...options,
  });
const get = (bearer) => {
  const req = request(app).get('/internal/signup-count');
  return bearer ? req.set('Authorization', `Bearer ${bearer}`) : req;
};

describe('GET /internal/signup-count', () => {
  const original = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = SECRET; });
  afterAll(() => { process.env.JWT_SECRET = original; });
  beforeEach(() => User.find.mockReset());

  it('counts accounts with no AINative link, across pages, skipping deleted ones', async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => ({ email: `a${i}@x.com` }));
    const page2 = [
      { email: 'linked@x.com', ainativeId: 'abc' },
      { email: 'gone@x.com', deletedAt: '2026-01-01' },
      { email: 'local@x.com', ainativeId: null },
    ];
    User.find.mockImplementation(async (_q, { skip }) => (skip === 0 ? page1 : page2));

    const res = await get(token());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ unlinkedAccounts: 201 });
  });

  it('answers 503, never zero, when the user table cannot be read', async () => {
    const failed = [];
    Object.defineProperty(failed, 'queryFailed', { value: true });
    User.find.mockResolvedValue(failed);

    const res = await get(token());

    expect(res.status).toBe(503);
    expect(res.body.unlinkedAccounts).toBeUndefined();
  });

  it.each([
    ['no token', null],
    ['another audience', token({}, { audience: 'something-else' })],
    ['an expired token', token({}, { expiresIn: -10 })],
    ['a wrong secret', jwt.sign({ sub: 'x' }, 'nope', { audience: 'ocs-signup-count', expiresIn: '60s' })],
    ['an ordinary login token', jwt.sign({ userId: 'admin', role: 'admin' }, SECRET)],
  ])('rejects %s', async (_name, bearer) => {
    const res = await get(bearer);

    expect(res.status).toBe(401);
    expect(User.find).not.toHaveBeenCalled();
  });
});
