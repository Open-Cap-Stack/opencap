/**
 * KYC Routes Unit Tests
 * Issue #793: KYC status/history endpoints must restrict investor-role
 * callers to their own investorId — previously any authenticated investor
 * could read another investor's accreditation status and verification
 * history by substituting a different id in the URL.
 */
process.env.SKIP_DB_SETUP = 'true';

const express = require('express');
const request = require('supertest');

jest.mock('../../../../controllers/kycController', () => ({
  submitSelfCertification: jest.fn((req, res) => res.status(201).json({ success: true })),
  submitDocuments: jest.fn((req, res) => res.status(201).json({ success: true })),
  getVerificationStatus: jest.fn((req, res) => res.status(200).json({ success: true, data: { investorId: req.params.investorId } })),
  getVerificationHistory: jest.fn((req, res) => res.status(200).json({ success: true, data: [{ investorId: req.params.investorId }] })),
  reviewVerification: jest.fn((req, res) => res.status(200).json({ success: true })),
  listPendingVerifications: jest.fn((req, res) => res.status(200).json({ success: true, data: [] })),
  getAuditLog: jest.fn((req, res) => res.status(200).json({ success: true, data: [] })),
}));

let mockCurrentUser;

jest.mock('../../../../middleware/authMiddleware', () => ({
  authenticateToken: jest.fn((req, res, next) => {
    req.user = mockCurrentUser;
    next();
  }),
}));

jest.mock('../../../../middleware/rbacMiddleware', () => ({
  hasRole: () => (req, res, next) => next(),
}));

const kycRoutes = require('../../../../routes/v1/kycRoutes');
const kycController = require('../../../../controllers/kycController');

describe('KYC Routes - investor ownership scoping (#793)', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = express();
    app.use(express.json());
    app.use('/api/v1/kyc', kycRoutes);
  });

  describe('GET /status/:investorId', () => {
    it('allows an investor to read their own status', async () => {
      mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

      const res = await request(app).get('/api/v1/kyc/status/investor-A');

      expect(res.status).toBe(200);
      expect(kycController.getVerificationStatus).toHaveBeenCalled();
    });

    it('rejects an investor reading another investor\'s status', async () => {
      mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

      const res = await request(app).get('/api/v1/kyc/status/investor-B');

      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(kycController.getVerificationStatus).not.toHaveBeenCalled();
    });

    it('allows a founder to read any investor\'s status within their remit', async () => {
      mockCurrentUser = { userId: 'founder-1', role: 'founder', companyId: 'COMP-001' };

      const res = await request(app).get('/api/v1/kyc/status/investor-B');

      expect(res.status).toBe(200);
      expect(kycController.getVerificationStatus).toHaveBeenCalled();
    });

    it('allows super_admin to read any investor\'s status', async () => {
      mockCurrentUser = { userId: 'admin-1', role: 'super_admin', companyId: 'COMP-001' };

      const res = await request(app).get('/api/v1/kyc/status/investor-B');

      expect(res.status).toBe(200);
      expect(kycController.getVerificationStatus).toHaveBeenCalled();
    });

    // Issue #878: a company-side role with no company has no remit to review
    // anyone, and must not reach a controller that would have no companyId to
    // filter by. The controller enforces the company match itself; this guard
    // stops the scopeless case at the door.
    it.each([null, undefined, ''])(
      'rejects a founder whose companyId is %p',
      async (companyId) => {
        mockCurrentUser = { userId: 'scopeless-1', role: 'founder', companyId };

        const res = await request(app).get('/api/v1/kyc/status/investor-B');

        expect(res.status).toBe(403);
        expect(kycController.getVerificationStatus).not.toHaveBeenCalled();
      }
    );

    it('rejects a scopeless manager reading another investor\'s history', async () => {
      mockCurrentUser = { userId: 'scopeless-2', role: 'manager', companyId: null };

      const res = await request(app).get('/api/v1/kyc/history/investor-B');

      expect(res.status).toBe(403);
      expect(kycController.getVerificationHistory).not.toHaveBeenCalled();
    });
  });

  describe('GET /history/:investorId', () => {
    it('allows an investor to read their own history', async () => {
      mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

      const res = await request(app).get('/api/v1/kyc/history/investor-A');

      expect(res.status).toBe(200);
      expect(kycController.getVerificationHistory).toHaveBeenCalled();
    });

    it('rejects an investor reading another investor\'s history', async () => {
      mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

      const res = await request(app).get('/api/v1/kyc/history/investor-B');

      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(kycController.getVerificationHistory).not.toHaveBeenCalled();
    });

    it('allows manager to read any investor\'s history within their remit', async () => {
      mockCurrentUser = { userId: 'manager-1', role: 'manager', companyId: 'COMP-001' };

      const res = await request(app).get('/api/v1/kyc/history/investor-B');

      expect(res.status).toBe(200);
      expect(kycController.getVerificationHistory).toHaveBeenCalled();
    });
  });

  describe('GET /status and /history (no :investorId param — self lookup)', () => {
    it('still resolves to the caller\'s own id and succeeds', async () => {
      mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

      const statusRes = await request(app).get('/api/v1/kyc/status');
      const historyRes = await request(app).get('/api/v1/kyc/history');

      expect(statusRes.status).toBe(200);
      expect(historyRes.status).toBe(200);
    });
  });

  /**
   * Issue #1609 (the "Related, worth deciding together" half): a query
   * `investorId` on the paramless self-lookup routes was SILENTLY INERT.
   *
   *   router.get('/status',
   *     hasRole([...]),
   *     (req, res, next) => { req.params.investorId = req.user?.userId || req.user?.id; next(); },
   *     kycController.getVerificationStatus);
   *
   * The shim overwrites `req.params.investorId` from the token, so
   * `?investorId=<someone else>` was discarded and the route answered 200 with
   * the CALLER's own record. No data leaked — #793's scoping holds, and that was
   * verified live against two real accounts — but a caller could not distinguish
   * "your parameter was ignored" from "your parameter was honoured". That is the
   * same response a genuinely broken scoping would produce, which makes a real
   * regression indistinguishable from correct behaviour in a log.
   *
   * The house style for this is already in this file: `requireOwnInvestorId`
   * answers 403 when an investor names someone else's id on
   * `/status/:investorId`. The two paramless routes were the outliers — the
   * #1560/#1581 shape, where one handler is right and its siblings are not.
   *
   * These assert OBSERVABILITY, not authorization: nothing permitted becomes
   * forbidden and nothing forbidden becomes permitted. A silently-ignored input
   * becomes an explicit refusal.
   *
   * NOT fixed here, deliberately: #1609's headline bug (a self-registered
   * investor can never complete KYC) is a compliance question about whether an
   * accreditation record is scoped to a person or to an issuer. Resolving it by
   * picking the smallest diff would undo #851 or #1018.
   */
  describe('#1609 a query investorId is not silently ignored', () => {
    ['status', 'history'].forEach((route) => {
      it(`GET /${route}?investorId=<another investor> is refused, not silently ignored`, async () => {
        mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

        const res = await request(app).get(`/api/v1/kyc/${route}?investorId=investor-B`);

        // Must not answer 200 with the caller's own record as though the
        // parameter had been honoured.
        expect(res.status).not.toBe(200);
        expect(res.body.success).toBe(false);
      });

      it(`GET /${route}?investorId=<own id> is accepted`, async () => {
        mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

        const res = await request(app).get(`/api/v1/kyc/${route}?investorId=investor-A`);

        // Naming yourself is consistent with what the route does anyway, so it
        // must not become a new failure mode for an honest client.
        expect(res.status).toBe(200);
      });

      // CONTROL: the paramless call — the only shape a real client uses — must
      // be completely unaffected. This is what proves the fix does not narrow
      // working behaviour.
      it(`GET /${route} with no query param still succeeds and resolves to the caller`, async () => {
        mockCurrentUser = { userId: 'investor-A', role: 'investor', companyId: 'COMP-001' };

        const res = await request(app).get(`/api/v1/kyc/${route}`);

        expect(res.status).toBe(200);
        const payload = Array.isArray(res.body.data) ? res.body.data[0] : res.body.data;
        expect(payload.investorId).toBe('investor-A');
      });
    });

    // An admin reviewing someone else has the dedicated `/status/:investorId`
    // route for that, which #793 already governs. The paramless route means
    // "me" for every role, so an admin naming someone else here is the same
    // confusing no-op and gets the same explicit answer.
    it('is refused for an admin too, who should use /status/:investorId', async () => {
      mockCurrentUser = { userId: 'admin-1', role: 'super_admin', companyId: null };

      const res = await request(app).get('/api/v1/kyc/status?investorId=investor-B');

      expect(res.status).not.toBe(200);
    });
  });
});
