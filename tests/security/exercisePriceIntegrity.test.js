'use strict';

/**
 * Issue #1234 — the exercise price an employee owes was taken from the request
 * body and never checked against the grant's own strikePrice.
 *
 * `POST /api/v1/exercise-requests` validated only that `exercisePrice` was not
 * negative. #936 had already made `sharesRequested` validate against the real
 * grant — and `resolveGrantExercisableShares()` loads that grant, so
 * `grant.strikePrice` was sitting in scope — but it was never read. The
 * client's number flowed straight into the recorded dollar amounts:
 *
 *     totalExerciseCost = exercisePrice * sharesRequested      (service:659)
 *
 * and on completion into the authoritative cap-table record via
 * `EquityGrant.recordExercise`, whose own defaulting made it worse by
 * PREFERRING the caller's price over the grant's:
 *
 *     exercisePrice: exerciseData.exercisePrice || grant.strikePrice
 *
 * So an employee with a $10.00-strike grant could submit `exercisePrice: 0.01`
 * and have the permanent exercise history record a cost 1000x too low. That
 * history is what Form 3921 and the cap table's cost basis are built from
 * (service:396), so this is a durable financial and tax-reporting defect, not
 * a one-off mischarge.
 *
 * WHAT IS DELIBERATELY *NOT* FIXED HERE, AND WHY
 *
 * The issue also suggests validating `currentFMV` against the company's latest
 * approved 409A valuation. Implemented literally, that would BREAK every
 * legitimate exercise: per **#1108** — still open, confirmed live on production
 * for `ainative-studio` — a released 409A valuation record stores no FMV at
 * all. `fairMarketValue`, `postMoneyValuation` and `amount` are absent keys,
 * not zeroes; the only trace of the approved figure is a free-text accountant
 * comment. There is therefore no authoritative FMV to compare against, and a
 * strict check would reject exercises against a valuation the accountant
 * genuinely approved.
 *
 * `exercisePrice` is different precisely because an authoritative source DOES
 * exist on the grant itself. So this fix pins the half that can be pinned, and
 * the FMV half is left to #1108 — which has to land first for any FMV check to
 * be implementable at all. The test at the end of this file asserts that
 * `currentFMV` is still accepted, so that the deferral is a recorded decision
 * rather than an oversight someone later "fixes" into an outage.
 *
 * Cashless exercise was checked before choosing strict equality: `cashless` is
 * a supported paymentMethod, but it only changes WITHHOLDING
 * (`sharesToWithhold` / `withholdingMethod`, service:306-324) — the price owed
 * per share is still the grant's strike price. So no payment method is a
 * legitimate reason to supply a different price.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/ExerciseRequest', () => ({
  create: jest.fn(),
  findById: jest.fn(),
  find: jest.fn(),
  findOneAndUpdate: jest.fn(),
  getExerciseSummaryByGrant: jest.fn(),
  getISOExercisesForTaxYear: jest.fn(),
  findByEquityGrant: jest.fn(),
}));
jest.mock('../../models/Form3921', () => ({ create: jest.fn() }));
/**
 * zerodbService is mocked wholesale rather than spied on. See the MOCKING NOTE
 * in the recordExercise group below for the three interception points that do
 * NOT work; this is the one that does, and it is the same approach
 * tests/security/companyScopingRouteGuard.test.js uses for the same reason —
 * it is the single chokepoint every model write bottoms out in.
 *
 * __puts collects the row_id PUT bodies, which is the write path production
 * takes, so assertions can read the row actually sent to the database.
 */
jest.mock('../../services/zerodbService', () => {
  const state = { rows: [], puts: [] };
  return {
    __state: state,
    useLocalFallback: false,
    projectId: 'test-project',
    initialize: jest.fn(async () => true),
    isInitialized: jest.fn(() => true),
    queryTable: jest.fn(async () => ({ data: state.rows, total: state.rows.length })),
    queryRows: jest.fn(async () => ({ data: state.rows, total: state.rows.length })),
    insertRow: jest.fn(async () => ({ data: [] })),
    updateRows: jest.fn(async () => ({ modified_count: 1 })),
    countRows: jest.fn(async () => state.rows.length),
    createTable: jest.fn(async () => true),
    isValidObjectId: jest.fn(() => true),
    _withRetry: jest.fn(async (fn) => fn()),
    client: {
      put: jest.fn(async (url, body) => { state.puts.push({ url, body }); return { data: {} }; }),
      get: jest.fn(async () => ({ data: {} })),
      post: jest.fn(async () => ({ data: {} })),
    },
  };
});
jest.mock('../../services/taxWithholdingService');

const ExerciseService = require('../../services/exerciseService');
const ExerciseRequest = require('../../models/ExerciseRequest');
const EquityGrant = require('../../models/EquityGrant');

const COMPANY = 'comp-1234';
const STRIKE = 10;

/**
 * A fully-vested grant for 1000 shares at a $10.00 strike, nothing exercised.
 * Deliberately a grant where plenty is exercisable, so that any refusal below
 * is unambiguously about PRICE and not about the #936 share ceiling.
 */
const realGrant = (overrides = {}) => ({
  grantId: 'grant-1234',
  companyId: COMPANY,
  numberOfShares: 1000,
  exercisedShares: 0,
  strikePrice: STRIKE,
  vestingSchedule: {},
  ...overrides,
});

const request = (extra = {}) => ({
  companyId: COMPANY,
  stakeholderId: 'sh-1',
  equityGrantId: 'grant-1234',
  optionType: 'ISO',
  sharesRequested: 100,
  exercisePrice: STRIKE,
  currentFMV: 50,
  requestedBy: 'u-emp',
  ...extra,
});

describe('Issue #1234 — exercise price must come from the grant, not the caller', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    ExerciseRequest.create.mockImplementation(async (doc) => ({ _id: 'req-1', ...doc }));
    ExerciseRequest.getExerciseSummaryByGrant.mockResolvedValue({
      totalExercisedShares: 0,
      exerciseCount: 0,
    });
    jest.spyOn(EquityGrant, 'findByGrantId').mockResolvedValue(realGrant());
    jest.spyOn(EquityGrant, 'recordExercise').mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('createExerciseRequest refuses a price the grant does not set', () => {
    it('THE EXPLOIT: refuses a 1000x-underpriced exercise and writes nothing', async () => {
      await expect(
        ExerciseService.createExerciseRequest(request({ exercisePrice: 0.01 }))
      ).rejects.toThrow(/exercise price/i);

      // Decisive: no request row may be created. A refusal that still
      // persisted the row would leave an under-priced request for an approver
      // to rubber-stamp, which is the whole attack.
      expect(ExerciseRequest.create).not.toHaveBeenCalled();
    });

    it('refuses a zero price, which the old `>= 0` check explicitly allowed', async () => {
      // `exercisePrice < 0` was the only guard, so 0 was a legal value and
      // produced a free exercise with totalExerciseCost 0.
      await expect(
        ExerciseService.createExerciseRequest(request({ exercisePrice: 0 }))
      ).rejects.toThrow(/exercise price/i);

      expect(ExerciseRequest.create).not.toHaveBeenCalled();
    });

    it('refuses an OVER-priced exercise too, not just an under-priced one', async () => {
      // Not symmetry for its own sake. An inflated price overstates the cost
      // basis in the exercise history that Form 3921 is built from, which is
      // a tax misstatement in the other direction.
      await expect(
        ExerciseService.createExerciseRequest(request({ exercisePrice: STRIKE * 100 }))
      ).rejects.toThrow(/exercise price/i);

      expect(ExerciseRequest.create).not.toHaveBeenCalled();
    });

    it('refuses a price that is merely slightly off', async () => {
      // Guards a fix that only rejects obviously-bogus values.
      await expect(
        ExerciseService.createExerciseRequest(request({ exercisePrice: STRIKE - 0.01 }))
      ).rejects.toThrow(/exercise price/i);

      expect(ExerciseRequest.create).not.toHaveBeenCalled();
    });

    it('refuses a non-numeric price rather than coercing it', async () => {
      // Note what is NOT in this list: null and undefined. Omitting the price
      // is a deliberately VALID shape (asserted below) — the server already
      // knows the price, so not restating it is the safest call pattern. An
      // earlier draft lumped them in here and failed against the fix for the
      // right reason, which is why they are called out rather than removed
      // silently.
      for (const bad of ['0.01', 'free', NaN, {}, [], true]) {
        jest.clearAllMocks();
        ExerciseRequest.create.mockResolvedValue({ _id: 'req-1' });

        await expect(
          ExerciseService.createExerciseRequest(request({ exercisePrice: bad }))
        ).rejects.toThrow();

        expect(ExerciseRequest.create).not.toHaveBeenCalled();
      }
    });

    it('is not fooled by a payment method that changes only withholding', async () => {
      // `cashless` settles the cost by withholding shares; the per-share price
      // owed is still the grant's strike price. Checked before choosing strict
      // equality, so that no payment method becomes a bypass.
      for (const paymentMethod of ['cash', 'check', 'wire', 'cashless', 'stock_swap']) {
        jest.clearAllMocks();
        ExerciseRequest.create.mockResolvedValue({ _id: 'req-1' });

        await expect(
          ExerciseService.createExerciseRequest(
            request({ exercisePrice: 0.01, paymentMethod })
          )
        ).rejects.toThrow(/exercise price/i);

        expect(ExerciseRequest.create).not.toHaveBeenCalled();
      }
    });
  });

  describe('a legitimate exercise still works, and records the grant\'s price', () => {
    it('accepts the correct price and persists it', async () => {
      const created = await ExerciseService.createExerciseRequest(request());

      // Non-vacuous: the row was actually written, and with the right numbers.
      expect(ExerciseRequest.create).toHaveBeenCalled();
      expect(created.exerciseDetails.exercisePrice).toBe(STRIKE);
      expect(created.exerciseDetails.totalExerciseCost).toBe(STRIKE * 100);
    });

    it('accepts a correct price supplied as a numeric string', async () => {
      // Clients legitimately send form values as strings. The price must be
      // compared by VALUE, so '10' against a strike of 10 is fine — while
      // '0.01' is still refused (asserted above).
      const created = await ExerciseService.createExerciseRequest(
        request({ exercisePrice: '10' })
      );

      expect(ExerciseRequest.create).toHaveBeenCalled();
      expect(Number(created.exerciseDetails.exercisePrice)).toBe(STRIKE);
    });

    it('accepts a request that OMITS exercisePrice, deriving it from the grant', async () => {
      // The safest shape for callers: don't send a price at all. This must
      // work rather than 400, otherwise the only way to exercise is to restate
      // a number the server already knows.
      const created = await ExerciseService.createExerciseRequest(
        request({ exercisePrice: undefined })
      );

      expect(ExerciseRequest.create).toHaveBeenCalled();
      expect(created.exerciseDetails.exercisePrice).toBe(STRIKE);
      expect(created.exerciseDetails.totalExerciseCost).toBe(STRIKE * 100);
    });

    it('derives the cost from the GRANT even if a correct price was sent', async () => {
      // The persisted figure must trace to the grant, not to the body, so that
      // a future loosening of the comparison cannot re-open the hole.
      const created = await ExerciseService.createExerciseRequest(
        request({ exercisePrice: STRIKE, sharesRequested: 7 })
      );

      expect(created.exerciseDetails.totalExerciseCost).toBe(STRIKE * 7);
    });

    it('a zero-strike grant can still be exercised at zero', async () => {
      // Real grants (notably RSAs/founder stock) can carry a 0 strike. The
      // check must compare against the GRANT, so 0 is legitimate here even
      // though it is refused against a $10 grant above. A naive
      // `if (!exercisePrice) reject` would break this.
      EquityGrant.findByGrantId.mockResolvedValue(realGrant({ strikePrice: 0 }));

      const created = await ExerciseService.createExerciseRequest(
        request({ exercisePrice: 0 })
      );

      expect(ExerciseRequest.create).toHaveBeenCalled();
      expect(created.exerciseDetails.exercisePrice).toBe(0);
      expect(created.exerciseDetails.totalExerciseCost).toBe(0);
    });

    it('refuses when the grant itself has no strike price, rather than trusting the caller', async () => {
      // Per #1189 the ZeroDB base model never enforces schema `required`, so a
      // grant row CAN reach here with no strikePrice despite the schema
      // declaring it. Falling back to the caller's number in that case would
      // reinstate the exact bug for precisely the rows where the authoritative
      // value is missing. Refusing is the safe direction: it surfaces a broken
      // grant instead of silently pricing it from the request body.
      EquityGrant.findByGrantId.mockResolvedValue(realGrant({ strikePrice: undefined }));

      await expect(
        ExerciseService.createExerciseRequest(request({ exercisePrice: 0.01 }))
      ).rejects.toThrow(/strike price/i);

      expect(ExerciseRequest.create).not.toHaveBeenCalled();
    });
  });

  describe('EquityGrant.recordExercise prefers the grant over the caller', () => {
    // The model-layer half. Even with the service fixed, this defaulting meant
    // any OTHER caller of recordExercise could override the price:
    //     exercisePrice: exerciseData.exercisePrice || grant.strikePrice
    // The precedence is now inverted.
    //
    // MOCKING NOTE — three wrong guesses before the right one, written down
    // because each failed SILENTLY in the way this session keeps being bitten
    // by, and because the tell was never a failing assertion.
    //
    // `recordExercise` persists via `baseModel.updateOne.call(baseModel, ...)`
    // (EquityGrant.js:252), where `baseModel = createModel('equity_grants', …)`
    // is MODULE-PRIVATE. Attempts, in order:
    //
    //   1. `ZeroDBModel.prototype.updateOne` — the module exports
    //      `{ ZeroDBModel, createModel }`, so `require(...).prototype` is
    //      undefined and spyOn threw. The only one that failed loudly.
    //   2. Still the prototype, correctly destructured — could never work:
    //      `createModel` copies each prototype method onto the instance as an
    //      OWN, ALREADY-BOUND property (`instance[name] = proto[name].bind(instance)`)
    //      so that it survives object spread. The prototype is bypassed at call time.
    //   3. `EquityGrant.updateOne` — looks right, since `EquityGrant` is
    //      `{ ...baseModel, … }`. But a spread is a COPY: that property is a
    //      different function reference from the `baseModel.updateOne` the
    //      module actually invokes, so the spy is never consulted.
    //
    // In all three cases the assertions ran against a mock the code never
    // touched, and the ONLY symptom was latency — ~200-450ms per test, because
    // the real calls were reaching the unreachable ZeroDB and timing out.
    //
    // `zerodbService` is the one reachable chokepoint every path bottoms out
    // in, so the write is captured there. `writtenRow()` asserts the capture
    // actually fired, so this group cannot pass while talking to a database.
    const zerodbService = require('../../services/zerodbService');

    const GRANT_ROW_ID = 'row-grant-1234';

    const captureWrite = (grant) => {
      // The outer beforeEach stubs EquityGrant.recordExercise (the service
      // tests want it inert). This group tests that method ITSELF, so the stub
      // must be lifted first. Without this, every test here ran against a mock
      // resolving {} — and the share-ceiling case "passed" by never throwing,
      // i.e. it was asserting nothing. restoreAllMocks must come BEFORE the
      // spies set below, so the ordering here is load-bearing.
      jest.restoreAllMocks();

      // Reset the module mock's captured state, then seed the row that
      // updateOne's internal findOne() will resolve. A row_id is required so
      // the write takes the row_id PUT path, which is what production uses.
      zerodbService.__state.rows = [{ row_id: GRANT_ROW_ID, row_data: { ...grant } }];
      zerodbService.__state.puts = [];

      // restoreAllMocks above also strips the IMPLEMENTATIONS off the
      // module-level zerodbService jest.fn()s, leaving them returning
      // undefined — which surfaced as `Cannot read properties of undefined
      // (reading 'data')` deep inside ZeroDBModel.findOne rather than as a
      // mocking error. Re-seed them here, after the restore.
      zerodbService.isInitialized.mockReturnValue(true);
      zerodbService.initialize.mockResolvedValue(true);
      zerodbService.queryTable.mockImplementation(async () => ({
        data: zerodbService.__state.rows,
        total: zerodbService.__state.rows.length,
      }));
      zerodbService._withRetry.mockImplementation(async (fn) => fn());
      zerodbService.client.put.mockImplementation(async (url, body) => {
        zerodbService.__state.puts.push({ url, body });
        return { data: {} };
      });

      jest.spyOn(EquityGrant, 'findByGrantId').mockResolvedValue(grant);
    };

    /** The row_data actually sent to the database, with the capture asserted. */
    const writtenRow = () => {
      const puts = zerodbService.__state.puts;
      // Non-vacuous: if the write never reached the mock, fail here rather
      // than asserting against a payload that was never produced.
      expect(puts.length).toBeGreaterThan(0);
      const body = puts[puts.length - 1].body;
      const row = body?.row_data ?? body;
      expect(row).toBeTruthy();
      return row;
    };

    const lastHistoryEntry = () => {
      const row = writtenRow();
      expect(Array.isArray(row.exerciseHistory)).toBe(true);
      return row.exerciseHistory[row.exerciseHistory.length - 1];
    };

    it('records the grant\'s strike price even when handed a different one', async () => {
      captureWrite(realGrant({ exerciseHistory: [] }));

      await EquityGrant.recordExercise('grant-1234', {
        sharesExercised: 100,
        exercisePrice: 0.01,
        totalCost: 1,
        paymentMethod: 'cash',
      });

      const entry = lastHistoryEntry();
      expect(entry.exercisePrice).toBe(STRIKE);
      // And the derived total must follow the grant, not the supplied figure.
      expect(entry.totalCost).toBe(STRIKE * 100);
    });

    it('still works when the caller supplies no price at all', async () => {
      captureWrite(realGrant({ exerciseHistory: [] }));

      await EquityGrant.recordExercise('grant-1234', { sharesExercised: 50 });

      const entry = lastHistoryEntry();
      expect(entry.exercisePrice).toBe(STRIKE);
      expect(entry.totalCost).toBe(STRIKE * 50);
    });

    it('honours a zero strike price rather than falling through to the caller', async () => {
      // `grant.strikePrice || caller` would skip a legitimate 0 and use the
      // caller's number — the falsy-zero trap that makes this class of bug
      // survive its own fix.
      captureWrite(realGrant({ strikePrice: 0, exerciseHistory: [] }));

      await EquityGrant.recordExercise('grant-1234', {
        sharesExercised: 10,
        exercisePrice: 99,
        totalCost: 990,
      });

      const entry = lastHistoryEntry();
      expect(entry.exercisePrice).toBe(0);
      expect(entry.totalCost).toBe(0);
    });

    it('still enforces the pre-existing share ceiling', async () => {
      // The fix must not disturb the guards already in recordExercise.
      captureWrite(realGrant({ exercisedShares: 950, exerciseHistory: [] }));

      await expect(
        EquityGrant.recordExercise('grant-1234', { sharesExercised: 100 })
      ).rejects.toThrow(/more shares than available/i);

      expect(zerodbService.__state.puts).toHaveLength(0);
    });
  });

  describe('the deferred half is a decision, not an oversight', () => {
    it('currentFMV is still accepted from the caller — see #1108', async () => {
      // Deliberate. There is no authoritative FMV to validate against: #1108
      // (open, confirmed on production) documents that a RELEASED 409A record
      // stores no fairMarketValue/postMoneyValuation/amount at all. A strict
      // FMV check would therefore reject every legitimate exercise. If someone
      // later adds one, #1108 must land first — and this test will fail,
      // which is the intended prompt to go read that issue.
      const created = await ExerciseService.createExerciseRequest(
        request({ currentFMV: 123.45 })
      );

      expect(ExerciseRequest.create).toHaveBeenCalled();
      expect(created.exerciseDetails.currentFMV).toBe(123.45);
      // The spread figures still derive from it, which is why #1108 matters.
      expect(created.exerciseDetails.spread).toBe(123.45 - STRIKE);
    });

    it('records that the SERVICE has no negative-FMV guard — only the controller does', async () => {
      // Written as an assertion of the current state rather than of desired
      // behaviour, because an earlier draft asserted the service rejects a
      // negative FMV and that test failed against BOTH the fixed and unfixed
      // code. The `currentFMV < 0` check lives only in
      // exerciseController.js:126, so any non-HTTP caller of the service — the
      // MCP tools, a script, a future internal caller — can still pass one.
      //
      // Not fixed here: it is outside #1234's price-integrity scope and
      // belongs with the #1108 FMV work, which has to define what a valid FMV
      // even is. Pinned so the gap is a known, located one rather than an
      // assumption that the controller's guard covers the service.
      const created = await ExerciseService.createExerciseRequest(
        request({ currentFMV: -1 })
      );

      expect(created.exerciseDetails.currentFMV).toBe(-1);
      // Which produces a nonsensical negative spread, hence worth recording.
      expect(created.exerciseDetails.spread).toBe(-1 - STRIKE);
    });
  });
});
