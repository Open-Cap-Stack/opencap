/**
 * Issue #1700 — the option-exercise lifecycle must address rows the way ZeroDB
 * actually stores them.
 *
 * WHY THIS SUITE EXISTS AND `tests/unit/services/exerciseService.test.js` DOES
 * NOT COVER IT. That suite is 40+ tests and was GREEN against a defect that
 * 404'd every by-id route in production, for the two compounding reasons
 * #1650's status comment records:
 *
 *   1. Every fixture hand-writes `_id: 'request-id-123'` — a row shape the real
 *      adapter CANNOT produce. ZeroDB rows carry `row_id` and never `_id`
 *      (CLAUDE.md lesson 1).
 *   2. `findById` / `findOneAndUpdate` are bare `jest.fn()`s, so the real
 *      resolution logic — the only thing that was broken — never ran.
 *
 * The suite therefore pinned the bug as its expectation. A mock that can
 * express a row shape production cannot produce is not a test of production.
 *
 * So this file does the opposite in two layers:
 *
 *   PART 1 drives the REAL `models/ExerciseRequest` and the REAL
 *   `models/base/ZeroDBModel`, stubbing ONLY the HTTP transport, over rows in
 *   the adapter's genuine shape (`row_id`, no `_id`). Nothing here can pass by
 *   agreeing with a hand-written fixture.
 *
 *   PART 2 drives the service with a model double whose finders behave like
 *   the real ones (business id and row_id match; `_id` matches nothing), which
 *   is what lets the write-key assertions be checked without a full transport.
 *
 * NON-VACUITY: reverting `services/exerciseService.js` to the `_id` form turns
 * the defect tests in both parts red. The controls pass on both sides and are
 * marked as such.
 */

const REAL_ROW_ID = 'zr_9f2c4a1e8b7d6c5a4e3f';
const REAL_BUSINESS_ID = 'exr_11111111-2222-3333-4444-555555555555';

describe('#1700 PART 1 — the real model over real ZeroDB row shapes', () => {
  let store;
  let ExerciseRequest;

  beforeEach(() => {
    jest.resetModules();

    store = [{
      row_id: REAL_ROW_ID,
      row_data: {
        exerciseRequestId: REAL_BUSINESS_ID,
        companyId: 'COMP-1700',
        stakeholderId: 'stk_1',
        equityGrantId: 'GRANT-1700',
        optionType: 'ISO',
        status: 'pending',
        exerciseDetails: {
          sharesRequested: 100,
          exercisePrice: 1,
          totalExerciseCost: 100,
          currentFMV: 5,
        },
        __v: 0,
      },
    }];

    const zerodbService = require('../../services/zerodbService');
    zerodbService.initialize = jest.fn().mockResolvedValue(true);
    zerodbService.isEnabled = jest.fn().mockReturnValue(true);
    zerodbService.ensureTable = jest.fn().mockResolvedValue(true);
    zerodbService.createTable = jest.fn().mockResolvedValue(true);
    zerodbService.listTables = jest.fn()
      .mockResolvedValue([{ table_name: 'exercise_requests' }]);
    // The only stub: the transport. Filters are applied against `row_data`,
    // exactly as a real column filter would be, so a filter naming a field the
    // row does not have correctly matches nothing.
    zerodbService.queryTable = jest.fn().mockImplementation(async (table, opts = {}) => {
      const filter = opts.filter || {};
      const rows = store.filter((r) => Object.entries(filter).every(
        ([k, v]) => (k === 'row_id' ? r.row_id === v : r.row_data[k] === v)
      ));
      return { rows };
    });
    zerodbService.queryRows = zerodbService.queryTable;

    ExerciseRequest = require('../../models/ExerciseRequest');
  });

  // CONTROL — passes before and after the fix. Proves the harness can SEE the
  // row, so a null below is the lookup failing and not an empty store.
  it('CONTROL: the row is present and reachable by its business-id finder', async () => {
    const found = await ExerciseRequest.findByExerciseRequestId(REAL_BUSINESS_ID);
    expect(found).toBeTruthy();
    expect(found.exerciseRequestId).toBe(REAL_BUSINESS_ID);
  });

  // CONTROL — documents the base-model behaviour this fix routes around,
  // rather than asserting the fix changed it. `ZeroDBModel.findById` compares
  // `_id` in both halves (server filter and `_scanPagesFor` fallback), so it
  // cannot reach a row that has no `_id`. If this ever starts passing, the
  // base model gained a row_id branch and this service's resolver can be
  // reconsidered — that is worth being told about.
  it('CONTROL: base findById reaches the row by NEITHER id, which is why the service cannot use it', async () => {
    expect(await ExerciseRequest.findById(REAL_BUSINESS_ID)).toBeNull();
    expect(await ExerciseRequest.findById(REAL_ROW_ID)).toBeNull();
  });

  // DEFECT TESTS — red before the fix (the service called `findById`).
  describe('the service resolves through the real model', () => {
    let ExerciseService;

    beforeEach(() => {
      ExerciseService = require('../../services/exerciseService');
    });

    it('getExerciseRequestById finds the row by its BUSINESS id', async () => {
      const found = await ExerciseService.getExerciseRequestById(REAL_BUSINESS_ID);
      expect(found).toBeTruthy();
      expect(found.exerciseRequestId).toBe(REAL_BUSINESS_ID);
    });

    it('getExerciseRequestById finds the row by its ROW_ID', async () => {
      const found = await ExerciseService.getExerciseRequestById(REAL_ROW_ID);
      expect(found).toBeTruthy();
      expect(found.exerciseRequestId).toBe(REAL_BUSINESS_ID);
    });

    // CONTROL — a genuinely absent record must still be absent. Without this,
    // a resolver that returned the first row of the table would pass the two
    // tests above.
    it('CONTROL: an unknown id still resolves to null', async () => {
      expect(await ExerciseService.getExerciseRequestById('exr_does-not-exist')).toBeNull();
      expect(await ExerciseService.getExerciseRequestById('zr_nope')).toBeNull();
    });

    // DEFECT TEST — written as a control, failed as a defect, kept as what it
    // actually is. On pre-fix code this did NOT return null: it returned a
    // real row.
    //
    // `findById(undefined)` misses the server filter, falls through to
    // `_scanPagesFor((item) => item._id === undefined)`, and EVERY ZeroDB row
    // satisfies that — none of them has an `_id`, so `undefined === undefined`
    // is true for the first row scanned. The caller asked for nothing and was
    // handed an arbitrary row of the table, from an arbitrary company.
    //
    // This is the #1033 shape ("an undefined companyId in a filter object
    // serialises away and matches every tenant") arriving by a different
    // route: not a dropped filter key, but a comparison that is vacuously
    // true for every row precisely BECAUSE the column does not exist. Worth
    // recording as its own signature — #1033 notes the pattern has no
    // greppable form, and this is a second one.
    //
    // Reachable: `GET /api/v1/exercise-requests/:id` -> `resolveOwnedRequest`
    // -> `getExerciseRequestById`. `assertCompanyOwnership` runs on the
    // returned row and would refuse a foreign one, so this was not an
    // exploitable cross-tenant read — but a lookup that answers "here is a
    // row" to a caller who named no row is a defect regardless of what
    // catches it downstream, and the guard it relied on is one layer away.
    it('an undefined or empty id resolves to null rather than matching an arbitrary row', async () => {
      expect(await ExerciseService.getExerciseRequestById(undefined)).toBeNull();
      expect(await ExerciseService.getExerciseRequestById('')).toBeNull();
      expect(await ExerciseService.getExerciseRequestById(null)).toBeNull();
    });
  });
});

describe('#1700 PART 2 — lifecycle writes are keyed on the resolved record', () => {
  let ExerciseService;
  let ExerciseRequest;
  let Form3921;
  let EquityGrant;
  let TaxWithholdingService;
  let row;

  beforeEach(() => {
    jest.resetModules();

    row = {
      row_id: REAL_ROW_ID,
      exerciseRequestId: REAL_BUSINESS_ID,
      companyId: 'COMP-1700',
      stakeholderId: 'stk_1',
      equityGrantId: 'GRANT-1700',
      optionType: 'ISO',
      status: 'pending',
      paymentMethod: 'cash',
      exerciseDetails: {
        sharesRequested: 100,
        exercisePrice: 1,
        totalExerciseCost: 100,
        currentFMV: 5,
      },
    };

    // A double that behaves like the real finders: the business id and the
    // row_id resolve; an `_id` filter matches NOTHING, as in production. This
    // is the property the old suite's bare `jest.fn()`s destroyed.
    jest.doMock('../../models/ExerciseRequest', () => ({
      create: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      findByExerciseRequestId: jest.fn(async (id) => (
        id === REAL_BUSINESS_ID ? { ...row } : null
      )),
      findOne: jest.fn(async (query = {}) => {
        if (query.row_id === REAL_ROW_ID) return { ...row };
        return null;
      }),
      findById: jest.fn(async () => null),
      findOneAndUpdate: jest.fn(async (_query, update) => ({ ...row, ...update })),
      getExerciseSummaryByGrant: jest.fn(),
      getISOExercisesForTaxYear: jest.fn(),
      findByEquityGrant: jest.fn(),
    }));

    jest.doMock('../../models/EquityGrant', () => ({
      findByGrantId: jest.fn().mockResolvedValue({
        grantId: 'GRANT-1700',
        companyId: 'COMP-1700',
        numberOfShares: 10000,
        exercisedShares: 0,
        strikePrice: 1,
        vestingSchedule: {},
      }),
      recordExercise: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    }));

    jest.doMock('../../models/Form3921', () => ({
      // The real model returns a ZeroDB row: `formId` + `row_id`, no `_id`.
      create: jest.fn(async (data) => ({
        ...data,
        formId: 'f3921_abcdef',
        row_id: 'zr_form3921row',
      })),
    }));

    const taxResult = {
      summary: {
        totalWithholding: 10,
        federalWithholding: 5,
        stateWithholding: 3,
        socialSecurityWithholding: 1,
        medicareWithholding: 1,
        additionalMedicare: 0,
      },
    };
    jest.doMock('../../services/taxWithholdingService', () => ({
      calculateISOExerciseWithholding: jest.fn().mockReturnValue(taxResult),
      calculateNSOExerciseWithholding: jest.fn().mockReturnValue(taxResult),
      getWithholdingEstimate: jest.fn().mockReturnValue(taxResult),
      calculateSharesToWithhold: jest.fn().mockReturnValue(0),
    }));

    ExerciseRequest = require('../../models/ExerciseRequest');
    Form3921 = require('../../models/Form3921');
    EquityGrant = require('../../models/EquityGrant');
    TaxWithholdingService = require('../../services/taxWithholdingService');
    ExerciseService = require('../../services/exerciseService');
  });

  const writeFilter = () => ExerciseRequest.findOneAndUpdate.mock.calls[0][0];

  // DEFECT TESTS — each was red before the fix with
  // `Error: Exercise request not found`, because the READ failed first.
  describe.each([
    ['approveExerciseRequest', (id) => ExerciseService.approveExerciseRequest(id, 'u1', 'ok'), 'approved'],
    ['rejectExerciseRequest', (id) => ExerciseService.rejectExerciseRequest(id, 'u1', 'no'), 'rejected'],
    ['cancelExerciseRequest', (id) => ExerciseService.cancelExerciseRequest(id, 'u1', 'changed mind'), 'cancelled'],
  ])('%s', (_name, call, expectedStatus) => {
    it('reaches the record by business id and keys the write on exerciseRequestId', async () => {
      const result = await call(REAL_BUSINESS_ID);
      expect(result.status).toBe(expectedStatus);
      expect(writeFilter()).toEqual({ exerciseRequestId: REAL_BUSINESS_ID });
      // The thing that actually broke production: never an `_id` filter.
      expect(writeFilter()._id).toBeUndefined();
    });

    it('reaches the record by ROW_ID and still keys the write on exerciseRequestId', async () => {
      const result = await call(REAL_ROW_ID);
      expect(result.status).toBe(expectedStatus);
      // The #1560 property: the write is keyed on the record that was FOUND,
      // not on the id the caller happened to use to find it.
      expect(writeFilter()).toEqual({ exerciseRequestId: REAL_BUSINESS_ID });
    });

    // CONTROL — passes on both sides. A genuinely missing record must still
    // throw, so the two tests above are not passing by the resolver returning
    // something for everything.
    it('CONTROL: still throws for a genuinely unknown id', async () => {
      await expect(call('exr_nope')).rejects.toThrow('Exercise request not found');
      expect(ExerciseRequest.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  it('processExerciseRequest keys its write on the resolved record', async () => {
    row.status = 'approved';
    const result = await ExerciseService.processExerciseRequest(REAL_ROW_ID, 'u1');
    expect(result.status).toBe('processed');
    expect(writeFilter()).toEqual({ exerciseRequestId: REAL_BUSINESS_ID });
  });

  it('updateExerciseRequest resolves first and keys the write on the record', async () => {
    const result = await ExerciseService.updateExerciseRequest(REAL_ROW_ID, { notes: 'x' });
    expect(result).toBeTruthy();
    expect(writeFilter()).toEqual({ exerciseRequestId: REAL_BUSINESS_ID });
  });

  // DEFECT TEST — this one is NOT fixed by the resolver change. Before the
  // fix it returned a phantom success: `findOneAndUpdate` was called with a
  // filter matching nothing, and the caller was handed a result anyway. That
  // is the `updateSAFE` failure mode #1560 documents — a save the user is told
  // happened and that did not.
  it('updateExerciseRequest returns null for an unknown id instead of reporting a phantom save', async () => {
    const result = await ExerciseService.updateExerciseRequest('exr_nope', { notes: 'x' });
    expect(result).toBeNull();
    expect(ExerciseRequest.findOneAndUpdate).not.toHaveBeenCalled();
  });

  describe('completeExerciseRequest and the IRS Form 3921 cross-links', () => {
    beforeEach(() => {
      row.status = 'processed';
    });

    it('keys its write on the resolved record', async () => {
      await ExerciseService.completeExerciseRequest(REAL_ROW_ID, 'u1', {
        certificateNumber: 'CERT-1',
      });
      expect(writeFilter()).toEqual({ exerciseRequestId: REAL_BUSINESS_ID });
    });

    // DEFECT TEST — the quiet one. `form3921._id` is `undefined` on a ZeroDB
    // row, and `undefined` merges silently rather than throwing, so the
    // exercise record claimed `form3921Generated: true` while holding no way
    // to reach the filing it claimed existed.
    it('stores a RESOLVABLE form3921Id, not undefined', async () => {
      await ExerciseService.completeExerciseRequest(REAL_ROW_ID, 'u1', {
        certificateNumber: 'CERT-1',
      });

      const written = ExerciseRequest.findOneAndUpdate.mock.calls[0][1];
      expect(written.form3921Generated).toBe(true);
      expect(written.form3921Id).toBe('f3921_abcdef');
      expect(written.form3921Id).toBeDefined();
    });

    // DEFECT TEST — the reverse half of the same broken link.
    it('stores a RESOLVABLE optionExerciseId on the Form 3921 itself', async () => {
      await ExerciseService.completeExerciseRequest(REAL_ROW_ID, 'u1', {
        certificateNumber: 'CERT-1',
      });

      expect(Form3921.create).toHaveBeenCalled();
      const form = Form3921.create.mock.calls[0][0];
      expect(form.optionExerciseId).toBe(REAL_BUSINESS_ID);
      expect(form.optionExerciseId).toBeDefined();
    });

    // The link must be usable in BOTH directions — that is the whole point of
    // an audit trail tying an IRS filing to the exercise it reports.
    it('the two links round-trip: each side names an id the other can be found by', async () => {
      await ExerciseService.completeExerciseRequest(REAL_ROW_ID, 'u1', {
        certificateNumber: 'CERT-1',
      });

      const written = ExerciseRequest.findOneAndUpdate.mock.calls[0][1];
      const form = Form3921.create.mock.calls[0][0];
      const createdForm = await Form3921.create.mock.results[0].value;

      expect(written.form3921Id).toBe(createdForm.formId);
      expect(form.optionExerciseId).toBe(row.exerciseRequestId);
    });

    // DEFECT TEST — the fourth and worst defect, found by this suite rather
    // than by reading. `generateForm3921` did
    // `exerciseRequest.completedAt.getFullYear()`, and `completedAt` is always
    // an ISO STRING (`completeExerciseRequest` writes
    // `new Date().toISOString()`). Strings have no `getFullYear`, so this
    // threw TypeError on EVERY ISO exercise — and the call site's
    // `catch { console.error(…) }` ("Log error but don't fail the
    // completion") turned a 100% failure into a log line. The exercise
    // completed, the API answered 200, and the IRS filing was never created.
    //
    // Asserted via `Form3921.create` having been called at all: before the
    // fix the throw happened BEFORE `create`, so the call count was 0.
    it('generates the Form 3921 at all — completedAt is an ISO string, not a Date', async () => {
      await ExerciseService.completeExerciseRequest(REAL_ROW_ID, 'u1', {
        certificateNumber: 'CERT-1',
      });
      expect(Form3921.create).toHaveBeenCalledTimes(1);
    });

    it('derives taxYear from the ISO-string completedAt rather than throwing', async () => {
      await ExerciseService.completeExerciseRequest(REAL_ROW_ID, 'u1', {
        certificateNumber: 'CERT-1',
      });
      const form = Form3921.create.mock.calls[0][0];
      // `completedAt` is stamped at completion time, so the tax year is the
      // current one. Asserting the real value, not merely "is a number" — a
      // fallback to `new Date().getFullYear()` would pass that weaker check
      // while still ignoring the record's own date.
      expect(form.taxYear).toBe(new Date().getFullYear());
    });

    // CONTROL — passes on both sides. Pins the fallback branch so the
    // defensive parse cannot be "simplified" into an unconditional
    // `new Date(x).getFullYear()`, which yields NaN on a bad value.
    it('CONTROL: an unparseable completedAt falls back to the current year, not NaN', async () => {
      const taxYear = await (async () => {
        const form = await ExerciseService.generateForm3921(
          { ...row, optionType: 'ISO', completedAt: 'not-a-date' },
          'u1',
          {}
        );
        return form.taxYear;
      })();
      expect(taxYear).toBe(new Date().getFullYear());
      expect(Number.isNaN(taxYear)).toBe(false);
    });

    // Intended as a control, but it reaches `completeExerciseRequest`, which
    // cannot resolve the record at all before the fix — so it fails pre-fix
    // for the SAME reason as the defect tests rather than for its own. Not
    // relabelled as a control it is not; it still earns its place by pinning
    // the `optionType !== 'ISO'` early return, so the Form 3921 assertions
    // above are about ISO handling and not about every completion.
    it('a non-ISO exercise generates no Form 3921 at all', async () => {
      row.optionType = 'NSO';
      await ExerciseService.completeExerciseRequest(REAL_ROW_ID, 'u1', {
        certificateNumber: 'CERT-1',
      });
      expect(Form3921.create).not.toHaveBeenCalled();
      const written = ExerciseRequest.findOneAndUpdate.mock.calls[0][1];
      expect(written.form3921Generated).toBeUndefined();
    });
  });

  // RATCHET — the defect was a whole FAMILY of call sites, not one line, and
  // it recurred across this repo at least seven times (#469, #829, #844, #961,
  // #963, #1560, #1581). A grep-level assertion is what stops a new handler
  // being added in the old shape.
  it('RATCHET: no `_id`-keyed read or write survives in exerciseService', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../services/exerciseService.js'),
      'utf8'
    );

    // Strip block comments and line comments: the docblocks legitimately
    // DISCUSS `_id`, and a ratchet that forbids explaining the bug it guards
    // would be removed by the next person who needed to explain it.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    expect(code).not.toMatch(/\{\s*_id\s*:/);
    expect(code).not.toMatch(/\.\s*_id\b/);
    expect(code).not.toMatch(/ExerciseRequest\.findById\s*\(/);
  });
});
