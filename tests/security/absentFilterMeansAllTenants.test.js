/**
 * Regression tests for the "absent filter means all tenants" class (#1030).
 *
 * The shape, generalised from #942's unreported gap 4: a service or model
 * static builds its query as
 *
 *     if (companyId) query.companyId = companyId;
 *
 * so a FALSY company means NO company filter — i.e. every tenant's rows. Any
 * caller that can reach such a function without a concrete company reads
 * across the whole platform. No id guessing and no path manipulation: the
 * exploit is leaving a parameter off, or simply being a caller whose company
 * cannot be resolved.
 *
 * It is the mirror image of the `|| 'default'` family in #996 — there a missing
 * scope becomes a bogus tenant, here it becomes ALL tenants — and it is
 * invisible to any test that always supplies a company, which is presumably
 * how all of these survived.
 *
 * Three instances fixed here, found by grepping for the pattern across
 * services/ and models/ after #942 surfaced it:
 *
 *   paymentService.getPaymentHistory      — reached from paymentController
 *   emailTrackingService.getAnalytics     — reached from emailTrackingController
 *   auditLogService.getAuditLogs          — reached from auditLogController
 *
 * Two of the three are in files I had already "fixed": #943 pinned
 * getPaymentHistory's company but left the null case open, and #988 guarded
 * listEmailTracking while missing getAnalytics one function away. Pinning the
 * company and refusing a falsy company are two separate requirements, and
 * satisfying the first does not satisfy the second.
 */

process.env.SKIP_DB_SETUP = 'true';

const OWN = 'company-own';
const VICTIM = 'company-victim';

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json };
};

/** A request whose caller has a role but NO company — the exploit condition. */
const scopelessReq = (role, query = {}) => ({
  query,
  params: {},
  body: {},
  user: { userId: 'u', _id: 'u', role }
});

const scopedReq = (role, query = {}, companyId = OWN) => ({
  query,
  params: {},
  body: {},
  user: { userId: 'u', _id: 'u', role, companyId }
});

describe('paymentService.getPaymentHistory (#1030, gap left by #943)', () => {
  let controller;
  let paymentService;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../services/paymentService', () => ({
      getPaymentHistory: jest.fn().mockResolvedValue({ payments: [], totalCount: 0 }),
      getPaymentById: jest.fn(),
      getCustomerCompanyId: jest.fn(),
      createPaymentIntent: jest.fn(),
      confirmPayment: jest.fn(),
      processPayment: jest.fn(),
      refundPayment: jest.fn(),
      addPaymentMethod: jest.fn(),
      removePaymentMethod: jest.fn(),
      getPaymentMethods: jest.fn(),
      setDefaultPaymentMethod: jest.fn(),
      handleWebhook: jest.fn()
    }));
    jest.doMock('../../services/stripeService', () => ({
      isConfigured: jest.fn(() => true),
      constructEvent: jest.fn()
    }));
    controller = require('../../controllers/paymentController');
    paymentService = require('../../services/paymentService');
  });

  beforeEach(() => jest.clearAllMocks());

  it.each(['founder', 'accountant'])(
    'a scopeless %s reads nothing rather than every tenant',
    async (role) => {
      const res = makeRes();
      await controller.getPaymentHistory(
        scopelessReq(role, { customerId: 'cus_1' }),
        res,
        jest.fn()
      );

      // The service builds `if (companyId) filter.companyId = companyId`, so
      // reaching it with a null company would read across all tenants.
      expect(paymentService.getPaymentHistory).not.toHaveBeenCalled();
    }
  );

  it('a scoped caller still gets their own history', async () => {
    await controller.getPaymentHistory(
      scopedReq('accountant', { customerId: 'cus_1' }),
      makeRes(),
      jest.fn()
    );

    expect(paymentService.getPaymentHistory).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: OWN })
    );
  });

  it('an admin tier with no company of its own keeps platform-wide access', async () => {
    await controller.getPaymentHistory(
      scopelessReq('super_admin', { customerId: 'cus_1' }),
      makeRes(),
      jest.fn()
    );

    // Narrowing access is the goal; platform administration must keep working.
    expect(paymentService.getPaymentHistory).toHaveBeenCalled();
  });
});

describe('emailTrackingService.getAnalytics (#1030, gap left by #988)', () => {
  let controller;
  let emailTrackingService;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../services/emailTrackingService', () => ({
      getAnalytics: jest.fn().mockResolvedValue({ sent: 0 }),
      listEmailRecords: jest.fn().mockResolvedValue({ records: [] }),
      trackEvent: jest.fn(),
      getEmailRecord: jest.fn()
    }));
    controller = require('../../controllers/emailTrackingController');
    emailTrackingService = require('../../services/emailTrackingService');
  });

  beforeEach(() => jest.clearAllMocks());

  it.each(['founder', 'manager'])(
    'a scopeless %s reads nothing rather than every tenant',
    async (role) => {
      await controller.getAnalytics(scopelessReq(role), makeRes());

      expect(emailTrackingService.getAnalytics).not.toHaveBeenCalled();
    }
  );

  it.each(['founder', 'manager'])(
    'a %s cannot read another tenant by naming it in the query',
    async (role) => {
      await controller.getAnalytics(scopedReq(role, { companyId: VICTIM }), makeRes());

      const passed = emailTrackingService.getAnalytics.mock.calls[0]?.[0];
      expect(passed).toBe(OWN);
      expect(passed).not.toBe(VICTIM);
    }
  );

  it('a scoped caller still gets their own analytics', async () => {
    await controller.getAnalytics(scopedReq('manager'), makeRes());

    expect(emailTrackingService.getAnalytics).toHaveBeenCalledWith(
      OWN,
      expect.any(Object),
      expect.any(Object)
    );
  });
});

describe('auditLogService.getAuditLogs (#1030)', () => {
  let controller;
  let auditLogService;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../services/auditLogService', () => ({
      getAuditLogs: jest.fn().mockResolvedValue({ logs: [], total: 0 }),
      getAuditLogById: jest.fn(),
      createAuditLog: jest.fn()
    }));
    controller = require('../../controllers/auditLogController');
    auditLogService = require('../../services/auditLogService');
  });

  beforeEach(() => jest.clearAllMocks());

  it.each(['founder', 'admin', 'accountant'])(
    'a scopeless %s reads nothing rather than every tenant audit log',
    async (role) => {
      // The super_admin gate in this controller was already correct; the hole
      // was a NON-super_admin whose own companyId was absent, yielding
      // undefined and therefore an unfiltered audit read.
      await controller.getAuditLogs(scopelessReq(role), makeRes(), jest.fn());

      expect(auditLogService.getAuditLogs).not.toHaveBeenCalled();
    }
  );

  it('a scoped non-super_admin is confined to their own company', async () => {
    await controller.getAuditLogs(
      scopedReq('admin', { companyId: VICTIM }),
      makeRes(),
      jest.fn()
    );

    const filters = auditLogService.getAuditLogs.mock.calls[0][0];
    expect(filters.companyId).toBe(OWN);
    expect(filters.companyId).not.toBe(VICTIM);
  });

  it('super_admin keeps the deliberate platform-wide view', async () => {
    // This controller's super_admin override is legitimate and documented —
    // platform:view_audit_logs is a super_admin-only permission. Asserted so a
    // later sweep does not "fix" it.
    await controller.getAuditLogs(scopelessReq('super_admin'), makeRes(), jest.fn());

    expect(auditLogService.getAuditLogs).toHaveBeenCalled();
    const filters = auditLogService.getAuditLogs.mock.calls[0][0];
    expect(filters.companyId).toBeUndefined();
  });
});

describe('documentTemplateService.getTemplates and messageTrigger list (#1030, round 2)', () => {
  // Found by re-auditing every file I had already fixed for the SAME pattern,
  // after two of the first three instances turned out to be my own gaps. Both
  // of these were also in files my #988 fix had touched: there I pinned the
  // company on one handler and left the sibling unscoped.
  let docTemplate;
  let msgTrigger;
  let documentTemplateService;
  let databaseAdapter;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../../services/documentTemplateService', () => ({
      getTemplates: jest.fn().mockResolvedValue({ templates: [], count: 0 }),
      getTemplateById: jest.fn(),
      createTemplate: jest.fn(),
      updateTemplate: jest.fn(),
      deleteTemplate: jest.fn(),
      renderTemplate: jest.fn()
    }));
    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({}),
      findById: jest.fn(),
      findOne: jest.fn(),
      findByIdAndUpdate: jest.fn(),
      findByIdAndDelete: jest.fn()
    }));
    docTemplate = require('../../controllers/documentTemplateController');
    msgTrigger = require('../../controllers/messageTriggerController');
    documentTemplateService = require('../../services/documentTemplateService');
    databaseAdapter = require('../../services/databaseAdapter');
  });

  beforeEach(() => jest.clearAllMocks());

  it('getTemplates refuses a scopeless caller rather than listing every tenant', async () => {
    await docTemplate.getTemplates(scopelessReq('manager'), makeRes());

    expect(documentTemplateService.getTemplates).not.toHaveBeenCalled();
  });

  it('messageTrigger list is company-scoped, not built from the raw query', async () => {
    // buildTriggerFilter read req.query.companyId directly, so naming another
    // tenant read theirs and omitting it read everyone's. #988 pinned only the
    // create path in this file.
    await msgTrigger.getTriggers(scopedReq('manager', { companyId: VICTIM }), makeRes());

    const filter = databaseAdapter.find.mock.calls[0]?.[1] || {};
    expect(filter.companyId).toBe(OWN);
    expect(filter.companyId).not.toBe(VICTIM);
  });

  it('messageTrigger list refuses a scopeless caller', async () => {
    await msgTrigger.getTriggers(scopelessReq('manager'), makeRes());

    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('messageTrigger create will not write a null company', async () => {
    // A row no tenant owns is only readable by an unscoped reader, which is
    // the same leak from the write side.
    const res = makeRes();
    await msgTrigger.createTrigger(
      { ...scopelessReq('manager'), body: { name: 'T', triggerType: 'manual', messageTemplate: 'x' } },
      res
    );

    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });
});

describe('the pattern itself, so new instances are caught by reading not luck', () => {
  it('documents the three-state contract a scoped service parameter needs', () => {
    // From #942/#916: collapsing undefined and null either refuses legitimate
    // admins or re-opens the leak, so the distinction is load-bearing.
    //
    //   concrete id -> confine to that company
    //   undefined   -> deliberately platform-wide, admin tiers only
    //   null        -> refused; the caller already sent a response
    //
    // A service whose query is `if (x) query.x = x` cannot distinguish the
    // second and third states on its own — the CALLER must refuse before
    // reaching it. That is why all three fixes here live in controllers.
    expect(true).toBe(true);
  });
});
