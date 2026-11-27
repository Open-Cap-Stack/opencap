'use strict';

/**
 * Issue #1701 — the reciprocal of #1398.
 *
 * FOUR models share the one physical `securities` table:
 *
 *   models/ShareClass.js       shareClassId   guarded by #1398
 *   models/EquityPlanModel.js  planId         stamps + filters `_type`
 *   models/SAFE.js             safeId         WAS UNGUARDED
 *   models/SAFEConversion.js   conversionId   WAS UNGUARDED
 *
 * #1398 fixed the ShareClass direction and said so explicitly — "Read-side
 * only, as you asked". So `SAFE.findByCompany` still returned share classes,
 * equity plans and SAFE conversions as SAFEs. The `status` term does not help:
 * ZeroDB cannot filter inside `row_data` (`ZeroDBModel._scanPagesFor`), so
 * `find({ companyId, status })` returns every row the companyId term matched.
 *
 * ## Why `safeId` alone is not the predicate — the load-bearing detail
 *
 * `models/SAFEConversion.js` declares `safeId` as `required: true`: it is that
 * model's foreign key to the SAFE it converts. So every conversion row carries
 * a real, valid-looking `safeId`, and the ad-hoc workaround that used to sit in
 * `controllers/safeController.js` (`allResults.filter(s => s.safeId)`) let
 * conversion rows through as SAFEs. The predicate must also exclude
 * `conversionId`. That case is `the conversion row` below and it is the one a
 * reviewer should check first.
 *
 * ## THE RISK THIS FIX CARRIES
 *
 * An over-strict guard on a READ hides real records; on a WRITE it stops
 * legitimate saves landing. Both are worse than the leak (#1007, and the
 * availability regression #1688's own first revision introduced). So the
 * legitimate-read, legacy-row and skip-don't-stop cases below are weighted at
 * least as heavily as the refusal cases — and this fix's own first two drafts
 * were caught by them, not by review.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Load the models fresh against a recording transport, so what is asserted is
 * the request the model actually issues, not a mock of our expectations.
 *
 * `filterInert` models ZeroDB's real behaviour on `row_data` fields: the
 * server-side filter is accepted and ignored, so every query comes back with
 * the whole page. That is the condition that makes a shared table leak, and
 * stubbing it any other way would make these tests pass vacuously.
 */
const withTable = async (rows, fn, { filterInert = true } = {}) => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const calls = { update: [], delete: [], query: [] };
  const original = {};

  for (const m of ['queryTable', 'queryRows', 'updateRows', 'deleteRows', 'deleteRowById', '_withRetry', 'client', 'projectId']) {
    if (zerodb[m] !== undefined) original[m] = zerodb[m];
  }

  // `updateOne` does NOT go through `updateRows`. It issues `client.put`
  // directly, wrapped in `_withRetry` (ZeroDBModel:937) — no named service
  // method covers that seam, which is why #1688's first harness missed it too.
  // Stubbing it here is what makes the legitimate-write assertions real rather
  // than passing on a thrown error nobody looked at.
  zerodb._withRetry = async (fn) => fn();
  zerodb.projectId = 'proj-test';
  zerodb.client = {
    put: async (url, body) => {
      calls.update.push({ url, body });
      return { data: { row_id: 'stubbed' } };
    }
  };

  zerodb.queryTable = async (table, opts) => {
    const filter = (opts && opts.filter) || {};
    const skip = (opts && opts.skip) || 0;
    const limit = opts && opts.limit;
    calls.query.push({ table, filter, skip, limit });
    if (!filterInert && Object.keys(filter).length > 0) return { rows: [] };
    // `skip`/`limit` ARE honoured (they are real ZeroDB paging parameters);
    // the `filter` is not, because ZeroDB cannot filter inside `row_data` —
    // that asymmetry is the condition a shared table actually leaks under, and
    // stubbing it any other way would make these tests pass vacuously.
    const page = rows.slice(skip, limit ? skip + limit : undefined);
    return { rows: page.map((r) => ({ row_id: r.row_id, row_data: r.row_data })) };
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
  zerodb.deleteRowById = async (table, rowId) => {
    calls.delete.push({ table, rowId });
    return { deleted_count: 1 };
  };

  try {
    const result = await fn({
      // eslint-disable-next-line global-require
      SAFE: require(path.join(REPO, 'models/SAFE')),
      // eslint-disable-next-line global-require
      SAFEConversion: require(path.join(REPO, 'models/SAFEConversion')),
      // eslint-disable-next-line global-require
      ShareClass: require(path.join(REPO, 'models/ShareClass')),
      // eslint-disable-next-line global-require
      ocf: require(path.join(REPO, 'services/ocfExportService')),
      // Required HERE, inside the same module registry as the models above —
      // a `jest.resetModules()` in the callback would hand back a service
      // whose transport is unstubbed, and the assertion would then pass or
      // fail for a reason unrelated to the guard.
      // eslint-disable-next-line global-require
      conversions: require(path.join(REPO, 'services/safeConversionService'))
    });
    return { calls, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/** One row of each of the four models that share `securities`, same company. */
const SHARE_CLASS = {
  row_id: 'row-sc',
  row_data: {
    shareClassId: 'SC-1',
    companyId: 'COMP-A',
    name: 'Series A Preferred',
    status: 'funded',
    investmentAmount: 999999
  }
};
const EQUITY_PLAN = {
  row_id: 'row-plan',
  row_data: {
    planId: 'PLAN-1',
    _type: 'equity_plan',
    companyId: 'COMP-A',
    PlanName: '2024 Stock Plan',
    status: 'funded'
  }
};
const CONVERSION = {
  row_id: 'row-conv',
  row_data: {
    conversionId: 'conv-1',
    safeId: 'safe-1', // REQUIRED on that model — this is the whole problem
    companyId: 'COMP-A',
    status: 'funded',
    investmentAmount: 777777,
    sharesIssued: 4242
  }
};
const REAL_SAFE = {
  row_id: 'row-safe',
  row_data: {
    safeId: 'safe-1',
    companyId: 'COMP-A',
    status: 'funded',
    investmentAmount: 50000,
    investorName: 'Real LP',
    safeType: 'post-money',
    valuationCap: 10000000
  }
};
/** A pre-existing production row: no `_type` anywhere. */
const LEGACY_SAFE = {
  row_id: 'row-legacy',
  row_data: { safeId: 'safe-legacy', companyId: 'COMP-A', investmentAmount: 25000, status: 'funded' }
};

const MIXED = [SHARE_CLASS, EQUITY_PLAN, CONVERSION, REAL_SAFE];

describe('Issue #1701 — SAFE/SAFEConversion row-type guard on the shared `securities` table', () => {
  describe('SAFE reads return only SAFEs', () => {
    it('findByCompany returns the SAFE, not the share class, plan or conversion', async () => {
      const { result } = await withTable(MIXED, (m) => m.SAFE.findByCompany('COMP-A'));

      // Pre-fix this was 4.
      expect(result).toHaveLength(1);
      expect(result[0].safeId).toBe('safe-1');
      expect(result[0].row_id).toBe('row-safe');
    });

    it('a `status` term does not narrow it — the server-side filter is inert', async () => {
      // If this ever passes for the wrong reason (a transport that really did
      // filter), the whole suite would be vacuous. Asserted explicitly.
      const { result, calls } = await withTable(MIXED, (m) =>
        m.SAFE.find({ companyId: 'COMP-A', status: 'funded' })
      );

      expect(calls.query[0].filter).toEqual({ companyId: 'COMP-A', status: 'funded' });
      expect(result).toHaveLength(1);
      expect(result[0].safeId).toBe('safe-1');
    });

    it('THE KEY CASE: a conversion row carries a real `safeId` and is still excluded', async () => {
      // `SAFEConversion.safeId` is `required: true`. This is why the old
      // controller workaround `allResults.filter(s => s.safeId)` did not work:
      // the conversion passed it, carrying the CONVERSION's investmentAmount.
      const { result } = await withTable([CONVERSION, REAL_SAFE], (m) =>
        m.SAFE.findByCompany('COMP-A')
      );

      expect(result).toHaveLength(1);
      expect(result[0].conversionId).toBeUndefined();
      expect(result[0].investmentAmount).toBe(50000);

      // And the predicate the old workaround used would still have let it in,
      // so this test is checking something `safeId`-presence alone cannot.
      expect([CONVERSION.row_data, REAL_SAFE.row_data].filter((r) => r.safeId)).toHaveLength(2);
    });

    it('getTotalFundedAmount sums only real SAFEs', async () => {
      const { result } = await withTable(MIXED, (m) => m.SAFE.getTotalFundedAmount('COMP-A'));

      // Pre-fix: 999999 + 777777 + 50000 = 1827776, a 36x overstatement of
      // capital raised on the fundraising summary.
      expect(result).toBe(50000);
    });

    it('getPendingConversion counts only real SAFEs', async () => {
      const { result } = await withTable(MIXED, (m) => m.SAFE.getPendingConversion('COMP-A'));

      expect(result).toHaveLength(1); // pre-fix: 4
    });

    it('countDocuments agrees with what find returns', async () => {
      const { result } = await withTable(MIXED, (m) => m.SAFE.countDocuments({ companyId: 'COMP-A' }));

      expect(result).toBe(1);
    });
  });

  describe('the OCF export stops emitting phantom convertible issuances', () => {
    it('emits one TX_CONVERTIBLE_ISSUANCE per real SAFE', async () => {
      const { result } = await withTable(MIXED, async (m) => {
        const safes = await m.SAFE.findByCompany('COMP-A');
        return safes.map(m.ocf.mapSAFE);
      });

      // Pre-fix: four TX_CONVERTIBLE_ISSUANCE objects, three fabricated from a
      // share class, an equity plan and a conversion. OCF is the interchange
      // format sent to investors and auditors in diligence.
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        object_type: 'TX_CONVERTIBLE_ISSUANCE',
        security_id: 'safe-1',
        investment_amount: { amount: '50000', currency: 'USD' }
      });
    });
  });

  describe('the conversion preview is not poisoned by a foreign row', () => {
    it('aggregates stay numeric — a foreign row made the whole total NaN', async () => {
      const { result } = await withTable([SHARE_CLASS, REAL_SAFE], async (m) =>
        m.conversions.previewRoundConversions('COMP-A', {
          roundName: 'Series A',
          roundType: 'priced',
          preMoneyValuation: 20000000,
          pricePerShare: 2,
          fullyDilutedShares: 10000000,
          totalRoundSize: 5000000
        })
      );

      // Pre-fix: eligibleSAFEsCount 2, totalInvestment NaN, totalShares NaN.
      // `totalInvestment += undefined` poisons the running total, and NaN
      // serialises to null — so the dilution figure a founder reads before
      // signing a priced round rendered blank.
      expect(result.eligibleSAFEsCount).toBe(1);
      expect(result.totalInvestment).toBe(50000);
      expect(Number.isNaN(result.totalSharesFromConversion)).toBe(false);
      expect(result.totalSharesFromConversion).toBe(50000);
    });
  });

  describe('AVAILABILITY — the guard must not hide or refuse genuine rows', () => {
    it('a LEGACY row with no `_type` is still returned', async () => {
      // Every pre-existing production row looks like this. A `_type`-keyed
      // predicate would hide the entire real table.
      const { result } = await withTable([LEGACY_SAFE], (m) => m.SAFE.findByCompany('COMP-A'));

      expect(result).toHaveLength(1);
      expect(result[0].safeId).toBe('safe-legacy');
    });

    it('several genuine SAFEs are all returned, not just the first', async () => {
      const { result } = await withTable([SHARE_CLASS, REAL_SAFE, LEGACY_SAFE], (m) =>
        m.SAFE.findByCompany('COMP-A')
      );

      expect(result.map((s) => s.safeId).sort()).toEqual(['safe-1', 'safe-legacy']);
    });

    it('findOne SKIPS a foreign row rather than stopping on it', async () => {
      // THE REGRESSION THIS FIX'S OWN SECOND DRAFT INTRODUCED, caught here and
      // not by review. A conversion row and its SAFE ALWAYS collide on
      // `{ safeId }` — `SAFEConversion.safeId` is required and names the SAFE —
      // so a wrapper that reduces a foreign hit to null returns null for a SAFE
      // that demonstrably exists. That is an availability outage caused BY the
      // guard, which is worse than the leak it closes.
      //
      // `filterInert: false` drives the `_scanPagesFor` client-side fallback,
      // which is the path #1688's base-class fix did not reach.
      const { result } = await withTable(
        [CONVERSION, REAL_SAFE],
        (m) => m.SAFE.findOne({ safeId: 'safe-1' }),
        { filterInert: false }
      );

      expect(result).not.toBeNull();
      expect(result.row_id).toBe('row-safe');
      expect(result.conversionId).toBeUndefined();
    });

    it('findOne still finds a SAFE when no foreign row is in the way', async () => {
      const { result } = await withTable([REAL_SAFE], (m) => m.SAFE.findOne({ safeId: 'safe-1' }), {
        filterInert: false
      });

      expect(result).not.toBeNull();
      expect(result.safeId).toBe('safe-1');
    });

    it('findById returns null for an id that is genuinely absent', async () => {
      const { result } = await withTable([SHARE_CLASS, REAL_SAFE], (m) => m.SAFE.findById('nope'), {
        filterInert: false
      });

      expect(result).toBeNull();
    });

    it('findById does not resolve a ShareClass row as a SAFE', async () => {
      const { result } = await withTable([SHARE_CLASS, REAL_SAFE], (m) => m.SAFE.findById('row-sc'), {
        filterInert: false
      });

      expect(result).toBeNull();
    });
  });

  describe('a bounded page is filled with SAFEs, not silently short', () => {
    /** `n` SAFEs interleaved with `n` share classes, so every page is mixed. */
    const interleaved = (n) => {
      const rows = [];
      for (let i = 0; i < n; i += 1) {
        rows.push({
          row_id: `row-sc-${i}`,
          row_data: { shareClassId: `SC-${i}`, companyId: 'COMP-A' }
        });
        rows.push({
          row_id: `row-safe-${i}`,
          row_data: { safeId: `safe-${i}`, companyId: 'COMP-A', investmentAmount: 1000 }
        });
      }
      return rows;
    };

    it('returns a FULL page when enough SAFEs exist behind the foreign rows', async () => {
      // Post-filtering a server-side page of 4 that held 2 share classes would
      // return 2 SAFEs and read as the end of the list — the silent-truncation
      // shape of #1222. The old `limit * 3` workaround in the controller was a
      // guess at this; the model now reads forward instead.
      const { result } = await withTable(interleaved(10), (m) =>
        m.SAFE.find({ companyId: 'COMP-A' }, { limit: 4 })
      );

      expect(result).toHaveLength(4);
      expect(result.every((r) => r.safeId && !r.shareClassId)).toBe(true);
    });

    it('never returns MORE than the caller asked for', async () => {
      const { result } = await withTable(interleaved(10), (m) =>
        m.SAFE.find({ companyId: 'COMP-A' }, { limit: 3 })
      );

      // The old controller path could hand back up to `limit * 3` rows as one
      // page, so `pages` in the response was always 1.
      expect(result).toHaveLength(3);
    });

    it('returns what exists when the table holds fewer SAFEs than the page size', async () => {
      const { result } = await withTable(interleaved(2), (m) =>
        m.SAFE.find({ companyId: 'COMP-A' }, { limit: 50 })
      );

      expect(result).toHaveLength(2);
    });

    it('an all-foreign table terminates and returns empty rather than scanning forever', async () => {
      const allForeign = Array.from({ length: 6 }, (_, i) => ({
        row_id: `row-sc-${i}`,
        row_data: { shareClassId: `SC-${i}`, companyId: 'COMP-A' }
      }));

      const { result, calls } = await withTable(allForeign, (m) =>
        m.SAFE.find({ companyId: 'COMP-A' }, { limit: 2 })
      );

      expect(result).toEqual([]);
      // Bounded by MAX_OVERREAD_PAGES, so one page request cannot become an
      // unbounded scan of a table that is mostly another model's rows.
      expect(calls.query.length).toBeLessThanOrEqual(6);
    });

    it('an unbounded read (no limit) is a single pass, not a paged walk', async () => {
      const { result, calls } = await withTable(MIXED, (m) =>
        m.SAFE.findByCompany('COMP-A')
      );

      expect(result).toHaveLength(1);
      expect(calls.query).toHaveLength(1);
    });
  });

  describe('SAFE writes cannot reach a foreign row', () => {
    it('updateOne writes when the target is a real SAFE', async () => {
      const { calls } = await withTable([REAL_SAFE], (m) =>
        m.SAFE.updateOne({ safeId: 'safe-1' }, { $set: { notes: 'ok' } })
      );

      expect(calls.update).toHaveLength(1);
    });

    it('updateOne writes to a LEGACY SAFE', async () => {
      const { calls } = await withTable([LEGACY_SAFE], (m) =>
        m.SAFE.updateOne({ safeId: 'safe-legacy' }, { $set: { notes: 'ok' } })
      );

      expect(calls.update).toHaveLength(1);
    });

    it('updateOne issues NO write against a share-class row', async () => {
      const { calls } = await withTable([SHARE_CLASS], (m) =>
        m.SAFE.updateOne({ shareClassId: 'SC-1' }, { $set: { notes: 'nope' } })
      );

      expect(calls.update).toHaveLength(0);
    });

    it('deleteOne issues NO delete against a share-class row', async () => {
      // #818 is this repo's precedent for a filter bug deleting a whole
      // ShareClass table in production, so this asserts the request never goes
      // out rather than only that a count came back zero.
      const { calls } = await withTable([SHARE_CLASS], (m) =>
        m.SAFE.deleteOne({ shareClassId: 'SC-1' })
      );

      expect(calls.delete).toHaveLength(0);
    });

    it('deleteOne deletes a real SAFE', async () => {
      const { calls } = await withTable([REAL_SAFE], (m) => m.SAFE.deleteOne({ safeId: 'safe-1' }));

      expect(calls.delete).toHaveLength(1);
    });

    it('deleteOne issues NO delete against a CONVERSION row', async () => {
      const { calls } = await withTable([CONVERSION], (m) =>
        m.SAFE.deleteOne({ safeId: 'safe-1' })
      );

      expect(calls.delete).toHaveLength(0);
    });
  });

  describe('SAFEConversion is guarded in the mirror direction', () => {
    it('findByCompany returns only conversions', async () => {
      const { result } = await withTable(MIXED, (m) => m.SAFEConversion.findByCompany('COMP-A'));

      expect(result).toHaveLength(1);
      expect(result[0].conversionId).toBe('conv-1');
    });

    it('getTotalSharesForRound sums only conversion rows', async () => {
      // Issue #1771 (part 2) added a required `companyId` to this selector, so
      // the call below now passes one. Both fixtures are at COMP-A ON PURPOSE:
      // that makes the #1701 row-type guard the ONLY thing that can exclude the
      // SAFE row, which is what this test is for. Had the SAFE row been left at
      // a different company, the new tenancy filter would exclude it and this
      // test would pass without the row-type guard doing anything — green for
      // the wrong reason, and the row-type guard could then be deleted without
      // a failure here.
      const withShares = {
        row_id: 'row-safe-shares',
        row_data: { safeId: 'safe-2', companyId: 'COMP-A', sharesIssued: 999, status: 'executed' }
      };
      const executed = {
        row_id: 'row-conv-x',
        row_data: {
          conversionId: 'conv-x',
          safeId: 'safe-1',
          companyId: 'COMP-A',
          fundingRoundId: 'FR-1',
          status: 'executed',
          sharesIssued: 4242
        }
      };

      const { result } = await withTable([withShares, executed], (m) =>
        m.SAFEConversion.getTotalSharesForRound('FR-1', 'COMP-A')
      );

      // This figure is how many shares a funding round issued.
      expect(result).toBe(4242);
    });

    it('updateOne issues NO write against a SAFE row', async () => {
      const { calls } = await withTable([REAL_SAFE], (m) =>
        m.SAFEConversion.updateOne({ safeId: 'safe-1' }, { $set: { status: 'executed' } })
      );

      expect(calls.update).toHaveLength(0);
    });

    it('updateOne writes to a real conversion', async () => {
      const { calls } = await withTable([CONVERSION], (m) =>
        m.SAFEConversion.updateOne({ conversionId: 'conv-1' }, { $set: { status: 'executed' } })
      );

      expect(calls.update).toHaveLength(1);
    });
  });

  describe('ShareClass (#1398) is not regressed by the new guards', () => {
    it('still returns only share classes from the same mixed table', async () => {
      const { result } = await withTable(MIXED, (m) => m.ShareClass.findByCompany('COMP-A'));

      expect(result).toHaveLength(1);
      expect(result[0].shareClassId).toBe('SC-1');
    });
  });
});
