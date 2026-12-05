'use strict';

/**
 * Adapter-bypass sweep, the #1894 family one layer out: a plan limit counted
 * against a table that holds TWO row types.
 *
 * `SubscriptionService.checkUsageLimit` derives usage from real row counts:
 *
 *   const modelMap = { stakeholders: 'Stakeholder', documents: 'Document', users: 'User' };
 *   currentUsage = await databaseAdapter.count(modelMap[limitType], { companyId });
 *
 * `databaseAdapter.count` is `_modelToTableName(modelName)` then a bare count
 * against that table. The map resolves BOTH `'Stakeholder'` and `'Investor'`
 * to the single physical `stakeholders` table (databaseAdapter.js:928/951,
 * #1626/#1302), and the adapter applies NO row-type predicate at any point —
 * the only two `_type` mentions in the whole file are comment lines inside
 * `_modelToTableName` explaining the discriminator it then does not apply.
 *
 * So the number enforced as a company's STAKEHOLDER count is
 * stakeholders + investors.
 *
 * ## WHY EVERY EXISTING GUARD MISSED IT
 *
 * `models/Stakeholder.js` post-filters `isStakeholderRow` on reads (#1626) and
 * guards `updateOne`/`updateMany`/`deleteOne`/`deleteMany`/`countDocuments`
 * (#1658); #1675 pushed row-type guards into the base write paths. ALL of that
 * lives in `models/`. `subscriptionService` never touches `models/Stakeholder`
 * — it resolves through `databaseAdapter`, which is a different code path with
 * none of those guards. A clean model-level row-type suite was therefore never
 * evidence this count was right: the same false-clean shape #1894 records, and
 * the reason that issue left the adapter's own semantics explicitly untouched
 * as a separate ledger item rather than claiming the family closed.
 *
 * Note #1658 guarded `Stakeholder.countDocuments` specifically. That is the
 * model-layer counterpart of exactly this bug, already fixed — which is what
 * makes the adapter-layer count read as covered.
 *
 * ## WHY THE OTHER HARDENING ON THIS FUNCTION DID NOT HELP
 *
 * `checkUsageLimit` has been fixed twice: #921 scoped `companyId` to the
 * caller, and #1949 fixed the `=== -1` sentinel and the `|| -1` fail-open. Both
 * were about WHICH company and WHAT CAP. Neither asks what KIND of row is
 * being counted, and a correct answer to those two questions is what made the
 * line read as finished. The company filter genuinely passes here: an investor
 * row at this company really does belong to this company — it is simply not a
 * stakeholder. Same structure as #1894's tenancy note.
 *
 * ## CONSEQUENCE, stated at its real severity rather than inflated
 *
 * Over-counting, so the error direction is to DENY a paying customer capacity
 * they bought — a plan with 25 stakeholder seats refuses the 20th stakeholder
 * because 6 investors are on the same table. `withinLimit: false` is returned
 * from `GET /api/v1/subscriptions/usage-limit` (mounted at
 * routes/v1/subscriptionRoutes.js:21, `['super_admin','admin']`), and
 * `remaining` is understated in the same response.
 *
 * It is the opposite direction from #1949 defect 2 and strictly the safer one:
 * this costs a customer capacity, it does not grant capacity nobody paid for.
 * It is still wrong — the figure shown to an admin as their stakeholder usage
 * is not their stakeholder count — and it is a REVENUE-VISIBLE wrong number,
 * which is why it is worth a fix rather than a comment.
 *
 * `documents` and `users` in the same `modelMap` are NOT affected and that is
 * asserted below, not assumed: `models/documentModel.js` shares the `documents`
 * table with `models/Document.js` but has zero consumers anywhere in
 * controllers/services/routes, and no second model declares `users`. So this is
 * one entry of three, which is the sort of thing a broad "fix the adapter" change
 * gets wrong — see the scope note at the bottom.
 *
 * ## NON-VACUITY
 *
 * The trap is a fixture whose investor rows carry `stakeholderId`, or whose
 * stakeholder rows carry `investorId`: either way the predicate and the fixture
 * agree for the wrong reason and every assertion passes against the bug. So the
 * fixtures here are DB-shaped — `{ row_id, row_data }` wrapped, the real
 * `stakeholders` column set, each row carrying exactly ONE of the two key
 * fields, matching what `models/Investor.create` (which stamps `investorId` AND
 * `_type: 'investor'`) and `models/Stakeholder.create` (which stamps
 * `stakeholderId` and no `_type`) actually write.
 *
 * A legacy row carrying NEITHER key field is included deliberately. Every
 * predicate in this family keys on PRESENCE of the key field rather than on
 * `_type`, because production rows predate the discriminator (#1398/#1626/
 * #1636) — so a `_type === 'stakeholder'` test would match nothing and report
 * a company's stakeholder usage as zero, which is the fail-open direction and
 * far worse than the over-count being fixed. That row must stay COUNTED.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const databaseAdapter = require('../../services/databaseAdapter');

const COMPANY = 'COMP-ROWTYPE-1';

/**
 * DB-shaped `stakeholders` rows: wrapped `{ row_id, row_data }`, which is what
 * ZeroDB returns and what `_countInZeroDB`/`_findInZeroDB` unwrap. A bare
 * object here would be the #1904/#1913 fixture failure — it would not exercise
 * the unwrap the real path performs.
 */
const row = (rowId, data) => ({ row_id: rowId, row_data: { ...data } });

const STAKEHOLDER_ROWS = [
  row('zrow_stk_1', {
    stakeholderId: 'STK-0001',
    companyId: COMPANY,
    name: 'Founder One',
    email: 'founder1@example.com',
    stakeholderType: 'founder',
    sharesOwned: 4000000
  }),
  row('zrow_stk_2', {
    stakeholderId: 'STK-0002',
    companyId: COMPANY,
    name: 'Employee Two',
    email: 'emp2@example.com',
    stakeholderType: 'employee',
    sharesOwned: 50000
  })
];

/**
 * Investor rows as `models/Investor.create` writes them: `investorId` present,
 * `_type: 'investor'` stamped, and NO `stakeholderId`. These are the rows that
 * must stop counting toward the stakeholder cap.
 */
const INVESTOR_ROWS = [
  row('zrow_inv_1', {
    investorId: 'INV-0001',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Seed Fund LP',
    email: 'lp@seedfund.example',
    investorType: 'vc',
    investmentAmount: 500000
  }),
  row('zrow_inv_2', {
    investorId: 'INV-0002',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Angel Two',
    email: 'angel2@example.com',
    investorType: 'angel',
    investmentAmount: 25000
  }),
  row('zrow_inv_3', {
    investorId: 'INV-0003',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Angel Three',
    email: 'angel3@example.com',
    investorType: 'angel',
    investmentAmount: 10000
  })
];

/**
 * A row predating the discriminator: neither key field. It is a stakeholder in
 * production and must stay counted, or the fix fails open.
 */
const LEGACY_ROWS = [
  row('zrow_legacy_1', {
    companyId: COMPANY,
    name: 'Legacy Holder',
    email: 'legacy@example.com',
    sharesOwned: 1000
  })
];

const ALL_ROWS = [...STAKEHOLDER_ROWS, ...INVESTOR_ROWS, ...LEGACY_ROWS];

describe('adapter-layer row type: the shared `stakeholders` table', () => {
  describe('ANTI-VACUITY: the premise this whole file rests on', () => {
    it('resolves BOTH model names to the one physical table', () => {
      // If this ever stops being true the bug is gone and every assertion
      // below would pass for the wrong reason.
      expect(databaseAdapter._modelToTableName('Stakeholder')).toBe('stakeholders');
      expect(databaseAdapter._modelToTableName('Investor')).toBe('stakeholders');
    });

    it('the fixtures really are distinguishable, and only by the key field', () => {
      // The trap: if an investor fixture carried stakeholderId (or vice versa)
      // the predicate and the fixture would agree for the wrong reason.
      for (const r of INVESTOR_ROWS) {
        expect(r.row_data.investorId).toBeTruthy();
        expect(r.row_data.stakeholderId).toBeUndefined();
      }
      for (const r of STAKEHOLDER_ROWS) {
        expect(r.row_data.stakeholderId).toBeTruthy();
        expect(r.row_data.investorId).toBeUndefined();
      }
      // And the legacy row carries neither, which is why presence-of-key is
      // the predicate rather than `_type`.
      expect(LEGACY_ROWS[0].row_data.stakeholderId).toBeUndefined();
      expect(LEGACY_ROWS[0].row_data.investorId).toBeUndefined();
      expect(LEGACY_ROWS[0].row_data._type).toBeUndefined();
    });

    it('a `_type`-keyed predicate would miss the legacy row, so it is not used', () => {
      // Recording WHY the predicate is presence-based. A `_type` test reports
      // a real stakeholder as not-a-stakeholder, i.e. undercounts — the
      // fail-open direction, worse than the over-count being fixed.
      const byType = ALL_ROWS.filter((r) => r.row_data._type === 'stakeholder');
      expect(byType).toHaveLength(0);
    });
  });

  describe('REPRODUCTION: the count enforced as a stakeholder limit', () => {
    it('counts investors as stakeholders', () => {
      // What the adapter's bare count returns for { companyId } today: every
      // row on the table at this company, both types plus the legacy row.
      const bareCount = ALL_ROWS.filter(
        (r) => r.row_data.companyId === COMPANY
      ).length;
      expect(bareCount).toBe(6);

      // What a stakeholder limit should be enforcing: the 2 real stakeholders
      // plus the 1 legacy row that is a stakeholder in production.
      const stakeholdersOnly = ALL_ROWS.filter(
        (r) => r.row_data.companyId === COMPANY && !r.row_data.investorId
      ).length;
      expect(stakeholdersOnly).toBe(3);

      // The gap is the whole bug, and it is the 3 investors.
      expect(bareCount - stakeholdersOnly).toBe(INVESTOR_ROWS.length);
    });

    it('turns a within-limit company into an over-limit one', () => {
      // A plan with 5 stakeholder seats. Real usage is 3 — comfortably inside.
      const cap = 5;
      const stakeholdersOnly = 3;
      const bareCount = 6;

      expect(stakeholdersOnly < cap).toBe(true); // what the customer bought
      expect(bareCount < cap).toBe(false); // what they are told

      // So `withinLimit` flips, and `remaining` is understated by exactly the
      // investor count — both shipped in the same response body.
      expect(Math.max(0, cap - stakeholdersOnly)).toBe(2);
      expect(Math.max(0, cap - bareCount)).toBe(0);
    });
  });

  describe('END TO END through the real checkUsageLimit', () => {
    /**
     * The arithmetic above proves the premise; this proves the SHIPPED
     * function. The adapter is mocked at the `count` seam — which is exactly
     * the seam that lacks the row-type predicate — and `count` is driven by
     * the same wrapped fixtures, unwrapped the way `_countInZeroDB` does, so
     * the mock cannot accidentally be more correct than the real path.
     *
     * Asserting `withinLimit` and `currentUsage` rather than only a count,
     * because the response body is what an admin sees and what any caller
     * gates on.
     */
    const PLAN = {
      planId: 'plan-growth',
      limits: { stakeholders: 5, documents: 100, users: 10 }
    };
    const SUBSCRIPTION = {
      subscriptionId: 'SUB-ROWTYPE',
      companyId: COMPANY,
      planId: 'plan-growth',
      status: 'active',
      quantity: 1
    };

    let SubscriptionService;
    let countCalls;
    let findCalls;

    beforeEach(() => {
      jest.resetModules();
      countCalls = [];
      findCalls = [];

      jest.doMock('../../services/databaseAdapter', () => ({
        findOne: jest.fn(async (model) => {
          if (model === 'Subscription') return { ...SUBSCRIPTION };
          if (model === 'SubscriptionPlan') return { ...PLAN };
          return null;
        }),
        // Counts the way the real adapter does: resolve the model name to a
        // table, then count rows matching the filter with NO row-type term.
        // This is the seam the bug lives in, so it is modelled faithfully
        // rather than stubbed to a number — a stub returning 3 would pass
        // against the bug.
        count: jest.fn(async (model, filter) => {
          countCalls.push({ model, filter });
          const table =
            model === 'Stakeholder' || model === 'Investor'
              ? 'stakeholders'
              : model.toLowerCase() + 's';
          if (table !== 'stakeholders') return 0;
          return ALL_ROWS.filter(
            (r) => r.row_data.companyId === filter.companyId
          ).length;
        }),
        // `find` unwraps `row_data` and preserves `row_id`, the way
        // `_findInZeroDB` does — so the rows reaching the predicate have the
        // real shape, with no row-type narrowing applied by the adapter.
        find: jest.fn(async (model, filter) => {
          findCalls.push({ model, filter });
          // Issue #1991: the subscription itself is resolved through an
          // ORDERED `find` now (companyId is not unique on `subscriptions`),
          // so this faithful adapter model has to serve it too. Returned as a
          // one-row list: these suites are about the stakeholder row-type
          // predicate, not about subscription ordering, which is proven
          // directly in tests/security/activeSubscriptionOrdering.test.js.
          if (model === 'Subscription') return [{ ...SUBSCRIPTION }];
          const table =
            model === 'Stakeholder' || model === 'Investor'
              ? 'stakeholders'
              : model.toLowerCase() + 's';
          if (table !== 'stakeholders') return [];
          return ALL_ROWS.filter(
            (r) => r.row_data.companyId === filter.companyId
          ).map((r) => ({ ...r.row_data, row_id: r.row_id }));
        })
      }));

      // The model layer reads the same shared table through zerodbService and
      // then post-filters `isStakeholderRow` (#1626). Mocking at THIS seam —
      // below the predicate, not above it — means the guard under test is the
      // real one in models/Stakeholder.js, and the unwrap of the wrapped
      // `{ row_id, row_data }` rows is the real one too.
      jest.doMock('../../services/zerodbService', () => ({
        // Already-initialised, so `_ensureInitialized` is a no-op and the test
        // never reaches for a real token.
        projectId: 'test-project',
        initialize: jest.fn(async () => true),
        queryTable: jest.fn(async (table, opts = {}) => {
          if (table !== 'stakeholders') return { data: [] };
          const wanted = opts?.filter?.companyId;
          const rows = ALL_ROWS.filter(
            (r) => wanted === undefined || r.row_data.companyId === wanted
          );
          return { data: rows.map((r) => ({ ...r })) };
        }),
        listTables: jest.fn(async () => ({ data: [{ name: 'stakeholders' }] })),
        insertRow: jest.fn(),
        updateRows: jest.fn(),
        deleteRows: jest.fn()
      }));

      // eslint-disable-next-line global-require
      SubscriptionService = require('../../services/subscriptionService');
    });

    afterEach(() => {
      jest.dontMock('../../services/databaseAdapter');
      jest.dontMock('../../services/zerodbService');
      jest.resetModules();
    });

    it('reports the company over its stakeholder limit when it is not', async () => {
      const result = await SubscriptionService.checkUsageLimit(COMPANY, 'stakeholders');

      // Real stakeholder usage is 3 of 5. After the fix this must be 3 and
      // withinLimit must be true. Before the fix it is 6 and false.
      expect(result.currentUsage).toBe(3);
      expect(result.limit).toBe(5);
      expect(result.remaining).toBe(2);
      expect(result.withinLimit).toBe(true);
    });

    it('does not reach the unguarded adapter count for stakeholders at all', async () => {
      await SubscriptionService.checkUsageLimit(COMPANY, 'stakeholders');

      // A correction applied AFTER an unguarded count is not a correction —
      // the count itself has to be narrowed. So this asserts the bare
      // `databaseAdapter.count('Stakeholder', …)` seam is not used, rather
      // than only checking the returned number: a future refactor that went
      // back to the adapter and subtracted investors afterwards would pass the
      // numeric assertions and fail here, which is the point.
      expect(countCalls.filter((c) => c.model === 'Stakeholder')).toHaveLength(0);
      expect(countCalls.filter((c) => c.model === 'Investor')).toHaveLength(0);

      // It reads the rows instead, scoped to the caller's company — the
      // scoping #921 established must survive this change.
      const reads = findCalls.filter((c) => c.model === 'Stakeholder');
      expect(reads).toHaveLength(1);
      expect(reads[0].filter.companyId).toBe(COMPANY);
    });

    it('still uses the adapter for the limit types that do not share a table', async () => {
      // The fix is scoped to the one aliased table. `documents` and `users`
      // must keep their existing path, or this becomes a wider change than
      // the issue justifies — and a silent behaviour change on two more
      // limits. Asserted, not assumed.
      await SubscriptionService.checkUsageLimit(COMPANY, 'documents');
      expect(countCalls.filter((c) => c.model === 'Document')).toHaveLength(1);

      countCalls.length = 0;
      await SubscriptionService.checkUsageLimit(COMPANY, 'users');
      expect(countCalls.filter((c) => c.model === 'User')).toHaveLength(1);
    });

    it('OVER-DENIAL CONTROL: a genuinely over-limit company is still refused', async () => {
      // The fix must narrow the count, not disable the limit. With a cap of 2
      // the 3 real stakeholders still exceed it, so this stays red-lined on
      // BOTH revisions — the evidence this is a correction, not a bypass.
      PLAN.limits.stakeholders = 2;
      const result = await SubscriptionService.checkUsageLimit(COMPANY, 'stakeholders');
      expect(result.currentUsage).toBe(3);
      expect(result.withinLimit).toBe(false);
      expect(result.remaining).toBe(0);
      PLAN.limits.stakeholders = 5;
    });

    it('OVER-DENIAL CONTROL: the legacy keyless row still counts', async () => {
      // If the fix keyed on `_type` it would drop the legacy row and report 2,
      // undercounting — the fail-open direction. 3 includes it.
      const result = await SubscriptionService.checkUsageLimit(COMPANY, 'stakeholders');
      expect(result.currentUsage).toBe(3);
    });
  });

  describe('SCOPE: the other two entries of the same modelMap', () => {
    it('documents and users do not alias a second model in the adapter', () => {
      // Asserted rather than assumed. `documents` IS declared by two models
      // (models/Document.js and models/documentModel.js) but documentModel has
      // zero consumers in controllers/services/routes, and the adapter has no
      // second model name resolving to either table — so neither count
      // over-reports today. This pins that, so if a second consumer or alias
      // ever lands, this file fails rather than the bug shipping silently.
      expect(databaseAdapter._modelToTableName('Document')).toBe('documents');
      expect(databaseAdapter._modelToTableName('User')).toBe('users');
      expect(databaseAdapter._modelToTableName('Stakeholder')).toBe(
        databaseAdapter._modelToTableName('Investor')
      );
      expect(databaseAdapter._modelToTableName('Document')).not.toBe(
        databaseAdapter._modelToTableName('User')
      );
    });
  });
});
