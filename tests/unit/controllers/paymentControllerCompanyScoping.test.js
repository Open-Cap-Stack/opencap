/**
 * Regression tests for issue #943
 *
 * BUG: controllers/paymentController.js had no company-ownership check on any
 * single-payment or payment-method operation. routes/v1/paymentRoutes.js gates
 * every one of them to ['super_admin', 'admin', 'founder', 'accountant'], which
 * only proves the caller holds a privileged role at SOME company — nothing then
 * compared the resolved record's companyId against req.user.companyId.
 *
 * So an accountant or founder at Company A could, against Company B's records:
 *   - POST /:id/refund   -> issue a real refund (irreversible money movement)
 *   - POST /:id/confirm  -> confirm a pending payment that isn't theirs
 *   - POST /:id/process  -> capture a payment that isn't theirs
 *   - GET  /:id          -> read a payment's full details
 *   - add / remove / list / re-default another customer's payment methods
 *
 * Plus the #795-shaped override: getPaymentHistory resolved its filter as
 * `req.query.companyId || req.user.companyId`, so the query param won.
 *
 * These tests drive the controller as a legitimate non-admin caller at
 * VICTIM-adjacent company ATTACKER_COMPANY and assert the handler refuses and
 * never reaches the mutating service call.
 */

const paymentController = require('../../../controllers/paymentController');
const paymentService = require('../../../services/paymentService');

jest.mock('../../../services/paymentService');
jest.mock('../../../services/stripeService', () => ({
  isConfigured: jest.fn().mockReturnValue(true),
  constructEvent: jest.fn().mockImplementation((body) => body)
}));

const ATTACKER_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'company-victim';

// Every role routes/v1/paymentRoutes.js admits that is NOT an admin tier.
const NON_ADMIN_PRIVILEGED_ROLES = ['founder', 'accountant'];

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const makeReq = (role, { params = {}, query = {}, body = {}, companyId = ATTACKER_COMPANY } = {}) => ({
  params,
  query,
  body,
  user: { id: 'user-attacker', userId: 'user-attacker', companyId, role }
});

describe('paymentController company scoping (#943)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('single-payment handlers reject another company\'s payment', () => {
    // The payment that exists in the DB belongs to the victim.
    const victimPayment = {
      paymentId: 'pay-victim',
      companyId: VICTIM_COMPANY,
      customerId: 'customer-victim',
      amount: 500000,
      status: 'succeeded'
    };

    const cases = [
      {
        name: 'refundPayment',
        invoke: (req, res) => paymentController.refundPayment(req, res, jest.fn()),
        mutator: 'refundPayment'
      },
      {
        name: 'confirmPayment',
        invoke: (req, res) => paymentController.confirmPayment(req, res, jest.fn()),
        mutator: 'confirmPayment'
      },
      {
        name: 'processPayment',
        invoke: (req, res) => paymentController.processPayment(req, res, jest.fn()),
        mutator: 'processPayment'
      }
    ];

    describe.each(cases)('$name', ({ invoke, mutator }) => {
      it.each(NON_ADMIN_PRIVILEGED_ROLES)(
        'refuses a %s at another company with 403 and never calls the service',
        async (role) => {
          paymentService.getPaymentById.mockResolvedValue(victimPayment);
          const req = makeReq(role, { params: { id: 'pay-victim' } });
          const res = makeRes();

          await invoke(req, res);

          expect(res.status).toHaveBeenCalledWith(403);
          // The critical assertion: the mutating call must never happen.
          expect(paymentService[mutator]).not.toHaveBeenCalled();
        }
      );

      it('still allows the owning company through', async () => {
        paymentService.getPaymentById.mockResolvedValue({
          ...victimPayment,
          companyId: ATTACKER_COMPANY
        });
        paymentService[mutator].mockResolvedValue({ paymentId: 'pay-victim', ok: true });

        const req = makeReq('accountant', { params: { id: 'pay-victim' } });
        const res = makeRes();

        await invoke(req, res);

        expect(paymentService[mutator]).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });

      it('still allows super_admin through (platform-wide access preserved)', async () => {
        paymentService.getPaymentById.mockResolvedValue(victimPayment);
        paymentService[mutator].mockResolvedValue({ paymentId: 'pay-victim', ok: true });

        const req = makeReq('super_admin', { params: { id: 'pay-victim' } });
        const res = makeRes();

        await invoke(req, res);

        expect(paymentService[mutator]).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    it('getPayment does not return another company\'s payment body', async () => {
      paymentService.getPaymentById.mockResolvedValue(victimPayment);
      const req = makeReq('accountant', { params: { id: 'pay-victim' } });
      const res = makeRes();

      await paymentController.getPayment(req, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(403);
      // The victim's amount must not appear anywhere in what was sent.
      const sent = JSON.stringify(res.json.mock.calls);
      expect(sent).not.toContain('pay-victim');
      expect(sent).not.toContain('500000');
    });
  });

  describe('payment-method handlers reject another company\'s customer', () => {
    beforeEach(() => {
      // The customer in the URL is owned by the victim company.
      paymentService.getCustomerCompanyId.mockResolvedValue(VICTIM_COMPANY);
    });

    it.each(NON_ADMIN_PRIVILEGED_ROLES)(
      'removePaymentMethod refuses a %s and never deletes',
      async (role) => {
        const req = makeReq(role, {
          params: { customerId: 'customer-victim', methodId: 'pm-victim' }
        });
        const res = makeRes();

        await paymentController.removePaymentMethod(req, res, jest.fn());

        expect(res.status).toHaveBeenCalledWith(403);
        expect(paymentService.removePaymentMethod).not.toHaveBeenCalled();
      }
    );

    it.each(NON_ADMIN_PRIVILEGED_ROLES)(
      'setDefaultPaymentMethod refuses a %s and never rewrites the default',
      async (role) => {
        const req = makeReq(role, {
          params: { customerId: 'customer-victim', methodId: 'pm-victim' }
        });
        const res = makeRes();

        await paymentController.setDefaultPaymentMethod(req, res, jest.fn());

        expect(res.status).toHaveBeenCalledWith(403);
        expect(paymentService.setDefaultPaymentMethod).not.toHaveBeenCalled();
      }
    );

    it.each(NON_ADMIN_PRIVILEGED_ROLES)(
      'getPaymentMethods refuses a %s and never lists the stored cards',
      async (role) => {
        const req = makeReq(role, { params: { customerId: 'customer-victim' } });
        const res = makeRes();

        await paymentController.getPaymentMethods(req, res, jest.fn());

        expect(res.status).toHaveBeenCalledWith(403);
        expect(paymentService.getPaymentMethods).not.toHaveBeenCalled();
      }
    );

    it.each(NON_ADMIN_PRIVILEGED_ROLES)(
      'addPaymentMethod refuses a %s attaching a method to another company\'s customer',
      async (role) => {
        const req = makeReq(role, {
          params: { customerId: 'customer-victim' },
          body: { type: 'card', last4: '4242' }
        });
        const res = makeRes();

        await paymentController.addPaymentMethod(req, res, jest.fn());

        expect(res.status).toHaveBeenCalledWith(403);
        expect(paymentService.addPaymentMethod).not.toHaveBeenCalled();
      }
    );

    it('allows the owning company to manage its own customer', async () => {
      paymentService.getCustomerCompanyId.mockResolvedValue(ATTACKER_COMPANY);
      paymentService.getPaymentMethods.mockResolvedValue([]);

      const req = makeReq('accountant', { params: { customerId: 'customer-own' } });
      const res = makeRes();

      await paymentController.getPaymentMethods(req, res, jest.fn());

      expect(paymentService.getPaymentMethods).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('allows super_admin cross-company management', async () => {
      paymentService.getPaymentMethods.mockResolvedValue([]);

      const req = makeReq('super_admin', { params: { customerId: 'customer-victim' } });
      const res = makeRes();

      await paymentController.getPaymentMethods(req, res, jest.fn());

      expect(paymentService.getPaymentMethods).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('refuses rather than allows when the customer\'s owner cannot be determined', async () => {
      // An unknown customer id must not be a way around the check.
      paymentService.getCustomerCompanyId.mockResolvedValue(null);

      const req = makeReq('accountant', {
        params: { customerId: 'customer-unknown', methodId: 'pm-x' }
      });
      const res = makeRes();

      await paymentController.removePaymentMethod(req, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(404);
      expect(paymentService.removePaymentMethod).not.toHaveBeenCalled();
    });

    it('lets a brand-new customer get its first payment method, stamped with the caller\'s company', async () => {
      // No prior payment or method exists, so there is no owner to compare
      // against — the first write is allowed but must record the caller's
      // company so every later operation is scoped.
      paymentService.getCustomerCompanyId.mockResolvedValue(null);
      paymentService.addPaymentMethod.mockResolvedValue({ methodId: 'pm-new' });

      const req = makeReq('accountant', {
        params: { customerId: 'customer-new' },
        body: { type: 'card', last4: '4242' }
      });
      const res = makeRes();

      await paymentController.addPaymentMethod(req, res, jest.fn());

      expect(paymentService.addPaymentMethod).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: 'customer-new',
          companyId: ATTACKER_COMPANY
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe('getPaymentHistory ignores a client-supplied companyId override (#795 shape)', () => {
    beforeEach(() => {
      paymentService.getPaymentHistory.mockResolvedValue({
        payments: [],
        totalCount: 0,
        currentPage: 1,
        totalPages: 0,
        limit: 10
      });
    });

    it.each(NON_ADMIN_PRIVILEGED_ROLES)(
      'pins a %s to their JWT company even when ?companyId= names another tenant',
      async (role) => {
        const req = makeReq(role, {
          query: { customerId: 'customer-x', companyId: VICTIM_COMPANY }
        });
        const res = makeRes();

        await paymentController.getPaymentHistory(req, res, jest.fn());

        expect(paymentService.getPaymentHistory).toHaveBeenCalledWith(
          expect.objectContaining({ companyId: ATTACKER_COMPANY })
        );
      }
    );

    it('honours the override for super_admin', async () => {
      const req = makeReq('super_admin', {
        query: { customerId: 'customer-x', companyId: VICTIM_COMPANY }
      });
      const res = makeRes();

      await paymentController.getPaymentHistory(req, res, jest.fn());

      expect(paymentService.getPaymentHistory).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: VICTIM_COMPANY })
      );
    });
  });

  describe('createPaymentIntent cannot be pointed at another company', () => {
    it('ignores a body companyId from a non-admin caller', async () => {
      paymentService.createPaymentIntent.mockResolvedValue({ paymentId: 'pay-new' });

      const req = makeReq('accountant', {
        body: {
          companyId: VICTIM_COMPANY,
          customerId: 'customer-x',
          amount: 1000,
          currency: 'USD',
          paymentMethod: 'card'
        }
      });
      const res = makeRes();

      await paymentController.createPaymentIntent(req, res, jest.fn());

      expect(paymentService.createPaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_COMPANY })
      );
    });

    it('does not let a caller with no company scope inject one', async () => {
      const req = makeReq('accountant', {
        companyId: undefined,
        body: {
          companyId: VICTIM_COMPANY,
          customerId: 'customer-x',
          amount: 1000,
          currency: 'USD',
          paymentMethod: 'card'
        }
      });
      const res = makeRes();

      await paymentController.createPaymentIntent(req, res, jest.fn());

      // resolveTargetCompanyId returns null for a non-admin with no JWT
      // company, so the service's own required-field validation rejects it
      // rather than a victim company being written onto the payment.
      const call = paymentService.createPaymentIntent.mock.calls[0];
      if (call) {
        expect(call[0].companyId).not.toBe(VICTIM_COMPANY);
      }
    });
  });
});
