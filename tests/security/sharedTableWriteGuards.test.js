'use strict';

/**
 * Issue #1658 — the shared-table guards covered READS only. `updateOne`,
 * `updateMany`, `deleteOne`, `deleteMany` and `countDocuments` remained bare
 * `baseModel` passthroughs on four models that each share a physical table
 * with another model.
 *
 * | model | table shared with | fixed reads in |
 * |---|---|---|
 * | `Stakeholder` | `Investor` | #1626 |
 * | `Activity` | `SecurityAudit` | #1636 item 1 |
 * | `Valuation409A` | `ValuationPartner` | #1649 |
 * | `Company` | Migration / integration / investmentTracker | #1636 item 3 |
 *
 * #1654 fixed `countDocuments` for `Valuation409A` alone, and its PR comment
 * named the hazard exactly: *"a guarded find beside an unguarded count invites
 * the next caller to pick the wrong one."* The same invitation existed for the
 * write methods, in all four models.
 *
 * ## Why this is hardening and not a live bug — verified, not assumed
 *
 * Every current `updateOne`/`deleteOne` call site builds its filter from an
 * object already obtained through a now-guarded read, e.g.
 *
 *     const fk = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
 *
 * so the target is always genuinely this model's row today. Checked each site,
 * including the one that looked like it used a raw request value
 * (`valuation409AController.js:484`), which is preceded by a guarded `findOne`
 * plus an ownership assertion.
 *
 * The guards are therefore cheap now, while nothing depends on the gap. The
 * caller who pays otherwise is the next one to build a filter from an
 * unguarded source.
 *
 * ## THE RISK THIS FIX CARRIES, and how the tests are shaped around it
 *
 * Unlike a read guard, an over-strict WRITE guard destroys data availability
 * rather than merely hiding rows: a caller whose legitimate update silently
 * stops landing is strictly worse than the gap being fixed. #1007 is this
 * repo's precedent for fail-closed not being automatically safe.
 *
 * So the legitimate-write cases below are weighted at least as heavily as the
 * refusal cases, and in particular a LEGACY row — one with no `_type`, which
 * is what every pre-existing production row looks like — must still be
 * writable. Every predicate keys on the model's own key field being PRESENT
 * (never on `_type`), exactly as the read guards do, so a legacy row passes.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Load the models fresh with a recording transport, so what is asserted is the
 * request the model actually issues rather than a mock of our expectations.
 */
const withCapturedWrites = async (rows, fn) => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const calls = { update: [], delete: [], query: [] };
  const original = {};

  for (const method of ['queryTable', 'queryRows', 'updateRows', 'deleteRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
    }
  }

  zerodb.queryTable = async (table, opts) => {
    calls.query.push({ table, filter: (opts && opts.filter) || {} });
    return { rows: typeof rows === 'function' ? rows() : rows };
  };
  zerodb.queryRows = zerodb.queryTable;
  zerodb.updateRows = async (table, opts) => {
    calls.update.push({ table, filter: opts && opts.filter });
    return { modified_count: 1, matched_count: 1 };
  };
  zerodb.deleteRows = async (table, opts) => {
    calls.delete.push({ table, filter: opts && opts.filter });
    return { deleted_count: 1 };
  };

  try {
    const result = await fn({
      // eslint-disable-next-line global-require
      Stakeholder: require(path.join(REPO, 'models/Stakeholder')),
      // eslint-disable-next-line global-require
      Activity: require(path.join(REPO, 'models/Activity')),
      // eslint-disable-next-line global-require
      Valuation409A: require(path.join(REPO, 'models/Valuation409A')),
      // eslint-disable-next-line global-require
      Company: require(path.join(REPO, 'models/Company'))
    });
    return { calls, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/**
 * The four models under test, each with:
 *  - `own`:     a genuine row of this model
 *  - `legacy`:  a genuine row with NO `_type` (what production rows look like)
 *  - `foreign`: a row belonging to the other model on the same table
 *  - `key`:     the filter that addresses `own`
 *  - `fkey`:    a filter that addresses `foreign` in ITS id space
 */
const CASES = [
  {
    name: 'Stakeholder (shares `stakeholders` with Investor, #1626)',
    model: 'Stakeholder',
    own: { stakeholderId: 's1', companyId: 'COMP-A', name: 'Real', role: 'founder' },
    legacy: { stakeholderId: 's-legacy', companyId: 'COMP-A', name: 'Old' },
    foreign: { investorId: 'i1', companyId: 'COMP-A', name: 'Rely Ventures', _type: 'investor' },
    key: { stakeholderId: 's1' },
    legacyKey: { stakeholderId: 's-legacy' },
    fkey: { investorId: 'i1' }
  },
  {
    name: 'Activity (shares `audit_logs` with SecurityAudit, #1636 item 1)',
    model: 'Activity',
    own: { activityId: 'a1', activityType: 'login', userInvolved: 'u1' },
    legacy: { activityId: 'a-legacy', activityType: 'login' },
    foreign: { eventId: 'e1', eventType: 'failed_login', _type: 'security_audit' },
    key: { activityId: 'a1' },
    legacyKey: { activityId: 'a-legacy' },
    fkey: { eventId: 'e1' }
  },
  {
    name: 'Valuation409A (shares `valuations` with ValuationPartner, #1649)',
    model: 'Valuation409A',
    own: { valuationId: 'v1', companyId: 'COMP-A', fairMarketValue: 2.5 },
    legacy: { valuationId: 'v-legacy', companyId: 'COMP-A' },
    foreign: { partnerId: 'p1', companyId: 'COMP-A', name: 'Acme Valuation LLC' },
    key: { valuationId: 'v1' },
    legacyKey: { valuationId: 'v-legacy' },
    fkey: { partnerId: 'p1' }
  },
  {
    name: 'Company (shares `companies` with Migration/integration/tracker, #1636 item 3)',
    model: 'Company',
    own: { companyId: 'c1', companyName: 'AINative Studio' },
    legacy: { companyId: 'c-legacy', companyName: 'Old Co' },
    foreign: { name: '0042-migration', applied: true, _type: 'migration' },
    key: { companyId: 'c1' },
    legacyKey: { companyId: 'c-legacy' },
    fkey: { name: '0042-migration' }
  }
];

describe('Issue #1658 — shared-table write and count guards', () => {
  describe.each(CASES)('$name', (c) => {
    describe('legitimate writes still land (the availability guarantee)', () => {
      it('updateOne writes when the target is this model\'s own row', async () => {
        const { calls, result } = await withCapturedWrites([c.own], async (m) =>
          m[c.model].updateOne(c.key, { $set: { touched: true } })
        );

        expect(calls.update).toHaveLength(1);
        expect(result).toBeDefined();
      });

      it('updateOne writes to a LEGACY row that has no _type at all', async () => {
        // The critical availability case: every pre-existing production row
        // looks like this. A `_type`-based predicate would refuse all of them.
        const { calls } = await withCapturedWrites([c.legacy], async (m) =>
          m[c.model].updateOne(c.legacyKey, { $set: { touched: true } })
        );

        expect(calls.update).toHaveLength(1);
      });

      it('deleteOne deletes this model\'s own row', async () => {
        const { calls } = await withCapturedWrites([c.own], async (m) =>
          m[c.model].deleteOne(c.key)
        );

        expect(calls.delete).toHaveLength(1);
      });
    });

    describe('a foreign row is not written or deleted', () => {
      it('updateOne issues NO write when the filter resolves to the other model', async () => {
        const { calls } = await withCapturedWrites([c.foreign], async (m) =>
          m[c.model].updateOne(c.fkey, { $set: { touched: true } })
        );

        expect(calls.update).toHaveLength(0);
      });

      it('deleteOne issues NO delete when the filter resolves to the other model', async () => {
        // The destructive direction. #818 is this repo's precedent for a filter
        // bug deleting a whole table, so this asserts the DELETE never goes out
        // rather than only that a count came back 0.
        const { calls } = await withCapturedWrites([c.foreign], async (m) =>
          m[c.model].deleteOne(c.fkey)
        );

        expect(calls.delete).toHaveLength(0);
      });
    });

    describe('countDocuments agrees with the guarded read (#1654 generalised)', () => {
      it('counts only this model\'s rows on a mixed table', async () => {
        const { result } = await withCapturedWrites([c.own, c.foreign], async (m) =>
          m[c.model].countDocuments({})
        );

        // The #1654 symptom: an unguarded count returns 2 here while the
        // guarded read returns 1, so a paginated total disagrees with the rows
        // the page can show.
        expect(result).toBe(1);
      });

      it('counts a legacy row', async () => {
        const { result } = await withCapturedWrites([c.legacy], async (m) =>
          m[c.model].countDocuments({})
        );

        expect(result).toBe(1);
      });
    });
  });

  describe('the sweep is not vacuous', () => {
    it('covers all four models that share a physical table', () => {
      expect(CASES.map((c) => c.model).sort()).toEqual([
        'Activity',
        'Company',
        'Stakeholder',
        'Valuation409A'
      ]);
    });
  });
});
