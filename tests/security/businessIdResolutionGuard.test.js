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
 * Issue #1748: THIS LIST USED TO BE HAND-MAINTAINED, AND THAT WAS THE BUG.
 *
 * This guard exists for the "model mints a prefixed business id, is absent from
 * `_businessIdField`, so its own by-id endpoints resolve to nothing" family —
 * and it stayed GREEN through #1200, #1696 and #1748, three further
 * recurrences of exactly that.
 *
 * The cause is structural rather than an oversight: a hand-written case list
 * guarding a hand-written map inherits the map's exact weakness. A model
 * missing from BOTH is invisible to the guard by construction, and a model
 * present in the map but absent here is simply never exercised. Measured when
 * this was changed: 23 map entries, 10 listed cases, 40 models with live
 * `findById*` callers — so 9 mapped-and-called models were untested, including
 * `EquityPlanReport`, whose absence was #1696.
 *
 * The case set is now DERIVED from the map by parsing `databaseAdapter.js`, so
 * every entry is behaviourally exercised and a new entry cannot be added
 * without being covered. `PREFIXES` only supplies a realistic minted value per
 * field; a field with no entry falls back to a generic prefixed shape, so an
 * unknown field is still tested rather than silently skipped.
 *
 * Parsing the source rather than calling `_businessIdField` per candidate model
 * is deliberate: calling it requires knowing the model names already, which is
 * the thing being derived.
 */
const ADAPTER_SRC = fs.readFileSync(
  path.join(__dirname, '..', '..', 'services', 'databaseAdapter.js'),
  'utf8'
);

/** Realistic minted values, keyed by business-id field. */
const PREFIXES = {
  terminationId: 'TERM-2026-4821',
  analysisId: 'WF-A1B2C3D4',
  signatureId: 'SIG-11223344',
  rightId: 'RIGHT-99887766',
  offerId: 'TO-55667788',
  submissionId: 'TS-11AA22BB',
  subscriptionId: 'SUB-12345678',
  planId: 'PLAN-ABCDEF01',
  scheduleId: 'VS-77665544',
  documentId: 'TAXDOC-2026-0001',
  activityId: 'ACT-1A2B3C4D',
  notificationId: 'NOTIF-1A2B3C4D',
  communicationId: 'INVCOM-1764100000000-AB12',
  messageId: 'BM-1A2B3C4D',
  trackingId: 'ET-1A2B3C4D',
  templateId: 'TPL-DEADBEEF',
  categoryId: 'CAT-1A2B3C4D',
  shareId: 'SHR-1A2B3C4D',
  grantId: 'GRANT-1764100000000-AB12',
  safeId: 'SAFE-1A2B3C4D',
  versionId: 'DV-1A2B3C4D',
  reportId: 'RPT-1764100000000-AB12CD',
  webhookId: 'WH-ABCD1234',
  deliveryId: 'DEL-ABCD1234',
  // #2173: the exact id measured 404ing in production.
  resolutionId: 'RES-9865D0EF',
};

function deriveCasesFromMap() {
  const block = ADAPTER_SRC.match(
    /_businessIdField\(modelName\)\s*\{\s*const map = \{([\s\S]*?)\n {4}\};/
  );
  if (!block) {
    throw new Error(
      "businessIdResolutionGuard: could not locate _businessIdField's map in "
      + 'services/databaseAdapter.js. Failing loudly rather than deriving zero '
      + 'cases — a guard that cannot read its own input must not look like a pass.'
    );
  }
  return [...block[1].matchAll(/^\s*(\w+):\s*'(\w+)',/gm)].map(([, model, field]) => [
    model,
    field,
    PREFIXES[field] || `${field.toUpperCase()}-GENERATED-0001`,
  ]);
}

const CASES = deriveCasesFromMap();

/**
 * Issue #1748: a floor, because the parse above is now the single point of
 * failure. A regex that silently stops matching yields zero cases and a GREEN
 * suite — the worst possible outcome for a ratchet, and the same shape as
 * #1697's sourcemap false-positive: a checker that cannot check must fail, not
 * pass. Set below the count at the time of writing (25) so that legitimately
 * REMOVING a map entry does not fail this, while a broken parse does.
 */
const MIN_EXPECTED_CASES = 20;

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

  /**
   * Issue #1748: the derivation itself must be verifiable, or the whole suite
   * can go vacuous without anyone noticing.
   */
  describe('the derivation of the case set (#1748)', () => {
    it('derived a plausible number of cases, so a broken parse cannot pass as green', () => {
      expect(CASES.length).toBeGreaterThanOrEqual(MIN_EXPECTED_CASES);
    });

    it('every derived case names a real model and a real field', () => {
      for (const [model, field, value] of CASES) {
        expect(typeof model).toBe('string');
        expect(model.length).toBeGreaterThan(0);
        expect(databaseAdapter._businessIdField(model)).toBe(field);
        expect(typeof value).toBe('string');
        expect(value.length).toBeGreaterThan(0);
      }
    });

    it('covers every entry in the map, with none skipped', () => {
      // The property that makes this guard stop inheriting the map's fixed-list
      // weakness: the case set IS the map, not a subset someone maintained.
      const block = ADAPTER_SRC.match(
        /_businessIdField\(modelName\)\s*\{\s*const map = \{([\s\S]*?)\n {4}\};/
      );
      const inMap = [...block[1].matchAll(/^\s*(\w+):\s*'(\w+)',/gm)].map((m) => m[1]);
      expect(CASES.map(([m]) => m).sort()).toEqual([...inMap].sort());
    });

    it('includes the models whose absence from the CASES list was #1696 and #1748', () => {
      // Named explicitly so a future refactor that reintroduces a hand-written
      // subset fails on the exact models that proved the gap was real.
      const covered = CASES.map(([m]) => m);
      expect(covered).toContain('EquityPlanReport');  // #1696
      expect(covered).toContain('Webhook');           // #1748
      expect(covered).toContain('WebhookDelivery');   // #1748
      // #2173: absent from the map, so every /board-resolutions/:id route —
      // including the vote CastVoteModal posts — 404'd on `RES-…` in production.
      expect(covered).toContain('BoardResolution');
      expect(databaseAdapter._businessIdField('BoardResolution')).toBe('resolutionId');
    });

    it('does not map WebhookDelivery to its PARENT webhook id', () => {
      // A delivery row carries both `deliveryId` (its own) and `webhookId` (its
      // parent's). Mapping it to `webhookId` would resolve a delivery by its
      // parent and update the WRONG record — worse than not resolving at all,
      // and the exact hazard webhookService's two separate resolvers exist for.
      expect(databaseAdapter._businessIdField('WebhookDelivery')).toBe('deliveryId');
      expect(databaseAdapter._businessIdField('WebhookDelivery')).not.toBe('webhookId');
    });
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
      // A model with no `_businessIdField` entry must do _id/row_id-only
      // resolution. `User` is mapped (-> `users`) but carries no business id,
      // so it exercises exactly that path.
      //
      // Issue #1023: this previously used a fictional 'SomeUnmappedModel'. That
      // name is now refused by `_modelToTableName` — an unmapped, unknown model
      // throws UNMAPPED_MODEL_TABLE rather than silently addressing a mis-named
      // table — so the no-business-id property is asserted on a REAL model
      // instead, which is what the test was always about.
      seedRow('User', 'weirdId', 'WEIRD-1');

      const found = await databaseAdapter.findById('User', 'WEIRD-1');

      expect(found).toBeNull();
    });
  });

  describe('findByIdAndUpdate resolves the business id', () => {
    it('writes by the row internal key, not the business id', async () => {
      seedRow('Termination', 'terminationId', 'TERM-2026-4821');
      // Issue #2175: this used to queue three responses — two zero-modified
      // misses for the `{ _id: id }` and `{ row_id: id }` attempts the adapter
      // made BEFORE resolving, then the success. Those two attempts are gone:
      // sending a prefixed business id to the row endpoint is what answered 422
      // and turned a business-id write into an HTTP 500/400, so the adapter now
      // resolves FIRST and the resolved write is the only call.
      //
      // The property this test exists for is unchanged and still asserted
      // below: whatever filter finally writes must carry an INTERNAL key, never
      // the prefixed business id that ZeroDB would substring-match. Only the
      // number of attempts it takes to get there changed.
      zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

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

      // Issue #2175: and NO call may carry the raw business id, not just the
      // last one. The old order's first two attempts did exactly that — the
      // `{ row_id: 'TERM-2026-4821' }` one reached ZeroDB's row endpoint and
      // 422'd, which is the whole defect. Asserting only the last filter could
      // not see it.
      for (const [, opts] of zerodbService.updateRows.mock.calls) {
        const f = opts.filter || {};
        expect(f.row_id).not.toBe('TERM-2026-4821');
        expect(f._id).not.toBe('TERM-2026-4821');
      }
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
      // Issue #2175: one call, not three — see the note on the update case
      // above. The pre-resolution `{ row_id: 'TERM-2026-4821' }` attempt this
      // chain was shaped around is the call that 422'd in production, taking
      // the whole delete down with HTTP 500.
      zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });

      const result = await databaseAdapter.findByIdAndDelete('Termination', 'TERM-2026-4821');

      expect(result.deleted_count).toBe(1);
      const lastFilter = zerodbService.deleteRows.mock.calls.at(-1)[1].filter;
      expect([INTERNAL_ROW_ID, INTERNAL_UNDERSCORE_ID]).toContain(
        lastFilter.row_id || lastFilter._id
      );

      // No DELETE may be addressed by the raw business id — the destructive
      // counterpart of the update assertion above.
      for (const [, opts] of zerodbService.deleteRows.mock.calls) {
        const f = opts.filter || {};
        expect(f.row_id).not.toBe('TERM-2026-4821');
        expect(f._id).not.toBe('TERM-2026-4821');
      }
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

    /**
     * Models that mint their own prefixed business id, e.g. data.fooId = `FOO-...`
     *
     * Issue #1748: this detector had TWO blind spots, and `Webhook` fell through
     * both of them, which is why this ratchet was green while #1642's resolver
     * reorder silently broke 12 write sites.
     *
     * 1. THE PREFIX WAS ANCHORED TO AN UPPERCASE LETTER (`` = `[A-Z] ``).
     *    `models/Webhook.js:100` mints `` data.webhookId = `wh_${uuid}` `` —
     *    lowercase — so it was skipped. The casing of a prefix has nothing to do
     *    with whether the id needs resolving, so the anchor now accepts either.
     *
     * 2. IT SCANNED ONLY `models/`. Several models' ids are minted in the
     *    SERVICE instead, as a plain local or an object property rather than a
     *    `data.fooId = …` assignment — `webhookService.js:148`
     *    (`const webhookId = \`WH-…\``), `reportSchedulingService.js`
     *    (`scheduleId: \`RS-…\``), `billingService`, `partnerApiService`,
     *    `secondaryTransactionService`. A model with no `models/` generator at
     *    all was invisible.
     *
     * `Webhook` is the worst case of the two combined: the model mints `wh_`
     * and the service mints `WH-`, so the two creation paths disagree about the
     * id's shape as well. Only the service path runs in practice.
     *
     * Both scans are kept because they catch different things, and the union is
     * deduplicated by model. Where a model mints in both places the service
     * value wins, since that is the path that actually executes.
     */
    function modelsMintingBusinessIds() {
      const byModel = new Map();

      // (1) models/ — `data.someId = ` + a prefixed string with any quoting.
      //
      // #1736: a THIRD blind spot, found the same way as the first two — by a
      // model falling through it rather than by inspection. The pattern
      // required a TEMPLATE LITERAL (a backtick), so
      // `models/IntegrationMarketplaceItem.js:97`:
      //
      //     data.integrationId = 'INT-' + Date.now() + '-' + …
      //
      // was skipped, because it concatenates single-quoted strings instead.
      // Whether an id is built with `${}` or with `+` has nothing to do with
      // whether it needs resolving — the same irrelevance as the prefix casing
      // that was blind spot 1. The quote character is now any of ` ' ".
      //
      // That model was the ONLY instance repo-wide at the time of widening
      // (verified: `grep -rn "data\.[a-zA-Z]*I[dD] = '" models/` returns one
      // line), so this widening is cheap and does not flood the ledger. The
      // `[A-Za-z]` after the quote is kept: it requires a PREFIX, which is
      // what distinguishes a minted business id from `data.companyId = x`.
      const modelsDir = path.join(repoRoot, 'models');
      for (const file of fs.readdirSync(modelsDir)) {
        if (!file.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(modelsDir, file), 'utf8');
        const m = src.match(/data\.([a-zA-Z]+I[dD]) = ['"`][A-Za-z]/);
        if (m) byModel.set(path.basename(file, '.js'), m[1]);
      }

      // (2) services/ — an id minted as a local or an object property, paired
      // with a findById*('<Model>') call in the SAME file. Requiring the call
      // site in the same file is what keeps this from flagging every service
      // that happens to build a string: the pair is the signal.
      const servicesDir = path.join(repoRoot, 'services');
      for (const file of fs.readdirSync(servicesDir)) {
        if (!file.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(servicesDir, file), 'utf8');
        const minted = new Set(
          [...src.matchAll(/(?:const |let |\s)([a-zA-Z]+I[dD])\s*[:=]\s*`[A-Za-z]+[-_]/g)]
            .map((m) => m[1])
        );
        if (minted.size === 0) continue;
        for (const [, model] of src.matchAll(/findById[A-Za-z]*\(\s*\n?\s*'(\w+)'/g)) {
          // EXACT `<model>Id` only. My first draft fell back to "any single
          // minted candidate in the file", which mis-paired four models —
          // BulkMessage:'activityId', SubscriptionPlan:'subscriptionId',
          // TenderOffer:'submissionId', TransferRequest:'approvalId' — because
          // these services mint several ids and the one that happened to match
          // was a sibling entity's.
          //
          // A ratchet that reports the wrong field is worse than one that
          // reports nothing: it sends the reader to add a map entry that would
          // resolve the WRONG row, which for a delete is destructive. So this
          // deliberately under-reports rather than guesses. Models whose id
          // field is not named `<model>Id` are a known residual gap, recorded
          // in the ledger below rather than approximated.
          const exact = [...minted].find(
            (f) => f.toLowerCase() === `${model.toLowerCase()}id`
          );
          if (exact) byModel.set(model, exact);
        }
      }

      return [...byModel].map(([model, field]) => ({ model, field }));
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

    /**
     * #1736: pins blind spot 3 (concatenation-minted ids) as CLOSED.
     *
     * `DocumentTemplate` above pins the template-literal form. This pins the
     * quoted-concatenation form, which is a DIFFERENT branch of the alternation
     * — narrowing the regex back to backticks only makes this fail while the
     * assertion above still passes, so the two together prove both forms are
     * covered rather than one standing in for the other.
     *
     * Verified by positive control before shipping, which is the only way to
     * know a detector widening works: with `IntegrationMarketplaceItem` removed
     * from `_businessIdField`, the WIDENED scan names it in the uncovered list
     * (the ratchet below goes red), while the pre-widening backtick-only scan
     * stays green at 49/49. The widening is therefore what makes this class
     * visible, not incidental.
     */
    it('sees an id minted by string concatenation, not only a template literal', () => {
      const minting = modelsMintingBusinessIds();
      const hit = minting.find((m) => m.model === 'IntegrationMarketplaceItem');

      // models/IntegrationMarketplaceItem.js:97 —
      //   data.integrationId = 'INT-' + Date.now() + '-' + …
      expect(hit).toBeDefined();
      expect(hit.field).toBe('integrationId');
    });

    /**
     * Issue #1748: a RATCHET with an explicit ledger, not a blanket assertion.
     *
     * Widening the detector (see modelsMintingBusinessIds) took this from 0
     * candidates to 14. The previous `expect(uncovered).toEqual([])` was green
     * only because the detector could not see them, so restoring that form now
     * would mean either a red ratchet on main or 14 fixes in an issue about
     * webhooks — and #1235's complaint is exactly about ratchets that are
     * reported but never enforced.
     *
     * So: the ledger below is the KNOWN set, and the assertion is that nothing
     * NEW appears. A model added to the map leaves the ledger automatically
     * (the filter is against the live map), and a model that stops minting or
     * stops having a call site must be removed, so the ledger cannot rot into a
     * suppression list.
     *
     * Each entry states what is actually true of it, because the 14 are NOT
     * all the same severity and treating them alike is how a real one gets
     * mistaken for noise:
     *
     *   ALREADY SAFE — the call site passes a resolver, not the business id, so
     *   the map entry is unnecessary. The detector cannot see the difference
     *   between `findByIdAndUpdate('X', rowKey(row))` and
     *   `findByIdAndUpdate('X', req.params.id)`, which is its main limitation.
     *     BulkMessage      — all sites pass rowKey(message)
     *
     *   GENUINE, LATENT — the business id reaches a by-id call, but the route
     *   is unmounted or no row is ever created, so nothing is broken today.
     *     ScheduledTrigger       — service-internal, no route
     *     TransferRequest        — controller in KNOWN_UNREFERENCED_CONTROLLERS
     *     InstalledIntegration   — reached via findOne in practice, and as of
     *                              #1736 that is true BY CONSTRUCTION: all five
     *                              handlers resolve through the service's
     *                              `findInstallation` (findOne + companyId) or
     *                              `rowKey(installation)`, never a raw param in
     *                              a findById*. Deliberately NOT mapped: its
     *                              `integrationId` is a FOREIGN key to
     *                              IntegrationMarketplaceItem, so a map entry
     *                              would make findById return an arbitrary
     *                              tenant's installation row — the
     *                              WebhookDelivery child-by-parent hazard.
     *
     *   GENUINE, NEEDS SEPARATE TRIAGE — live route, id from req.params.
     *     MessageTrigger  — messageTriggerController:63/425
     *     PaymentMethod   — billingService
     *     User            — triggerEngineService:573 (passes a recipientId, not
     *                       a minted id — likely a false pairing, unverified)
     *
     *   ALREADY SAFE, second instance — see `Invoice` below under its entry.
     *
     *   DO NOT TOUCH — overlaps the escalated partner-API-key work.
     *     ApiKey — see #1020/#1023, blocked on an expired credential.
     *              Also ALREADY SAFE (safe: rowKey): all eight by-id sites in
     *              services/partnerApiService.js pass `rowKey(apiKey)`, an
     *              already-resolved row key, so a map entry would fix no call
     *              site even once the escalation clears.
     *
     * ## `Investor` LEFT THIS LEDGER BY BEING FIXED (#1748 follow-up)
     *
     * It was GENUINE, NEEDS SEPARATE TRIAGE (investorController's
     * `resolveInvestorRow` -> `findById('Investor', req.params.id)`, so every
     * `/investors/:id` handler 404'd on the `inv_…` id the API hands out). Held
     * back because `Investor` shares `stakeholders` with `Stakeholder`; #1894
     * put a row-type check in front of that path, so it is now mapped. See
     * tests/security/investorBusinessIdResolution.test.js.
     *
     * ## FOUR MODELS LEFT THIS LEDGER BY BEING FIXED (#1748 Finding 2 part 2)
     *
     * `ScheduledReport`, `ReportExecution`, `SecondaryTransaction` and
     * `SecondaryMarketListing` are now in `_businessIdField`, so the
     * stale-entry test below removed them from here — which is the ledger
     * working as designed, and is how I knew the entries had landed.
     *
     * Worth recording WHY they were in the LATENT bucket and are still worth
     * fixing: 14 `findByIdAndUpdate`/`findByIdAndDelete` sites between them, all
     * passing a RAW business id. The original triage said the two `Secondary*`
     * models were reads only — that was a single-line-grep artifact (these calls
     * span four lines, so `findByIdAndUpdate\('SecondaryMarketListing'` matched
     * nothing). Re-counted multi-line: 5 updates + 1 delete on
     * `ScheduledReport`, 3 updates each on the two `Secondary*`, 2 on
     * `ReportExecution`. That mis-count is this guard's Finding 3 in miniature —
     * a detector whose shape does not match the code's shape reports clean.
     */
    const KNOWN_UNMAPPED = [
      // DO NOT TOUCH (#1020/#1023), and safe: rowKey — every by-id site in
      // services/partnerApiService.js passes `rowKey(apiKey)`.
      "ApiKey: 'apiKeyId'",
      "BulkMessage: 'bulkMessageId'",
      "InstalledIntegration: 'installationId'",
      // `Investor` was here and is now MAPPED (#1748 follow-up). Removed
      // because the stale-entry test below demands it.
      // ALREADY SAFE, and deliberately still ledgered rather than mapped: both
      // sites pass `billingRowKey(existing)`, an already-resolved row key, so
      // there is no call site a map entry would fix. Adding one would be a
      // change nothing justifies, held in place only by this test. Second
      // instance of the `BulkMessage` false-positive class, which is why the
      // per-call-site check matters more than the ledger line.
      "Invoice: 'invoiceId'",
      // `MessageTrigger` was here and is now MAPPED (#1748 part 3). Removed
      // because the stale-entry test below demands it — that test working as
      // designed. Of everything on this ledger it was the only model whose
      // route is MOUNTED (app.js:1234), so it was the one entry here that was
      // reachable in production rather than latent. Its own suite is
      // tests/security/messageTriggerBusinessIdResolution.test.js.
      "PaymentMethod: 'methodId'",
      // ALREADY SAFE, and deliberately still ledgered rather than mapped: all
      // five write sites pass `rowKey(scheduled)` (triggerEngineService
      // :427 :439 :458 :474), so there is no call site a map entry would fix —
      // the `BulkMessage`/`Invoice` false-positive class, third instance.
      //
      // If anyone ever does map it, the field must stay `scheduleId`: a
      // `ScheduledTrigger` row carries BOTH its own `scheduleId` (`sched_…` /
      // `delay_…`) and its PARENT `MessageTrigger`'s `triggerId`, so a
      // `triggerId` entry would resolve a schedule by its parent and write the
      // wrong record — the `WebhookDelivery` hazard, live in that file.
      // Recorded because the bare ledger line does not say why this field and
      // not the other one it carries.
      "ScheduledTrigger: 'scheduleId'",
      "TransferRequest: 'requestId'",
      "User: 'userId'",
    ];

    const uncoveredModels = () => modelsMintingBusinessIds()
      .filter(({ model }) => hasByIdCallSite(model))
      .filter(({ model, field }) => databaseAdapter._businessIdField(model) !== field)
      .map(({ model, field }) => `${model}: '${field}'`)
      .sort();

    it('adds no NEW business-id model with a findById* caller outside the map', () => {
      // A failure here is the #1200/#1696/#1748 bug recurring: a model whose
      // documented client-facing id resolves to nothing on every single-record
      // read/write. Fix it or ledger it with a reason — do not just extend the
      // array.
      const newlyUncovered = uncoveredModels().filter((e) => !KNOWN_UNMAPPED.includes(e));
      expect(newlyUncovered).toEqual([]);
    });

    it('the ledger has no stale entries', () => {
      // Mirrors routeMountCoverageGuard's discipline: an entry for a model that
      // is now mapped, no longer mints, or no longer has a call site must be
      // deleted, so the ledger cannot quietly become a suppression list.
      const stale = KNOWN_UNMAPPED.filter((e) => !uncoveredModels().includes(e));
      expect(stale).toEqual([]);
    });

    it('Webhook and WebhookDelivery are NOT on the ledger — they are mapped (#1748)', () => {
      // The two this issue actually fixed. Named so a revert of the map entries
      // fails here rather than silently reappearing as "known".
      expect(KNOWN_UNMAPPED.join(',')).not.toMatch(/\bWebhook/);
      expect(databaseAdapter._businessIdField('Webhook')).toBe('webhookId');
      expect(databaseAdapter._businessIdField('WebhookDelivery')).toBe('deliveryId');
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
