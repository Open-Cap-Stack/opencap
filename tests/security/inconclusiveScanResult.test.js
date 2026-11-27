'use strict';

/**
 * Issue #1752 (part 2) — an INCONCLUSIVE scan was indistinguishable from a
 * confirmed absence, so a guard consuming it fails OPEN.
 *
 * `_scanPagesFor` walks the table in pages when ZeroDB's server-side filter
 * cannot answer (it cannot filter inside `row_data`). On reaching #1222's
 * 10,000-row bound it logged at ERROR and then:
 *
 *     return null;        // byte-identical to "this row does not exist"
 *
 * ## THE CONTRACT OVERCLAIMED, WHICH IS WHY THIS IS A BUG AND NOT A GAP
 *
 * Both the log line and the MAX_SCAN_PAGES docblock said the result "is
 * reported as INCONCLUSIVE rather than as a confirmed absence". It was
 * LOGGED as inconclusive and RETURNED as a plain null. The only consumer of
 * the distinction was a human reading Railway logs — which is exactly how
 * #1752 came to be diagnosed only once someone had log access that two
 * earlier investigators lacked, after the 499 timeouts had been misread as
 * #1609's "residual 500" for hours.
 *
 * A docblock promising a guarantee the code does not provide is the
 * #1659/#1687 shape, where a false sentence was cited by eleven closed issues
 * before anyone measured it. So it is fixed rather than reworded.
 *
 * ## WHY THE RETURN TYPE DID NOT CHANGE
 *
 * ~505 `findOne` and ~186 `findById` call sites, across ~122 models
 * inheriting these methods. Changing the signature of the most-called read in
 * the codebase, to serve the few callers that need the distinction, trades a
 * silent-wrong-answer bug for a repo-wide outage — #1007 in the wrong
 * direction. So the default is untouched and the distinction is opt-in.
 *
 * ## WHAT THIS FILE ASSERTS
 *
 * Against the REAL model over a stubbed transport holding 20,000 non-matching
 * rows, so the bound is genuinely reached rather than simulated. A test that
 * stubbed `_scanPagesFor` itself would prove nothing about the boundary this
 * issue is about.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.AINATIVE_API_TOKEN = 'test-token';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn().mockResolvedValue({}),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const fs = require('fs');
const path = require('path');
const zerodbService = require('../../services/zerodbService');
const { createModel } = require('../../models/base/ZeroDBModel');

/** #1222's bound: 50 pages of 200. */
const SCAN_BOUND_ROWS = 10000;

/**
 * A table of `total` rows, none of which match the caller's filter — which is
 * the production situation: a self-registered investor has no `stakeholders`
 * row by construction, so the scan can never exit early and ALWAYS runs to
 * the bound.
 *
 * The server-side filter returns empty for any non-empty filter, which is the
 * real ZeroDB behaviour that makes the client-side fallback engage at all.
 */
function installTable({ total, matching = null }) {
  let pagesServed = 0;

  zerodbService.queryTable.mockImplementation(async (_t, opts = {}) => {
    const { filter = {}, limit = 100, skip = 0 } = opts;

    if (Object.keys(filter).length > 0) {
      // ZeroDB cannot filter inside row_data — this is what forces the scan.
      return { data: [] };
    }

    pagesServed += 1;
    const rows = [];
    const available = Math.max(0, total - skip);
    for (let i = 0; i < Math.min(limit, available); i += 1) {
      const index = skip + i;
      const isMatch = matching !== null && index === matching;
      rows.push({
        row_id: `row-${index}`,
        row_data: isMatch
          ? { investorId: 'target', marker: 'FOUND' }
          : { investorId: `other-${index}` }
      });
    }
    return { data: rows };
  });

  return { pagesServed: () => pagesServed };
}

const makeModel = (table = 'big_table') =>
  createModel(table, { investorId: { type: 'string' } });

describe('#1752 — an inconclusive scan must be distinguishable from an absence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    console.error.mockRestore?.();
  });

  describe('control: the bound is really reached', () => {
    it('scans to the bound when nothing matches', async () => {
      const table = installTable({ total: 20000 });
      const model = makeModel();

      await model.findOne({ investorId: 'does-not-exist' });

      // 50 pages of 200. If this is lower, the harness is not reproducing the
      // condition and every assertion below would be vacuous.
      expect(table.pagesServed()).toBe(SCAN_BOUND_ROWS / 200);
    });

    it('still finds a row that exists, and stops early', async () => {
      const table = installTable({ total: 20000, matching: 450 });
      const model = makeModel();

      const found = await model.findOne({ investorId: 'target' });

      expect(found).toBeTruthy();
      expect(found.marker).toBe('FOUND');
      // Found on page 3 (rows 400-599), so it must not have walked all 50.
      expect(table.pagesServed()).toBeLessThan(10);
    });

    it('reports a CONFIRMED absence as null on a small table', async () => {
      installTable({ total: 150 });
      const model = makeModel();

      // The table is exhausted well before the bound, so null here is a real
      // absence and must stay a plain null — the fix must not turn every
      // not-found into an error.
      await expect(model.findOne({ investorId: 'nope' })).resolves.toBeNull();
    });
  });

  describe('the default behaviour is unchanged', () => {
    it('returns null on an inconclusive scan when the option is absent', async () => {
      installTable({ total: 20000 });
      const model = makeModel();

      // ~691 existing call sites depend on this. The fix is opt-in precisely
      // so none of them change behaviour.
      await expect(model.findOne({ investorId: 'does-not-exist' }))
        .resolves.toBeNull();
    });

    it('returns null when the option is explicitly false', async () => {
      installTable({ total: 20000 });
      const model = makeModel();

      await expect(model.findOne(
        { investorId: 'does-not-exist' },
        { throwOnInconclusiveScan: false }
      )).resolves.toBeNull();
    });
  });

  describe('opt-in: throwOnInconclusiveScan', () => {
    it('throws SCAN_INCONCLUSIVE instead of reporting a false absence', async () => {
      installTable({ total: 20000 });
      const model = makeModel('stakeholders');

      await expect(model.findOne(
        { investorId: 'does-not-exist' },
        { throwOnInconclusiveScan: true }
      )).rejects.toMatchObject({
        code: 'SCAN_INCONCLUSIVE',
        tableName: 'stakeholders',
        rowsScanned: SCAN_BOUND_ROWS
      });
    });

    it('does NOT throw on a confirmed absence, even with the option set', async () => {
      installTable({ total: 150 });
      const model = makeModel();

      // The whole point: the option distinguishes "could not tell" from
      // "definitely not there". If it threw here it would be a blunt
      // availability regression rather than a guard.
      await expect(model.findOne(
        { investorId: 'nope' },
        { throwOnInconclusiveScan: true }
      )).resolves.toBeNull();
    });

    it('does NOT throw when the row is found', async () => {
      installTable({ total: 20000, matching: 450 });
      const model = makeModel();

      const found = await model.findOne(
        { investorId: 'target' },
        { throwOnInconclusiveScan: true }
      );
      expect(found.marker).toBe('FOUND');
    });

    it('does not leak the option into the wire query', async () => {
      installTable({ total: 20000 });
      const model = makeModel();

      await model.findOne(
        { investorId: 'x' },
        { throwOnInconclusiveScan: true }
      ).catch(() => {});

      // `find` destructures only projection/sort/skip/limit, but asserting it
      // means a future refactor that spreads options onto the request cannot
      // silently start sending an internal flag to ZeroDB.
      for (const call of zerodbService.queryTable.mock.calls) {
        const sent = JSON.stringify(call[1] ?? {});
        expect(sent).not.toContain('throwOnInconclusiveScan');
      }
    });
  });

  describe('the lastScanWasInconclusive diagnostic', () => {
    it('is set after an inconclusive scan', async () => {
      installTable({ total: 20000 });
      const model = makeModel();

      await model.findOne({ investorId: 'does-not-exist' });

      expect(model.lastScanWasInconclusive).toBe(true);
    });

    it('is CLEARED by a later conclusive scan', async () => {
      const model = makeModel();

      installTable({ total: 20000 });
      await model.findOne({ investorId: 'does-not-exist' });
      expect(model.lastScanWasInconclusive).toBe(true);

      // A sticky flag would report every healthy lookup as inconclusive from
      // then on — failing CLOSED on good reads, which is the more damaging
      // direction and exactly how a well-meant guard becomes an outage.
      installTable({ total: 150 });
      await model.findOne({ investorId: 'nope' });
      expect(model.lastScanWasInconclusive).toBe(false);
    });
  });

  /**
   * The concrete fail-open #1752 identified, asserted end-to-end through the
   * real service rather than only at the model boundary — because the issue's
   * point is not that the model returns null, it is that a GUARD consumes
   * that null as an answer.
   */
  describe('assertInvestorInCompany fails closed on an unconfirmable lookup', () => {
    /**
     * Loaded ONCE, not through `jest.resetModules()`.
     *
     * Worth recording, because the resetModules version looked obviously
     * right and silently broke the test: resetting the registry gives the
     * reloaded service a FRESH `zerodbService` mock, discarding the
     * `mockImplementation` that `installTable` just set. `queryTable` then
     * returns `undefined`, no scan happens, and the assertion fails as
     * "resolved instead of rejected" — which reads exactly like the fix not
     * working rather than like the harness not wiring up.
     */
    const loadService = () => require('../../services/kycVerificationService');

    it('refuses a company-side caller when the investor lookup is inconclusive', async () => {
      installTable({ total: 20000 });
      const { assertInvestorInCompany } = loadService();

      // Before the fix this RESOLVED: the 10,000-row bound returned null, the
      // `if (!investor) return;` branch read that as "no investor row exists",
      // and the caller was allowed through — on the exact branch that defends
      // a company-side caller certifying somebody else's investor.
      await expect(
        assertInvestorInCompany('unconfirmable-investor', 'COMP-ATTACKER')
      ).rejects.toThrow();
    });

    it('still allows a confirmed first-time absence through', async () => {
      // 150 rows: the table is exhausted long before the bound, so the
      // absence is real. First-time KYC for a prospective investor must keep
      // working — this is the availability half, and a fix that broke it
      // would be worse than the fail-open it closes.
      installTable({ total: 150 });
      const { assertInvestorInCompany } = loadService();

      await expect(
        assertInvestorInCompany('genuinely-new-investor', 'COMP-1752')
      ).resolves.toBeUndefined();
    });

    it('still returns early for a selfOnly caller with no company', async () => {
      // #1619's relaxation returns before the lookup, so a self-certifying
      // investor never pays the scan and is unaffected either way. Pinned so
      // this fix cannot be blamed for, or accidentally change, that path.
      installTable({ total: 20000 });
      const { assertInvestorInCompany } = loadService();

      await expect(
        assertInvestorInCompany('self-investor', null, { selfOnly: true })
      ).resolves.toBeUndefined();
    });
  });

  describe('the docblock no longer promises what the code cannot do', () => {
    const src = () => fs.readFileSync(
      path.join(__dirname, '../../models/base/ZeroDBModel.js'), 'utf8');

    it('does not assert, unqualified, that the bound is past every table', () => {
      // It was not: `stakeholders` reaches it in production, measured live.
      //
      // The old text is deliberately still PRESENT, quoted inside the
      // correction that retracts it — keeping the retracted claim visible is
      // the #1687 convention and is more useful than deleting it, because a
      // reader who saw the old sentence elsewhere needs to find out it was
      // wrong. So this asserts the sentence is no longer a STANDING claim,
      // not that the words are absent.
      const s = src();
      expect(s).toMatch(/comfortably past every table in this deployment" was FALSE/);
      // And the live counter-evidence must be recorded alongside it, or the
      // retraction is an assertion with nothing behind it.
      expect(s).toMatch(/stakeholders` reaches the bound/);
    });

    it('names the opt-in mechanism, so the claim is checkable', () => {
      const s = src();
      expect(s).toMatch(/1752/);
      expect(s).toMatch(/throwOnInconclusiveScan/);
    });
  });
});
