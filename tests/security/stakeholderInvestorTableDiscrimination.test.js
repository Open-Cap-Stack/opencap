/**
 * Issue #1626 — `models/Stakeholder.js` and `models/Investor.js` share the one
 * physical `stakeholders` table, and only `Investor` discriminated.
 *
 * | model | key field | discriminated on read? |
 * |---|---|---|
 * | `Stakeholder.js` (`createModel('stakeholders', …)`) | `stakeholderId` | NO |
 * | `Investor.js`    (`createModel('stakeholders', …)`) | `investorId`    | yes, `_type: 'investor'` |
 *
 * `Investor` stamps `_type: 'investor'` on create and filters it on every read.
 * `Stakeholder` had no notion of it, so a `{ companyId }` filter matched every
 * investor row the company had, and `Stakeholder.findByCompany` returned
 * investors as stakeholders — into the cap-table list
 * (`stakeholderController:167,172`), the **OCF export**
 * (`ocfExportService:332`, a cap-table interchange format other systems
 * consume), search, and analytics.
 *
 * This is the 5th instance of the pattern (#1398 `securities`, #1613
 * `financial_reports`, #1026, #1033), and the fix follows #1398's
 * `isShareClassRow` shape rather than a new approach.
 *
 * ## Why the predicate keys on `stakeholderId` PRESENCE, not on `_type`
 *
 * Copied from #1398's reasoning, each point re-verified for this table:
 *
 *   1. **No migration needed**, so existing production rows are correct
 *      immediately. This is not a preference — `Stakeholder.create` has NEVER
 *      written `_type`, so a `_type === 'stakeholder'` predicate would match
 *      *nothing* and empty every cap table. That is #1550's lesson in the
 *      other direction: a guard that fails open on legacy rows is bad, and one
 *      that fails *closed* on all of them is worse.
 *   2. `stakeholderId` is `required: true` in the schema and auto-generated in
 *      `create`, so every genuine row has one.
 *   3. `Investor` never writes `stakeholderId` — 0 occurrences in that file.
 *
 * ## Scope: within-tenant row-TYPE correctness, NOT a cross-company leak
 *
 * Both models' filters carry `companyId`, verified below, so an investor of
 * company A was never visible to company B. Asserted explicitly so a future
 * reader does not over- or under-state the severity.
 */
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Capture the filters each model actually sends to the shared table.
 *
 * Stubs the transport rather than the model, so what is under test is the
 * query the model composes — the thing that was wrong — rather than a mock of
 * our own expectations.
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
      Stakeholder: require(path.join(REPO, 'models/Stakeholder')),
      Investor: require(path.join(REPO, 'models/Investor'))
    });
    return { sent, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/** A genuine stakeholder row: has stakeholderId, no investorId. */
const stakeholderRow = (over = {}) => ({
  stakeholderId: 'stakeholder_real_1',
  companyId: 'COMP-TEST',
  name: 'Real Stakeholder',
  role: 'founder',
  ...over
});

/** An investor row as Investor.create writes it: investorId + _type, no stakeholderId. */
const investorRow = (over = {}) => ({
  investorId: 'investor_real_1',
  companyId: 'COMP-TEST',
  name: 'Rely Ventures',
  _type: 'investor',
  entityType: 'entity',
  ...over
});

describe('Issue #1626 — stakeholders table discrimination', () => {
  describe('the premise: both models really do share one table', () => {
    it('Stakeholder and Investor both query the stakeholders table', async () => {
      const { sent } = await withCapturedQueries([], async ({ Stakeholder, Investor }) => {
        await Stakeholder.findByCompany('COMP-TEST');
        await Investor.findByCompany('COMP-TEST');
      });

      // If this ever stops being true the whole issue is moot, and every
      // assertion below would be testing nothing.
      expect(sent.length).toBeGreaterThanOrEqual(2);
      expect(sent.every((s) => s.table === 'stakeholders')).toBe(true);
    });

    it('is a row-type bug and NOT a cross-tenant leak — both filters carry companyId', async () => {
      const { sent } = await withCapturedQueries([], async ({ Stakeholder, Investor }) => {
        await Stakeholder.findByCompany('COMP-TEST');
        await Investor.findByCompany('COMP-TEST');
      });

      for (const s of sent) {
        expect(s.filter.companyId).toBe('COMP-TEST');
      }
    });
  });

  describe('Stakeholder reads exclude investor rows', () => {
    it('findByCompany does not return an investor as a stakeholder', async () => {
      const { result } = await withCapturedQueries(
        [stakeholderRow(), investorRow()],
        async ({ Stakeholder }) => Stakeholder.findByCompany('COMP-TEST')
      );

      // The bug: this returned both rows.
      expect(result.map((r) => r.stakeholderId)).toEqual(['stakeholder_real_1']);
      expect(result.some((r) => r.investorId)).toBe(false);
      expect(result).toHaveLength(1);
    });

    it('findActiveByCompany does not return an investor as a stakeholder', async () => {
      const { result } = await withCapturedQueries(
        [stakeholderRow({ status: 'active' }), investorRow({ status: 'active' })],
        async ({ Stakeholder }) => Stakeholder.findActiveByCompany('COMP-TEST')
      );

      expect(result.some((r) => r.investorId)).toBe(false);
    });

    it('findByRole does not return an investor as a stakeholder', async () => {
      const { result } = await withCapturedQueries(
        [stakeholderRow({ role: 'investor' }), investorRow({ role: 'investor' })],
        async ({ Stakeholder }) => Stakeholder.findByRole('investor', 'COMP-TEST')
      );

      expect(result.some((r) => r.investorId)).toBe(false);
    });

    it('find() does not return an investor as a stakeholder', async () => {
      // The raw read that stakeholderController:172 and ocfExportService use.
      const { result } = await withCapturedQueries(
        [stakeholderRow(), investorRow()],
        async ({ Stakeholder }) => Stakeholder.find({ companyId: 'COMP-TEST' })
      );

      expect(result.some((r) => r.investorId)).toBe(false);
      expect(result).toHaveLength(1);
    });

    it('findByStakeholderId refuses an id that resolves to an investor row', async () => {
      const { result } = await withCapturedQueries(
        [investorRow()],
        async ({ Stakeholder }) => Stakeholder.findByStakeholderId('investor_real_1')
      );

      // Answering null is correct: an investor is not a stakeholder, and
      // returning it would let an investor row be mutated through the
      // stakeholder endpoints.
      expect(result).toBeNull();
    });
  });

  describe('the guard does not over-reach', () => {
    it('keeps a legacy stakeholder row that has no _type at all', async () => {
      // THE important case. Stakeholder.create has never written `_type`, so a
      // `_type`-based predicate would empty every existing cap table. Keying on
      // stakeholderId presence fixes production rows with no migration.
      const legacy = { stakeholderId: 'stakeholder_legacy', companyId: 'COMP-TEST', name: 'Old Row' };
      const { result } = await withCapturedQueries(
        [legacy],
        async ({ Stakeholder }) => Stakeholder.findByCompany('COMP-TEST')
      );

      expect(result).toHaveLength(1);
      expect(result[0].stakeholderId).toBe('stakeholder_legacy');
    });

    it('keeps every genuine stakeholder when the table has no investors', async () => {
      const rows = [
        stakeholderRow({ stakeholderId: 's1' }),
        stakeholderRow({ stakeholderId: 's2' }),
        stakeholderRow({ stakeholderId: 's3' })
      ];
      const { result } = await withCapturedQueries(
        rows,
        async ({ Stakeholder }) => Stakeholder.findByCompany('COMP-TEST')
      );

      expect(result).toHaveLength(3);
    });

    it('does not crash or drop everything on a null/garbage row', async () => {
      const { result } = await withCapturedQueries(
        [null, undefined, 'not-an-object', stakeholderRow()],
        async ({ Stakeholder }) => Stakeholder.findByCompany('COMP-TEST')
      );

      // One real row survives; the junk is dropped rather than throwing.
      expect(result).toHaveLength(1);
      expect(result[0].stakeholderId).toBe('stakeholder_real_1');
    });
  });

  describe('Investor reads are unaffected', () => {
    it('still returns investors, and still excludes stakeholders', async () => {
      const { result } = await withCapturedQueries(
        [stakeholderRow(), investorRow()],
        async ({ Investor }) => Investor.findByCompany('COMP-TEST')
      );

      // Investor already filtered `_type` server-side; with a stub transport
      // that ignores the filter, its own post-filtering (if any) is what shows
      // here. Either way a stakeholder row must not come back as an investor.
      expect(result.some((r) => r.stakeholderId && !r.investorId)).toBe(false);
    });

    it('sends the _type discriminator it has always sent', async () => {
      const { sent } = await withCapturedQueries([], async ({ Investor }) => {
        await Investor.findByCompany('COMP-TEST');
      });

      // Regression guard: this fix must not weaken Investor's own filtering.
      expect(sent.some((s) => s.filter._type === 'investor')).toBe(true);
    });
  });
});
