/**
 * Issue #1636 item 3, MIRROR half — the three secondary models on the shared
 * `companies` table return COMPANY rows as their own row type.
 *
 * #1636 item 3's first fix (PR #1653, `b4637ce1`) closed the Company side:
 * `Company.find({})` no longer returns migration records or integration modules
 * as companies. It changed `models/Company.js` only, so the OTHER direction is
 * untouched, and it is a real leak rather than a theoretical one.
 *
 * | model | key field | names `_type`? | guarded before this change? |
 * |---|---|---|---|
 * | `Company.js` | `companyId` | no | **yes** — PR #1653 |
 * | `Migration.js` | `name` | `'migration'` | no |
 * | `integrationModel.js` | `IntegrationID` | `'integration_module'` | no |
 * | `investmentTrackerModel.js` | `TrackID` | `'investment_tracker'` | no |
 *
 * ## Why the three `_type` filters do not already protect them
 *
 * All three name `_type` in every read, which reads as protection and is not:
 * ZeroDB cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`) and `_type` lives there, so the term is accepted
 * and silently ignored. #1626 established this empirically for the
 * `stakeholders` table, and #1636 items 1 and 2 each found the same mirror bug
 * on `audit_logs` and `valuations` — in both cases the model that DID filter
 * `_type` was leaking too, and both were fixed symmetrically. Item 3 is the one
 * instance where only one side was done.
 *
 * Reproduced against main at `76f46194` before writing this, by stubbing the
 * transport to return one row of each type:
 *
 *     Migration.getPending()       -> ['company_real_1', '001-initial', …]
 *     IntegrationModule.find({})   -> ['company_real_1', 'int_1', …]
 *     Company.find({})             -> ['company_real_1']   (already fixed)
 *
 * So a company row reaches a MIGRATION RUNNER as an unapplied migration, and
 * appears in the integration directory. The `_type` terms are kept in the
 * queries deliberately: they are correct, and become effective for free if
 * ZeroDB ever gains `row_data` filtering.
 *
 * ## Predicates, chosen per model rather than copied
 *
 *   - `integrationModel`: presence of `IntegrationID` (`required: true`,
 *     `unique: true`, enforced by its own `validateIntegration`).
 *   - `investmentTrackerModel`: presence of `TrackID` (required, enforced by
 *     `validateTracker`). Note its `Company` field is a company NAME string,
 *     not an id, so it is not a tenancy key and does not collide.
 *   - `Migration`: ABSENCE of `companyId` plus presence of its own `name`.
 *     `name` alone is not enough — a Company row can legitimately carry a
 *     `name`, and the test below pins that case specifically.
 *
 * All three key on field presence rather than on the `_type` value, so no
 * migration is needed and existing production rows are correct immediately.
 * That matches `Company.isCompanyRow` from PR #1653, so the four predicates
 * cannot disagree about which rows belong to whom.
 */
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Capture the filters each model sends, and the rows it hands back.
 *
 * Stubs the TRANSPORT (`zerodbService`), not the model, so what is under test
 * is the query each model composes and the post-filtering it applies. Same
 * harness shape as #1626's and #1636 items 1-2's tests, deliberately.
 */
const withCapturedQueries = async (rows, fn) => {
  jest.resetModules();
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const sent = [];

  const original = {};
  for (const method of ['queryTable', 'queryRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async (table, opts) => {
        sent.push({ table, filter: (opts && opts.filter) || {} });
        return { rows: typeof rows === 'function' ? rows() : rows };
      };
    }
  }

  try {
    const result = await fn({
      Company: require(path.join(REPO, 'models/Company')),
      Migration: require(path.join(REPO, 'models/Migration')),
      IntegrationModule: require(path.join(REPO, 'models/integrationModel')),
      InvestmentTracker: require(path.join(REPO, 'models/investmentTrackerModel'))
    });
    return { sent, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/** A company row as Company.create writes it: companyId, never _type. */
const companyRow = (over = {}) => ({
  companyId: 'company_real_1',
  CompanyName: 'Real Co',
  CompanyType: 'startup',
  ...over
});

const migrationRow = (over = {}) => ({
  name: '001-initial',
  description: 'initial migration',
  applied: false,
  _type: 'migration',
  ...over
});

const integrationRow = (over = {}) => ({
  IntegrationID: 'int_1',
  ToolName: 'Slack',
  Description: 'chat',
  _type: 'integration_module',
  ...over
});

const trackerRow = (over = {}) => ({
  TrackID: 'trk_1',
  Company: 'Some Portfolio Co',
  EquityPercentage: 12.5,
  CurrentValue: 1000000,
  _type: 'investment_tracker',
  ...over
});

describe('Issue #1636 item 3 (mirror) — the three secondary models exclude Company rows', () => {
  // ========================================================================
  // The premise. If these stop holding, every assertion below tests nothing.
  // ========================================================================
  describe('the premise', () => {
    it('all three secondary models query the same companies table Company does', async () => {
      const { sent } = await withCapturedQueries([], async (m) => {
        await m.Company.find({});
        await m.Migration.getPending();
        await m.IntegrationModule.find({});
        await m.InvestmentTracker.find({});
      });

      expect(sent.length).toBeGreaterThanOrEqual(4);
      expect(sent.every((s) => s.table === 'companies')).toBe(true);
    });

    it('each secondary model DOES send its _type term — which is why it looks protected', async () => {
      const { sent } = await withCapturedQueries([], async (m) => {
        await m.Migration.getPending();
        await m.IntegrationModule.find({});
        await m.InvestmentTracker.find({});
      });

      expect(sent[0].filter._type).toBe('migration');
      expect(sent[1].filter._type).toBe('integration_module');
      expect(sent[2].filter._type).toBe('investment_tracker');
    });

    it('but a _type term excludes nothing at the transport, so only a guard can work', async () => {
      // The load-bearing fact behind this whole fix, asserted rather than cited:
      // the term is sent, and the foreign row still arrives from transport.
      // ZeroDB cannot filter inside row_data, and the stub reproduces that.
      const { sent } = await withCapturedQueries(
        [companyRow(), migrationRow()],
        async (m) => m.Migration.getPending()
      );

      expect(sent[0].filter._type).toBe('migration');
      expect(sent[0].filter.companyId).toBeUndefined();
    });
  });

  // ========================================================================
  // Migration
  // ========================================================================
  describe('Migration excludes Company rows', () => {
    it('getPending does not hand a company to a migration runner', async () => {
      // The sharpest consequence on this side: a migration runner acts on this
      // list. Reproduced on main at 76f46194 returning ['company_real_1', …].
      const { result } = await withCapturedQueries(
        [companyRow(), migrationRow({ applied: false })],
        async (m) => m.Migration.getPending()
      );

      expect(result.map((r) => r.name)).toEqual(['001-initial']);
      expect(result.some((r) => r.companyId)).toBe(false);
      expect(result).toHaveLength(1);
    });

    it('getApplied excludes Company rows', async () => {
      const { result } = await withCapturedQueries(
        [companyRow(), migrationRow({ applied: true })],
        async (m) => m.Migration.getApplied()
      );

      expect(result.some((r) => r.companyId)).toBe(false);
      expect(result).toHaveLength(1);
    });

    it('getWithErrors excludes Company rows', async () => {
      const { result } = await withCapturedQueries(
        [
          companyRow({ error: { message: 'not a migration error' } }),
          migrationRow({ error: { message: 'real failure' } })
        ],
        async (m) => m.Migration.getWithErrors()
      );

      expect(result.map((r) => r.error.message)).toEqual(['real failure']);
    });

    it('findByName refuses a Company row that happens to carry a colliding name', async () => {
      // This is why the predicate needs the ABSENCE of companyId and not just
      // the presence of `name`: `name` is not unique to this model's rows.
      const { result } = await withCapturedQueries(
        [companyRow({ name: '001-initial' })],
        async (m) => m.Migration.findByName('001-initial')
      );

      expect(result).toBeNull();
    });

    it('find() and findOne() exclude Company rows', async () => {
      const { result: listed } = await withCapturedQueries(
        [companyRow(), migrationRow()],
        async (m) => m.Migration.find({})
      );
      const { result: one } = await withCapturedQueries(
        [companyRow()],
        async (m) => m.Migration.findOne({})
      );

      expect(listed.some((r) => r.companyId)).toBe(false);
      expect(one).toBeNull();
    });
  });

  // ========================================================================
  // integrationModel
  // ========================================================================
  describe('IntegrationModule excludes Company rows', () => {
    it('find({}) does not list a company as an integration module', async () => {
      // Reproduced on main at 76f46194 returning ['company_real_1', …].
      const { result } = await withCapturedQueries(
        [companyRow(), integrationRow()],
        async (m) => m.IntegrationModule.find({})
      );

      expect(result.map((r) => r.IntegrationID)).toEqual(['int_1']);
      expect(result.some((r) => r.companyId)).toBe(false);
      expect(result).toHaveLength(1);
    });

    it('findByToolName excludes Company rows', async () => {
      const { result } = await withCapturedQueries(
        [companyRow({ ToolName: 'Slack' }), integrationRow()],
        async (m) => m.IntegrationModule.findByToolName('Slack')
      );

      expect(result.some((r) => r.companyId)).toBe(false);
    });

    it('findByIntegrationId refuses a Company row', async () => {
      const { result } = await withCapturedQueries(
        [companyRow({ IntegrationID: undefined })],
        async (m) => m.IntegrationModule.findByIntegrationId('int_1')
      );

      expect(result).toBeNull();
    });

    it('create does not report a false duplicate because of a Company row', async () => {
      // `create` refuses when `findByIntegrationId` finds anything, so an
      // unguarded read there turns a company row into a spurious 11000
      // duplicate-key error on a perfectly valid new integration.
      const { result } = await withCapturedQueries(
        [companyRow()],
        async (m) => m.IntegrationModule.findByIntegrationId('int_new')
      );

      expect(result).toBeNull();
    });
  });

  // ========================================================================
  // investmentTrackerModel
  // ========================================================================
  describe('InvestmentTracker excludes Company rows', () => {
    it('find({}) does not list a company as a tracked investment', async () => {
      const { result } = await withCapturedQueries(
        [companyRow(), trackerRow()],
        async (m) => m.InvestmentTracker.find({})
      );

      expect(result.map((r) => r.TrackID)).toEqual(['trk_1']);
      expect(result.some((r) => r.companyId)).toBe(false);
    });

    it('portfolio value aggregates do not sum a Company row', async () => {
      // These sum over whatever `find` returned, so a leaked row corrupts a
      // NUMBER rather than merely showing up in a list — the one place on this
      // side where the leak is silent rather than visible.
      const { result } = await withCapturedQueries(
        [companyRow({ CurrentValue: 999999999 }), trackerRow()],
        async (m) => m.InvestmentTracker.getTotalPortfolioValue()
      );

      expect(result).toBe(1000000);
    });

    it('equity aggregates do not include a Company row', async () => {
      const { result } = await withCapturedQueries(
        [companyRow({ EquityPercentage: 99 }), trackerRow()],
        async (m) => m.InvestmentTracker.getTotalEquityPercentage()
      );

      expect(result).toBe(12.5);
    });

    it('findByTrackId refuses a Company row', async () => {
      const { result } = await withCapturedQueries(
        [companyRow()],
        async (m) => m.InvestmentTracker.findByTrackId('trk_1')
      );

      expect(result).toBeNull();
    });
  });

  // ========================================================================
  // findById — a gap no behavioural test would have found
  // ========================================================================
  describe('findById on each secondary model', () => {
    it('refuses a Company row rather than resolving it as a foreign type', async () => {
      // `findById` was absent from all three object literals, so it arrived
      // from `...baseModel` PRE-BOUND and unguarded. Nothing in the product
      // calls these today, so a purely behavioural suite would have passed with
      // the gap open — it was found by inspecting the exported functions (the
      // next test), and is pinned behaviourally here too.
      for (const model of ['Migration', 'IntegrationModule', 'InvestmentTracker']) {
        // eslint-disable-next-line no-await-in-loop
        const { result } = await withCapturedQueries(
          [companyRow()],
          async (m) => m[model].findById('company_real_1')
        );

        expect(result).toBeNull();
      }
    });

    it('is this model\'s own wrapper, not a pre-bound base method', () => {
      const models = {
        Migration: require(path.join(REPO, 'models/Migration')),
        IntegrationModule: require(path.join(REPO, 'models/integrationModel')),
        InvestmentTracker: require(path.join(REPO, 'models/investmentTrackerModel'))
      };

      for (const [name, model] of Object.entries(models)) {
        for (const method of ['find', 'findOne', 'findById']) {
          // A bound function's `name` is prefixed "bound ". Every read guarded
          // here must be the model's own wrapper, so none should be.
          expect(`${name}.${method}: ${model[method].name}`).not.toMatch(/bound /);
        }
      }
    });
  });

  // ========================================================================
  // Anti-vacuity. A guard that drops everything is worse than the leak.
  // ========================================================================
  describe('the guards do not fail closed or throw', () => {
    it('a genuine row of each type still comes back', async () => {
      const { result: mig } = await withCapturedQueries(
        [migrationRow()],
        async (m) => m.Migration.getPending()
      );
      const { result: itg } = await withCapturedQueries(
        [integrationRow()],
        async (m) => m.IntegrationModule.find({})
      );
      const { result: trk } = await withCapturedQueries(
        [trackerRow()],
        async (m) => m.InvestmentTracker.find({})
      );

      expect(mig).toHaveLength(1);
      expect(itg).toHaveLength(1);
      expect(trk).toHaveLength(1);
    });

    it('a legacy row with no _type at all still comes back', async () => {
      // The reason the predicates key on field presence rather than on the
      // `_type` value: no migration is needed, so existing rows are correct
      // immediately. If this returned empty, the fix would have broken the
      // migration runner outright.
      const { result } = await withCapturedQueries(
        [migrationRow({ _type: undefined })],
        async (m) => m.Migration.getPending()
      );

      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('001-initial');
    });

    it('null, undefined and non-object rows are skipped, not thrown on', async () => {
      const junk = [null, undefined, 'a string', 42, integrationRow()];
      const { result } = await withCapturedQueries(
        junk,
        async (m) => m.IntegrationModule.find({})
      );

      expect(result).toHaveLength(1);
      expect(result[0].IntegrationID).toBe('int_1');
    });

    it('a non-array transport response yields [] rather than throwing', async () => {
      const { result } = await withCapturedQueries(
        null,
        async (m) => m.Migration.getPending()
      );

      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(0);
    });

    it('countDocuments agrees with the guarded list beside it', async () => {
      const rows = [companyRow(), integrationRow()];
      const { result: listed } = await withCapturedQueries(
        rows,
        async (m) => m.IntegrationModule.find({})
      );
      const { result: counted } = await withCapturedQueries(
        rows,
        async (m) => m.IntegrationModule.countDocuments({})
      );

      expect(listed).toHaveLength(1);
      expect(counted).toBe(1);
    });
  });

  // ========================================================================
  // The Company side stays fixed. This change must not regress PR #1653.
  // ========================================================================
  describe('PR #1653\'s Company-side guard is unaffected', () => {
    it('Company.find still excludes all three foreign row types', async () => {
      const { result } = await withCapturedQueries(
        [companyRow(), migrationRow(), integrationRow(), trackerRow()],
        async (m) => m.Company.find({})
      );

      expect(result.map((r) => r.companyId)).toEqual(['company_real_1']);
      expect(result).toHaveLength(1);
    });
  });
});
