'use strict';

/**
 * Issue #1846 — `updateRows` and `deleteRows` must agree about range filters.
 *
 * #1823/#1833 taught `deleteRows` to verify `$lt`/`$lte`/`$gt`/`$gte` locally,
 * because `_rowMatchesFilterExactly` returns `true` for ANY object-valued
 * filter and therefore never covered them. `updateRows` calls the SAME
 * predicate at `zerodbService.js:1783` and did not get the same treatment — so
 * that fix left one of two sibling write paths holed.
 *
 * Measured, with the fixed sibling as the control, against a remote that
 * ignores the operator and returns every row:
 *
 *   updateRows -> modified_count 2, wrote ['r-old', 'r-new']   <- r-new is
 *                                                                 INSIDE the
 *                                                                 window
 *   deleteRows -> deleted_count 1, deleted ['r-old']           <- correct
 *
 * ## WHY THIS SUITE IS ABOUT SYMMETRY RATHER THAN ABOUT updateRows
 *
 * The one-line fix is not the valuable part. The recurring defect in this
 * family is that the two write paths get fixed one at a time — four
 * hand-written copies of this predicate drifted apart before #979 consolidated
 * them, #1573 guarded the row_id fast path and #1591 had to come back for the
 * general path, and #1833 (mine) fixed the delete and not the update.
 *
 * So the load-bearing tests here are the ones that assert the two methods
 * behave THE SAME for the same filter, derived from a shared table of cases
 * rather than written out twice. A future fix to one path and not the other
 * fails these regardless of which path is neglected — which a pair of
 * independent per-method tests would not do.
 *
 * ## SEVERITY: LATENT
 *
 * No caller currently passes a range filter to an update (checked, and also
 * probed behaviourally since a filter held in a variable is invisible to a
 * literal grep — the blind spot #1676 recorded for itself). Filed and fixed as
 * a landmine, not an outage. `databaseAdapter.findByIdAndUpdate` does land on
 * this path rather than the row_id fast path (its own #1591 note), so it is the
 * high-traffic branch, and an "archive instead of delete" retention change
 * would create the first real caller.
 */

const path = require('path');

// tests/setup.js mocks zerodbService repo-wide; this suite drives the REAL one.
// #1512 records four suites that produced false failures by getting this
// relative path wrong.
jest.unmock('../../services/zerodbService');

const REPO = path.join(__dirname, '../..');

const ISO_OLD = '2025-10-23T00:00:00.000Z';
const ISO_NEW = '2026-11-27T00:00:00.000Z';
const CUTOFF = new Date('2026-08-29T00:00:00.000Z');

/**
 * A remote that IGNORES the filter and answers every query with all rows —
 * the unmeasurable case (#1409) fixed at its worst plausible value. The point
 * is that our own post-filter, not the remote's cooperation, decides which
 * rows a write touches.
 */
const ignoringRemote = () => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  zerodb.useLocalFallback = false;
  zerodb.projectId = 'p';
  zerodb._ensureInitialized = async () => {};
  zerodb.initialize = async () => {};

  const rows = [
    { row_id: 'r-old', row_data: { k: 'old', createdAt: ISO_OLD, status: 'active' } },
    { row_id: 'r-new', row_data: { k: 'new', createdAt: ISO_NEW, status: 'active' } }
  ];
  const touched = [];

  zerodb.client = {
    async post(url) {
      if (url.endsWith('/query')) {
        return { data: { data: rows.map((r) => ({ ...r })), total: rows.length } };
      }
      return { data: {} };
    },
    async put(url) { touched.push(url.split('/rows/')[1]); return { data: {} }; },
    async patch(url) { touched.push(url.split('/rows/')[1]); return { data: {} }; },
    async delete(url) { touched.push(url.split('/rows/')[1]); return { data: {} }; },
    async get(url) {
      const r = rows.find((x) => x.row_id === url.split('/rows/')[1]);
      return { data: r ? { ...r } : {} };
    }
  };
  return { zerodb, touched };
};

/**
 * Each case: a filter, and which of the two seeded rows it should legitimately
 * reach. Shared by both write paths — that sharing is the whole design.
 */
const CASES = [
  {
    name: '$lt excludes the row inside the window',
    filter: { createdAt: { $lt: CUTOFF } },
    reaches: ['r-old']
  },
  {
    name: '$gte excludes the row outside the window',
    filter: { createdAt: { $gte: CUTOFF } },
    reaches: ['r-new']
  },
  {
    name: 'a bound matching nothing reaches nothing',
    filter: { createdAt: { $lt: new Date('2000-01-01T00:00:00.000Z') } },
    reaches: []
  },
  {
    name: 'a bound matching everything reaches both',
    filter: { createdAt: { $lt: new Date('2099-01-01T00:00:00.000Z') } },
    reaches: ['r-old', 'r-new']
  },
  {
    name: 'two bounds compose as an AND, not an OR',
    filter: {
      createdAt: {
        $gte: new Date('2025-01-01T00:00:00.000Z'),
        $lt: CUTOFF
      }
    },
    reaches: ['r-old']
  },
  {
    name: 'a range combined with an equality term narrows by both',
    filter: { status: 'active', createdAt: { $lt: CUTOFF } },
    reaches: ['r-old']
  },
  {
    name: 'an equality term that matches nothing still wins over a wide range',
    filter: { status: 'archived', createdAt: { $lt: new Date('2099-01-01T00:00:00.000Z') } },
    reaches: []
  },
  {
    name: 'an ISO-STRING bound behaves the same as a Date one (#1823)',
    filter: { createdAt: { $lt: CUTOFF.toISOString() } },
    reaches: ['r-old']
  },
  {
    name: 'a plain equality filter is unaffected',
    filter: { k: 'old' },
    reaches: ['r-old']
  }
];

describe('#1846 updateRows and deleteRows agree about range filters', () => {
  describe.each(CASES)('$name', (c) => {
    it('updateRows touches exactly the rows the filter allows', async () => {
      const { zerodb, touched } = ignoringRemote();
      await zerodb.updateRows('t', { filter: c.filter, update: { status: 'archived' } });
      // Pre-fix: every case with a range bound touched BOTH rows, because the
      // post-filter skipped the operator entirely.
      expect(touched.sort()).toEqual([...c.reaches].sort());
    });

    it('deleteRows touches exactly the same rows', async () => {
      const { zerodb, touched } = ignoringRemote();
      await zerodb.deleteRows('t', { filter: c.filter });
      expect(touched.sort()).toEqual([...c.reaches].sort());
    });

    it('THE SYMMETRY: both write paths reach an identical row set', async () => {
      // The assertion that survives a future one-sided fix. Derived from the
      // same case table rather than restated, so neglecting either path fails
      // here no matter which one is neglected.
      const up = ignoringRemote();
      await up.zerodb.updateRows('t', { filter: c.filter, update: { status: 'x' } });

      const del = ignoringRemote();
      await del.zerodb.deleteRows('t', { filter: c.filter });

      expect(up.touched.sort()).toEqual(del.touched.sort());
    });
  });

  describe('the reported count matches what was actually written', () => {
    it('updateRows does not report rows it did not touch', async () => {
      // Pre-fix: modified_count 2 for a filter that should reach one row. A
      // count that overstates is how a silent over-write reads as success.
      const { zerodb, touched } = ignoringRemote();
      const res = await zerodb.updateRows('t', {
        filter: { createdAt: { $lt: CUTOFF } },
        update: { status: 'archived' }
      });
      expect(touched).toEqual(['r-old']);
      expect(res.modified_count).toBe(1);
    });

    it('deleteRows does not report rows it did not touch', async () => {
      const { zerodb, touched } = ignoringRemote();
      const res = await zerodb.deleteRows('t', { filter: { createdAt: { $lt: CUTOFF } } });
      expect(touched).toEqual(['r-old']);
      expect(res.deleted_count).toBe(1);
    });
  });

  describe('guard directions that must NOT regress', () => {
    it('a range-filtered READ is still not narrowed (#1007)', async () => {
      // Reads deliberately stay permissive: `_rowMatchesFilterExactly` skips
      // object filters so a range read against a cooperating remote keeps
      // working. Narrowing reads to protect writes would be an availability
      // regression, and reads have no destructive failure mode.
      const { zerodb } = ignoringRemote();
      const res = await zerodb.queryTable('t', { filter: { createdAt: { $lt: CUTOFF } } });
      expect(res.data.length).toBe(2);
    });

    it('an unconstrained update is still refused (#818)', async () => {
      const { zerodb, touched } = ignoringRemote();
      await expect(zerodb.updateRows('t', { filter: { k: undefined }, update: { status: 'x' } }))
        .rejects.toThrow(/no non-null|every row/i);
      expect(touched).toEqual([]);
    });

    it('an unconstrained delete is still refused (#818)', async () => {
      const { zerodb, touched } = ignoringRemote();
      await expect(zerodb.deleteRows('t', { filter: { k: undefined } }))
        .rejects.toThrow(/no non-null|every row/i);
      expect(touched).toEqual([]);
    });

    it('a row MISSING the filtered field is reached by neither write path', async () => {
      // "No timestamp" is not "the oldest" — #1676 part (4)'s call, and here it
      // is the difference between skipping an undated row and overwriting or
      // deleting it.
      jest.resetModules();
      // eslint-disable-next-line global-require
      const zerodb = require(path.join(REPO, 'services/zerodbService'));
      zerodb.useLocalFallback = false;
      zerodb.projectId = 'p';
      zerodb._ensureInitialized = async () => {};
      zerodb.initialize = async () => {};
      const undated = [{ row_id: 'r-undated', row_data: { k: 'undated' } }];
      const touched = [];
      zerodb.client = {
        async post(url) {
          if (url.endsWith('/query')) {
            return { data: { data: undated.map((r) => ({ ...r })), total: 1 } };
          }
          return { data: {} };
        },
        async put(url) { touched.push(`u:${url.split('/rows/')[1]}`); return { data: {} }; },
        async patch(url) { touched.push(`u:${url.split('/rows/')[1]}`); return { data: {} }; },
        async delete(url) { touched.push(`d:${url.split('/rows/')[1]}`); return { data: {} }; },
        async get() { return { data: {} }; }
      };

      await zerodb.updateRows('t', {
        filter: { createdAt: { $lt: CUTOFF } }, update: { status: 'x' }
      });
      await zerodb.deleteRows('t', { filter: { createdAt: { $lt: CUTOFF } } });

      expect(touched).toEqual([]);
    });
  });

  describe('the predicate is applied on both paths, structurally', () => {
    it('both updateRows and deleteRows call _rowMatchesRangeFilters', () => {
      // A source-level assertion, deliberately, in ADDITION to the behavioural
      // ones above. The behavioural tests prove today's code is right; this one
      // names the mechanism, so a refactor that achieves the same result by a
      // different route has to come here and say so rather than quietly
      // removing a guard whose absence is invisible until a remote misbehaves.
      const fs = require('fs');
      const src = fs.readFileSync(
        require.resolve('../../services/zerodbService'), 'utf8'
      );

      const body = (name) => {
        const start = src.indexOf(`async ${name}(tableName, options)`);
        expect(start).toBeGreaterThan(-1);
        // Up to the next top-level `async <name>(` declaration.
        const rest = src.slice(start + 1);
        const next = rest.search(/\n {2}(?:async )?[a-zA-Z_]+\(/);
        return next === -1 ? rest : rest.slice(0, next);
      };

      expect(body('updateRows')).toContain('_rowMatchesRangeFilters');
      expect(body('deleteRows')).toContain('_rowMatchesRangeFilters');
    });
  });
});
