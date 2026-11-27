/**
 * Tests for Stripe Transfer on 409A Valuation Release
 * Covers: releaseToCompany transfer logic + GET /transfers endpoint
 */
const { v4: uuidv4 } = require('uuid');

// --- Mocks ---

jest.mock('../models/Valuation409A', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn()
}));
jest.mock('../models/AccountantQueue', () => ({
  findOne: jest.fn()
}));
jest.mock('../models/User', () => ({
  findOne: jest.fn()
}));
jest.mock('../models/TransferLog', () => ({
  create: jest.fn(),
  find: jest.fn()
}));
jest.mock('../services/valuation409AEmailService', () => ({
  sendReportReleased: jest.fn().mockResolvedValue(true)
}));
jest.mock('../services/stripeService', () => ({
  isConfigured: jest.fn(),
  getStripe: jest.fn()
}));

const Valuation409A = require('../models/Valuation409A');
const AccountantQueue = require('../models/AccountantQueue');
const User = require('../models/User');
const TransferLog = require('../models/TransferLog');
const stripeService = require('../services/stripeService');
const accountantController = require('../controllers/accountantController');

/**
 * Issue #1778: the caller needs a `companyId`.
 *
 * `releaseToCompany` calls `assertCompanyOwnership(req, res, valuation)`, which
 * #1441 added deliberately — the endpoint is company-bounded rather than
 * super_admin-only. This fixture predates that check and carried no
 * `companyId`, so the gate correctly refused a scopeless caller against a
 * valuation that has one, and the five transfer tests answered
 * "Access denied: resource belongs to another company" instead of their own
 * assertions.
 *
 * The consequence was worse than red noise: none of those five had REACHED its
 * subject since #1441, so the Stripe transfer call, the TransferLog write and
 * the error-tolerance behaviour were all silently unexercised while the file
 * still looked like it covered them.
 *
 * Fixed at the fixture, never by loosening the ownership check — that would
 * convert test debt into a cross-tenant hole.
 *
 * `comp-1` matches `mockValuation.companyId` below. A test that needs a
 * MISMATCH in order to exercise the refusal path should override this
 * explicitly, rather than relying on the field being absent.
 */
const CALLER_COMPANY = 'comp-1';

// Helper to build mock req/res
function mockReqRes(overrides = {}) {
  const req = {
    params: { valuationId: 'val-001' },
    user: { userId: 'admin-1', role: 'admin', companyId: CALLER_COMPANY },
    ...overrides
  };
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
  return { req, res };
}

describe('releaseToCompany — Stripe transfer', () => {
  const mockValuation = {
    valuationId: 'val-001',
    status: 'accountant_approved',
    companyId: 'comp-1',
    requestedBy: 'user-1',
    fairMarketValue: 150000
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Valuation409A.findOne.mockResolvedValue(mockValuation);
    Valuation409A.updateOne.mockResolvedValue({});
    User.findOne.mockResolvedValue({ userId: 'user-1', email: 'user@example.com' });
  });

  it('triggers transfer when accountant has stripeConnectAccountId', async () => {
    const mockTransfer = { id: 'tr_abc123' };
    const mockStripe = { transfers: { create: jest.fn().mockResolvedValue(mockTransfer) } };

    AccountantQueue.findOne.mockResolvedValue({
      queueId: 'queue-1',
      assignedAccountantId: 'acct-user-1'
    });
    User.findOne.mockImplementation(async (filter) => {
      if (filter.userId === 'acct-user-1') {
        return { userId: 'acct-user-1', stripeConnectAccountId: 'acct_stripe_1' };
      }
      return { userId: 'user-1', email: 'user@example.com' };
    });
    stripeService.isConfigured.mockReturnValue(true);
    stripeService.getStripe.mockReturnValue(mockStripe);
    TransferLog.create.mockResolvedValue({});

    const { req, res } = mockReqRes();
    await accountantController.releaseToCompany(req, res);

    expect(mockStripe.transfers.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 24975,
        currency: 'usd',
        destination: 'acct_stripe_1'
      })
    );
    expect(TransferLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        valuationId: 'val-001',
        queueId: 'queue-1',
        accountantUserId: 'acct-user-1',
        stripeTransferId: 'tr_abc123',
        amount: 24975,
        status: 'pending'
      })
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('does NOT fail when accountant has no stripeConnectAccountId', async () => {
    AccountantQueue.findOne.mockResolvedValue({
      queueId: 'queue-1',
      assignedAccountantId: 'acct-user-2'
    });
    User.findOne.mockImplementation(async (filter) => {
      if (filter.userId === 'acct-user-2') {
        return { userId: 'acct-user-2' }; // no stripeConnectAccountId
      }
      return { userId: 'user-1', email: 'user@example.com' };
    });
    stripeService.isConfigured.mockReturnValue(true);

    const { req, res } = mockReqRes();
    await accountantController.releaseToCompany(req, res);

    expect(TransferLog.create).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('does NOT fail when Stripe is not configured', async () => {
    AccountantQueue.findOne.mockResolvedValue({
      queueId: 'queue-1',
      assignedAccountantId: 'acct-user-1'
    });
    stripeService.isConfigured.mockReturnValue(false);

    const { req, res } = mockReqRes();
    await accountantController.releaseToCompany(req, res);

    expect(TransferLog.create).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('logs transfer in TransferLog on successful Stripe call', async () => {
    const mockTransfer = { id: 'tr_logged' };
    const mockStripe = { transfers: { create: jest.fn().mockResolvedValue(mockTransfer) } };

    AccountantQueue.findOne.mockResolvedValue({
      queueId: 'queue-99',
      assignedAccountantId: 'acct-user-1'
    });
    User.findOne.mockImplementation(async (filter) => {
      if (filter.userId === 'acct-user-1') {
        return { userId: 'acct-user-1', stripeConnectAccountId: 'acct_stripe_99' };
      }
      return { userId: 'user-1', email: 'user@example.com' };
    });
    stripeService.isConfigured.mockReturnValue(true);
    stripeService.getStripe.mockReturnValue(mockStripe);
    TransferLog.create.mockResolvedValue({});

    const { req, res } = mockReqRes();
    await accountantController.releaseToCompany(req, res);

    expect(TransferLog.create).toHaveBeenCalledTimes(1);
    const logArg = TransferLog.create.mock.calls[0][0];
    expect(logArg.stripeTransferId).toBe('tr_logged');
    expect(logArg.amount).toBe(24975);
    expect(logArg.currency).toBe('usd');
    expect(logArg.status).toBe('pending');
    expect(logArg.transferId).toBeDefined();
  });

  it('continues release even if Stripe transfer throws', async () => {
    const mockStripe = { transfers: { create: jest.fn().mockRejectedValue(new Error('Stripe down')) } };

    AccountantQueue.findOne.mockResolvedValue({
      queueId: 'queue-1',
      assignedAccountantId: 'acct-user-1'
    });
    User.findOne.mockImplementation(async (filter) => {
      if (filter.userId === 'acct-user-1') {
        return { userId: 'acct-user-1', stripeConnectAccountId: 'acct_stripe_1' };
      }
      return { userId: 'user-1', email: 'user@example.com' };
    });
    stripeService.isConfigured.mockReturnValue(true);
    stripeService.getStripe.mockReturnValue(mockStripe);

    const { req, res } = mockReqRes();
    await accountantController.releaseToCompany(req, res);

    // Release still succeeds
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});

/**
 * Issue #1778: coverage for the check that caused this issue in the first place.
 *
 * Found by mutation while verifying the fixture fix: deleting
 * `assertCompanyOwnership` from `releaseToCompany` entirely left all seven
 * tests GREEN. So the gate #1441 added — the one every test above now has to
 * satisfy — was itself unguarded, and a future author could remove it to make
 * a failing fixture pass and see nothing go red.
 *
 * That is the exact failure mode this issue warns against ("nobody 'fixes' it
 * by weakening assertCompanyOwnership instead of the fixture"), so the warning
 * is now a test rather than a note. Satisfying a guard in a fixture is not the
 * same as testing the guard.
 *
 * Release moves money (a Stripe transfer) and publishes an authoritative FMV,
 * so a cross-tenant release is not a cosmetic scoping slip.
 */
describe('releaseToCompany — company ownership (#1441, guarded per #1778)', () => {
  const mockValuation = {
    valuationId: 'val-001',
    status: 'accountant_approved',
    companyId: 'comp-1',
    requestedBy: 'user-1',
    fairMarketValue: 150000
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Valuation409A.findOne.mockResolvedValue(mockValuation);
    Valuation409A.updateOne.mockResolvedValue({});
    User.findOne.mockResolvedValue({ userId: 'user-1', email: 'user@example.com' });
    stripeService.getStripe.mockReturnValue(null);
  });

  it('refuses an admin of a DIFFERENT company', async () => {
    const { req, res } = mockReqRes({
      user: { userId: 'admin-2', role: 'admin', companyId: 'comp-2' }
    });

    await accountantController.releaseToCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    // The release must not have happened — asserting the WRITE, not just the
    // status, because a 403 alongside a completed update would be worse than
    // either alone.
    expect(Valuation409A.updateOne).not.toHaveBeenCalled();
  });

  it('refuses a SIBLING company whose id is a prefix of the owner\'s', async () => {
    // #979: ZeroDB substring-matches string fields, and this platform really
    // has `ainative-studio` alongside `ainative-studio-team`. An ownership
    // comparison that is not exact would admit the neighbour.
    Valuation409A.findOne.mockResolvedValue({ ...mockValuation, companyId: 'comp-1-extra' });

    const { req, res } = mockReqRes({
      user: { userId: 'admin-1', role: 'admin', companyId: 'comp-1' }
    });

    await accountantController.releaseToCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(Valuation409A.updateOne).not.toHaveBeenCalled();
  });

  it('refuses a caller with NO company scope — the pre-fix fixture shape', async () => {
    // This is literally what the old fixture was, kept as a test so the
    // scopeless case is covered on purpose rather than by accident.
    const { req, res } = mockReqRes({
      user: { userId: 'admin-1', role: 'admin' }
    });

    await accountantController.releaseToCompany(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(Valuation409A.updateOne).not.toHaveBeenCalled();
  });

  it('CONTROL: the owning company IS allowed, so this is not a blanket refusal', async () => {
    const { req, res } = mockReqRes();

    await accountantController.releaseToCompany(req, res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(Valuation409A.updateOne).toHaveBeenCalled();
  });
});

describe('getTransferHistory', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns only the authenticated accountant transfers', async () => {
    const mockLogs = [
      { transferId: 't1', accountantUserId: 'acct-user-1', amount: 24975 }
    ];
    TransferLog.find.mockResolvedValue(mockLogs);

    const { req, res } = mockReqRes({
      user: { userId: 'acct-user-1', role: 'accountant' }
    });
    delete req.params; // not needed for this endpoint
    req.params = {};

    await accountantController.getTransferHistory(req, res);

    expect(TransferLog.find).toHaveBeenCalledWith(
      { accountantUserId: 'acct-user-1' },
      { sort: { createdAt: -1 } }
    );
    expect(res.json).toHaveBeenCalledWith({ success: true, data: mockLogs });
  });

  it('admin sees all transfers', async () => {
    const mockLogs = [
      { transferId: 't1', accountantUserId: 'acct-user-1', amount: 24975 },
      { transferId: 't2', accountantUserId: 'acct-user-2', amount: 24975 }
    ];
    TransferLog.find.mockResolvedValue(mockLogs);

    const { req, res } = mockReqRes({
      user: { userId: 'admin-1', role: 'admin' }
    });
    req.params = {};

    await accountantController.getTransferHistory(req, res);

    expect(TransferLog.find).toHaveBeenCalledWith(
      {},
      { sort: { createdAt: -1 } }
    );
    expect(res.json).toHaveBeenCalledWith({ success: true, data: mockLogs });
  });
});
