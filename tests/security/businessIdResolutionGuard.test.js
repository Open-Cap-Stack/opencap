'use strict';

/**
 * Business-id resolution guard (#964)
 *
 * WHY THIS EXISTS
 *
 * A third systemic bug class, orthogonal to the two company-scoping ones:
 * services generate a human-readable, prefixed business id (TERM-2026-1234,
 * WF-XXXXXXXX, SIG-XXXXXXXX…), return it to the client as the record's primary
 * identifier, document it as such — and then pass it straight back into
 * databaseAdapter.findById, which only ever matched `_id` or `row_id`. Neither
 * column holds the business id, so every single-record read/write through the
 * documented identifier 404'd for EVERY caller, regardless of role or company.
 *
 * Functional break, not a security gap — and it has recurred independently at
 * least five times in different subsystems (#469, #829, #844, #961, #963),
 * which is what makes it a guard candidate rather than five bug fixes.
 *
 * WHY IT IS BEHAVIOURAL, NOT STATIC
 *
 * The issue's own filing contains the reason a static check cannot work:
 * `equityGrantController.js` appears in the "calls findById" grep but is a
 * known-GOOD example, because it resolves the id first via resolveGrantId().
 * A "calls findById" assertion would flag correct code as broken — the same
 * failure that killed the first draft of the companyId route guard, where
 * grepping handler source for /companyId/ flagged 433 of 560 routes including
 * the best-written fixes, because they delegate through helpers.
 *
 * So this guard asserts the PROPERTY the issue actually cares about: given the
 * business id the API returns, a single-record lookup resolves the record. That
 * holds whether the fix is inline, via a resolver, or via a field-filter update
 * like safeController's updateOne({ safeId }).
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * The seeded row's business id is deliberately DIFFERENT from its row_id and
 * _id. If a future change made findById match on row_id only, these tests fail,
 * because the lookup key here can never be the internal one. A guard whose
 * fixture let both ids coincide would pass without proving anything.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
// The adapter's _ensureInitialized needs a token even though zerodbService is
// mocked below. Without one, all 18 cases throw inside initialization BEFORE
// reaching an assertion — which is indistinguishable from a real break, and is
// exactly the vacuous-outcome failure mode this guard exists to avoid. A dummy
// value is safe: every call that would use it is stubbed.
process.env.AINATIVE_API_TOKEN = process.env.AINATIVE_API_TOKEN || 'guard-test-token';
process.env.ZERODB_API_KEY = process.env.ZERODB_API_KEY || 'guard-test-token';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn(async () => true),
  isInitialized: jest.fn(() => true),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  insertRow: jest.fn(),
}));

const fs = require('fs');
const path = require('path');

const zerodbService = require('../../services/zerodbService');
const databaseAdapter = require('../../services/databaseAdapter');

// The internal key and the business id are deliberately distinct — that gap IS
// the bug, and a fixture where they coincide would prove nothing.
const INTERNAL_ROW_ID = '9f1c0e2a-0000-4000-8000-aaaaaaaaaaaa';
const INTERNAL_UNDERSCORE_ID = '9f1c0e2a-0000-4000-8000-bbbbbbbbbbbb';

/**
 * Each model paired with the business-id field its service generates and
 * returns to clients, and a realistic prefixed value. These are the shapes
 * named in #961, #963 and #964's spot-checks.
 */
const CASES = [
  ['Termination', 'terminationId', 'TERM-2026-4821'],
  ['WaterfallAnalysis', 'analysisId', 'WF-A1B2C3D4'],
  ['DigitalSignature', 'signatureId', 'SIG-11223344'],
  ['InvestorRights', 'rightId', 'RIGHT-99887766'],
  ['TenderOffer', 'offerId', 'TO-55667788'],
  ['Subscription', 'subscriptionId', 'SUB-12345678'],
  ['SubscriptionPlan', 'planId', 'PLAN-ABCDEF01'],
  ['ReportTemplate', 'templateId', 'TPL-DEADBEEF'],
  // #1200: three more subsystems hit the identical break because the map is a
  // fixed list and these models were never swept into it. DocumentTemplate and
  // DocumentVersion are the two with live findById* callers (every single-record
  // op in documentTemplateService / documentVersionService), so they are the
  // ones whose resolution is asserted behaviourally here.
  ['DocumentTemplate', 'templateId', 'TMPL-1764100000000-AB12CD'],
  ['DocumentVersion', 'versionId', 'DV-1A2B3C4D'],
];

/**
 * Make zerodbService.queryTable behave like the real thing for one seeded row:
 * it answers only when the filter matches a field the row actually carries.
 */
function seedRow(model, field, businessId) {
  const row = {
    _id: INTERNAL_UNDERSCORE_ID,
    row_id: INTERNAL_ROW_ID,
    [field]: businessId,
    companyId: 'guard-co',
    name: 'SEEDED_ROW',
  };

  zerodbService.queryTable.mockImplementation(async (_table, opts) => {
    const filter = opts?.filter || {};
    const keys = Object.keys(filter);
    if (keys.length === 0) return { data: [{ row_id: row.row_id, row_data: row }] };
    const matches = keys.every((k) => String(row[k]) === String(filter[k]));
    return { data: matches ? [{ row_id: row.row_id, row_data: row }] : [] };
  });

  return row;
}

describe('Business-id resolution guard (#964)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
    zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });
  });

  describe('findById resolves the id the API actually returns', () => {
    it.each(CASES)('%s resolves by its %s', async (model, field, businessId) => {
      seedRow(model, field, businessId);

      const found = await databaseAdapter.findById(model, businessId);

      expect(found).not.toBeNull();
      expect(found[field]).toBe(businessId);
    });

    it('still resolves by the internal row_id', async () => {
      seedRow('Termination', 'terminationId', 'TERM-2026-4821');

      const found = await databaseAdapter.findById('Termination', INTERNAL_ROW_ID);

      expect(found).not.toBeNull();
      expect(found.row_id).toBe(INTERNAL_ROW_ID);
    });

    it('still resolves by the internal _id', async () => {
      seedRow('Termination', 'terminationId', 'TERM-2026-4821');

      const found = await databaseAdapter.findById('Termination', INTERNAL_UNDERSCORE_ID);

      expect(found).not.toBeNull();
    });

    it('returns null for an id that matches nothing', async () => {
      seedRow('Termination', 'terminationId', 'TERM-2026-4821');

      const found = await databaseAdapter.findById('Termination', 'TERM-0000-0000');

      expect(found).toBeNull();
    });

    // ZeroDB substring-matches string fields, and prefixed business ids are
    // exactly the shape that collides: TERM-2026-1 would otherwise match
    // TERM-2026-4821. An exact-match check is what prevents resolving the
    // WRONG record, which for a delete would be destructive.
    it('refuses a partial business id rather than resolving the wrong row', async () => {
      seedRow('Termination', 'terminationId', 'TERM-2026-4821');
      // Simulate ZeroDB's substring behaviour: a prefix query still returns the row.
      zerodbService.queryTable.mockImplementation(async (_t, opts) => {
        const f = opts?.filter || {};
        if (f.terminationId && 'TERM-2026-4821'.startsWith(f.terminationId)) {
          return { data: [{ row_id: INTERNAL_ROW_ID, row_data: {
            _id: INTERNAL_UNDERSCORE_ID, row_id: INTERNAL_ROW_ID,
            terminationId: 'TERM-2026-4821',
          } }] };
        }
        return { data: [] };
      });

      const found = await databaseAdapter.findById('Termination', 'TERM-2026-4');

      expect(found).toBeNull();
    });

    it('does not invent a business-id lookup for models that have none', async () => {
      // An unmapped model must behave exactly as before: _id/row_id only.
      seedRow('SomeUnmappedModel', 'weirdId', 'WEIRD-1');

      const found = await databaseAdapter.findById('SomeUnmappedModel', 'WEIRD-1');

      expect(found).toBeNull();
    });
  });

  describe('findByIdAndUpdate resolves the business id', () => {
    it('writes by the row internal key, not the business id', async () => {
      seedRow('Termination', 'terminationId', 'TERM-2026-4821');
      // The internal-column attempts miss; only the resolved write succeeds.
      zerodbService.updateRows
        .mockResolvedValueOnce({ modified_count: 0 })
        .mockResolvedValueOnce({ modified_count: 0 })
        .mockResolvedValueOnce({ modified_count: 1 });

      const result = await databaseAdapter.findByIdAndUpdate(
        'Termination', 'TERM-2026-4821', { status: 'extended' }
      );

      // #1452 (PR #1459) deliberately changed findByIdAndUpdate to return the
      // updated ROW rather than ZeroDB's `{ modified_count }` object, and to
      // honour `{ new: true }` — a correct fix, since the docstring had always
      // promised "Updated document". This guard still asserted the old count
      // contract, so it began failing on a change that IMPROVED the thing it
      // guards, and PR #1459 did not update it.
      //
      // The property this test exists for is the FILTER (write by the internal
      // key, never the prefixed business id), not the return shape. So assert
      // the row came back and leave the shape to #1452's own tests — re-pinning
      // it here would just recreate the coupling that broke.
      expect(result).toBeTruthy();
      expect(result.terminationId).toBe('TERM-2026-4821');

      // The successful write must target an internal key, never the prefixed
      // business id — ZeroDB would substring-match that.
      const lastFilter = zerodbService.updateRows.mock.calls.at(-1)[1].filter;
      expect([INTERNAL_ROW_ID, INTERNAL_UNDERSCORE_ID]).toContain(
        lastFilter.row_id || lastFilter._id
      );
    });

    it('still refuses a falsy id outright (#818)', async () => {
      await expect(databaseAdapter.findByIdAndUpdate('Termination', '', {}))
        .rejects.toThrow(/no id/i);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });
  });

  describe('findByIdAndDelete resolves the business id', () => {
    it('deletes by the row internal key, not the business id', async () => {
      seedRow('Termination', 'terminationId', 'TERM-2026-4821');
      zerodbService.deleteRows
        .mockResolvedValueOnce({ deleted_count: 0 })
        .mockResolvedValueOnce({ deleted_count: 0 })
        .mockResolvedValueOnce({ deleted_count: 1 });

      const result = await databaseAdapter.findByIdAndDelete('Termination', 'TERM-2026-4821');

      expect(result.deleted_count).toBe(1);
      const lastFilter = zerodbService.deleteRows.mock.calls.at(-1)[1].filter;
      expect([INTERNAL_ROW_ID, INTERNAL_UNDERSCORE_ID]).toContain(
        lastFilter.row_id || lastFilter._id
      );
    });

    it('still refuses a falsy id outright (#818 was a real data-loss incident)', async () => {
      await expect(databaseAdapter.findByIdAndDelete('Termination', null))
        .rejects.toThrow(/no id/i);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });

  /**
   * #1200: the map is a FIXED LIST, and that is the actual root cause of the
   * recurrence. #964 added ReportTemplate and ReportCategory but not ReportShare
   * (#961 reopened it); then DocumentTemplate and DocumentVersion turned up the
   * same way. Enumerating cases by hand means the seventh instance lands the
   * same way as the sixth.
   *
   * So this derives the expectation from the SOURCE OF TRUTH — the models that
   * mint a prefixed business id — and requires the map to cover every one whose
   * id actually flows into a findById* call. It is not a "calls findById" grep
   * of handler source (the approach the file header explains cannot work); it
   * pairs a generator in models/ with a literal `findById*('<Model>'` call site,
   * both of which are unambiguous.
   */
  describe('the map covers every model whose business id reaches findById* (#1200)', () => {
    const repoRoot = path.join(__dirname, '..', '..');

    /** Models that mint their own prefixed business id, e.g. data.fooId = `FOO-...` */
    function modelsMintingBusinessIds() {
      const dir = path.join(repoRoot, 'models');
      const found = [];
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(dir, file), 'utf8');
        // `data.someId = ` + a template literal opening with an uppercase prefix.
        const m = src.match(/data\.([a-zA-Z]+I[dD]) = `[A-Z]/);
        if (m) found.push({ model: path.basename(file, '.js'), field: m[1] });
      }
      return found;
    }

    /** Does any service/controller pass an id into findById* for this model? */
    function hasByIdCallSite(model) {
      const needle = new RegExp(`findById[A-Za-z]*\\(\\s*\\n?\\s*'${model}'`);
      for (const sub of ['services', 'controllers']) {
        const dir = path.join(repoRoot, sub);
        for (const file of fs.readdirSync(dir)) {
          if (!file.endsWith('.js')) continue;
          if (needle.test(fs.readFileSync(path.join(dir, file), 'utf8'))) return true;
        }
      }
      return false;
    }

    it('finds the generators at all, so the scan cannot pass vacuously', () => {
      const minting = modelsMintingBusinessIds();
      // If the regex ever stops matching, every assertion below becomes a no-op.
      expect(minting.length).toBeGreaterThanOrEqual(8);
      expect(minting.map((m) => m.model)).toContain('DocumentTemplate');
    });

    it('leaves no business-id model with a findById* caller out of the map', () => {
      const uncovered = modelsMintingBusinessIds()
        .filter(({ model }) => hasByIdCallSite(model))
        .filter(({ model, field }) => databaseAdapter._businessIdField(model) !== field)
        .map(({ model, field }) => `${model}: '${field}'`);

      // A failure here is the #1200 bug recurring: a model whose documented
      // client-facing id 404s on every single-record read/write.
      expect(uncovered).toEqual([]);
    });
  });

  describe('the fixture itself cannot make this pass vacuously', () => {
    it('keeps the business id distinct from both internal ids', () => {
      // If these ever coincide, every test above passes without proving the
      // business-id path works at all.
      for (const [, , businessId] of CASES) {
        expect(businessId).not.toBe(INTERNAL_ROW_ID);
        expect(businessId).not.toBe(INTERNAL_UNDERSCORE_ID);
      }
    });
  });
});
