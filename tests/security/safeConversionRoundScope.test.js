'use strict';

/**
 * Issue #1771 part (2) — `fundingRoundId` is a caller-chosen grouping key, and
 * FIVE functions use it as their only selector.
 *
 * Part (1) (#1777) validated the two ids `conversion/create` accepts, so a
 * caller can no longer stamp its own rows with a foreign `fundingRoundId`. This
 * is the other half: the functions that READ and WRITE by that key.
 *
 *   models/SAFEConversion.js:264   findByFundingRound
 *   models/SAFEConversion.js:285   getPendingForRound
 *   models/SAFEConversion.js:294   getTotalSharesForRound   <- missed by part (1)
 *   services/safeConversionService.js:234   approveRoundConversions
 *   services/safeConversionService.js:357   executeRoundConversions
 *
 * ## Measured before the fix, not assumed
 *
 * Two pending conversions sharing `fundingRoundId: 'FR-SHARED'`, one in COMP-A
 * and one in COMP-VICTIM, through the real models and the real `queryTable`
 * seam:
 *
 *   findByFundingRound      -> conv-A/COMP-A, conv-B/COMP-VICTIM
 *   getPendingForRound      -> conv-A/COMP-A, conv-B/COMP-VICTIM
 *   getTotalSharesForRound  -> 1000099   (100 + the victim's 999999)
 *   approveRoundConversions -> approved conv-A AND conv-B
 *   executeRoundConversions -> executed conv-A AND conv-B
 *
 * `executeRoundConversions` is the severe one: executing a conversion issues
 * equity and writes `SAFE.recordConversion`. So the assertions that matter most
 * below are the ones proving the victim's conversion is never handed to
 * `executeConversion` at all — a check after the fact would be worthless,
 * exactly as #898 established for the single-conversion path.
 *
 * ## Why the filter is applied in JS and not handed to ZeroDB
 *
 * Adding `companyId` to the query object would look like the fix and would not
 * be one. ZeroDB cannot filter inside `row_data` (`ZeroDBModel._scanPagesFor`),
 * so a `companyId` term is accepted and ignored — the same asymmetry that makes
 * the shared `securities` table leak in #1398/#1701, and the same reason
 * #1377 moved exportController and billingService to post-filtering. The
 * `filterInert` transport below models that behaviour, so a fix that only added
 * a query term would leave these tests red.
 *
 * ## Still unreachable
 *
 * None of the five has a production caller (`grep -rn` across `controllers/`
 * and `routes/` finds only tests; `routes/v1/safeRoutes.js` exposes only
 * conversion/preview, conversion/create and conversion/:conversionId/execute).
 * That is why this is hardening and not an incident — and it is the cheapest
 * possible moment to scope them, before the round workflow picks a caller.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Load the models fresh against a recording transport, so what is asserted is
 * the request the model actually issues.
 *
 * The `filter` is deliberately NOT honoured: ZeroDB accepts and ignores a
 * filter on a `row_data` field, so every query comes back with the whole page.
 * Stubbing it any other way would let a query-term-only "fix" pass vacuously.
 * `skip`/`limit` ARE honoured — those are real ZeroDB paging parameters.
 *
 * Mirrors tests/security/safeSharedTableGuard.test.js's harness, which exists
 * for the same table and the same reason.
 */
const withTable = async (rows, fn) => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const calls = { query: [], update: [] };
  const original = {};

  for (const m of ['queryTable', 'queryRows', 'updateRows', '_withRetry', 'client', 'projectId']) {
    if (zerodb[m] !== undefined) original[m] = zerodb[m];
  }

  zerodb._withRetry = async (f) => f();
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
    const page = rows.slice(skip, limit ? skip + limit : undefined);
    return { rows: page.map((r) => ({ row_id: r.row_id, row_data: r.row_data })) };
  };
  zerodb.queryRows = zerodb.queryTable;
  zerodb.updateRows = async (table, opts) => {
    calls.update.push({ table, filter: opts && opts.filter });
    return { modified_count: 1, matched_count: 1 };
  };

  try {
    const result = await fn({
      // eslint-disable-next-line global-require
      SAFEConversion: require(path.join(REPO, 'models/SAFEConversion')),
      // Required inside the same module registry as the model above — a
      // resetModules() in the callback would hand back a service whose
      // transport is unstubbed, and the assertion would then pass or fail for
      // a reason unrelated to the scoping.
      // eslint-disable-next-line global-require
      conversions: require(path.join(REPO, 'services/safeConversionService'))
    });
    return { calls, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

const MINE = {
  row_id: 'row-mine',
  row_data: {
    conversionId: 'conv-mine',
    safeId: 'safe-mine',
    companyId: 'COMP-MINE',
    fundingRoundId: 'FR-SHARED',
    investorName: 'Mine LP',
    status: 'pending',
    sharesIssued: 100
  }
};

const VICTIM = {
  row_id: 'row-victim',
  row_data: {
    conversionId: 'conv-victim',
    safeId: 'safe-victim',
    companyId: 'COMP-VICTIM',
    fundingRoundId: 'FR-SHARED',
    investorName: 'Victim LP',
    status: 'pending',
    sharesIssued: 999999
  }
};

/** Tenancy under a #970 alias rather than the literal `companyId`. */
const VICTIM_ALIAS = {
  row_id: 'row-victim-alias',
  row_data: {
    conversionId: 'conv-victim-alias',
    safeId: 'safe-victim-alias',
    company_id: 'COMP-VICTIM',
    fundingRoundId: 'FR-SHARED',
    investorName: 'Victim Alias LP',
    status: 'pending',
    sharesIssued: 500000
  }
};

/** A conversion with no tenancy under ANY known spelling. */
const UNTENANTED = {
  row_id: 'row-untenanted',
  row_data: {
    conversionId: 'conv-untenanted',
    safeId: 'safe-untenanted',
    fundingRoundId: 'FR-SHARED',
    investorName: 'Legacy LP',
    status: 'pending',
    sharesIssued: 7
  }
};

const withStatus = (row, status) => ({
  ...row,
  row_data: { ...row.row_data, status }
});

describe('#1771 part 2 — round-level selectors are company-scoped', () => {
  describe('models/SAFEConversion read selectors', () => {
    it('findByFundingRound returns only this company\'s conversions', async () => {
      const { result } = await withTable([MINE, VICTIM], (m) =>
        m.SAFEConversion.findByFundingRound('FR-SHARED', 'COMP-MINE')
      );

      expect(result.map((r) => r.conversionId)).toEqual(['conv-mine']);
    });

    it('findByFundingRound excludes a row tenanted under a #970 alias', async () => {
      // `resourceCompanyId` reads six spellings. A filter written against the
      // literal `companyId` only would let `company_id: 'COMP-VICTIM'` through
      // as untenanted-or-mine depending on the comparison, so the alias case is
      // asserted rather than assumed — this is the shape #970 was filed for.
      const { result } = await withTable([MINE, VICTIM_ALIAS], (m) =>
        m.SAFEConversion.findByFundingRound('FR-SHARED', 'COMP-MINE')
      );

      expect(result.map((r) => r.conversionId)).toEqual(['conv-mine']);
    });

    it('findByFundingRound excludes a conversion with NO tenancy', async () => {
      // #970's rule: tenancy that cannot be determined under any known field is
      // DENIED, not allowed. Asserted here because the opposite choice — letting
      // legacy untenanted rows through — is the one that silently reopens this.
      const { result } = await withTable([MINE, UNTENANTED], (m) =>
        m.SAFEConversion.findByFundingRound('FR-SHARED', 'COMP-MINE')
      );

      expect(result.map((r) => r.conversionId)).toEqual(['conv-mine']);
    });

    it('getPendingForRound returns only this company\'s pending conversions', async () => {
      const { result } = await withTable([MINE, VICTIM], (m) =>
        m.SAFEConversion.getPendingForRound('FR-SHARED', 'COMP-MINE')
      );

      expect(result.map((r) => r.conversionId)).toEqual(['conv-mine']);
    });

    it('getTotalSharesForRound counts only this company\'s shares', async () => {
      // This figure is HOW MANY SHARES A FUNDING ROUND ISSUED. Unscoped it was
      // 1000099 for a round that issued 100.
      const { result } = await withTable(
        [withStatus(MINE, 'executed'), withStatus(VICTIM, 'executed')],
        (m) => m.SAFEConversion.getTotalSharesForRound('FR-SHARED', 'COMP-MINE')
      );

      expect(result).toBe(100);
    });

    it('getTotalSharesForRound still sums several of this company\'s own rows', async () => {
      // The over-strict direction is the regression that matters more than the
      // leak (#1007, #1688): a scoping fix that drops legitimate rows understates
      // a round's issued shares, which is a cap-table error in the other
      // direction and nothing refuses it.
      const second = {
        row_id: 'row-mine-2',
        row_data: {
          conversionId: 'conv-mine-2',
          safeId: 'safe-mine-2',
          companyId: 'COMP-MINE',
          fundingRoundId: 'FR-SHARED',
          status: 'executed',
          sharesIssued: 250
        }
      };
      const { result } = await withTable(
        [withStatus(MINE, 'executed'), second, withStatus(VICTIM, 'executed')],
        (m) => m.SAFEConversion.getTotalSharesForRound('FR-SHARED', 'COMP-MINE')
      );

      expect(result).toBe(350);
    });
  });

  describe('a missing companyId is refused, not treated as "all companies"', () => {
    /**
     * The decisive design choice. An optional parameter that defaults to
     * unscoped means every existing call site keeps the old behaviour and the
     * fix protects only callers that remember to opt in — and there are no
     * callers yet, so the default IS the behaviour the round workflow will
     * inherit. Throwing is what makes the scoped form the only reachable one.
     *
     * This is the same reasoning #898's own writeup rejected for
     * `executeConversion`'s `expectedCompanyId`, which was left optional
     * precisely so `executeRoundConversions` "already scoped by fundingRoundId"
     * would keep working. That premise was false (see the service comment this
     * fix corrects), so the optional form bought nothing and hid this.
     */
    it.each([
      ['findByFundingRound', (m) => m.SAFEConversion.findByFundingRound('FR-SHARED')],
      ['getPendingForRound', (m) => m.SAFEConversion.getPendingForRound('FR-SHARED')],
      ['getTotalSharesForRound', (m) => m.SAFEConversion.getTotalSharesForRound('FR-SHARED')],
      ['approveRoundConversions', (m) => m.conversions.approveRoundConversions('FR-SHARED', 'u1')],
      ['executeRoundConversions', (m) => m.conversions.executeRoundConversions('FR-SHARED', 'u1')]
    ])('%s throws when companyId is omitted', async (_name, call) => {
      await expect(
        withTable([MINE, VICTIM], (m) => call(m))
      ).rejects.toThrow(/companyId is required/i);
    });

    it('an empty-string companyId is refused too', async () => {
      // '' is falsy, so a `if (!companyId) throw` catches it — but a check
      // written as `companyId === undefined` would not, and '' would then
      // compare unequal to every row and silently return nothing rather than
      // refusing. Pinned because the two failure modes look identical from the
      // outside and only one is safe.
      await expect(
        withTable([MINE, VICTIM], (m) =>
          m.SAFEConversion.findByFundingRound('FR-SHARED', ''))
      ).rejects.toThrow(/companyId is required/i);
    });
  });

  describe('services/safeConversionService round batches', () => {
    it('approveRoundConversions approves ONLY this company\'s conversions', async () => {
      const approved = [];
      const { result } = await withTable([MINE, VICTIM], async (m) => {
        m.SAFEConversion.approve = async (conversionId) => {
          approved.push(conversionId);
          return { conversionId };
        };
        return m.conversions.approveRoundConversions('FR-SHARED', 'u1', 'COMP-MINE');
      });

      expect(approved).toEqual(['conv-mine']);
      expect(result.approvedCount).toBe(1);
      expect(result.results.map((r) => r.conversionId)).toEqual(['conv-mine']);
    });

    it('executeRoundConversions never hands the victim row to executeConversion', async () => {
      // THE DECISIVE ASSERTION. executeConversion issues equity and writes
      // SAFE.recordConversion, so the victim's conversionId must never reach it
      // — not be rejected inside it. #898 made the same distinction for the
      // single-conversion path and it is the one that actually bounds the damage.
      const executed = [];
      const { result } = await withTable(
        [withStatus(MINE, 'approved'), withStatus(VICTIM, 'approved')],
        async (m) => {
          m.conversions.executeConversion = async (conversionId) => {
            executed.push(conversionId);
            return { conversionId };
          };
          return m.conversions.executeRoundConversions('FR-SHARED', 'u1', false, 'COMP-MINE');
        }
      );

      expect(executed).toEqual(['conv-mine']);
      expect(result.executedCount).toBe(1);
    });

    it('executeRoundConversions passes companyId through as expectedCompanyId', async () => {
      // Belt and braces, and the reason #898's optional parameter now has a
      // caller that supplies it: the batch filters the list, and the per-row
      // execute re-asserts tenancy on the row it actually loaded. Either alone
      // would be enough today; both together survive one of them being edited.
      const seen = [];
      await withTable([withStatus(MINE, 'approved')], async (m) => {
        m.conversions.executeConversion = async (conversionId, userId, grantId, expected) => {
          seen.push({ conversionId, expected });
          return { conversionId };
        };
        return m.conversions.executeRoundConversions('FR-SHARED', 'u1', false, 'COMP-MINE');
      });

      expect(seen).toEqual([{ conversionId: 'conv-mine', expected: 'COMP-MINE' }]);
    });

    it('a victim-only round reports zero rather than throwing', async () => {
      // An empty result is the correct answer for "approve my conversions in a
      // round where I have none" — and it must be indistinguishable from a
      // nonexistent round, so no error leaks the fact that OTHER companies have
      // conversions under that key (the anti-enumeration choice the rest of
      // this controller makes with 404-not-403).
      const approved = [];
      const { result } = await withTable([VICTIM], async (m) => {
        m.SAFEConversion.approve = async (conversionId) => {
          approved.push(conversionId);
          return { conversionId };
        };
        return m.conversions.approveRoundConversions('FR-SHARED', 'u1', 'COMP-MINE');
      });

      expect(approved).toEqual([]);
      expect(result.approvedCount).toBe(0);
    });
  });

  describe('the row-type guard from #1701 still holds', () => {
    it('a SAFE row carrying sharesIssued is excluded even at the right company', async () => {
      // models/SAFEConversion.js shares the physical `securities` table. The
      // company filter this fix adds must COMPOSE with #1701's conversion-row
      // predicate, not replace it — a same-company SAFE row passes the tenancy
      // test and must still be excluded from a conversion read.
      const safeRow = {
        row_id: 'row-safe',
        row_data: {
          safeId: 'safe-other',
          companyId: 'COMP-MINE',
          fundingRoundId: 'FR-SHARED',
          status: 'executed',
          sharesIssued: 888
        }
      };
      const { result } = await withTable(
        [safeRow, withStatus(MINE, 'executed')],
        (m) => m.SAFEConversion.getTotalSharesForRound('FR-SHARED', 'COMP-MINE')
      );

      expect(result).toBe(100);
    });
  });
});
