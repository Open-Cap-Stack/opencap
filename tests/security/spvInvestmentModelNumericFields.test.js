'use strict';

/**
 * Issue #1829 — five uncoerced sums in the SPV models, one of which is a
 * validation guard that INVERTS IN BOTH DIRECTIONS.
 *
 *   models/SPVInvestment.js:240   getTotalInvestment        + (inv.investmentAmount || 0)
 *   models/SPVInvestment.js:250   getTotalEquityAllocated   + (inv.equityPercentage  || 0)
 *   models/SPVInvestment.js:266   getInvestorBreakdown      + (inv.investmentAmount || 0)
 *   models/SPVInvestment.js:267   getInvestorBreakdown      + (inv.equityPercentage  || 0)
 *   models/SPVAssetModel.js:288   getTotalValue             + (asset.currentValue   || 0)
 *
 * ZeroDB returns numeric fields as STRINGS for real rows (#1220, measured on
 * live production data) and the base model enforces neither declared types nor
 * `required` (#1189). `|| 0` does not help: `'1000000'` is truthy, so it keeps
 * the string and `+` concatenates.
 *
 * WHY THIS IS A LANDMINE AND NOT AN ORDINARY LATENT BUG
 *
 * `wouldExceedEquityLimit` is wrong in BOTH directions, and the two have very
 * different consequences:
 *
 *   FALSE POSITIVE — rejects a legitimate allocation
 *     one 40% investment, asking about a further 25% (total 65%, allowed)
 *     currentTotal -> '040';  '040' + 25 -> '04025';  4025 > 100 -> TRUE
 *
 *   CORRECT, FOR THE WRONG REASON — the case anyone tests first
 *     40% + 60% allocated, asking about a further 1%
 *     currentTotal -> '04060'; -> 406025 > 100 -> TRUE  (right answer, wrong maths)
 *
 *   FALSE NEGATIVE — ALLOWS a real over-allocation
 *     one 0.5% investment, asking about a further 100% (total 100.5%, refused)
 *     currentTotal -> '00.5'; concatenation compares BELOW 100 -> FALSE
 *     so the allocation is permitted and the SPV ends up past 100%
 *
 * The middle case is why it survives review: the guard returns `true` for
 * almost every input, because concatenating two numeric strings and comparing
 * to 100 is nearly always `> 100`. So the first developer to wire this up will
 * test "does it reject an over-allocation?", get `true`, and conclude it works.
 *
 * The false positive is what users report, as "the form is broken" — which is
 * not attributed to arithmetic. The false NEGATIVE is reported as nothing at
 * all, and surfaces later as an SPV whose equity does not add up, which is
 * unreconstructable after the fact (#1365's shape). Both directions are
 * asserted below; fixing only the direction the issue leads with would leave
 * the worse half live.
 *
 * REACHABILITY — these five have no callers today, verified from the IMPORT side
 *
 * `controllers/SPVNested.js:13-14` requires both models but calls none of the
 * five. Every other apparent hit is a different module with a coinciding
 * method name: `fundraisingAnalyticsService.getInvestorBreakdown` and
 * `models/SecurityIssuance.getTotalValue`.
 *
 * Checking the import line rather than the symbol name is load-bearing here,
 * not pedantry. There are TWO SPV asset models with near-identical names:
 *
 *   models/SPVAssetModel.js   table spv_asset_models   field spvId    <- this one
 *   models/SPVasset.js        table spv_assets         field SPVID
 *
 * Reading the wrong one produced a withdrawn security escalation (#1622), and
 * the same name pair produced two silently-dead security suites (#1793), where
 * `models/SPVAsset.js` — a file that does not exist in git — was required by
 * two test files and resolved only because macOS case-folds it.
 *
 * WHY THESE TESTS ARE NOT BEHAVIOURAL THROUGH A ROUTE
 *
 * There is no route. They drive the real model methods over a faked transport,
 * which is the only honest option for unreachable code — and is stated rather
 * than implied, because a test that looked end-to-end would be claiming
 * coverage of a path that does not exist.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  insertRows: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  useLocalFallback: false,
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project',
}));

const zerodbService = require('../../services/zerodbService');
const SPVInvestment = require('../../models/SPVInvestment');
const SPVAsset = require('../../models/SPVAssetModel');

const SPV_ID = 'SPV-1829';

/**
 * Rows shaped the way the ADAPTER returns them: numeric fields as STRINGS,
 * `row_id` only, never `_id`. A fixture of numbers cannot be produced by the
 * real store, so it would prove nothing — the #1706 harness trap, and the
 * reason no existing test caught any of these five.
 */
const serveRows = (rows) => {
  zerodbService.queryTable.mockImplementation(async () => ({
    data: rows.map((row, i) => ({ row_id: `row-${i}`, row_data: { ...row } })),
  }));
};

const investment = (overrides = {}) => ({
  investmentId: 'INV-1',
  spvId: SPV_ID,
  investorId: 'investor-1',
  investorType: 'individual',
  status: 'active',
  investmentAmount: '1000000',
  equityPercentage: '40',
  ...overrides,
});

const asset = (overrides = {}) => ({
  assetId: 'AST-1',
  spvId: SPV_ID,
  status: 'active',
  currentValue: '500000',
  ...overrides,
});

describe('#1829 SPV model sums must add, not concatenate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService._withRetry.mockImplementation((fn) => fn());
  });

  it('REPRODUCES the root cause, so these tests are not measuring nothing', () => {
    // Executed rather than reasoned about, and pinned in both directions: if
    // JS ever stops doing this, the whole file is vacuous and should say so.
    expect('1000000' + '4000000').toBe('10000004000000');
    expect([{ v: '40' }].reduce((t, r) => t + (r.v || 0), 0)).toBe('040');
    // `|| 0` does not protect a truthy string — the detail that makes the
    // defect invisible in review.
    expect('1000000' || 0).toBe('1000000');
  });

  describe('getTotalInvestment', () => {
    it('sums string amounts as numbers', async () => {
      serveRows([
        investment({ investmentAmount: '1000000' }),
        investment({ investmentAmount: '4000000' }),
      ]);

      // The exact integer, not `not.toBeNaN()`. Pre-fix this was the string
      // '010000004000000' — a perfectly good finite value that would pass a
      // NaN check while being wrong by six orders of magnitude.
      await expect(SPVInvestment.getTotalInvestment(SPV_ID)).resolves.toBe(5000000);
    });

    it('treats an absent amount as 0 rather than poisoning the sum', async () => {
      // The `|| 0` intent, preserved. Tested explicitly rather than assumed
      // harmless: #1779 nearly shipped a worse bug by treating the fallback as
      // uniform, and in #1809 a 0 fallback on a strike price would have
      // written a $0 cost basis into a federal tax ledger. For a TOTAL,
      // absent genuinely contributes nothing — which is why 0 is right HERE
      // and was wrong there.
      serveRows([
        investment({ investmentAmount: '1000000' }),
        investment({ investmentAmount: undefined }),
        investment({ investmentAmount: null }),
        investment({ investmentAmount: '' }),
        investment({ investmentAmount: 'not-a-number' }),
      ]);

      await expect(SPVInvestment.getTotalInvestment(SPV_ID)).resolves.toBe(1000000);
    });

    it('returns 0 for an SPV with no investments', async () => {
      serveRows([]);

      await expect(SPVInvestment.getTotalInvestment(SPV_ID)).resolves.toBe(0);
    });

    it('still works when the store returns real numbers', async () => {
      // The opposite vacuity: coercion must not break the already-correct case.
      serveRows([
        investment({ investmentAmount: 1000000 }),
        investment({ investmentAmount: 4000000 }),
      ]);

      await expect(SPVInvestment.getTotalInvestment(SPV_ID)).resolves.toBe(5000000);
    });
  });

  describe('getTotalEquityAllocated', () => {
    it('sums string percentages as numbers', async () => {
      serveRows([
        investment({ equityPercentage: '40' }),
        investment({ equityPercentage: '25' }),
      ]);

      await expect(SPVInvestment.getTotalEquityAllocated(SPV_ID)).resolves.toBe(65);
    });

    it('handles fractional percentages', async () => {
      serveRows([
        investment({ equityPercentage: '0.5' }),
        investment({ equityPercentage: '12.25' }),
      ]);

      await expect(SPVInvestment.getTotalEquityAllocated(SPV_ID)).resolves.toBe(12.75);
    });
  });

  describe('getInvestorBreakdown', () => {
    it('sums both fields per investor type', async () => {
      serveRows([
        investment({ investorType: 'individual', investmentAmount: '1000000', equityPercentage: '20' }),
        investment({ investorType: 'individual', investmentAmount: '500000', equityPercentage: '10' }),
        investment({ investorType: 'institutional', investmentAmount: '4000000', equityPercentage: '40' }),
      ]);

      const breakdown = await SPVInvestment.getInvestorBreakdown(SPV_ID);

      expect(breakdown.individual).toEqual({ count: 2, totalAmount: 1500000, totalEquity: 30 });
      expect(breakdown.institutional).toEqual({ count: 1, totalAmount: 4000000, totalEquity: 40 });
      // An untouched type must still report zeroes, not a bare '0' string.
      expect(breakdown.accredited).toEqual({ count: 0, totalAmount: 0, totalEquity: 0 });
    });
  });

  describe('SPVAssetModel.getTotalValue', () => {
    it('sums string values as numbers', async () => {
      serveRows([
        asset({ currentValue: '500000' }),
        asset({ currentValue: '250000' }),
      ]);

      // Pre-fix: the string '0500000250000'.
      await expect(SPVAsset.getTotalValue(SPV_ID)).resolves.toBe(750000);
    });

    it('treats an absent value as 0', async () => {
      serveRows([asset({ currentValue: '500000' }), asset({ currentValue: null })]);

      await expect(SPVAsset.getTotalValue(SPV_ID)).resolves.toBe(500000);
    });
  });

  describe('wouldExceedEquityLimit — the guard that inverted in BOTH directions', () => {
    it('ALLOWS a legitimate allocation (the false positive)', async () => {
      // One 40% investment, asking about a further 25%. Total 65%, allowed.
      // Pre-fix: '040' + 25 -> '04025' -> 4025 > 100 -> true, rejected.
      serveRows([investment({ equityPercentage: '40' })]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 25)).resolves.toBe(false);
    });

    it('REFUSES a real over-allocation from a fractional base (the false NEGATIVE)', async () => {
      // One 0.5% investment, asking about a further 100%. Total 100.5%, refused.
      // Pre-fix the concatenation compared BELOW 100, so this was ALLOWED and
      // the SPV ended up past 100% — the dangerous direction, and the one the
      // issue did not list.
      serveRows([investment({ equityPercentage: '0.5' })]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 100)).resolves.toBe(true);
    });

    it('REFUSES a real over-allocation from a 0.1% base', async () => {
      serveRows([investment({ equityPercentage: '0.1' })]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 100)).resolves.toBe(true);
    });

    it('still refuses the case that was correct for the WRONG reason', async () => {
      // 40% + 60% allocated, asking about a further 1%. Total 101%, refused.
      // Pre-fix this answered `true` too — from '04060' -> 406025 > 100 — which
      // is exactly why wiring this up would have looked like it worked.
      serveRows([
        investment({ equityPercentage: '40' }),
        investment({ equityPercentage: '60' }),
      ]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 1)).resolves.toBe(true);
    });

    it('allows an allocation that lands exactly on 100%', async () => {
      // The boundary. `> 100` is the documented predicate, so exactly 100 is
      // permitted — pinned so a coercion change cannot quietly become `>=`.
      serveRows([
        investment({ equityPercentage: '40' }),
        investment({ equityPercentage: '35' }),
      ]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 25)).resolves.toBe(false);
    });

    it('coerces the CALLER-SUPPLIED percentage too', async () => {
      // A request body carries '25', not 25. Pre-fix both sides of the `+`
      // were suspect, so fixing only the stored total would have left this.
      serveRows([investment({ equityPercentage: '40' })]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, '25')).resolves.toBe(false);
      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, '61')).resolves.toBe(true);
    });

    it('does not fail OPEN on a non-numeric requested percentage', async () => {
      // `NaN > 100` is false, which on a LIMIT check is the fail-open
      // direction — it would permit the allocation. With an explicit 0
      // fallback the guard answers from the stored total alone instead of
      // being short-circuited by a bad argument.
      serveRows([investment({ equityPercentage: '40' })]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 'lots')).resolves.toBe(false);

      serveRows([investment({ equityPercentage: '150' })]);

      // Already over, so it must still say so even with a junk argument.
      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 'lots')).resolves.toBe(true);
    });

    it('refuses any allocation into an SPV already past 100%', async () => {
      serveRows([
        investment({ equityPercentage: '60' }),
        investment({ equityPercentage: '60' }),
      ]);

      await expect(SPVInvestment.wouldExceedEquityLimit(SPV_ID, 1)).resolves.toBe(true);
    });
  });

  describe('the fix is in the files, not only in these tests', () => {
    const fs = require('fs');
    const path = require('path');
    const read = (rel) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');

    it('both models route their sums through the shared helper', () => {
      for (const rel of ['models/SPVInvestment.js', 'models/SPVAssetModel.js']) {
        const src = read(rel);
        expect(src).toContain("require('../utils/numericField')");
        // The defect spelling is gone from both files.
        expect(src).not.toMatch(/\+\s*\(\s*\w+\.(investmentAmount|equityPercentage|currentValue)\s*\|\|\s*0\s*\)/);
      }
    });

    it('every sum over a stored numeric field is coerced', () => {
      const inv = read('models/SPVInvestment.js');
      const ast = read('models/SPVAssetModel.js');

      // Issue #2087: this asserted an exact COUNT of 4, and broke the moment
      // that issue added `getTotalEquityAllocatedDetailed` /
      // `getTotalInvestmentDetailed` — legitimately MORE coerced sum sites,
      // not fewer. An exact count pins the file's shape rather than the
      // property #1829 protects, and it fails in both useless directions: an
      // honest sixth sum fails it, while a regression deleting one
      // `numericField` could pass by adding another elsewhere.
      //
      // Asserted as the invariant instead — a floor so it cannot go vacuous
      // if the regex stops matching, plus the absence of the defect spelling.
      const coerced = inv.match(/numericField\(inv\.(investmentAmount|equityPercentage)\)/g) || [];
      expect(coerced.length).toBeGreaterThanOrEqual(4);

      // A bare `+ inv.field` or `+ (inv.field || 0)` in a reducer IS the
      // #1829 bug, so its absence is the real assertion.
      expect(inv).not.toMatch(/\+\s*inv\.(investmentAmount|equityPercentage)\b/);
      expect(inv).not.toMatch(/\+\s*\(\s*inv\.(investmentAmount|equityPercentage)\s*\|\|/);

      expect(ast).toContain('numericField(asset.currentValue)');
    });

    it('the limit guard coerces BOTH sides', () => {
      const src = read('models/SPVInvestment.js');

      // Issue #2087: the guard now takes its total from
      // `getTotalEquityAllocatedDetailed`, so it can tell a truncated total
      // from a complete one and fail CLOSED rather than open — so the old
      // `numericField(await this.getTotalEquityAllocated` spelling is gone.
      // The property #1829 protects is unchanged: both operands of the
      // comparison are coerced, which is what is asserted.
      expect(src).toMatch(/numericField\(total\)|numericField\(await this\.getTotalEquityAllocated/);
      expect(src).toMatch(/numericField\(newEquityPercentage\)/);
      expect(src).not.toContain('(currentTotal + newEquityPercentage) > 100');
      // The comparison still runs on the two coerced locals, not on raw reads.
      expect(src).toContain('(currentTotal + requestedEquity) > 100');
    });

    it('the two-SPV-asset-models hazard is recorded where it will be read', () => {
      // #1622 was withdrawn because of this confusion and #1793 was caused by
      // it. A note in the file is cheap; rediscovering it a third time is not.
      const src = read('models/SPVAssetModel.js');

      expect(src).toContain('spv_asset_models');
      expect(src).toMatch(/SPVasset\.js/);
    });
  });
});
