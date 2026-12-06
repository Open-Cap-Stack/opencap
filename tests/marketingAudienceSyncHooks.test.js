/**
 * Tests: audience-sync hook points (#2241)
 *
 * Verifies WHERE the sync fires:
 *   - once on email signup (registerUser)
 *   - once on FIRST SSO provisioning (provisionAINativeUser)
 *   - NOT on a returning SSO user (plain login path through provisionAINativeUser)
 *   - signup still succeeds when the sync errors (never-throw contract)
 *
 * The marketing service itself is mocked here — its own behaviour is covered in
 * tests/marketingAudienceService.test.js. These tests are about call-sites.
 */

// Mock the marketing service before the modules under test require it.
jest.mock('../services/marketingAudienceService', () => ({
  upsertContact: jest.fn().mockResolvedValue({ ok: true }),
  getConfig: jest.fn(() => ({ configured: true }))
}));

// Keep registerUser's side-effect dependencies inert.
jest.mock('../models/User');
jest.mock('../services/emailService', () => ({
  sendWelcome: jest.fn().mockResolvedValue(true),
  sendVerificationEmail: jest.fn().mockResolvedValue(true)
}));
jest.mock('../services/analyticsService', () => ({
  trackSignup: jest.fn().mockResolvedValue(true)
}));

const marketingAudienceService = require('../services/marketingAudienceService');
const User = require('../models/User');
const emailService = require('../services/emailService');

const { registerUser } = require('../controllers/authController');
const { provisionAINativeUser } = require('../middleware/authMiddleware');

// A tiny flush so fire-and-forget microtasks settle before assertions.
const flush = () => new Promise((resolve) => setImmediate(resolve));

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('audience sync hook points (#2241)', () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...OLD_ENV, NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(40) };
    // No EMAIL_PASS / RESEND_API_KEY -> requireVerification=false -> active user.
    delete process.env.EMAIL_PASS;
    delete process.env.RESEND_API_KEY;
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = OLD_ENV;
    jest.restoreAllMocks();
  });

  describe('email signup (registerUser)', () => {
    const validBody = {
      firstName: 'Alice',
      lastName: 'Doe',
      email: 'alice@example.com',
      password: 'StrongP@ss1',
      confirmPassword: 'StrongP@ss1'
    };

    beforeEach(() => {
      User.findOne = jest.fn().mockResolvedValue(null);
      User.create = jest.fn().mockResolvedValue({
        userId: 'alice_abc',
        email: 'alice@example.com',
        firstName: 'Alice',
        lastName: 'Doe',
        role: 'user',
        status: 'active',
        permissions: []
      });
      User.getPermissionsForRole = jest.fn().mockReturnValue([]);
    });

    test('upsertContact is called exactly once on a successful signup', async () => {
      const req = { body: { ...validBody } };
      const res = mockRes();

      await registerUser(req, res);
      await flush();

      expect(res.status).toHaveBeenCalledWith(201);
      expect(marketingAudienceService.upsertContact).toHaveBeenCalledTimes(1);
      expect(marketingAudienceService.upsertContact).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'alice@example.com', firstName: 'Alice', lastName: 'Doe' })
      );
    });

    test('signup still succeeds (201) when the sync rejects', async () => {
      marketingAudienceService.upsertContact.mockRejectedValueOnce(new Error('resend down'));

      const req = { body: { ...validBody } };
      const res = mockRes();

      await registerUser(req, res);
      await flush();

      // The fire-and-forget .catch swallows it; the response is still a success.
      expect(res.status).toHaveBeenCalledWith(201);
    });

    test('is NOT called when registration fails validation', async () => {
      const req = { body: { email: 'bad' } };
      const res = mockRes();

      await registerUser(req, res);
      await flush();

      expect(res.status).toHaveBeenCalledWith(400);
      expect(marketingAudienceService.upsertContact).not.toHaveBeenCalled();
    });
  });

  describe('SSO provisioning (provisionAINativeUser)', () => {
    test('upsertContact is called once when a NEW user is provisioned', async () => {
      User.findByEmail = jest.fn().mockResolvedValue(null); // first login -> create
      User.getPermissionsForRole = jest.fn().mockReturnValue([]);
      User.create = jest.fn().mockResolvedValue({
        userId: 'sso_1',
        email: 'sso@example.com',
        firstName: 'Sso',
        lastName: 'User'
      });

      await provisionAINativeUser({ userId: 'sso_1', email: 'sso@example.com', name: 'Sso User' });
      await flush();

      expect(marketingAudienceService.upsertContact).toHaveBeenCalledTimes(1);
      expect(marketingAudienceService.upsertContact).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'sso@example.com' })
      );
    });

    test('is NOT called for a returning SSO user (plain login)', async () => {
      // Existing user -> early return, no User.create, no sync.
      User.findByEmail = jest.fn().mockResolvedValue({ userId: 'sso_1', email: 'sso@example.com' });
      User.updateLastLogin = jest.fn().mockResolvedValue(true);

      await provisionAINativeUser({ userId: 'sso_1', email: 'sso@example.com', name: 'Sso User' });
      await flush();

      expect(User.updateLastLogin).toHaveBeenCalled();
      expect(marketingAudienceService.upsertContact).not.toHaveBeenCalled();
    });
  });
});
