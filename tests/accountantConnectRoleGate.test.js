/**
 * Issue: Stripe Connect payout onboarding silently rejects super_admin/founder.
 *
 * routes/v1/accountantRoutes.js gates /connect/onboard and /connect/status on
 * ['super_admin', 'admin', 'accountant'] (and the frontend's own ALLOWED_ROLES
 * additionally admits 'founder'), but the controller re-checks with a
 * narrower, independent list: `role !== 'accountant' && role !== 'admin'`.
 * A super_admin or founder caller passes the route middleware, reaches the
 * controller, and is bounced with a 403 there -- indistinguishable, from the
 * frontend, from the button simply doing nothing (no onError handler).
 */
jest.mock('../models/User', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../services/stripeService', () => ({
  isConfigured: jest.fn(),
  getStripe: jest.fn(),
}));

const User = require('../models/User');
const stripeService = require('../services/stripeService');
const accountantController = require('../controllers/accountantController');

function mockReqRes(user) {
  const req = { user };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  return { req, res };
}

describe('Stripe Connect onboarding — role gate matches the route/frontend allow-list', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    stripeService.isConfigured.mockReturnValue(true);
    stripeService.getStripe.mockReturnValue({
      accounts: { create: jest.fn().mockResolvedValue({ id: 'acct_1' }), retrieve: jest.fn().mockResolvedValue({ charges_enabled: true, payouts_enabled: true, details_submitted: true }) },
      accountLinks: { create: jest.fn().mockResolvedValue({ url: 'https://connect.stripe.com/setup/x' }) },
    });
    User.findOne.mockResolvedValue({ userId: 'u-1', email: 'u@example.com', stripeConnectAccountId: null });
    User.updateOne.mockResolvedValue({});
  });

  describe.each(['accountant', 'admin', 'super_admin', 'founder'])('as %s', (role) => {
    it('createConnectOnboardingLink does not 403', async () => {
      const { req, res } = mockReqRes({ userId: 'u-1', email: 'u@example.com', role });
      await accountantController.createConnectOnboardingLink(req, res);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('getConnectStatus does not 403', async () => {
      User.findOne.mockResolvedValue({ userId: 'u-1', stripeConnectAccountId: 'acct_1' });
      const { req, res } = mockReqRes({ userId: 'u-1', role });
      await accountantController.getConnectStatus(req, res);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  it('still rejects a role with no business reason to pay out or view payout status', async () => {
    const { req, res } = mockReqRes({ userId: 'u-1', role: 'investor' });
    await accountantController.createConnectOnboardingLink(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});
