'use strict';

/**
 * Issue #1873 — all four stakeholder reports read field names no schema
 * declares, so every share count, price and transaction value rendered as 0.
 *
 * A FOURTH defect class, and the one no existing detector can see:
 *
 *   #1661/#1706  right field, wrong SPELLING for ZeroDB (`_id` vs `row_id`)
 *   #1784/#1811  right field, wrong TYPE (string concatenation)
 *   #1033        right field, missing PREDICATE (undefined companyId)
 *   this         a field name the schema NEVER DECLARES AT ALL
 *
 * No type confusion, no id confusion. The reader asks for a key that is not on
 * the row, gets `undefined`, and `|| 0` makes it a confident zero.
 *
 * WHY IT SURVIVED REVIEW — and this suite is built around the answer. Two
 * things disguised it:
 *
 *  1. The surrounding fields were right. `grantDate` and `vestingSchedule` ARE
 *     declared, so they populated correctly beside the zeros. The output reads
 *     as a real report about a stakeholder who happens to own nothing, not as a
 *     failure. `renders a plausible report` below pins that specifically.
 *  2. The existing fixtures were built from the READER, not the schema — they
 *     supplied `shares`/`shareClass`/`vestedShares`, so the test and the code
 *     shared the same wrong assumption and agreed with each other. Every
 *     fixture here is built from the models' DECLARED keys only, which is the
 *     single change that makes these cases able to fail.
 *
 * ## THE TRAP THIS SUITE EXISTS TO CATCH, which is worse than the bug
 *
 * `numberOfShares` and `strikePrice` are declared `type: 'number'`, so ZeroDB
 * returns them as STRINGS (#1784). Correcting the field names WITHOUT coercing
 * turns `reduce((sum, h) => sum + h.shares, 0)` from a confident `0` into a
 * confident `"075000"` — a plausible-looking large number, strictly worse than
 * a zero because nobody can spot it by eye.
 *
 * So every numeric assertion here checks the TYPE as well as the value, and
 * every fixture supplies numbers as strings. A suite that asserted only
 * `toBe(75000)` would pass against a half-fix in the `*` cases (JS coerces for
 * multiplication) — which is why the summed totals, not the products, are the
 * load-bearing assertions.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/EquityGrant', () => ({ find: jest.fn() }));
jest.mock('../../models/Valuation409A', () => ({ find: jest.fn() }));
jest.mock('../../models/Stakeholder', () => ({ findOne: jest.fn() }));
jest.mock('../../models/StakeholderReport', () => ({ create: jest.fn(), find: jest.fn() }));

/**
 * Issue #1910: activity rows now arrive via `databaseAdapter.find('Activity', …)`
 * rather than `models/Activity`. The model binds to `audit_logs` while the
 * adapter maps the 'Activity' model name to `activities`, and every writer in
 * the repo uses the adapter — so the model-based read could never see a row
 * this application wrote. The service no longer requires the model at all.
 *
 * `Activity` below is a thin shim over the adapter mock, so this file's #1873
 * cases keep reading as "given these activity rows, the projection uses the
 * declared field names" instead of restating the plumbing in each one.
 *
 * Deliberately NOT left as a `models/Activity` mock: mocking a module the
 * service no longer requires is how a suite silently stops exercising the code
 * it names (#1512's shape). It would have stayed green here while asserting
 * nothing — which is exactly the failure this file exists to prevent.
 */
jest.mock('../../services/databaseAdapter', () => ({ find: jest.fn() }));
const databaseAdapter = require('../../services/databaseAdapter');
const Activity = {
  find: {
    mockResolvedValue: (rows) => databaseAdapter.find.mockImplementation(
      async (model) => (model === 'Activity' ? rows : [])
    ),
  },
};

const EquityGrant = require('../../models/EquityGrant');
const Valuation409A = require('../../models/Valuation409A');
const Stakeholder = require('../../models/Stakeholder');
const StakeholderReport = require('../../models/StakeholderReport');
const service = require('../../services/stakeholderReportService');

const CO = 'COMP-1873';
const STK = 'STK-1873';

/**
 * Grants using ONLY names `models/EquityGrant` declares, with the numeric
 * fields as strings exactly as ZeroDB hands them back.
 * 50000 + 25000 = 75000 shares.
 */
const DECLARED_GRANTS = [
  {
    grantId: 'G-1', employeeId: STK, companyId: CO, grantType: 'ISO',
    numberOfShares: '50000', strikePrice: '0.25', exercisedShares: '0',
    grantDate: '2024-01-15',
    vestingSchedule: {
      vestingStartDate: '2024-01-15', vestingPeriodMonths: 48,
      cliffMonths: 12, vestingFrequency: 'monthly'
    }
  },
  {
    grantId: 'G-2', employeeId: STK, companyId: CO, grantType: 'NSO',
    numberOfShares: '25000', strikePrice: '1.10', exercisedShares: '5000',
    grantDate: '2024-06-01',
    vestingSchedule: {
      vestingStartDate: '2024-06-01', vestingPeriodMonths: 48,
      cliffMonths: 12, vestingFrequency: 'monthly'
    }
  }
];

beforeEach(() => {
  jest.clearAllMocks();
  Stakeholder.findOne.mockResolvedValue({
    stakeholderId: STK, companyId: CO,
    name: 'Jane Holder', email: 'jane@example.com', type: 'employee',
    // Issue #1910 piece B: the transactions read now selects a stakeholder's
    // activity by the identity the WRITERS store on the row — `userInvolved` /
    // `userId` / `relatedObjects` — instead of by a `stakeholderId` term no
    // write path has ever stored. The activity fixtures below carry
    // `userInvolved: 'user-1'`, so the stakeholder needs the matching link,
    // which `models/Stakeholder.js` declares as `userId` ("Link to user
    // account if exists").
    //
    // Those fixtures also carry `stakeholderId: STK` — which is what used to
    // make them match, and is precisely the defect: the field the old
    // predicate filtered on and nothing writes. The rows keep it (harmless,
    // and it documents the shape the bug assumed), but it is no longer what
    // links them; this `userId` is.
    //
    // These cases are about #1873's PROJECTION — does the reader use the
    // declared field names — not about the predicate. So the linkage is made
    // realistic here rather than weakening the predicate to fit a fixture.
    userId: 'user-1'
  });
  StakeholderReport.create.mockImplementation(async (r) => r);
  EquityGrant.find.mockResolvedValue([]);
  Activity.find.mockResolvedValue([]);
  Valuation409A.find.mockResolvedValue([]);
});

describe('#1873 — reports read the field names their models actually declare', () => {
  describe('the undeclared names are gone from the models, not just from the reader', () => {
    /**
     * The premise the whole issue rests on, asserted against the real schemas
     * rather than taken on trust. If a later change ADDS `shares` to
     * EquityGrant, this fails loudly and the fix above should be revisited —
     * far better than it silently becoming redundant.
     */
    /**
     * `jest.requireActual`, not `require`: the models are mocked at the top of
     * this file so the report cases can drive them, and a mocked module has no
     * `.schema`. Reading the mock would make these assertions vacuous —
     * `Object.keys({})` contains none of the fake names, so every
     * `not.toContain` would pass while proving nothing about the real schema.
     */
    const declaredKeys = (modulePath) =>
      Object.keys(jest.requireActual(modulePath).schema || {});

    it('the premise is readable at all (guards the three cases below)', () => {
      // Without this, a models refactor that moved `schema` elsewhere would
      // turn all three cases into silent passes.
      expect(declaredKeys('../../models/EquityGrant').length).toBeGreaterThan(10);
      expect(declaredKeys('../../models/Valuation409A').length).toBeGreaterThan(10);
      expect(declaredKeys('../../models/Activity').length).toBeGreaterThan(5);
    });

    it('EquityGrant declares numberOfShares/strikePrice, and none of the fake names', () => {
      const declared = declaredKeys('../../models/EquityGrant');

      expect(declared).toContain('numberOfShares');
      expect(declared).toContain('strikePrice');
      expect(declared).toContain('exercisedShares');
      for (const fake of ['shares', 'shareClass', 'vestedShares',
        'unvestedShares', 'exercisableOptions', 'exercisePrice']) {
        expect(declared).not.toContain(fake);
      }
    });

    it('Valuation409A declares fairMarketValue/effectiveDate, and none of the fake names', () => {
      const declared = declaredKeys('../../models/Valuation409A');

      expect(declared).toContain('fairMarketValue');
      expect(declared).toContain('effectiveDate');
      for (const fake of ['pricePerShare', 'totalValuation', 'type', 'valuationDate']) {
        expect(declared).not.toContain(fake);
      }
    });

    it('Activity declares activityType/timestamp, and carries no money at all', () => {
      const declared = declaredKeys('../../models/Activity');

      expect(declared).toContain('activityType');
      expect(declared).toContain('timestamp');
      for (const fake of ['date', 'type', 'description', 'shares', 'pricePerShare']) {
        expect(declared).not.toContain(fake);
      }
    });
  });

  // ── holdings: the headline case ──────────────────────────────────────────
  describe('holdings report', () => {
    beforeEach(() => EquityGrant.find.mockResolvedValue(DECLARED_GRANTS));

    it('reports the REAL share total, as a number', async () => {
      const r = await service.generateHoldingsReport(STK, CO);

      expect(r.data.summary.totalShares).toBe(75000);
      // The anti-concatenation guard. Correct names without coercion yields
      // the string "075000", which is not 75000 but IS truthy and plausible.
      expect(typeof r.data.summary.totalShares).toBe('number');
    });

    it('reports each grant\'s own share count and strike price, as numbers', async () => {
      const r = await service.generateHoldingsReport(STK, CO);
      const [first, second] = r.data.holdings;

      expect(first.shares).toBe(50000);
      expect(first.strikePrice).toBe(0.25);
      expect(second.shares).toBe(25000);
      expect(second.strikePrice).toBe(1.1);
      for (const v of [first.shares, first.strikePrice, second.shares, second.strikePrice]) {
        expect(typeof v).toBe('number');
      }
    });

    it('never reports a non-zero holding as zero shares (the bug, stated directly)', async () => {
      const r = await service.generateHoldingsReport(STK, CO);

      expect(r.data.summary.totalShares).not.toBe(0);
      for (const h of r.data.holdings) {
        expect(h.shares).toBeGreaterThan(0);
      }
    });

    it('derives vested/unvested that SUM to the share count', async () => {
      // vestedShares and unvestedShares are not stored on a grant at all, so
      // the old reads could only ever be 0. Asserting the sum rather than a
      // fixed number keeps this from breaking every time the clock moves,
      // while still proving the derivation is internally consistent.
      const r = await service.generateHoldingsReport(STK, CO);

      for (const h of r.data.holdings) {
        expect(h.vestedShares).not.toBeNull();
        expect(typeof h.vestedShares).toBe('number');
        expect(h.vestedShares + h.unvestedShares).toBe(h.shares);
      }
      expect(r.data.summary.vestingUnknownCount).toBe(0);
    });

    it('nets already-exercised shares out of exercisable options', async () => {
      const r = await service.generateHoldingsReport(STK, CO);
      const second = r.data.holdings[1]; // 5000 already exercised

      expect(second.exercisedShares).toBe(5000);
      expect(second.exercisableOptions).toBe(Math.max(0, second.vestedShares - 5000));
    });

    it('reports UNKNOWN vesting as null, never as zero', async () => {
      // The issue's own mechanism, guarded against in the fix: a grant with no
      // usable schedule must not claim nothing has vested. Separating "we
      // cannot tell" from "none" is the whole point.
      EquityGrant.find.mockResolvedValue([{
        grantId: 'G-NOSCHED', employeeId: STK, companyId: CO,
        numberOfShares: '9000', strikePrice: '0.5', exercisedShares: '0',
        grantDate: '2024-01-15'
      }]);

      const r = await service.generateHoldingsReport(STK, CO);

      expect(r.data.holdings[0].shares).toBe(9000);
      expect(r.data.holdings[0].vestedShares).toBeNull();
      expect(r.data.holdings[0].unvestedShares).toBeNull();
      // And the summary admits the total is partial rather than presenting 0
      // as authoritative.
      expect(r.data.summary.vestingUnknownCount).toBe(1);
      expect(r.data.summary.totalShares).toBe(9000);
    });

    it('a 6-month cliff vests, instead of reporting zero (cliffMonths spelling)', async () => {
      // models/EquityGrant declares `cliffMonths`; calculateVestedShares reads
      // `cliffPeriodMonths` with a default of 12. They agree silently whenever
      // the cliff IS 12 months, and diverge otherwise — so a 6-month-cliff
      // grant past its cliff reported 0 vested. Measured pre-fix: 0 vs 7291.
      EquityGrant.find.mockResolvedValue([{
        grantId: 'G-CLIFF6', employeeId: STK, companyId: CO,
        numberOfShares: '50000', strikePrice: '0.10', exercisedShares: '0',
        grantDate: '2024-01-15',
        vestingSchedule: {
          vestingStartDate: '2024-01-15', vestingPeriodMonths: 48,
          cliffMonths: 6, vestingFrequency: 'monthly'
        }
      }]);

      const r = await service.generateHoldingsReport(STK, CO);

      expect(r.data.summary.totalVested).toBeGreaterThan(0);
      expect(r.data.holdings[0].vestedShares).toBeGreaterThan(0);
    });

    it('does not assert a share class it cannot know', async () => {
      // The old `shareClass: equity.shareClass || 'Common'` labelled every
      // grant 'Common' on no evidence. For a company with multiple classes
      // that is a WRONG answer rather than a missing one — #1533 is the live
      // cost of exactly that. `grantType` is the real declared classification.
      const r = await service.generateHoldingsReport(STK, CO);

      expect(r.data.holdings[0]).not.toHaveProperty('shareClass');
      expect(r.data.holdings[0].grantType).toBe('ISO');
      expect(r.data.holdings[1].grantType).toBe('NSO');
    });

    it('still reports zero shares for a stakeholder who genuinely holds none', async () => {
      // The regression control. Over-correction here would be as wrong as the
      // bug: a real empty position must still read as empty.
      EquityGrant.find.mockResolvedValue([]);

      const r = await service.generateHoldingsReport(STK, CO);

      expect(r.data.holdings).toEqual([]);
      expect(r.data.summary.totalShares).toBe(0);
      expect(r.data.summary.holdingsCount).toBe(0);
    });
  });

  // ── valuations: zeroed from both operands ────────────────────────────────
  describe('valuations report', () => {
    const FMV_VALUATIONS = [{
      valuationId: 'V-1', companyId: CO, fairMarketValue: '2.50',
      effectiveDate: '2024-03-01', status: 'approved', valuationMethod: 'income'
    }];

    it('prices the holding at the real FMV (75000 x 2.50 = 187500)', async () => {
      EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
      Valuation409A.find.mockResolvedValue(FMV_VALUATIONS);

      const r = await service.generateValuationsReport(STK, CO);

      expect(r.data.currentEquityValue).toBe(187500);
      expect(typeof r.data.currentEquityValue).toBe('number');
      // Pre-fix this was 0, zeroed from BOTH operands independently — so the
      // share total is asserted separately. It is the `+` path, where a
      // missing coercion concatenates rather than silently coercing.
      expect(r.data.summary.totalShares).toBe(75000);
      expect(typeof r.data.summary.totalShares).toBe('number');
      expect(r.data.summary.latestPricePerShare).toBe(2.5);
    });

    it('reports the valuation\'s real date and method, not an invented label', async () => {
      Valuation409A.find.mockResolvedValue(FMV_VALUATIONS);

      const r = await service.generateValuationsReport(STK, CO);
      const [v] = r.data.valuations;

      expect(v.date).toBe('2024-03-01');     // effectiveDate, not createdAt
      expect(v.pricePerShare).toBe(2.5);     // from fairMarketValue
      expect(v.valuationMethod).toBe('income');
      expect(v.status).toBe('approved');
      // `totalValuation` cannot be derived from a 409A (it records a per-share
      // FMV) and `type` was hardcoded '409A' for every row. Both removed
      // rather than reported as structural constants.
      expect(v).not.toHaveProperty('totalValuation');
    });

    it('reports an unpriceable holding as null, not as $0', async () => {
      // A real holding with no usable FMV. $0 is a figure someone may act on;
      // null says the value is unknown. #1394 settled the same question for a
      // released 409A with no FMV.
      EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
      Valuation409A.find.mockResolvedValue([{
        valuationId: 'V-NOFMV', companyId: CO, effectiveDate: '2024-03-01', status: 'draft'
      }]);

      const r = await service.generateValuationsReport(STK, CO);

      expect(r.data.currentEquityValue).toBeNull();
      expect(r.data.summary.latestPricePerShare).toBeNull();
      // The share count is still known and must still be reported.
      expect(r.data.summary.totalShares).toBe(75000);
    });

    it('still reports $0 for a stakeholder holding nothing, even with a valid FMV', async () => {
      // The other regression control, and the boundary between the two nulls:
      // owning nothing is worth 0 — a real answer — regardless of FMV. Nulling
      // this would be an over-correction.
      EquityGrant.find.mockResolvedValue([]);
      Valuation409A.find.mockResolvedValue(FMV_VALUATIONS);

      const r = await service.generateValuationsReport(STK, CO);

      expect(r.data.currentEquityValue).toBe(0);
      expect(r.data.summary.totalShares).toBe(0);
    });

    /**
     * "LATEST" WAS NEVER ORDERED — the half #1873 left behind.
     *
     * #1873 fixed WHICH FIELDS are read (`fairMarketValue`, `effectiveDate`),
     * and its docblock records taking this very figure from $0 to $187,500.
     * It did not fix WHICH ROW is read:
     *
     *     valuations = await Valuation409A.find({ companyId });   // :1010
     *     const latestValuation = valuations.length > 0 ? valuations[0] : null;
     *
     * `models/base/ZeroDBModel.js:726` destructures `sort` from `options` and
     * passes `sort: sort || {}`. Called with no options there is NO ordering,
     * so `valuations[0]` is whatever ZeroDB returns first — storage order.
     *
     * The correct shape exists in the same model and its own siblings use it:
     * `models/Valuation409A.js:686` (`sort: { createdAt: -1 }`) and `:698`
     * (`sort: { effectiveDate: -1 }`). This call site is the outlier.
     *
     * WHY #1873's SUITE IS GREEN. `FMV_VALUATIONS` holds exactly ONE row, so
     * `[0]` is trivially the latest and ordering cannot be observed. Every
     * assertion above passes against a single-row fixture — the same
     * fixture-shaped blind spot as #1922/#1904/#1920. These use two and three.
     *
     * MEASURED. 75,000 shares; a 2023 409A at $0.50 and a 2025 409A at $2.50:
     *   storage order picks 2023 -> $37,500
     *   the true latest is  2025 -> $187,500
     *
     * SCOPE — ordering only, deliberately. The call also has no status filter,
     * so a `cancelled` or `expired` 409A can set the price (reproduced: a
     * cancelled row at $0.01 gives $750). NOT fixed here: the "unpriceable
     * holding" test above deliberately drives a `status: 'draft'` row and
     * expects it to be used when it is all that exists, so excluding
     * non-approved rows is a product decision about whether an unapproved 409A
     * may price a report — filed separately, not decided in passing.
     */
    describe('picks the LATEST valuation, not an arbitrary one', () => {
      /** Deliberately oldest-first, as storage order may hand them back. */
      const OLDEST_FIRST = [
        {
          valuationId: 'V-2023', companyId: CO, fairMarketValue: '0.50',
          effectiveDate: '2023-01-01', status: 'approved', valuationMethod: 'income',
        },
        {
          valuationId: 'V-2025', companyId: CO, fairMarketValue: '2.50',
          effectiveDate: '2025-06-01', status: 'approved', valuationMethod: 'income',
        },
      ];

      it('POSITIVE CONTROL: with the newest row first, the price is already right', async () => {
        // Pins that these tests exercise a reachable, working path, so a
        // failure below is attributable to ORDER alone — not to a broken
        // fixture, the wrong model mock, or an unpriceable row.
        EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
        Valuation409A.find.mockResolvedValue([...OLDEST_FIRST].reverse());

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.currentEquityValue).toBe(187500);
      });

      it('prices off the 2025 409A even when the 2023 one is returned first', async () => {
        // The defect: identical rows, reversed — $37,500 instead of $187,500.
        EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
        Valuation409A.find.mockResolvedValue(OLDEST_FIRST);

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.summary.latestPricePerShare).toBe(2.5);
        expect(r.data.currentEquityValue).toBe(187500);
      });

      it('lists the newest valuation first, so the table agrees with the price', async () => {
        // Asserted on `data.valuations[0].date`, NOT on a
        // `summary.latestValuationDate`: that field does not exist. The
        // summary carries only totalShares / latestPricePerShare /
        // valuationCount (service lines 1098-1102), so asserting an invented
        // name would compare undefined to undefined and pass against the
        // UNFIXED code — the "measured something adjacent to the code" trap.
        //
        // Beyond tidiness: the rendered report prints the valuations table
        // AND one headline price. If the table is in storage order the reader
        // cannot tell which row produced the figure shown to them.
        EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
        Valuation409A.find.mockResolvedValue(OLDEST_FIRST);

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.valuations[0].date).toBe('2025-06-01');
        expect(r.data.valuations[0].pricePerShare).toBe(2.5);
        expect(r.data.summary.latestPricePerShare).toBe(2.5);
      });

      it('orders by effectiveDate rather than by array position', async () => {
        // Three rows with the newest in the MIDDLE, so neither [0] nor the
        // last element is correct and no off-by-one passes by luck.
        EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
        Valuation409A.find.mockResolvedValue([
          { valuationId: 'V-A', companyId: CO, fairMarketValue: '0.50', effectiveDate: '2023-01-01', status: 'approved' },
          { valuationId: 'V-B', companyId: CO, fairMarketValue: '4.00', effectiveDate: '2026-02-01', status: 'approved' },
          { valuationId: 'V-C', companyId: CO, fairMarketValue: '1.00', effectiveDate: '2024-01-01', status: 'approved' },
        ]);

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.summary.latestPricePerShare).toBe(4);
        expect(r.data.currentEquityValue).toBe(300000);
      });

      it('compares dates chronologically, not as strings', async () => {
        // A non-ISO date must not win on lexicographic order — the #2015
        // shape, where 'March 15, 2026' outranks every ISO date since 'M' > '2'.
        EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
        Valuation409A.find.mockResolvedValue([
          { valuationId: 'V-WORDY', companyId: CO, fairMarketValue: '0.10', effectiveDate: 'March 15, 2020', status: 'approved' },
          { valuationId: 'V-ISO', companyId: CO, fairMarketValue: '2.50', effectiveDate: '2025-06-01', status: 'approved' },
        ]);

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.summary.latestPricePerShare).toBe(2.5);
      });

      it('still works when a row carries no effectiveDate at all', async () => {
        // An undated row cannot be "latest" over a dated one, and must not
        // poison the sort into returning undefined.
        EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
        Valuation409A.find.mockResolvedValue([
          { valuationId: 'V-NODATE', companyId: CO, fairMarketValue: '0.01', status: 'approved' },
          { valuationId: 'V-DATED', companyId: CO, fairMarketValue: '2.50', effectiveDate: '2025-06-01', status: 'approved' },
        ]);

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.summary.latestPricePerShare).toBe(2.5);
        expect(r.data.currentEquityValue).toBe(187500);
      });

      it('a single valuation is unaffected', async () => {
        // Regression control for #1873's own fixture shape.
        EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);
        Valuation409A.find.mockResolvedValue(FMV_VALUATIONS);

        const r = await service.generateValuationsReport(STK, CO);

        expect(r.data.currentEquityValue).toBe(187500);
      });
    });
  });

  // ── transactions: five reads, zero matches ──────────────────────────────
  describe('transactions report', () => {
    const ACTIVITIES = [{
      activityId: 'A-1', activityType: 'StakeholderUpdate',
      timestamp: '2024-02-01T00:00:00Z', changesMade: 'Updated holdings record',
      userInvolved: 'user-1', companyId: CO, stakeholderId: STK,
      createdAt: '2025-11-01T00:00:00Z'
    }];

    it('reports the real activity type and description', async () => {
      Activity.find.mockResolvedValue(ACTIVITIES);

      const r = await service.generateTransactionsReport(STK, CO);
      const [t] = r.data.transactions;

      expect(t.type).toBe('StakeholderUpdate');   // was 'unknown' for every row
      expect(t.description).toBe('Updated holdings record'); // was ''
      expect(t.userInvolved).toBe('user-1');
    });

    it('dates the activity by WHEN IT HAPPENED, not when the row was inserted', async () => {
      // `activity.date` is undefined on every row, so this fell through to
      // `createdAt` — the INSERT time. The fixture deliberately sets them 21
      // months apart, which is what a backfilled or imported activity looks
      // like, and is the only way to tell the two axes apart.
      Activity.find.mockResolvedValue(ACTIVITIES);

      const r = await service.generateTransactionsReport(STK, CO);

      expect(r.data.transactions[0].date).toBe('2024-02-01T00:00:00Z');
      expect(r.data.transactions[0].date).not.toBe('2025-11-01T00:00:00Z');
    });

    it('filters a date range on the event date, not the insert date', async () => {
      // The consequence of the above: a 2024 range must find a 2024 event even
      // though the row was written in 2025.
      Activity.find.mockResolvedValue(ACTIVITIES);

      const inRange = await service.generateTransactionsReport(STK, CO, {
        startDate: '2024-01-01', endDate: '2024-12-31'
      });
      expect(inRange.data.transactions).toHaveLength(1);

      const outOfRange = await service.generateTransactionsReport(STK, CO, {
        startDate: '2023-01-01', endDate: '2023-12-31'
      });
      expect(outOfRange.data.transactions).toHaveLength(0);
    });

    it('does not report a fabricated $0 share count or price', async () => {
      // `shares`, `pricePerShare` and `totalValue` were structurally always 0
      // and `0 * 0`, so every "transaction" showed a $0 value. An Activity row
      // carries no money under any name and nothing on it can derive one, so
      // the columns are removed rather than renamed. A column that is always
      // zero is worse than an absent one, because it is believed.
      Activity.find.mockResolvedValue(ACTIVITIES);

      const r = await service.generateTransactionsReport(STK, CO);
      const [t] = r.data.transactions;

      expect(t).not.toHaveProperty('shares');
      expect(t).not.toHaveProperty('pricePerShare');
      expect(t).not.toHaveProperty('totalValue');
    });
  });

  // ── tax: the one with a filing consequence ──────────────────────────────
  describe('tax report', () => {
    it('says cost basis is UNAVAILABLE rather than claiming $0', async () => {
      /**
       * The most consequential case in the issue, because this is a tax
       * document. `calculateCostBasis` could never produce a real figure:
       *
       *  - it summed `tx.totalValue`/`tx.shares`, absent from Activity and not
       *    derivable from it;
       *  - it filtered `tx.type` for 'purchase'/'grant'/'exercise', while
       *    Activity's complete enum is DocumentUpload, StakeholderUpdate,
       *    FinancialReportCreated, UserLogin, SystemUpdate — so the loop body
       *    was unreachable even with the names corrected.
       *
       * It therefore returned $0 cost / 0 shares / $0 per share for every
       * stakeholder in every tax year, and the report presented that as their
       * cost basis. "Not available" is correct and actionable; "$0" is a number
       * someone files a return against.
       *
       * ── Issue #1909 amends ONE assertion in this case, and strengthens it ──
       *
       * The behaviour this case protects is unchanged and is still the point:
       * with no exercise records, cost basis is UNAVAILABLE and must never be
       * a zero. #1909 made that conditional on the data rather than
       * unconditional, because the records #1902 called "required" do exist on
       * `EquityGrant.exerciseHistory` — so a stakeholder who HAD exercised was
       * also told "unavailable", which is this case's own bug in reverse.
       *
       * Only the brittle reason-string match changes. The old text said cost
       * basis "cannot be derived", a claim about the system; the new text says
       * no exercise records were found for the period, a claim about the data —
       * which is the honest one now that the data is actually consulted.
       *
       * To keep this case from passing for the WRONG reason — i.e. still green
       * against a build that never looks at the grants at all — it now also
       * asserts the exercise ledger was consulted, company-scoped. Without
       * that, reverting #1909's fix entirely would leave this test green.
       */
      Activity.find.mockResolvedValue([{
        activityId: 'A-2', activityType: 'FinancialReportCreated',
        timestamp: '2023-05-01T00:00:00Z', changesMade: 'created report',
        userInvolved: 'user-1', companyId: CO, stakeholderId: STK
      }]);
      EquityGrant.find.mockResolvedValue([]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

      expect(r.data.costBasis.available).toBe(false);
      expect(r.data.costBasis.totalCost).toBeNull();
      expect(r.data.costBasis.totalShares).toBeNull();
      expect(r.data.costBasis.averageCostPerShare).toBeNull();
      // Still NOT a zero — the assertion with the filing consequence.
      expect(r.data.costBasis.totalCost).not.toBe(0);
      expect(r.data.costBasis.averageCostPerShare).not.toBe(0);
      expect(String(r.data.costBasis.reason)).toMatch(/no exercise records/i);

      // #1909: the ledger must actually have been consulted, and scoped.
      expect(EquityGrant.find).toHaveBeenCalled();
      for (const call of EquityGrant.find.mock.calls) {
        expect(call[0]).toHaveProperty('companyId', CO);
      }
    });

    it('never presents a zero cost basis as a real figure', async () => {
      // Stated as its own case because a future "tidy-up" that restores `0`
      // defaults would look harmless and would silently reinstate the bug on a
      // tax document.
      Activity.find.mockResolvedValue([]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

      expect(r.data.costBasis.totalCost).not.toBe(0);
      expect(r.data.costBasis.averageCostPerShare).not.toBe(0);
    });

    it('still counts the activities that fell in the tax year', async () => {
      // Removing fabricated money must not remove real information.
      // Issue #1910 piece B: `userInvolved` is the stakeholder's linked
      // `userId` ('user-1', set on the fixture above), because that is what
      // now links a row to a stakeholder. It read 'u' while the predicate
      // filtered on the `stakeholderId` nothing writes.
      Activity.find.mockResolvedValue([
        { activityId: 'A-3', activityType: 'UserLogin', timestamp: '2023-03-01T00:00:00Z',
          changesMade: 'x', userInvolved: 'user-1', companyId: CO, stakeholderId: STK },
        { activityId: 'A-4', activityType: 'UserLogin', timestamp: '2022-03-01T00:00:00Z',
          changesMade: 'y', userInvolved: 'user-1', companyId: CO, stakeholderId: STK }
      ]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

      expect(r.data.summary.totalTransactions).toBe(1);
      expect(r.data.costBasis.activityCount).toBe(1);
    });
  });

  // ── the disguise ────────────────────────────────────────────────────────
  describe('why it survived review', () => {
    it('pre-fix the report was PLAUSIBLE: correct dates beside zero shares', async () => {
      /**
       * Pins the specific property that made this dangerous rather than
       * obvious. `grantDate` and `vestingSchedule` are declared, so they
       * populated correctly while every number went to 0 — producing a report
       * with a real grant date and a real vesting schedule next to a zero
       * share count, which reads as "not vested yet" rather than "broken".
       *
       * Post-fix the correct date must sit beside a correct NON-zero count. If
       * this ever regresses, the combination it asserts is exactly what a
       * reviewer would otherwise accept at a glance.
       */
      EquityGrant.find.mockResolvedValue(DECLARED_GRANTS);

      const r = await service.generateHoldingsReport(STK, CO);
      const [h] = r.data.holdings;

      expect(h.grantDate).toBe('2024-01-15');
      expect(h.vestingSchedule).toBeTruthy();
      expect(h.shares).toBe(50000);
    });
  });
});
