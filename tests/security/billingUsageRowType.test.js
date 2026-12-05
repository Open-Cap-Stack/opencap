'use strict';

/**
 * Issue #2005 — the billing usage dashboard counts a company's INVESTORS as
 * stakeholders. Sibling of #1990: same root cause, different call site, and
 * this one is on a MOUNTED route.
 *
 * `services/billingService.js:160`
 *
 *   const stakeholderCount = await databaseAdapter.count('Stakeholder', { companyId });
 *   ...
 *   metrics.stakeholders = usageMetric(stakeholderCount, plan.limits.stakeholders);
 *
 * `databaseAdapter.count` is `_modelToTableName(modelName)` then a bare count
 * against that table. The map resolves BOTH `'Stakeholder'` and `'Investor'`
 * onto the single physical `stakeholders` table (databaseAdapter.js:928/951,
 * #1626/#1302) and applies NO row-type predicate anywhere — the only two
 * `_type` mentions in that file are comments inside `_modelToTableName`
 * explaining the discriminator it then does not apply.
 *
 * ## WHY THIS SITE IS WORSE THAN #1990's
 *
 * `GET /api/v1/billing/usage` — billingRoutes.js:64, gated
 * ['super_admin','admin','founder','accountant'], mounted via app.js:450/1281.
 * #1990's `subscriptionRoutes.js` is NOT mounted. Same defect; this one is
 * reachable today and by two more roles.
 *
 * ## WHAT MAKES IT NOTABLE
 *
 * The line immediately BELOW it was fixed by #1377, in this same function, for
 * a closely related reason — the `Document` count was filtered on a field
 * models/Document.js does not declare, so it was always 0 and the document
 * limit never enforced. That fix left a long docblock about tenancy spellings,
 * no-OR unions and #979 substring matching, directly beneath an untouched
 * `Stakeholder` count carrying the shared-table flaw. #1949 then edited this
 * same function again (five `=== -1` sentinel sites).
 *
 * Three careful passes over `getUsageMetrics`, none asking what KIND of row
 * the stakeholder count counts. That is what makes the remaining line read as
 * covered — the false-clean shape #1894 records and #1990 repeats.
 *
 * ## THE PREDICATE, and why the obvious choice is wrong
 *
 * Exclusion-of-investors via `Investor.isInvestorRow`, NOT `isStakeholderRow`
 * and NOT `Stakeholder.countDocuments`. That method counts through
 * `Stakeholder.find`, which post-filters on `stakeholderId` PRESENCE —
 * correct for resolving a row to read or mutate (#1626/#1658), but not a
 * census. A row predating the discriminator carries neither key field, is a
 * real stakeholder in production, and gets dropped; routing the count through
 * the model therefore UNDERCOUNTS, the fail-open direction and strictly worse
 * than the over-count being fixed. In #1990 this was caught by a control test
 * rather than by reasoning, so the control is carried over here.
 *
 * ## NON-VACUITY
 *
 * The trap is a fixture whose investor rows carry `stakeholderId` or whose
 * stakeholder rows carry `investorId` — predicate and fixture then agree for
 * the wrong reason and every assertion passes against the bug. So each fixture
 * row carries exactly ONE key field, matching what `Investor.create` (which
 * stamps `investorId` AND `_type: 'investor'`) and `Stakeholder.create` (which
 * stamps `stakeholderId` and no `_type`) actually write. A legacy row carrying
 * NEITHER is included and must stay COUNTED.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter');
jest.mock('../../services/stripeService', () => ({}));

const BillingService = require('../../services/billingService');
const databaseAdapter = require('../../services/databaseAdapter');
const realAdapter = jest.requireActual('../../services/databaseAdapter');

const COMPANY = 'COMP-BILLUSAGE-1';

const SUBSCRIPTION = {
  subscriptionId: 'SUB-BILLUSAGE',
  companyId: COMPANY,
  planId: 'plan-growth',
  status: 'active',
  quantity: 1
};

const PLAN = {
  planId: 'plan-growth',
  limits: { stakeholders: 5, documents: 100, users: 10 }
};

/**
 * The shapes the shared `stakeholders` table actually holds. `row_id` present
 * because that is what reaches a reader after the adapter's unwrap.
 */
const STAKEHOLDER_ROWS = [
  { row_id: 'zrow_stk_1', stakeholderId: 'STK-1', companyId: COMPANY, name: 'Founder One' },
  { row_id: 'zrow_stk_2', stakeholderId: 'STK-2', companyId: COMPANY, name: 'Employee Two' }
];

const INVESTOR_ROWS = [
  { row_id: 'zrow_inv_1', investorId: 'INV-1', _type: 'investor', companyId: COMPANY, name: 'Seed Fund LP' },
  { row_id: 'zrow_inv_2', investorId: 'INV-2', _type: 'investor', companyId: COMPANY, name: 'Angel Two' },
  { row_id: 'zrow_inv_3', investorId: 'INV-3', _type: 'investor', companyId: COMPANY, name: 'Angel Three' }
];

/** Predates the discriminator: neither key field. A stakeholder in production. */
const LEGACY_ROWS = [
  { row_id: 'zrow_legacy', companyId: COMPANY, name: 'Legacy Holder' }
];

const ALL_ROWS = [...STAKEHOLDER_ROWS, ...INVESTOR_ROWS, ...LEGACY_ROWS];

/**
 * Wire the adapter the way the real one behaves: `count` resolves the model to
 * a table and counts with NO row-type term (the seam the bug lives in), and
 * `find` returns the unwrapped rows. Modelled rather than stubbed to a number
 * — a stub returning 3 would pass against the bug.
 */
const wireAdapter = () => {
  databaseAdapter.findOne.mockImplementation(async (model) => {
    if (model === 'Subscription') return { ...SUBSCRIPTION };
    if (model === 'SubscriptionPlan') return { ...PLAN };
    return null;
  });

  const tableOf = (model) =>
    model === 'Stakeholder' || model === 'Investor' ? 'stakeholders' : String(model).toLowerCase();

  databaseAdapter.count.mockImplementation(async (model, filter) => {
    if (tableOf(model) !== 'stakeholders') return 0;
    return ALL_ROWS.filter((r) => r.companyId === filter.companyId).length;
  });

  databaseAdapter.find.mockImplementation(async (model, filter) => {
    // Issue #1991: the subscription is resolved through an ORDERED `find` now
    // (companyId is not unique on `subscriptions`), so this faithful adapter
    // model has to serve it too. Returned as a one-row list: this suite is
    // about the stakeholder row-type predicate, not about subscription
    // ordering, which is proven directly in
    // tests/security/activeSubscriptionOrdering.test.js.
    if (model === 'Subscription') return [{ ...SUBSCRIPTION }];
    if (tableOf(model) !== 'stakeholders') return [];
    return ALL_ROWS.filter((r) => r.companyId === filter.companyId).map((r) => ({ ...r }));
  });
};

describe('#2005 billing usage must not count investors as stakeholders', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    wireAdapter();
  });

  describe('ANTI-VACUITY: the premise', () => {
    it('the real adapter resolves BOTH model names to the one table', () => {
      // If this stops being true the bug is gone and every assertion below
      // would pass for the wrong reason. Uses the REAL adapter, not the mock.
      expect(realAdapter._modelToTableName('Stakeholder')).toBe('stakeholders');
      expect(realAdapter._modelToTableName('Investor')).toBe('stakeholders');
    });

    it('`stakeholders` is the ONLY table the adapter aliases', () => {
      // The scope claim, asserted rather than left in prose: `users` (the
      // other count in this function) and `documents` are not aliased, so this
      // fix is correctly limited to one line.
      expect(realAdapter._modelToTableName('User')).toBe('users');
      expect(realAdapter._modelToTableName('Document')).toBe('documents');
      expect(realAdapter._modelToTableName('User')).not.toBe(
        realAdapter._modelToTableName('Stakeholder')
      );
    });

    it('the fixtures are distinguishable, and only by the key field', () => {
      for (const r of INVESTOR_ROWS) {
        expect(r.investorId).toBeTruthy();
        expect(r.stakeholderId).toBeUndefined();
      }
      for (const r of STAKEHOLDER_ROWS) {
        expect(r.stakeholderId).toBeTruthy();
        expect(r.investorId).toBeUndefined();
      }
      expect(LEGACY_ROWS[0].stakeholderId).toBeUndefined();
      expect(LEGACY_ROWS[0].investorId).toBeUndefined();
      expect(LEGACY_ROWS[0]._type).toBeUndefined();
    });

    it('a `_type`-keyed predicate would match nothing, so it is not used', () => {
      // Recording WHY the predicate is presence-based: a `_type` test reports
      // real stakeholders as not-stakeholders, i.e. undercounts.
      expect(ALL_ROWS.filter((r) => r._type === 'stakeholder')).toHaveLength(0);
    });
  });

  describe('REPRODUCTION through the real getUsageMetrics', () => {
    it('does not report 6 of 5 stakeholders for a company that has 3', async () => {
      const metrics = await BillingService.getUsageMetrics(COMPANY);

      // 2 stakeholders + 1 legacy row = 3. Before the fix this is 6, i.e. the
      // dashboard shows a 5-seat customer at 120% of a limit they are inside.
      expect(metrics.stakeholders.current).toBe(3);
      expect(metrics.stakeholders.limit).toBe(5);
      // The user-visible symptom: 3 of 5 is 60%, not 120%.
      expect(metrics.stakeholders.percentUsed).toBe(60);
    });

    it('does not reach the unguarded adapter count for stakeholders', async () => {
      await BillingService.getUsageMetrics(COMPANY);

      // A correction applied AFTER an unguarded count is not a correction —
      // the count itself has to be narrowed. A future refactor that counted
      // first and subtracted afterwards would satisfy the numeric assertion
      // above and fail here, which is the point.
      const stakeholderCounts = databaseAdapter.count.mock.calls.filter(
        ([model]) => model === 'Stakeholder' || model === 'Investor'
      );
      expect(stakeholderCounts).toHaveLength(0);
    });

    it('keeps the read scoped to the caller company', async () => {
      await BillingService.getUsageMetrics(COMPANY);

      // Whatever seam replaces the count must stay company-scoped: this
      // function is reached with a companyId the controller already resolved,
      // and an unscoped read here would materialise another tenant's rows.
      const reads = databaseAdapter.find.mock.calls.filter(
        ([model]) => model === 'Stakeholder'
      );
      expect(reads).toHaveLength(1);
      expect(reads[0][1].companyId).toBe(COMPANY);
    });
  });

  describe('OVER-DENIAL CONTROLS: green on both revisions', () => {
    it('the legacy keyless row still counts', async () => {
      // If the fix keyed on `stakeholderId` presence it would drop this row
      // and report 2 — undercounting, the fail-open direction.
      const metrics = await BillingService.getUsageMetrics(COMPANY);
      expect(metrics.stakeholders.current).toBe(3);
    });

    it('a company genuinely over its limit is still shown as over', async () => {
      // The fix narrows the count; it does not disable the metric. With a cap
      // of 2 the 3 real stakeholders still exceed it.
      PLAN.limits.stakeholders = 2;
      try {
        const metrics = await BillingService.getUsageMetrics(COMPANY);
        expect(metrics.stakeholders.current).toBe(3);
        expect(metrics.stakeholders.limit).toBe(2);
        // Still over: 3 of 2 reads as 150%, so the metric keeps reporting.
        expect(metrics.stakeholders.percentUsed).toBe(150);
      } finally {
        PLAN.limits.stakeholders = 5;
      }
    });

    it('the users metric is untouched by this change', async () => {
      // `users` is not an aliased table, so its count must keep the adapter
      // path. Asserted so the fix cannot quietly widen.
      await BillingService.getUsageMetrics(COMPANY);
      const userCounts = databaseAdapter.count.mock.calls.filter(
        ([model]) => model === 'User'
      );
      expect(userCounts).toHaveLength(1);
      expect(userCounts[0][1].companyId).toBe(COMPANY);
    });
  });
});
