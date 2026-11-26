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
});
