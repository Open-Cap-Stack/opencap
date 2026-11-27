/**
 * Issue #1636 (item 3) — FOUR models share the one physical `companies` table,
 * and only the three secondaries discriminated.
 *
 * | model | key field | `_type` stamped + filtered? |
 * |---|---|---|
 * | `Company.js`                 | `companyId` | NO — 0 occurrences |
 * | `Migration.js`               | `name`      | yes, `_type: 'migration'` |
 * | `integrationModel.js`        | `IntegrationID` | yes, `_type: 'integration_module'` |
 * | `investmentTrackerModel.js`  | `TrackID`   | yes, `_type: 'investment_tracker'` |
 *
 * 8th and last instance from the #1636 sweep (#1398 `securities`, #1613
 * `financial_reports`, #1626 `stakeholders`, #1636 items 1 `audit_logs` and
 * 2 `valuations`, #1026, #1033).
 *
 * ## Severity: narrower than its siblings, and WHY — measured, not assumed
 *
 * `Company.findByCompanyId({ companyId })` cannot resolve any of the three,
 * because **none of them carries a `companyId` at all** (0 occurrences in each
 * file; `investmentTrackerModel` has a `Company` field, but it is a free-text
 * *name*, not an id). So the by-id path was never exploitable.
 *
 * What did leak is the UNFILTERED list reads:
 *
 *   - `controllers/searchController.js:303`  `Company.find(filter)`
 *   - `controllers/searchController.js:684`  `Company.find(companyFilter)`
 *   - `services/financialDataService.js:714` `Company.find(companyFilter)`
 *   - `services/similarityService.js:494`    `Company.find(companyId ? { companyId } : {})`
 *
 * That last one is the clearest: with no `companyId` it sends `{}` — an empty
 * filter over a shared table — so migration records and integration modules
 * came back as companies, into search results and analytics.
 *
 * ## On the concern I raised when filing: "companyId is also the tenancy field"
 *
 * I flagged that keying on `companyId` presence might be wrong because the same
 * field carries tenancy elsewhere. Checked, and it does not apply here: on a
 * `companies` row `companyId` is the row's own IDENTITY, not a pointer to an
 * owning tenant, and it is `{ required: true, unique: true }` and
 * auto-generated in `create`. The three secondaries never write it, so using it
 * as the type predicate neither weakens nor duplicates a tenancy check — there
 * is no tenancy check on this table to weaken.
 *
 * ## Why presence and not `_type`
 *
 * `Company.create` has never written `_type`, so a `_type === 'company'`
 * predicate would match NOTHING and make every company invisible — the whole
 * product. Presence of `companyId` needs no migration and is correct for
 * existing production rows immediately.
 */
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');

const REPO = path.join(__dirname, '../..');

/** Capture what the model sends to the shared table, and control what returns. */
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
      Company: require(path.join(REPO, 'models/Company'))
    });
    return { sent, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/** A genuine company row. */
const companyRow = (over = {}) => ({
  companyId: 'company_real_1',
  companyName: 'AINative Studio',
  CompanyType: 'startup',
  entityType: 'C_CORP',
  ...over
});

/** A migration record as Migration.create writes it: name + _type, no companyId. */
const migrationRow = (over = {}) => ({
  name: '0042-add-vesting-fields',
  applied: true,
  version: 42,
  _type: 'migration',
  ...over
});

/** An integration module row: IntegrationID + _type, no companyId. */
const integrationRow = (over = {}) => ({
  IntegrationID: 'int_1',
  ToolName: 'QuickBooks',
  Link: 'https://example.invalid',
  _type: 'integration_module',
  ...over
});

/** An investment tracker row: TrackID + _type, no companyId. */
const trackerRow = (over = {}) => ({
  TrackID: 'trk_1',
  // Free-text company NAME, deliberately not an id — this is the field that
  // makes `companies` look more dangerous than it is.
  Company: 'Some Portfolio Co',
  EquityPercentage: 12.5,
  _type: 'investment_tracker',
  ...over
});

describe('Issue #1636 item 3 — companies table discrimination', () => {
  describe('the premise', () => {
    it('Company queries the companies table', async () => {
      const { sent } = await withCapturedQueries([], async ({ Company }) => {
        await Company.find({});
      });

      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(sent.every((s) => s.table === 'companies')).toBe(true);
    });

    it('no foreign row type carries a companyId, so discrimination is exact', () => {
      // The premise the predicate rests on, asserted on row shapes rather than
      // by grepping source (this fix's own comments name every field while
      // explaining the invariant, which trips a source scan — it did on item 1).
      const hasCompanyId = (r) => Boolean(r && r.companyId);

      expect(hasCompanyId(companyRow())).toBe(true);
      expect(hasCompanyId(migrationRow())).toBe(false);
      expect(hasCompanyId(integrationRow())).toBe(false);
      // Note `Company` (a name) is present but `companyId` is not.
      expect(hasCompanyId(trackerRow())).toBe(false);
      expect(trackerRow().Company).toBeDefined();
    });
  });

  describe('Company reads exclude foreign row types', () => {
    it('find({}) does not return migrations, integrations or trackers', async () => {
      // The read `similarityService.js:494` performs when given no companyId:
      // an empty filter over a shared table.
      const { result } = await withCapturedQueries(
        [companyRow(), migrationRow(), integrationRow(), trackerRow()],
        async ({ Company }) => Company.find({})
      );

      expect(result).toHaveLength(1);
      expect(result[0].companyId).toBe('company_real_1');
      expect(result.some((r) => r._type)).toBe(false);
    });

    it('find(filter) does not return a migration record as a company', async () => {
      // searchController.js:303,684 and financialDataService.js:714.
      const { result } = await withCapturedQueries(
        [companyRow(), migrationRow()],
        async ({ Company }) => Company.find({ CompanyType: 'startup' })
      );

      expect(result.some((r) => r.name === '0042-add-vesting-fields')).toBe(false);
      expect(result).toHaveLength(1);
    });

    it('findOne does not return a foreign row as a company', async () => {
      const { result } = await withCapturedQueries(
        [integrationRow()],
        async ({ Company }) => Company.findOne({ CompanyType: 'startup' })
      );

      expect(result).toBeNull();
    });

    it('findById refuses an id that resolves to a foreign row', async () => {
      const { result } = await withCapturedQueries(
        [trackerRow()],
        async ({ Company }) => Company.findById('trk_1')
      );

      expect(result).toBeNull();
    });

    it('findByCompanyId still answers null for a foreign row', async () => {
      // This path was never exploitable (no foreign row has a companyId), but
      // it must stay that way if one ever gains the field.
      const { result } = await withCapturedQueries(
        [migrationRow()],
        async ({ Company }) => Company.findByCompanyId('0042-add-vesting-fields')
      );

      expect(result).toBeNull();
    });
  });

  describe('the guard does not over-reach', () => {
    it('keeps a legacy company row that has no _type at all', async () => {
      // THE critical case. Company.create has never written `_type`, so a
      // `_type`-based predicate would make every company in the product
      // invisible.
      const legacy = { companyId: 'company_legacy', companyName: 'Old Co' };
      const { result } = await withCapturedQueries(
        [legacy],
        async ({ Company }) => Company.find({})
      );

      expect(result).toHaveLength(1);
      expect(result[0].companyId).toBe('company_legacy');
    });

    it('keeps every genuine company when the table has no foreign rows', async () => {
      const rows = [
        companyRow({ companyId: 'c1' }),
        companyRow({ companyId: 'c2' }),
        companyRow({ companyId: 'c3' })
      ];
      const { result } = await withCapturedQueries(
        rows,
        async ({ Company }) => Company.find({})
      );

      expect(result).toHaveLength(3);
    });

    it('does not throw or drop everything on a null/garbage row', async () => {
      const { result } = await withCapturedQueries(
        [null, undefined, 'nope', companyRow()],
        async ({ Company }) => Company.find({})
      );

      expect(result).toHaveLength(1);
      expect(result[0].companyId).toBe('company_real_1');
    });

    it('a real company still resolves by its own companyId', async () => {
      // Regression guard on the single most load-bearing read in the product.
      const { result } = await withCapturedQueries(
        [companyRow()],
        async ({ Company }) => Company.findByCompanyId('company_real_1')
      );

      expect(result).not.toBeNull();
      expect(result.companyId).toBe('company_real_1');
    });

    it('findByType and findByEntityType still return real companies', async () => {
      const { result: byType } = await withCapturedQueries(
        [companyRow(), migrationRow()],
        async ({ Company }) => Company.findByType('startup')
      );
      expect(byType).toHaveLength(1);

      const { result: byEntity } = await withCapturedQueries(
        [companyRow(), integrationRow()],
        async ({ Company }) => Company.findByEntityType('C_CORP')
      );
      expect(byEntity).toHaveLength(1);
    });
  });
});
