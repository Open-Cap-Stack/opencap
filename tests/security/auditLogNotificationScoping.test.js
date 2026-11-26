/**
 * Issue #875 — two more falsy-companyId-fallback leaks, plus the substring bug
 * and the broken pagination counts found alongside them.
 *
 *   1. GET /kyc/audit-log applied its companyId filter only when the CALLER
 *      supplied it, so the ordinary request built an unconstrained {} filter.
 *      Live: 20 rows across ainative-studio-team AND ainative-studio returned
 *      to a scopeless account.
 *   2. GET /notifications had the same shape in buildNotificationFilter.
 *   3. Passing an explicitly WRONG companyId still returned the victim's rows,
 *      because ZeroDB substring-matches string fields and find() — unlike
 *      updateRows/deleteRows — never post-filters for exact equality.
 *      "ainative-studio" is a substring of "ainative-studio-team".
 *   4. total/unreadCount came back 0 while notifications held rows, because
 *      _countInZeroDB read `results.count`/`results.length` from a response
 *      shaped { total, skip, limit, has_more, data, ... }.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/KYCVerification', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../../models/KYCAuditLog', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../../services/kycVerificationService', () => ({
  checkAccreditationStatus: jest.fn(),
  submitSelfCertification: jest.fn(),
  submitDocumentVerification: jest.fn(),
  approveVerification: jest.fn(),
  rejectVerification: jest.fn()
}));
jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  count: jest.fn(),
  create: jest.fn(),
  findOne: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const kycController = require('../../controllers/kycController');
const notificationController = require('../../controllers/Notification');
const KYCAuditLog = require('../../models/KYCAuditLog');
const KYCVerification = require('../../models/KYCVerification');
const databaseAdapter = require('../../services/databaseAdapter');

const VICTIM_CO = 'ainative-studio-team';
const PREFIX_CO = 'ainative-studio'; // a real, different company; also a prefix

// Rows as production actually returned them in the repro: two companies mixed.
const auditRows = [
  { auditId: 'a1', investorId: 'playwright-test_q0bibm', companyId: VICTIM_CO, action: 'verification_approved', outcome: 'passed', reason: 'Self-certification auto-approved for 506(b)' },
  { auditId: 'a2', investorId: 'playwright-test_q0bibm', companyId: VICTIM_CO, action: 'verification_submitted', outcome: 'warning', reason: 'Document verification submitted, awaiting review' },
  { auditId: 'a3', investorId: 'someone-else', companyId: PREFIX_CO, action: 'investment_allowed', outcome: 'passed', reason: null }
];

const run = async (handler, { user, query = {}, params = {} }) => {
  const req = httpMocks.createRequest({ user, query, params });
  const res = httpMocks.createResponse();
  await handler(req, res);
  return { res, body: res._getData() ? JSON.parse(res._getData()) : null };
};

describe('Issue #875 — audit log and notification company scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    KYCAuditLog.find.mockResolvedValue(auditRows);
    KYCVerification.find.mockResolvedValue([]);
  });

  describe('GET /kyc/audit-log', () => {
    it('returns nothing to a scopeless caller (the reported leak)', async () => {
      const { res, body } = await run(kycController.getAuditLog, {
        user: { userId: 'u1', role: 'founder', companyId: null }
      });

      expect(res.statusCode).toBe(200);
      expect(body.data).toEqual([]);
      // Must not even reach the query with an unconstrained filter.
      expect(KYCAuditLog.find).not.toHaveBeenCalled();
    });

    it.each([undefined, '', null])('returns nothing when companyId is %p', async (companyId) => {
      const { body } = await run(kycController.getAuditLog, {
        user: { userId: 'u1', role: 'founder', companyId }
      });
      expect(body.data).toEqual([]);
    });

    it('never builds an unconstrained filter for a non-admin', async () => {
      await run(kycController.getAuditLog, {
        user: { userId: 'u1', role: 'founder', companyId: VICTIM_CO }
      });

      expect(KYCAuditLog.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: VICTIM_CO })
      );
    });

    it('scopes to the caller company and returns only its rows', async () => {
      const { body } = await run(kycController.getAuditLog, {
        user: { userId: 'u1', role: 'founder', companyId: VICTIM_CO }
      });

      expect(body.data).toHaveLength(2);
      expect(new Set(body.data.map((r) => r.companyId))).toEqual(new Set([VICTIM_CO]));
    });

    // The "bonus finding": an explicit wrong company must not widen the read.
    it('ignores a companyId query override from a non-admin caller', async () => {
      const { body } = await run(kycController.getAuditLog, {
        user: { userId: 'u1', role: 'founder', companyId: PREFIX_CO },
        query: { companyId: VICTIM_CO }
      });

      expect(KYCAuditLog.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: PREFIX_CO })
      );
      expect(body.data.every((r) => r.companyId === PREFIX_CO)).toBe(true);
    });

    // ZeroDB substring matching: filtering on the prefix must not return the
    // longer id's rows. This is the exact production symptom.
    it('post-filters rows whose companyId merely starts with the filter', async () => {
      const { body } = await run(kycController.getAuditLog, {
        user: { userId: 'u1', role: 'founder', companyId: PREFIX_CO }
      });

      expect(body.data).toHaveLength(1);
      expect(body.data[0].companyId).toBe(PREFIX_CO);
      expect(body.data.some((r) => r.companyId === VICTIM_CO)).toBe(false);
    });

    it('still honours an investorId filter alongside the company scope', async () => {
      const { body } = await run(kycController.getAuditLog, {
        user: { userId: 'u1', role: 'founder', companyId: VICTIM_CO },
        query: { investorId: 'playwright-test_q0bibm' }
      });

      expect(KYCAuditLog.find).toHaveBeenCalledWith({
        investorId: 'playwright-test_q0bibm',
        companyId: VICTIM_CO
      });
      expect(body.data).toHaveLength(2);
    });

    // Issue #1007/#1008: 'admin' was in this list, asserting it reads
    // platform-wide. The product owner decided admin is COMPANY-SCOPED and
    // only super_admin crosses — matching rbacMiddleware, which reserves
    // platform:manage_tenants to super_admin alone. 'admin' removed here and
    // given its own confinement case below, rather than the list quietly
    // shrinking.
    it.each(['super_admin', 'superadmin'])(
      'lets "%s" read platform-wide',
      async (role) => {
        const { res, body } = await run(kycController.getAuditLog, {
          user: { userId: 'a1', role, companyId: null }
        });

        expect(res.statusCode).toBe(200);
        expect(body.data).toHaveLength(3);
      }
    );

    // Issue #1007/#1008: the other half of the decision — a plain admin does
    // NOT read platform-wide. Asserted explicitly so the narrowed boundary is
    // pinned rather than merely un-asserted by the list above.
    it('does NOT let a plain "admin" read platform-wide', async () => {
      const { res, body } = await run(kycController.getAuditLog, {
        user: { userId: 'a1', role: 'admin', companyId: null }
      });

      expect(res.statusCode).toBe(200);
      expect(body.data).toHaveLength(0);
    });

    it('lets an admin target a specific company via query param', async () => {
      const { body } = await run(kycController.getAuditLog, {
        user: { userId: 'a1', role: 'super_admin', companyId: PREFIX_CO },
        query: { companyId: VICTIM_CO }
      });

      expect(KYCAuditLog.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: VICTIM_CO })
      );
      expect(body.data.every((r) => r.companyId === VICTIM_CO)).toBe(true);
    });
  });

  describe('listPendingVerifications', () => {
    it('post-filters a prefix companyId match', async () => {
      KYCVerification.find.mockResolvedValue([
        { verificationId: 'v1', companyId: PREFIX_CO, status: 'submitted' },
        { verificationId: 'v2', companyId: VICTIM_CO, status: 'submitted' }
      ]);

      const { body } = await run(kycController.listPendingVerifications, {
        user: { userId: 'u1', role: 'founder', companyId: PREFIX_CO }
      });

      expect(body.data).toHaveLength(1);
      expect(body.data[0].companyId).toBe(PREFIX_CO);
    });

    it('still returns nothing to a scopeless caller (#850 behaviour kept)', async () => {
      const { body } = await run(kycController.listPendingVerifications, {
        user: { userId: 'u1', role: 'founder', companyId: null }
      });
      expect(body.data).toEqual([]);
    });
  });

  describe('GET /notifications', () => {
    const notif = (companyId, isRead = false) => ({
      notificationId: `n-${companyId}-${isRead}`, companyId, isRead, notificationType: 'email_template'
    });

    it('returns nothing to a scopeless caller (the reported leak)', async () => {
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.count.mockResolvedValue(0);

      const { res, body } = await run(notificationController.getNotifications, {
        user: { userId: 'u1', role: 'founder', companyId: null }
      });

      expect(res.statusCode).toBe(200);
      expect(body.notifications).toEqual([]);
      // The filter must be one that cannot match, never an empty object.
      const usedFilter = databaseAdapter.find.mock.calls[0][1];
      expect(usedFilter.companyId).toBeDefined();
      expect(usedFilter.companyId).not.toBe(null);
      expect(Object.keys(usedFilter)).toContain('companyId');
    });

    it('scopes to the caller company', async () => {
      databaseAdapter.find.mockResolvedValue([notif(VICTIM_CO)]);
      databaseAdapter.count.mockResolvedValue(1);

      const { body } = await run(notificationController.getNotifications, {
        user: { userId: 'u1', role: 'founder', companyId: VICTIM_CO }
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'Notification', expect.objectContaining({ companyId: VICTIM_CO }), expect.anything()
      );
      expect(body.notifications).toHaveLength(1);
    });

    it('ignores a companyId query override from a non-admin', async () => {
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.count.mockResolvedValue(0);

      await run(notificationController.getNotifications, {
        user: { userId: 'u1', role: 'founder', companyId: PREFIX_CO },
        query: { companyId: VICTIM_CO }
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'Notification', expect.objectContaining({ companyId: PREFIX_CO }), expect.anything()
      );
    });

    it('post-filters a prefix companyId match', async () => {
      databaseAdapter.find.mockResolvedValue([notif(PREFIX_CO), notif(VICTIM_CO)]);
      databaseAdapter.count.mockResolvedValue(2);

      const { body } = await run(notificationController.getNotifications, {
        user: { userId: 'u1', role: 'founder', companyId: PREFIX_CO }
      });

      expect(body.notifications).toHaveLength(1);
      expect(body.notifications[0].companyId).toBe(PREFIX_CO);
    });

    // The reported inconsistency: 1 row but total:0 / unreadCount:0.
    it('reports counts consistent with the rows returned', async () => {
      databaseAdapter.find.mockResolvedValue([notif(VICTIM_CO, false)]);
      databaseAdapter.count.mockResolvedValue(0); // the adapter bug's old answer

      const { body } = await run(notificationController.getNotifications, {
        user: { userId: 'u1', role: 'founder', companyId: VICTIM_CO }
      });

      expect(body.notifications).toHaveLength(1);
      expect(body.total).toBe(1);
      expect(body.unreadCount).toBe(1);
      expect(body.hasMore).toBe(false);
    });

    it('prefers a real count from the adapter when it has one', async () => {
      databaseAdapter.find.mockResolvedValue([notif(VICTIM_CO)]);
      databaseAdapter.count.mockResolvedValue(42);

      const { body } = await run(notificationController.getNotifications, {
        user: { userId: 'u1', role: 'founder', companyId: VICTIM_CO }
      });

      expect(body.total).toBe(42);
      expect(body.hasMore).toBe(true);
    });

    it('lets an admin read platform-wide', async () => {
      databaseAdapter.find.mockResolvedValue([notif(VICTIM_CO), notif(PREFIX_CO)]);
      databaseAdapter.count.mockResolvedValue(2);

      const { body } = await run(notificationController.getNotifications, {
        user: { userId: 'a1', role: 'super_admin', companyId: null }
      });

      const usedFilter = databaseAdapter.find.mock.calls[0][1];
      expect(usedFilter.companyId).toBeUndefined();
      expect(body.notifications).toHaveLength(2);
    });
  });
});
