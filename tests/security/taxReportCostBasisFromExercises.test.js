'use strict';

/**
 * Issue #1909 — the tax report says cost basis is unavailable while the records
 * that determine it already exist and are reachable.
 *
 * ## The relationship to #1873/#1902, which is the whole point
 *
 * #1902 fixed `calculateCostBasis` to return `available: false` with a reason
 * instead of a silent `$0.00`. That was the right direction and must not be
 * undone: a tax document reporting `$0` cost basis is a number someone files a
 * return against. But the PREMISE was too narrow. It said "exercise and
 * issuance records are required" as if none existed, when an `equity_grants`
 * row carries `exerciseHistory` with per-entry `sharesExercised` and
 * `exercisePrice`. `generateTaxReport` simply never loaded the grants.
 *
 * So there are three possible behaviours and only one is correct:
 *
 *   `$0.00`                          #1873's bug — a fabricated figure
 *   `available: false` always        #1902 — honest, but wrong when data exists
 *   computed when computable         this fix
 *
 * The middle state is the one that is hardest to notice is wrong, because
 * "unavailable" reads as a property of the system rather than a bug. The suite
 * below therefore pins BOTH directions: a real figure when exercises exist,
 * and `available: false` — never a zero — when they do not.
 *
 * ## Fixtures are built from the WRITER, not from the reader
 *
 * This is #1873's lesson applied to its own follow-up. The only writer of
 * `exerciseHistory` on an `equity_grants` row is
 * `EquityGrant._attemptRecordExercise` (models/EquityGrant.js), which writes:
 *
 *   { exerciseEventId, exerciseDate, sharesExercised, exercisePrice,
 *     paymentMethod, totalCost, notes, timestamp }
 *
 * Note what it is NOT. `tests/unit/models/exerciseLedgerAppendRace.test.js`
 * drives the SHARED `appendToLedger` helper with entries shaped
 * `{ shares, pricePerShare }`. That helper backs `Termination` and `Warrant`,
 * not `EquityGrant.recordExercise`, so a fixture copied from that suite would
 * have been built from the wrong writer and would have agreed with a wrong
 * reader — precisely how #1873 survived review.
 *
 * ## Numbers are supplied as STRINGS in every fixture
 *
 * ZeroDB returns `type: 'number'` fields as strings for real rows (#1220
 * measured it on live production data; #1189 explains why nothing enforces the
 * declared type). `'20000' + '10000'` is `'2000010000'`, so a correct-field-
 * names-but-no-coercion fix turns an honest "unavailable" into a confident
 * 2,000,010,000 — strictly worse, because nobody spots it by eye.
 *
 * Every numeric assertion here therefore checks `typeof` as well as the value,
 * and the LOAD-BEARING assertions are the sums, not the products: JS coerces
 * strings for `*`, so `sharesExercised * exercisePrice` happens to be right
 * even unfixed, and a suite asserting only `toBe(7500)` on a single-entry
 * fixture would pass against a half-fix.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/EquityGrant', () => ({ find: jest.fn() }));
jest.mock('../../models/Valuation409A', () => ({ find: jest.fn() }));
jest.mock('../../models/Stakeholder', () => ({ findOne: jest.fn() }));
jest.mock('../../models/StakeholderReport', () => ({ create: jest.fn(), find: jest.fn() }));

/**
 * Issue #1910 (merged while this was in flight): activity rows reach the
 * service through `databaseAdapter.find('Activity', …)`, not through
 * `models/Activity`. The model binds to `audit_logs` while the adapter maps
 * the 'Activity' model name to `activities`, and every writer uses the
 * adapter — so the model-based read could never see a row this application
 * wrote. The service no longer requires the model at all.
 *
 * So this file mocks the ADAPTER. A `models/Activity` mock here would be a
 * mock of a module nothing requires: #1512's failure shape, green while
 * exercising nothing. Worth stating because the cost-basis cases below care
 * about activities only insofar as `activityCount` must survive — a dead mock
 * would have hidden a real break in that one assertion.
 *
 * `Activity` is a thin shim so the cases read as "given these activity rows"
 * rather than restating the plumbing, matching how #1910 handled the two
 * suites it had to convert.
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
const Stakeholder = require('../../models/Stakeholder');
const StakeholderReport = require('../../models/StakeholderReport');
const service = require('../../services/stakeholderReportService');

const CO = 'COMP-1909';
const STK = 'STK-1909';

/**
 * The issue's own worked example: 30,000 options exercised at $0.25 = $7,500.
 * Split across two entries in the same tax year so the SUM is load-bearing
 * rather than a single product that coerces correctly by accident.
 */
const GRANT_WITH_EXERCISES = {
  grantId: 'G-1909', employeeId: STK, companyId: CO, grantType: 'ISO',
  numberOfShares: '100000', strikePrice: '0.25', exercisedShares: '30000',
  grantDate: '2022-01-15',
  exerciseHistory: [
    {
      exerciseEventId: 'EX-1', exerciseDate: '2023-03-01T00:00:00Z',
      sharesExercised: '20000', exercisePrice: '0.25',
      paymentMethod: 'cash', totalCost: '5000', notes: '',
      timestamp: '2023-03-01T00:00:00Z'
    },
    {
      exerciseEventId: 'EX-2', exerciseDate: '2023-09-15T00:00:00Z',
      sharesExercised: '10000', exercisePrice: '0.25',
      paymentMethod: 'cash', totalCost: '2500', notes: '',
      timestamp: '2023-09-15T00:00:00Z'
    }
  ]
};

const STAKEHOLDER = {
  stakeholderId: STK, companyId: CO,
  name: 'Jane Optionholder', email: 'jane@example.com', type: 'employee',
  // Issue #1910 piece B: a stakeholder's activity rows are now selected by the
  // identity the WRITERS store on them (`userInvolved` / `userId` /
  // `relatedObjects`) rather than by a `stakeholderId` term no write path has
  // ever stored. `models/Stakeholder.js` declares `userId` as the link to a
  // user account, and the activity fixture in the `activityCount` case carries
  // it as `userInvolved`. This file's subject is the COST BASIS (#1909), which
  // comes from exercise history, so the activity linkage is made realistic
  // rather than the predicate loosened to fit a fixture.
  userId: 'user-jane'
};

beforeEach(() => {
  jest.clearAllMocks();
  Stakeholder.findOne.mockResolvedValue(STAKEHOLDER);
  // Persistence is not under test; return the record so the service's own
  // save-failure fallback is not what the assertions actually exercise.
  StakeholderReport.create.mockImplementation(async (r) => r);
  Activity.find.mockResolvedValue([]);
  EquityGrant.find.mockResolvedValue([]);
});

describe('#1909 tax report cost basis is computed from exerciseHistory', () => {
  it('reports the real cost basis when exercise records exist', async () => {
    /**
     * THE REPRODUCTION. Pre-fix this returns `available: false` with
     * "exercise and issuance records are required", for a stakeholder whose
     * exercise records are sitting on the grant the service declines to load.
     */
    EquityGrant.find.mockResolvedValue([GRANT_WITH_EXERCISES]);

    const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
    const cb = r.data.costBasis;

    expect(cb.available).toBe(true);
    expect(cb.totalShares).toBe(30000);
    expect(cb.totalCost).toBe(7500);
    expect(cb.averageCostPerShare).toBe(0.25);
  });

  it('coerces string numerics instead of concatenating them', async () => {
    /**
     * The trap that is worse than the bug. `'20000' + '10000'` is
     * `'2000010000'` and `'5000' + '2500'` is `'50002500'`. Both are finite,
     * plausible-looking and silent. Type assertions, not just values, because
     * a concatenated total would fail `toBe(30000)` only by luck of formatting
     * and a future refactor could reintroduce a String that happens to compare
     * loosely.
     */
    EquityGrant.find.mockResolvedValue([GRANT_WITH_EXERCISES]);

    const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
    const cb = r.data.costBasis;

    expect(typeof cb.totalShares).toBe('number');
    expect(typeof cb.totalCost).toBe('number');
    expect(typeof cb.averageCostPerShare).toBe('number');
    expect(String(cb.totalShares)).not.toMatch(/2000010000/);
    expect(String(cb.totalCost)).not.toMatch(/50002500/);
  });

  it('counts only exercises inside the requested tax year', async () => {
    /**
     * Cost basis on a tax report is per-year. An unfiltered lifetime sum
     * presented under one year's heading is a wrong number on a filed
     * document — worse than the "unavailable" this issue is fixing, because it
     * looks authoritative.
     *
     * The 2022 entry is deliberately the LARGEST, so an unfiltered
     * implementation produces a number that is obviously not 2023's.
     */
    EquityGrant.find.mockResolvedValue([{
      ...GRANT_WITH_EXERCISES,
      exerciseHistory: [
        {
          exerciseEventId: 'EX-0', exerciseDate: '2022-06-01T00:00:00Z',
          sharesExercised: '50000', exercisePrice: '0.10', totalCost: '5000'
        },
        ...GRANT_WITH_EXERCISES.exerciseHistory
      ]
    }]);

    const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

    expect(r.data.costBasis.totalShares).toBe(30000);
    expect(r.data.costBasis.totalCost).toBe(7500);

    const prior = await service.generateTaxReport(STK, CO, { taxYear: 2022 });
    expect(prior.data.costBasis.totalShares).toBe(50000);
    expect(prior.data.costBasis.totalCost).toBe(5000);
  });

  it('sums across multiple grants held by the same stakeholder', async () => {
    // A stakeholder with an ISO and an NSO grant has one cost basis, not two.
    EquityGrant.find.mockResolvedValue([
      GRANT_WITH_EXERCISES,
      {
        grantId: 'G-1909-B', employeeId: STK, companyId: CO, grantType: 'NSO',
        numberOfShares: '40000', strikePrice: '1.00', exercisedShares: '5000',
        exerciseHistory: [{
          exerciseEventId: 'EX-3', exerciseDate: '2023-11-01T00:00:00Z',
          sharesExercised: '5000', exercisePrice: '1.00', totalCost: '5000'
        }]
      }
    ]);

    const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

    expect(r.data.costBasis.totalShares).toBe(35000);
    expect(r.data.costBasis.totalCost).toBe(12500);
    // 12500 / 35000 — a blended basis across two strike prices, which is the
    // correct answer and is NOT either grant's strike price.
    expect(r.data.costBasis.averageCostPerShare).toBeCloseTo(12500 / 35000, 10);
  });

  it('derives totalCost from shares x price rather than trusting the stored product', async () => {
    /**
     * `totalCost` is written by the model as `sharesExercised * exercisePrice`,
     * so it is a derived summary, not an independent input. Trusting it means
     * a legacy entry written before the field existed contributes nothing, and
     * a drifted entry can contradict the very share count it is divided by to
     * produce `averageCostPerShare` — an internally inconsistent tax figure.
     *
     * Here the stored `totalCost` is deliberately absurd. The reported basis
     * must follow the operands.
     */
    EquityGrant.find.mockResolvedValue([{
      ...GRANT_WITH_EXERCISES,
      exerciseHistory: [{
        exerciseEventId: 'EX-4', exerciseDate: '2023-04-01T00:00:00Z',
        sharesExercised: '10000', exercisePrice: '0.50',
        totalCost: '999999'
      }]
    }]);

    const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

    expect(r.data.costBasis.totalCost).toBe(5000);
    expect(r.data.costBasis.averageCostPerShare).toBe(0.5);
  });

  describe('a $0 exercise price is a real price, not an absent one', () => {
    /**
     * A 0 strike price is legitimate (RSAs, founder stock) and the model
     * explicitly permits it — `EquityGrant._attemptRecordExercise` uses a
     * presence/TYPE gate precisely so `||` cannot skip a genuine zero, and its
     * own comment warns against "simplifying" that gate back to a bare
     * truthiness check. A reader that drops such entries would understate a
     * real position's share count while reporting a confident average: the
     * falsy-zero trap in a new place.
     *
     * BOTH SPELLINGS ARE TESTED, and that is the load-bearing part. A mutation
     * replacing the gate with `rawPrice ? … : null` SURVIVED a suite that
     * tested only the string `'0'` — because `'0'` is a TRUTHY string, so the
     * truthiness check happens to pass and the test agreed with a broken gate.
     * Only the NUMBER `0` distinguishes them. ZeroDB hands numeric fields back
     * as strings for real rows (#1220), but a freshly written row still
     * carries the number the model put there, so both shapes genuinely occur
     * and both must compute.
     */
    const zeroPriceCases = [
      ['as the string "0" (as ZeroDB returns a stored row)', '0'],
      ['as the number 0 (as the model writes it)', 0]
    ];

    it.each(zeroPriceCases)('computes a $0 basis %s', async (_label, exercisePrice) => {
      EquityGrant.find.mockResolvedValue([{
        ...GRANT_WITH_EXERCISES,
        exerciseHistory: [{
          exerciseEventId: 'EX-5', exerciseDate: '2023-05-01T00:00:00Z',
          sharesExercised: '8000', exercisePrice
        }]
      }]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
      const cb = r.data.costBasis;

      expect(cb.available).toBe(true);
      expect(cb.totalShares).toBe(8000);
      expect(cb.totalCost).toBe(0);
      expect(cb.averageCostPerShare).toBe(0);
      // The entry counted as a real, complete record — not as a gap.
      expect(cb.incompleteEntryCount).toBe(0);
      expect(cb.complete).toBe(true);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['an empty string', ''],
      ['whitespace', '   '],
      ['a non-numeric string', 'free']
    ])('refuses a price that is genuinely absent: %s', async (_label, exercisePrice) => {
      /**
       * The other side of the same gate, and why `numericField` ALONE is not
       * enough: `Number(null)`, `Number('')`, `Number('   ')` and `Number([])`
       * are all a FINITE 0. A bare coercion would turn a missing price into a
       * free exercise and write a wrong cost basis onto a tax document —
       * exactly the substitution #1809's fix had to avoid, and strictly worse
       * than this issue's "unavailable" because it is silent.
       */
      EquityGrant.find.mockResolvedValue([{
        ...GRANT_WITH_EXERCISES,
        exerciseHistory: [{
          exerciseEventId: 'EX-5b', exerciseDate: '2023-05-01T00:00:00Z',
          sharesExercised: '8000', exercisePrice
        }]
      }]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
      const cb = r.data.costBasis;

      expect(cb.available).toBe(false);
      expect(cb.totalCost).toBeNull();
      expect(cb.totalCost).not.toBe(0);
      expect(cb.incompleteEntryCount).toBe(1);
    });
  });

  describe('#1902 must not regress: honest unavailability when there is no data', () => {
    it('stays available:false with nulls when the stakeholder has no grants', async () => {
      EquityGrant.find.mockResolvedValue([]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
      const cb = r.data.costBasis;

      expect(cb.available).toBe(false);
      expect(cb.totalCost).toBeNull();
      expect(cb.totalShares).toBeNull();
      expect(cb.averageCostPerShare).toBeNull();
      // Specifically NOT zero. Stated as its own assertion because a "tidy-up"
      // restoring `|| 0` defaults reads as harmless in a diff and silently
      // reinstates #1873's bug on a tax document.
      expect(cb.totalCost).not.toBe(0);
      expect(cb.averageCostPerShare).not.toBe(0);
    });

    it('stays available:false when grants exist but none was exercised', async () => {
      EquityGrant.find.mockResolvedValue([{
        grantId: 'G-NONE', employeeId: STK, companyId: CO,
        numberOfShares: '50000', strikePrice: '0.25', exercisedShares: '0',
        exerciseHistory: []
      }]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

      expect(r.data.costBasis.available).toBe(false);
      expect(r.data.costBasis.totalShares).toBeNull();
    });

    it('stays available:false when the only exercises fall in another tax year', async () => {
      // The honest answer for a year with no exercises is "unavailable for
      // this year", never "$0 basis" and never last year's figure.
      EquityGrant.find.mockResolvedValue([GRANT_WITH_EXERCISES]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2024 });

      expect(r.data.costBasis.available).toBe(false);
      expect(r.data.costBasis.totalCost).toBeNull();
      expect(r.data.costBasis.totalCost).not.toBe(0);
    });

    it('distinguishes a FAILED grant read from an empty ledger', async () => {
      /**
       * Availability risk, the #1658/#1675 lesson: a read failure must degrade
       * to "unavailable", never to a computed zero. A tax report showing $0
       * because ZeroDB was unreachable is the #1082/#1919 shape — a confident
       * SUM: 0 over an unreachable table, which #1919 is still open about.
       *
       * BUT `available: false` ALONE IS NOT A SUFFICIENT ASSERTION HERE, and
       * that is the whole point of this case. A mutation that swallows the
       * error and returns `{ entries: [], failed: false }` still yields
       * `available: false` with nulls — via the ordinary no-data path — so a
       * suite checking only availability SURVIVED it (measured; it did).
       *
       * The two states are operationally opposite: "you have no exercises" is
       * a finished answer a stakeholder can act on, while "we could not read
       * your grants" is a transient fault to retry. Reporting the second as
       * the first tells someone their option exercises do not exist. So the
       * REASON must name the fault, and must not claim no records were found.
       */
      EquityGrant.find.mockRejectedValue(new Error('ZeroDB unreachable'));

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
      const cb = r.data.costBasis;

      expect(cb.available).toBe(false);
      expect(cb.totalCost).toBeNull();
      expect(cb.totalCost).not.toBe(0);
      // Names the fault...
      expect(String(cb.reason)).toMatch(/could not be read|ZeroDB unreachable/i);
      // ...and does NOT assert the absence of records it never managed to read.
      expect(String(cb.reason)).not.toMatch(/no exercise records were found/i);
    });
  });

  describe('partial computability is surfaced, not hidden', () => {
    it('reports how many entries could not be computed rather than silently dropping them', async () => {
      /**
       * An entry missing its price cannot contribute a cost. Summing only the
       * computable ones and presenting the result as a complete basis would
       * UNDERSTATE a tax basis silently — the same failure #1873 fixed for
       * `vestedShares` by surfacing `vestingUnknownCount` instead of counting
       * unknowns as zero.
       *
       * Note the asymmetry that makes this correct: the computable entry's
       * shares and cost are both real and both reported; what is withheld is
       * the CLAIM OF COMPLETENESS.
       */
      EquityGrant.find.mockResolvedValue([{
        ...GRANT_WITH_EXERCISES,
        exerciseHistory: [
          {
            exerciseEventId: 'EX-6', exerciseDate: '2023-02-01T00:00:00Z',
            sharesExercised: '10000', exercisePrice: '0.25'
          },
          {
            // No exercisePrice at all — a pre-#1234 legacy entry.
            exerciseEventId: 'EX-7', exerciseDate: '2023-07-01T00:00:00Z',
            sharesExercised: '5000'
          }
        ]
      }]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
      const cb = r.data.costBasis;

      expect(cb.totalShares).toBe(10000);
      expect(cb.totalCost).toBe(2500);
      expect(cb.incompleteEntryCount).toBe(1);
      expect(cb.complete).toBe(false);
    });

    it('marks a fully computable basis as complete', async () => {
      EquityGrant.find.mockResolvedValue([GRANT_WITH_EXERCISES]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

      expect(r.data.costBasis.complete).toBe(true);
      expect(r.data.costBasis.incompleteEntryCount).toBe(0);
    });

    it('ignores an entry with no usable share count rather than counting it as zero', async () => {
      // A zero-share entry contributes nothing and must not inflate the
      // entry count or drag the average; an unparseable one is incomplete.
      EquityGrant.find.mockResolvedValue([{
        ...GRANT_WITH_EXERCISES,
        exerciseHistory: [
          {
            exerciseEventId: 'EX-8', exerciseDate: '2023-02-01T00:00:00Z',
            sharesExercised: '10000', exercisePrice: '0.25'
          },
          {
            exerciseEventId: 'EX-9', exerciseDate: '2023-03-01T00:00:00Z',
            sharesExercised: 'not-a-number', exercisePrice: '0.25'
          }
        ]
      }]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });
      const cb = r.data.costBasis;

      expect(cb.totalShares).toBe(10000);
      expect(cb.totalCost).toBe(2500);
      expect(cb.incompleteEntryCount).toBe(1);
    });
  });

  describe('scoping', () => {
    it('looks grants up under both id conventions, company-scoped in each', async () => {
      /**
       * `aggregateHoldingsData` already has to try `employeeId` then
       * `stakeholderId` because grants are written under both. The cost-basis
       * load must use the SAME lookup, or a stakeholder whose grants are keyed
       * the other way gets "unavailable" for a second, different reason —
       * which would look exactly like this issue being unfixed.
       *
       * The load-bearing part is that EVERY call carries `companyId`: #1068
       * fixed a stakeholder lookup that passed the company down and then never
       * filtered on it, and a new unscoped grant read here would reopen that
       * in a new place.
       */
      EquityGrant.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([GRANT_WITH_EXERCISES]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

      expect(r.data.costBasis.totalShares).toBe(30000);
      for (const call of EquityGrant.find.mock.calls) {
        expect(call[0]).toHaveProperty('companyId', CO);
      }
      expect(EquityGrant.find).toHaveBeenCalledWith({ employeeId: STK, companyId: CO });
      expect(EquityGrant.find).toHaveBeenCalledWith({ stakeholderId: STK, companyId: CO });
    });

    it('keeps the activity count, which is separate real information', async () => {
      // #1902 added `activityCount` as the honest remnant. Computing a cost
      // basis must not remove it.
      Activity.find.mockResolvedValue([
        // #1910 piece B: `userInvolved` is the stakeholder's linked `userId`,
        // which is what now links a row to a stakeholder. It read 'u' while
        // the predicate filtered on the `stakeholderId` nothing writes.
        { activityId: 'A-1', activityType: 'UserLogin', timestamp: '2023-03-01T00:00:00Z',
          changesMade: 'x', userInvolved: 'user-jane', companyId: CO, stakeholderId: STK }
      ]);
      EquityGrant.find.mockResolvedValue([GRANT_WITH_EXERCISES]);

      const r = await service.generateTaxReport(STK, CO, { taxYear: 2023 });

      expect(r.data.costBasis.activityCount).toBe(1);
      expect(r.data.summary.totalTransactions).toBe(1);
    });
  });
});
