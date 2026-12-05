/**
 * Billing Service Tests
 * Issue #201: Enhance Billing Dashboard APIs
 *
 * Test suite for billing service including:
 * - Current plan retrieval
 * - Usage metrics aggregation
 * - Invoice management
 * - Payment history
 * - Plan upgrade/downgrade
 */

const BillingService = require('../../../services/billingService');
const databaseAdapter = require('../../../services/databaseAdapter');

// Mock the database adapter
jest.mock('../../../services/databaseAdapter');

describe('BillingService', () => {
  beforeEach(() => {
    // Issue #1991: `clearAllMocks` clears CALLS but not IMPLEMENTATIONS, so a
    // `find.mockImplementation` set by one test leaked into every later one.
    // That is the hazard the #1941 note at `givenPlans` below already records
    // for positional queues, in its other form: adding a model-keyed `find`
    // for the subscription read broke the seven "Invoice status transitions"
    // cases, which pass in isolation and failed only in file order.
    // `resetAllMocks` makes the leak impossible rather than leaving the next
    // person to rediscover it.
    jest.resetAllMocks();
  });

  describe('getCurrentPlan', () => {
    it('should return current plan with subscription details', async () => {
      const mockSubscription = {
        subscriptionId: 'SUB-12345678',
        companyId: 'company-123',
        planId: 'PLAN-PRO',
        status: 'active',
        currentPeriodEnd: new Date('2026-02-15'),
        quantity: 1
      };

      const mockPlan = {
        planId: 'PLAN-PRO',
        name: 'Professional',
        price: 99,
        features: ['feature1', 'feature2'],
        limits: {
          stakeholders: 100,
          documents: -1,
          apiCallsPerMonth: 25000
        }
      };

      // Issue #1991: the subscription is resolved through an ORDERED `find`
      // (companyId is not unique on subscriptions); the plan lookup stays a
      // unique-by-key `findOne`.
      databaseAdapter.find.mockResolvedValue([mockSubscription]);
      databaseAdapter.findOne.mockResolvedValue(mockPlan);

      const result = await BillingService.getCurrentPlan('company-123');

      expect(result).toBeDefined();
      expect(result.subscription.subscriptionId).toBe('SUB-12345678');
      expect(result.plan.name).toBe('Professional');
      expect(result.isActive).toBe(true);
      // Issue #1991: asserted on `find` WITH THE SORT, not on `findOne`. The
      // old assertion (`findOne('Subscription', expect.any(Object))`) could not
      // have caught the bug — `expect.any(Object)` matches an unordered filter
      // just as happily as an ordered one, which is why a read with no sort
      // survived here for as long as it did.
      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'Subscription',
        expect.objectContaining({ companyId: 'company-123' }),
        expect.objectContaining({ sort: expect.objectContaining({ currentPeriodStart: -1 }) })
      );
    });

    it('should return null when no active subscription exists', async () => {
      // Issue #1991: no rows from the ordered read means no subscription.
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.findOne.mockResolvedValueOnce(null);

      const result = await BillingService.getCurrentPlan('company-123');

      expect(result).toBeNull();
    });

    it('should throw error when companyId is missing', async () => {
      await expect(BillingService.getCurrentPlan()).rejects.toThrow('companyId is required');
    });
  });

  describe('getUsageMetrics', () => {
    it('should aggregate usage metrics for a company', async () => {
      const mockSubscription = {
        subscriptionId: 'SUB-12345678',
        planId: 'PLAN-PRO',
        status: 'active'
      };

      const mockPlan = {
        planId: 'PLAN-PRO',
        limits: {
          stakeholders: 100,
          documents: -1,
          apiCallsPerMonth: 50000,
          storageGB: 10
        }
      };

      // Issue #1991: the subscription is resolved through an ORDERED `find`
      // now (companyId is not unique on subscriptions), so it is served by the
      // model-keyed implementation below rather than positionally. The plan
      // lookup stays a unique-by-key `findOne`.
      databaseAdapter.findOne.mockResolvedValue(mockPlan);

      // Issue #2005: the stakeholder count no longer comes from
      // databaseAdapter.count either, for the same class of reason #1377
      // records for documents below — `stakeholders` is a SHARED table (the
      // adapter maps both `Stakeholder` and `Investor` onto it with no
      // row-type predicate), so a bare count returned stakeholders +
      // investors. Usage is now the company's rows minus the ones
      // `Investor.isInvestorRow` identifies.
      //
      // Keyed by model rather than fed positionally, so these assertions no
      // longer depend on the sequence of adapter calls inside the method —
      // exactly the fragility #1377's note below describes, and the reason
      // removing one `count` call broke two unrelated tests further down this
      // file when the positional queue shifted.
      databaseAdapter.count.mockImplementation(async () => 0);
      databaseAdapter.find.mockImplementation(async (model) => {
        if (model === 'Subscription') return [mockSubscription];   // #1991
        if (model !== 'Stakeholder') return [];
        // 45 genuine stakeholder rows carrying the key field
        // `Stakeholder.create` writes, so the number is reached through the
        // real predicate rather than handed over as a literal.
        return Array.from({ length: 45 }, (_, i) => ({
          row_id: `stk-${i}`,
          stakeholderId: `STK-${i}`,
          companyId: 'company-123'
        }));
      });

      const result = await BillingService.getUsageMetrics('company-123');

      expect(result).toBeDefined();
      expect(result.stakeholders.current).toBe(45);
      expect(result.stakeholders.limit).toBe(100);
      expect(result.stakeholders.percentUsed).toBe(45);
      expect(result.documents.unlimited).toBe(true);
      expect(result.apiCalls.limit).toBe(50000);
    });

    it('should handle unlimited limits (-1)', async () => {
      const mockSubscription = {
        subscriptionId: 'SUB-12345678',
        planId: 'PLAN-ENT',
        status: 'active'
      };

      const mockPlan = {
        planId: 'PLAN-ENT',
        limits: {
          stakeholders: -1,
          documents: -1,
          apiCallsPerMonth: -1
        }
      };

      // Issue #1991: the subscription is resolved through an ORDERED `find`
      // now (companyId is not unique on subscriptions), so it is served by the
      // model-keyed implementation below rather than positionally. The plan
      // lookup stays a unique-by-key `findOne`.
      databaseAdapter.findOne.mockResolvedValue(mockPlan);

      // Issue #2005: keyed rather than positional. This case asserts only
      // `unlimited`, so the counts are immaterial to it — but a positional
      // queue here still leaks into later tests in this file once the number
      // of adapter calls changes, which is how removing one `count` call broke
      // getInvoices and getPaymentHistory.
      databaseAdapter.count.mockImplementation(async () => 1000);
      databaseAdapter.find.mockImplementation(async (model) => {
        if (model === 'Subscription') return [mockSubscription];   // #1991
        if (model !== 'Stakeholder') return [];
        return Array.from({ length: 500 }, (_, i) => ({
          row_id: `stk-${i}`,
          stakeholderId: `STK-${i}`,
          companyId: 'company-123'
        }));
      });

      const result = await BillingService.getUsageMetrics('company-123');

      expect(result.stakeholders.unlimited).toBe(true);
      expect(result.documents.unlimited).toBe(true);
      expect(result.apiCalls.unlimited).toBe(true);
    });

    it('should calculate percentage used correctly', async () => {
      const mockSubscription = {
        subscriptionId: 'SUB-12345678',
        planId: 'PLAN-BASIC',
        status: 'active'
      };

      const mockPlan = {
        planId: 'PLAN-BASIC',
        limits: {
          stakeholders: 50,
          documents: 100,
          apiCallsPerMonth: 10000
        }
      };

      // Issue #1991: the subscription is resolved through an ORDERED `find`
      // now (companyId is not unique on subscriptions), so it is served by the
      // model-keyed implementation below rather than positionally. The plan
      // lookup stays a unique-by-key `findOne`.
      databaseAdapter.findOne.mockResolvedValue(mockPlan);

      // Issue #1377: the document count no longer comes from
      // databaseAdapter.count.
      //
      // It used to be `count('Document', { companyId })` — but
      // models/Document.js declares `ownerCompany`, not `companyId`, so that
      // query matched nothing and the real count was ALWAYS 0, meaning no
      // plan's document limit ever enforced. This test passed regardless,
      // because it fed the number in positionally via mockResolvedValueOnce
      // and so never exercised the filter at all.
      //
      // Documents are now fetched with one scoped query per tenancy spelling
      // and counted in JS. Mocks are keyed by model rather than by call order,
      // so these assertions no longer depend on the sequence of adapter calls
      // inside the method.
      databaseAdapter.count.mockImplementation(async () => 0);
      databaseAdapter.find.mockImplementation(async (model, filter = {}) => {
        if (model === 'Subscription') return [mockSubscription];   // #1991
        // Issue #2005: the stakeholder count moved off `count` for the same
        // class of reason — `stakeholders` is a shared table and the bare
        // count included investors. 25 genuine stakeholder rows = 50% of 50.
        if (model === 'Stakeholder') {
          return Array.from({ length: 25 }, (_, i) => ({
            row_id: `stk-${i}`,
            stakeholderId: `STK-${i}`,
            companyId: 'company-123'
          }));
        }
        if (model !== 'Document') return [];
        // 75 documents tenanted under `ownerCompany`; the `companyId` query
        // returns none, exactly as real rows written by the Clerky path would.
        if (!('ownerCompany' in filter)) return [];
        return Array.from({ length: 75 }, (_, i) => ({
          row_id: `doc-${i}`,
          ownerCompany: 'company-123',
        }));
      });

      const result = await BillingService.getUsageMetrics('company-123');

      expect(result.stakeholders.percentUsed).toBe(50);
      expect(result.documents.current).toBe(75);
      expect(result.documents.percentUsed).toBe(75);
    });
  });

  describe('createInvoice', () => {
    it('should create a new invoice', async () => {
      const invoiceData = {
        companyId: 'company-123',
        amount: 99,
        currency: 'USD',
        lineItems: [
          { description: 'Professional Plan', quantity: 1, unitPrice: 99, amount: 99 }
        ]
      };

      const mockCreatedInvoice = {
        invoiceId: 'INV-12345678',
        ...invoiceData,
        status: 'draft',
        invoiceNumber: '202601-0001'
      };

      databaseAdapter.count.mockResolvedValueOnce(0);
      databaseAdapter.create.mockResolvedValueOnce(mockCreatedInvoice);

      const result = await BillingService.createInvoice(invoiceData);

      expect(result).toBeDefined();
      expect(result.invoiceId).toBe('INV-12345678');
      expect(result.status).toBe('draft');
      expect(databaseAdapter.create).toHaveBeenCalledWith('Invoice', expect.any(Object));
    });

    it('should validate required fields', async () => {
      await expect(BillingService.createInvoice({})).rejects.toThrow('companyId is required');
      await expect(BillingService.createInvoice({ companyId: 'c1' })).rejects.toThrow('amount is required');
    });

    it('should validate amount is positive', async () => {
      await expect(BillingService.createInvoice({
        companyId: 'company-123',
        amount: -50
      })).rejects.toThrow('amount must be positive');
    });
  });

  describe('getInvoices', () => {
    it('should list invoices with pagination', async () => {
      const mockInvoices = [
        { invoiceId: 'INV-001', amount: 99, status: 'paid' },
        { invoiceId: 'INV-002', amount: 99, status: 'paid' }
      ];

      databaseAdapter.find.mockResolvedValueOnce(mockInvoices);
      databaseAdapter.count.mockResolvedValueOnce(25);

      const result = await BillingService.getInvoices('company-123', { page: 1, limit: 10 });

      expect(result).toBeDefined();
      expect(result.invoices).toHaveLength(2);
      expect(result.totalCount).toBe(25);
      expect(result.currentPage).toBe(1);
      expect(result.totalPages).toBe(3);
    });

    it('should filter invoices by status', async () => {
      databaseAdapter.find.mockResolvedValueOnce([]);
      databaseAdapter.count.mockResolvedValueOnce(0);

      await BillingService.getInvoices('company-123', { status: 'paid' });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'Invoice',
        expect.objectContaining({ status: 'paid' }),
        expect.any(Object)
      );
    });

    it('should filter invoices by date range', async () => {
      databaseAdapter.find.mockResolvedValueOnce([]);
      databaseAdapter.count.mockResolvedValueOnce(0);

      await BillingService.getInvoices('company-123', {
        startDate: '2026-01-01',
        endDate: '2026-01-31'
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'Invoice',
        expect.objectContaining({
          createdAt: expect.any(Object)
        }),
        expect.any(Object)
      );
    });
  });

  describe('getInvoiceById', () => {
    it('should return invoice with detailed breakdown', async () => {
      const mockInvoice = {
        invoiceId: 'INV-12345678',
        companyId: 'company-123',
        amount: 99,
        status: 'paid',
        lineItems: [
          { description: 'Professional Plan', quantity: 1, unitPrice: 99, amount: 99 }
        ]
      };

      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);

      const result = await BillingService.getInvoiceById('INV-12345678', 'company-123');

      expect(result).toBeDefined();
      expect(result.invoiceId).toBe('INV-12345678');
      expect(result.lineItems).toHaveLength(1);
    });

    it('should throw error if invoice not found', async () => {
      databaseAdapter.findOne.mockResolvedValueOnce(null);

      await expect(BillingService.getInvoiceById('INV-NOTFOUND', 'company-123'))
        .rejects.toThrow('Invoice not found');
    });

    it('should validate companyId matches invoice', async () => {
      const mockInvoice = {
        invoiceId: 'INV-12345678',
        companyId: 'company-456', // Different company
        amount: 99
      };

      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);

      await expect(BillingService.getInvoiceById('INV-12345678', 'company-123'))
        .rejects.toThrow('Invoice not found');
    });
  });

  describe('generateInvoicePDF', () => {
    it('should throw error if pdfkit is not available or invoice not found', async () => {
      databaseAdapter.findOne.mockResolvedValueOnce(null);

      await expect(BillingService.generateInvoicePDF('INV-12345678', 'company-123'))
        .rejects.toThrow();
    });

    it('should throw error if invoice not found', async () => {
      databaseAdapter.findOne.mockResolvedValueOnce(null);

      await expect(BillingService.generateInvoicePDF('INV-NOTFOUND', 'company-123'))
        .rejects.toThrow('Invoice not found');
    });
  });

  describe('updateInvoice', () => {
    it('should update invoice status', async () => {
      const mockInvoice = {
        invoiceId: 'INV-12345678',
        companyId: 'company-123',
        status: 'draft'
      };

      const mockUpdatedInvoice = {
        ...mockInvoice,
        status: 'sent'
      };

      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce(mockUpdatedInvoice);

      const result = await BillingService.updateInvoice('INV-12345678', 'company-123', { status: 'sent' });

      expect(result.status).toBe('sent');
    });

    it('should not allow updating paid invoices', async () => {
      const mockInvoice = {
        invoiceId: 'INV-12345678',
        companyId: 'company-123',
        status: 'paid'
      };

      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);

      await expect(BillingService.updateInvoice('INV-12345678', 'company-123', { amount: 150 }))
        .rejects.toThrow('Cannot update paid invoice');
    });

    it('should validate status transitions', async () => {
      const mockInvoice = {
        invoiceId: 'INV-12345678',
        companyId: 'company-123',
        status: 'draft'
      };

      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);

      await expect(BillingService.updateInvoice('INV-12345678', 'company-123', { status: 'paid' }))
        .rejects.toThrow('Invalid status transition');
    });
  });

  describe('getPaymentHistory', () => {
    it('should return payment history with breakdowns', async () => {
      const mockPayments = [
        { paymentId: 'PAY-001', amount: 99, status: 'succeeded', createdAt: new Date() },
        { paymentId: 'PAY-002', amount: 99, status: 'succeeded', createdAt: new Date() }
      ];

      databaseAdapter.find.mockResolvedValueOnce(mockPayments);
      databaseAdapter.count.mockResolvedValueOnce(2);

      const result = await BillingService.getPaymentHistory('company-123', { page: 1, limit: 10 });

      expect(result).toBeDefined();
      expect(result.payments).toHaveLength(2);
      expect(result.totalCount).toBe(2);
    });

    it('should calculate summary statistics', async () => {
      const mockPayments = [
        { paymentId: 'PAY-001', amount: 99, status: 'succeeded', refundedAmount: 0 },
        { paymentId: 'PAY-002', amount: 99, status: 'succeeded', refundedAmount: 50 }
      ];

      databaseAdapter.find.mockResolvedValueOnce(mockPayments);
      databaseAdapter.count.mockResolvedValueOnce(2);

      const result = await BillingService.getPaymentHistory('company-123', { page: 1, limit: 10 });

      expect(result.summary).toBeDefined();
      expect(result.summary.totalPaid).toBe(198);
      expect(result.summary.totalRefunded).toBe(50);
      expect(result.summary.netAmount).toBe(148);
    });

    /**
     * Issue #1941: ZeroDB returns declared numeric fields as STRINGS for real
     * rows (#1220, measured against live data). The previous test's fixture
     * used real JS numbers, which passes against the broken `+=` code
     * regardless of whether the fix is applied — this one uses the real
     * round-trip shape so a regression here actually fails.
     */
    it('sums string-numeric amount/refundedAmount fields without concatenating (#1941)', async () => {
      const mockPayments = [
        { paymentId: 'PAY-001', amount: '10000', status: 'succeeded', refundedAmount: '2000' },
        { paymentId: 'PAY-002', amount: '5000', status: 'succeeded', refundedAmount: 0 }
      ];

      databaseAdapter.find.mockResolvedValueOnce(mockPayments);
      databaseAdapter.count.mockResolvedValueOnce(2);

      const result = await BillingService.getPaymentHistory('company-123', { page: 1, limit: 10 });

      expect(result.summary.totalPaid).toBe(15000);
      expect(result.summary.totalRefunded).toBe(2000);
      expect(result.summary.netAmount).toBe(13000);
    });
  });

  describe('upgradePlan', () => {
    it('should upgrade to a higher plan', async () => {
      const mockSubscription = {
        _id: 'sub-id-123',
        subscriptionId: 'SUB-12345678',
        companyId: 'company-123',
        planId: 'PLAN-BASIC',
        status: 'active',
        currentPeriodEnd: new Date('2026-02-15')
      };

      const mockCurrentPlan = {
        planId: 'PLAN-BASIC',
        price: 25
      };

      const mockNewPlan = {
        planId: 'PLAN-PRO',
        price: 99,
        isActive: true
      };

      // Issue #1991: the subscription comes from an ORDERED `find` now.
      databaseAdapter.find.mockResolvedValue([mockSubscription]);
      databaseAdapter.findOne
        .mockResolvedValueOnce(mockCurrentPlan)
        .mockResolvedValueOnce(mockNewPlan);

      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({
        ...mockSubscription,
        planId: 'PLAN-PRO'
      });

      const result = await BillingService.upgradePlan('company-123', 'PLAN-PRO');

      expect(result).toBeDefined();
      expect(result.success).toBe(true);
      expect(result.subscription.planId).toBe('PLAN-PRO');
    });

    it('should throw error if no active subscription', async () => {
      databaseAdapter.findOne.mockResolvedValueOnce(null);

      await expect(BillingService.upgradePlan('company-123', 'PLAN-PRO'))
        .rejects.toThrow('No active subscription');
    });

    it('should throw error if trying to upgrade to same plan', async () => {
      const mockSubscription = {
        subscriptionId: 'SUB-12345678',
        planId: 'PLAN-PRO',
        status: 'active'
      };

      // Issue #1991: the subscription comes from an ORDERED `find` now.
      databaseAdapter.find.mockResolvedValue([mockSubscription]);

      await expect(BillingService.upgradePlan('company-123', 'PLAN-PRO'))
        .rejects.toThrow('Already on this plan');
    });
  });

  describe('downgradePlan', () => {
    it('should downgrade to a lower plan at period end', async () => {
      const mockSubscription = {
        _id: 'sub-id-123',
        subscriptionId: 'SUB-12345678',
        companyId: 'company-123',
        planId: 'PLAN-PRO',
        status: 'active',
        currentPeriodEnd: new Date('2026-02-15')
      };

      const mockCurrentPlan = {
        planId: 'PLAN-PRO',
        price: 99
      };

      const mockNewPlan = {
        planId: 'PLAN-BASIC',
        price: 25,
        isActive: true
      };

      // Issue #1991: the subscription comes from an ORDERED `find` now.
      databaseAdapter.find.mockResolvedValue([mockSubscription]);
      databaseAdapter.findOne
        .mockResolvedValueOnce(mockCurrentPlan)
        .mockResolvedValueOnce(mockNewPlan);

      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({
        ...mockSubscription,
        metadata: { scheduledDowngrade: 'PLAN-BASIC' }
      });

      const result = await BillingService.downgradePlan('company-123', 'PLAN-BASIC');

      expect(result).toBeDefined();
      expect(result.success).toBe(true);
      expect(result.scheduledDowngrade).toBe(true);
    });

    it('should validate downgrade is to a cheaper plan', async () => {
      const mockSubscription = {
        subscriptionId: 'SUB-12345678',
        planId: 'PLAN-BASIC',
        status: 'active'
      };

      const mockCurrentPlan = {
        planId: 'PLAN-BASIC',
        price: 25
      };

      const mockNewPlan = {
        planId: 'PLAN-PRO',
        price: 99,
        isActive: true
      };

      // Issue #1991: the subscription comes from an ORDERED `find` now.
      databaseAdapter.find.mockResolvedValue([mockSubscription]);
      databaseAdapter.findOne
        .mockResolvedValueOnce(mockCurrentPlan)
        .mockResolvedValueOnce(mockNewPlan);

      await expect(BillingService.downgradePlan('company-123', 'PLAN-PRO'))
        .rejects.toThrow('Cannot downgrade to a more expensive plan');
    });

    /* ---------------------------------------------------------------- *
     * Issue #1941 — the downgrade guard compared two STORED prices
     *
     * #1947 fixed the reported getPaymentHistory accumulation; this is the
     * same data reality one method over. Both operands of
     * `newPlan.price >= currentPlan.price` are read off ZeroDB
     * SubscriptionPlan rows, so both can be strings, and JS compares them
     * character by character. It failed BOTH ways on real money.
     *
     * NOTE ON THE TWO CASES ABOVE: their fixtures (99 / 25) would pass even
     * as strings, because "25" < "99" agrees with numeric truth at equal
     * digit length. Every value below is chosen so digit length DISAGREES
     * with magnitude — the only way to see this bug.
     * ---------------------------------------------------------------- */
    describe('#1941 the downgrade guard compares prices numerically', () => {
      const subscription = {
        _id: 'sub-id-123',
        subscriptionId: 'SUB-12345678',
        companyId: 'company-123',
        planId: 'PLAN-A',
        status: 'active',
        currentPeriodEnd: new Date('2026-02-15')
      };

      /**
       * Queue the three findOne reads downgradePlan makes, in order.
       *
       * `expectWrite` is deliberate rather than always-on: an unconsumed
       * mockResolvedValueOnce SURVIVES jest.clearAllMocks() (which resets
       * calls, not the once-queue), so queueing a write that a refusing test
       * never reaches leaks it into whichever later test calls
       * findByIdAndUpdate next — it broke the "Invoice status transitions"
       * cases below until I queued only what each test consumes.
       */
      function givenPlans(currentPrice, newPrice, expectWrite = false) {
        // Issue #1991: the subscription comes from an ORDERED `find` now.
        databaseAdapter.find.mockResolvedValue([subscription]);
        databaseAdapter.findOne
          .mockResolvedValueOnce({ planId: 'PLAN-A', price: currentPrice })
          .mockResolvedValueOnce({ planId: 'PLAN-B', price: newPrice, isActive: true });
        if (expectWrite) {
          databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({
            ...subscription,
            metadata: { scheduledDowngrade: 'PLAN-B' }
          });
        }
      }

      it('REFUSES a $199 "downgrade" from $99 when both prices are strings', async () => {
        // `"19900" >= "9900"` is FALSE ('1' < '9'), so the guard let a real
        // UPGRADE through the downgrade path — which skips proration and
        // schedules at period end, i.e. the customer gets the more expensive
        // plan without paying the difference.
        givenPlans('9900', '19900');

        await expect(BillingService.downgradePlan('company-123', 'PLAN-B'))
          .rejects.toThrow('Cannot downgrade to a more expensive plan');
      });

      it('ALLOWS a genuine $10 -> $5 downgrade when both prices are strings', async () => {
        // `"500" >= "1000"` is TRUE ('5' > '1'), so a legitimate downgrade was
        // refused — with a message claiming the cheaper plan was more
        // expensive, which is the opposite of true.
        givenPlans('1000', '500', true);

        const result = await BillingService.downgradePlan('company-123', 'PLAN-B');
        expect(result.success).toBe(true);
        expect(result.scheduledDowngrade).toBe(true);
      });

      it('refuses an equal-priced "downgrade"', async () => {
        givenPlans('9900', '9900');
        await expect(BillingService.downgradePlan('company-123', 'PLAN-B'))
          .rejects.toThrow('Cannot downgrade to a more expensive plan');
      });

      it('still works when prices arrive as real numbers', async () => {
        givenPlans(9900, 2500, true);
        const result = await BillingService.downgradePlan('company-123', 'PLAN-B');
        expect(result.success).toBe(true);
      });

      it('handles a mixed string/number pair', async () => {
        givenPlans('9900', 2500, true);
        const result = await BillingService.downgradePlan('company-123', 'PLAN-B');
        expect(result.success).toBe(true);
      });
    });
  });

  describe('Invoice status transitions', () => {
    it('should allow transition from draft to sent', async () => {
      const mockInvoice = { invoiceId: 'INV-1', companyId: 'c1', status: 'draft' };
      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({ ...mockInvoice, status: 'sent' });

      const result = await BillingService.updateInvoice('INV-1', 'c1', { status: 'sent' });
      expect(result.status).toBe('sent');
    });

    it('should allow transition from draft to void', async () => {
      const mockInvoice = { invoiceId: 'INV-1', companyId: 'c1', status: 'draft' };
      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({ ...mockInvoice, status: 'void' });

      const result = await BillingService.updateInvoice('INV-1', 'c1', { status: 'void' });
      expect(result.status).toBe('void');
    });

    it('should allow transition from sent to paid', async () => {
      const mockInvoice = { invoiceId: 'INV-1', companyId: 'c1', status: 'sent' };
      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({ ...mockInvoice, status: 'paid' });

      const result = await BillingService.updateInvoice('INV-1', 'c1', { status: 'paid' });
      expect(result.status).toBe('paid');
    });

    it('should allow transition from sent to overdue', async () => {
      const mockInvoice = { invoiceId: 'INV-1', companyId: 'c1', status: 'sent' };
      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({ ...mockInvoice, status: 'overdue' });

      const result = await BillingService.updateInvoice('INV-1', 'c1', { status: 'overdue' });
      expect(result.status).toBe('overdue');
    });

    it('should allow transition from sent to void', async () => {
      const mockInvoice = { invoiceId: 'INV-1', companyId: 'c1', status: 'sent' };
      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({ ...mockInvoice, status: 'void' });

      const result = await BillingService.updateInvoice('INV-1', 'c1', { status: 'void' });
      expect(result.status).toBe('void');
    });

    it('should allow transition from overdue to paid', async () => {
      const mockInvoice = { invoiceId: 'INV-1', companyId: 'c1', status: 'overdue' };
      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({ ...mockInvoice, status: 'paid' });

      const result = await BillingService.updateInvoice('INV-1', 'c1', { status: 'paid' });
      expect(result.status).toBe('paid');
    });

    it('should allow transition from overdue to void', async () => {
      const mockInvoice = { invoiceId: 'INV-1', companyId: 'c1', status: 'overdue' };
      databaseAdapter.findOne.mockResolvedValueOnce(mockInvoice);
      databaseAdapter.findByIdAndUpdate.mockResolvedValueOnce({ ...mockInvoice, status: 'void' });

      const result = await BillingService.updateInvoice('INV-1', 'c1', { status: 'void' });
      expect(result.status).toBe('void');
    });
  });
});
