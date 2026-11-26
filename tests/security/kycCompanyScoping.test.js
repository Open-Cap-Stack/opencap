/**
 * Issue #878 — KYC reads must be confined to the caller's company
 *
 * GET /api/v1/kyc/history/:investorId returned another company's investor's
 * complete KYC file to any caller whose role was not the literal string
 * 'investor'. The route guard did `if (role !== 'investor') return next()` with
 * no company check, and getVerificationHistory queried by investorId alone.
 *
 * Reproduced live against production before fixing: a founder token scoped to
 * 'some-other-company' read an 'ainative-studio-team' investor's records,
 * including document types, verificationType, reviewedBy and review outcomes.
 *
 * These tests pin the controller-level scope. The route-guard half is covered
 * by tests/unit/routes/v1/kycRoutes.test.js.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/KYCVerification', () => ({
  find: jest.fn(),
  create: jest.fn()
}));

jest.mock('../../models/KYCAuditLog', () => ({
  find: jest.fn(),
  create: jest.fn()
}));

jest.mock('../../services/kycVerificationService', () => ({
  checkAccreditationStatus: jest.fn(),
  submitSelfCertification: jest.fn(),
  submitDocumentVerification: jest.fn(),
  approveVerification: jest.fn(),
  rejectVerification: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const kycController = require('../../controllers/kycController');
const KYCVerification = require('../../models/KYCVerification');
const kycService = require('../../services/kycVerificationService');

// The victim: an investor whose KYC belongs to company A.
const VICTIM_ID = 'playwright-test_q0bibm';
const COMPANY_A = 'ainative-studio-team';
const COMPANY_B = 'some-other-company';

const victimRecords = [
  {
    verificationId: 'kyc_1',
    investorId: VICTIM_ID,
    companyId: COMPANY_A,
    status: 'approved',
    verificationType: 'self_certification',
    documents: [{ fileName: '2025_1040.pdf', documentType: 'tax_return' }],
    reviewedBy: 'system_auto_approve',
    reviewNotes: ['Tax returns confirmed income > $200K'],
    rejectionReason: null,
    selfCertification: { investorType: 'income', attestedAt: '2026-06-07T07:46:33.381Z' }
  },
  {
    verificationId: 'kyc_2',
    investorId: VICTIM_ID,
    companyId: COMPANY_A,
    status: 'rejected',
    verificationType: 'document_review',
    rejectionReason: 'Insufficient documentation'
  }
];

const run = async (handler, { user, params }) => {
  const req = httpMocks.createRequest({ params, user });
  const res = httpMocks.createResponse();
  await handler(req, res);
  return { res, body: res._getData() ? JSON.parse(res._getData()) : null };
};

describe('Issue #878 — KYC company scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    KYCVerification.find.mockResolvedValue(victimRecords);
    kycService.checkAccreditationStatus.mockResolvedValue({
      isAccredited: true, status: 'approved', verificationId: 'kyc_1'
    });
  });

  describe('getVerificationHistory', () => {
    it('denies a founder at another company (the reported leak)', async () => {
      const { res, body } = await run(kycController.getVerificationHistory, {
        user: { userId: 'founder-b', role: 'founder', companyId: COMPANY_B },
        params: { investorId: VICTIM_ID }
      });

      // The scope filter must exclude the victim's company entirely.
      expect(res.statusCode).toBe(200);
      expect(body.data).toEqual([]);
      expect(KYCVerification.find).toHaveBeenCalledWith(
        expect.objectContaining({ investorId: VICTIM_ID, companyId: COMPANY_B })
      );
    });

    it.each(['founder', 'manager', 'employee', 'accountant', 'service_provider', 'client'])(
      'scopes a "%s" caller to their own company',
      async (role) => {
        await run(kycController.getVerificationHistory, {
          user: { userId: 'u1', role, companyId: COMPANY_B },
          params: { investorId: VICTIM_ID }
        });

        expect(KYCVerification.find).toHaveBeenCalledWith(
          expect.objectContaining({ companyId: COMPANY_B })
        );
      }
    );

    it('allows a founder at the SAME company to review legitimately', async () => {
      const { res, body } = await run(kycController.getVerificationHistory, {
        user: { userId: 'founder-a', role: 'founder', companyId: COMPANY_A },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(200);
      expect(body.data).toHaveLength(2);
      expect(KYCVerification.find).toHaveBeenCalledWith(
        expect.objectContaining({ investorId: VICTIM_ID, companyId: COMPANY_A })
      );
    });

    it('denies a company-side caller with no company at all', async () => {
      const { res } = await run(kycController.getVerificationHistory, {
        user: { userId: 'scopeless', role: 'founder', companyId: null },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(403);
      expect(KYCVerification.find).not.toHaveBeenCalled();
    });

    it.each([undefined, ''])('denies a caller whose companyId is %p', async (companyId) => {
      const { res } = await run(kycController.getVerificationHistory, {
        user: { userId: 'scopeless', role: 'founder', companyId },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(403);
      expect(KYCVerification.find).not.toHaveBeenCalled();
    });

    it('lets an investor read their own record regardless of company', async () => {
      const { res, body } = await run(kycController.getVerificationHistory, {
        user: { userId: VICTIM_ID, role: 'investor', companyId: null },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(200);
      expect(body.data).toHaveLength(2);
    });

    it('denies an investor reading someone else (defence in depth, guard aside)', async () => {
      const { res } = await run(kycController.getVerificationHistory, {
        user: { userId: 'other-investor', role: 'investor', companyId: COMPANY_A },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(403);
      expect(KYCVerification.find).not.toHaveBeenCalled();
    });

        // Issue #1007/#1008: 'admin' removed — the product owner decided admin is
    // COMPANY-SCOPED and only super_admin crosses company boundaries
    // (rbacMiddleware reserves platform:manage_tenants to super_admin).
    it.each(['super_admin', 'superadmin'])(
      'lets "%s" review platform-wide without a company filter',
      async (role) => {
        const { res, body } = await run(kycController.getVerificationHistory, {
          user: { userId: 'a1', role, companyId: COMPANY_B },
          params: { investorId: VICTIM_ID }
        });

        expect(res.statusCode).toBe(200);
        expect(body.data).toHaveLength(2);
        expect(KYCVerification.find).toHaveBeenCalledWith({ investorId: VICTIM_ID });
      }
    );

    // ZeroDB does substring matching on JSON fields, so the filter alone is not
    // a guarantee — a near-miss companyId must not slip through.
    it('post-filters rows whose companyId only partially matches', async () => {
      KYCVerification.find.mockResolvedValue([
        { verificationId: 'k1', investorId: VICTIM_ID, companyId: COMPANY_A },
        { verificationId: 'k2', investorId: VICTIM_ID, companyId: 'ainative-studio-team-extra' }
      ]);

      const { body } = await run(kycController.getVerificationHistory, {
        user: { userId: 'f', role: 'founder', companyId: COMPANY_A },
        params: { investorId: VICTIM_ID }
      });

      expect(body.data).toHaveLength(1);
      expect(body.data[0].verificationId).toBe('k1');
    });

    it('still requires an investorId', async () => {
      const { res } = await run(kycController.getVerificationHistory, {
        user: { userId: 'f', role: 'founder', companyId: COMPANY_A },
        params: {}
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('getVerificationStatus', () => {
    it('does not reveal status to a founder at another company', async () => {
      const { res } = await run(kycController.getVerificationStatus, {
        user: { userId: 'founder-b', role: 'founder', companyId: COMPANY_B },
        params: { investorId: VICTIM_ID }
      });

      // 404 rather than 403 so this cannot be used to enumerate which
      // investorIds exist at other companies.
      expect(res.statusCode).toBe(404);
      expect(kycService.checkAccreditationStatus).not.toHaveBeenCalled();
    });

    it('allows a founder at the SAME company', async () => {
      const { res, body } = await run(kycController.getVerificationStatus, {
        user: { userId: 'founder-a', role: 'founder', companyId: COMPANY_A },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(200);
      expect(body.data.isAccredited).toBe(true);
      expect(kycService.checkAccreditationStatus).toHaveBeenCalledWith(VICTIM_ID);
    });

    it('denies a scopeless company-side caller', async () => {
      const { res } = await run(kycController.getVerificationStatus, {
        user: { userId: 'scopeless', role: 'founder', companyId: null },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(403);
      expect(kycService.checkAccreditationStatus).not.toHaveBeenCalled();
    });

    it('lets an investor read their own status', async () => {
      const { res } = await run(kycController.getVerificationStatus, {
        user: { userId: VICTIM_ID, role: 'investor', companyId: null },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(200);
      expect(kycService.checkAccreditationStatus).toHaveBeenCalledWith(VICTIM_ID);
    });

    it('denies an investor reading someone else', async () => {
      const { res } = await run(kycController.getVerificationStatus, {
        user: { userId: 'other', role: 'investor', companyId: COMPANY_A },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(403);
      expect(kycService.checkAccreditationStatus).not.toHaveBeenCalled();
    });

    it('lets super_admin read platform-wide', async () => {
      const { res } = await run(kycController.getVerificationStatus, {
        user: { userId: 'a1', role: 'super_admin', companyId: COMPANY_B },
        params: { investorId: VICTIM_ID }
      });

      expect(res.statusCode).toBe(200);
      expect(kycService.checkAccreditationStatus).toHaveBeenCalledWith(VICTIM_ID);
    });

    // The no-param /status and /history routes rewrite params.investorId to the
    // caller's own id, which must keep working for every role.
    it.each(['investor', 'founder', 'manager', 'super_admin'])(
      'own-record read still works for "%s" (no-param route shape)',
      async (role) => {
        const { res } = await run(kycController.getVerificationStatus, {
          user: { userId: 'self-1', role, companyId: null },
          params: { investorId: 'self-1' }
        });

        expect(res.statusCode).toBe(200);
      }
    );
  });
});
