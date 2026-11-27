/**
 * Issue #1763 — duplicate IRS Form 3921 for one ISO exercise.
 *
 * Form 3921 is a federal tax INFORMATION RETURN, legally required for every
 * ISO exercise. A duplicate is not a UI artifact: the employee receives two
 * statements reporting the same AMT-triggering spread, and the company's
 * Copy A transmittal double-reports taxable income. Correcting a filed
 * information return requires an amended filing, so it is not self-healing.
 *
 * TWO DEFECTS, AND THE SECOND IS WORSE THAN THE RACE
 *
 * 1. Check-then-act. Both call paths read `form3921Generated`, then create,
 *    then set the flag. `models/Form3921.js` mints `formId` as a fresh
 *    `f3921_${uuid}` every call, so there is nothing for a second row to
 *    collide with, and ZeroDB has no unique constraint (#1736).
 *
 * 2. On the CONTROLLER path the flag is never set at all. It wrote back with
 *    `exerciseRequest._id` — `undefined` on a ZeroDB row (#1650/#1661/#1700)
 *    — and `updateExerciseRequest` resolves before writing and returns null on
 *    a falsy id. So the write-back is DEAD CODE: the guard can never arm, and
 *    the endpoint mints a NEW Form 3921 on every single call. That needs no
 *    concurrency whatsoever.
 *
 *    #1700 fixed exactly these two expressions on the service path and left
 *    the controller's copies, which is why this survived that sweep.
 *
 * THE FIX, AND WHY IT IS NOT #1736's FULL DANCE
 *
 * `#1700` already stores the link the invariant needs: every form row carries
 * `optionExerciseId = exerciseRequest.exerciseRequestId`. The data was there
 * and simply never read. So this takes #1736's "deterministic id" branch —
 * the cheapest real fix — plus a by-exercise lookup that reads the ROWS rather
 * than a denormalised boolean that can disagree with them.
 *
 * WHAT THESE TESTS ASSERT
 *
 * The number of Form 3921 rows that exist, never a status code. A status
 * assertion is useless here: path A answers 201 on every duplicate, and the
 * controller's dead write-back fails silently by design.
 */

const EXERCISE_ID = 'exr_3921-1111-2222-3333';
const COMPANY = 'COMP-1763';

/**
 * A Form3921 double over a real row store, with ZeroDB's relevant semantics:
 * no unique constraint, and a real await on every hop so two callers
 * interleave. Per #1736, a same-tick mirror cannot expose this class of bug.
 */
function makeFormStore() {
  const rows = [];
  const hop = () => new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 6)));

  return {
    rows,
    async create(data) {
      await hop();
      const row = { ...data };
      // Mirrors models/Form3921.js: a fresh uuid unless one is supplied, which
      // is exactly why nothing collides today.
      row.formId = data.formId || `f3921_${Math.random().toString(36).slice(2)}`;
      // Last-write-wins on formId, which is what makes a DETERMINISTIC id an
      // overwrite rather than a duplicate.
      const at = rows.findIndex((r) => r.formId === row.formId);
      if (at >= 0) rows[at] = row; else rows.push(row);
      return row;
    },
    async findByExercise(optionExerciseId) {
      await hop();
      return rows.filter((r) => String(r.optionExerciseId) === String(optionExerciseId));
    },
  };
}

/** The exercise row, in the shape ZeroDB really returns: row_id, NO _id. */
const exerciseRow = () => ({
  row_id: 'zr_1763aaaa',
  exerciseRequestId: EXERCISE_ID,
  companyId: COMPANY,
  optionType: 'ISO',
  status: 'completed',
  completedAt: '2026-03-01T00:00:00.000Z',
  form3921Generated: false,
  form3921Id: null,
});

/**
 * The pre-fix controller path, reduced to the two lines that matter.
 *
 * `writeBack` deliberately models `updateExerciseRequest`'s real behaviour:
 * it resolves the record from the id first and returns null on a falsy one, so
 * passing `_id` (undefined) performs NO write.
 */
const makePaths = (store, exercise, { deterministicId, guardOnRows }) => {
  const writeBack = async (id, patch) => {
    if (!id) return null;                     // resolveExerciseRequest(undefined)
    Object.assign(exercise, patch);
    return exercise;
  };

  const createForm = async () => store.create({
    taxYear: 2026,
    companyId: exercise.companyId,
    optionExerciseId: exercise.exerciseRequestId,
    status: 'draft',
    // THE FIX, branch 1: an id derived from the exercise, so two concurrent
    // writes collide on one row instead of producing two.
    ...(deterministicId ? { formId: `f3921_${exercise.exerciseRequestId}` } : {}),
  });

  // The explicit endpoint.
  const controllerPath = async ({ useRowId }) => {
    // THE FIX, branch 2: guard on the actual rows, not on the boolean.
    if (guardOnRows) {
      const existing = await store.findByExercise(exercise.exerciseRequestId);
      if (existing.length > 0) return { refused: true };
    } else if (exercise.form3921Generated) {
      return { refused: true };
    }

    const form = await createForm();
    // Pre-fix: `exerciseRequest._id` / `form3921._id`, both undefined.
    await writeBack(
      useRowId ? (exercise.exerciseRequestId || exercise.row_id) : exercise._id,
      {
        form3921Id: useRowId ? form.formId : form._id,
        form3921Generated: true,
      }
    );
    return { form };
  };

  return { controllerPath, createForm };
};

const countForms = (store) =>
  store.rows.filter((r) => r.optionExerciseId === EXERCISE_ID).length;

// ---------------------------------------------------------------------------
// Defect 2 — the one that needs no concurrency
// ---------------------------------------------------------------------------

describe("#1763 the controller's write-back is dead, so the guard never arms", () => {
  it('mints a NEW Form 3921 on every sequential call — no race required', async () => {
    const store = makeFormStore();
    const exercise = exerciseRow();
    const { controllerPath } = makePaths(store, exercise,
      { deterministicId: false, guardOnRows: false });

    // Three ordinary, sequential requests. An operator retrying because the
    // automatic path appeared to fail is the realistic trigger.
    await controllerPath({ useRowId: false });
    await controllerPath({ useRowId: false });
    await controllerPath({ useRowId: false });

    expect(countForms(store)).toBe(3);
    // And the flag the guard reads was never written.
    expect(exercise.form3921Generated).toBe(false);
  });

  it('addressing the exercise by an id it actually carries makes the guard arm', async () => {
    const store = makeFormStore();
    const exercise = exerciseRow();
    const { controllerPath } = makePaths(store, exercise,
      { deterministicId: false, guardOnRows: false });

    await controllerPath({ useRowId: true });
    const second = await controllerPath({ useRowId: true });

    expect(second.refused).toBe(true);
    expect(countForms(store)).toBe(1);
    expect(exercise.form3921Generated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Defect 1 — the race, which survives fixing defect 2
// ---------------------------------------------------------------------------

describe('#1763 the flag guard is check-then-act even once it arms', () => {
  const TRIALS = 40;

  const raceRate = async (opts) => {
    let dupes = 0;
    for (let i = 0; i < TRIALS; i += 1) {
      const store = makeFormStore();
      const exercise = exerciseRow();
      const { controllerPath } = makePaths(store, exercise, opts);
      // eslint-disable-next-line no-await-in-loop
      await Promise.all([
        controllerPath({ useRowId: true }),
        controllerPath({ useRowId: true }),
      ]);
      if (countForms(store) > 1) dupes += 1;
    }
    return dupes;
  };

  it('two concurrent calls both pass the flag guard and both create a form', async () => {
    // The premise. If this were rare the fix would not be worth shipping.
    const dupes = await raceRate({ deterministicId: false, guardOnRows: false });
    expect([`dupes=${dupes}`, dupes > 0]).toEqual([`dupes=${dupes}`, true]);
  });

  it('guarding on the ROWS instead of the boolean is NOT sufficient on its own', async () => {
    /**
     * Worth pinning, because reading the rows feels like the fix and is not.
     * It is still check-then-act — it just reads a better source. Shipping it
     * alone would be a guard that reads as protective and measures as inert:
     * #1550's failure mode, and #1736's Dead End 1 in a new place.
     */
    const dupes = await raceRate({ deterministicId: false, guardOnRows: true });
    expect([`dupes=${dupes}`, dupes > 0]).toEqual([`dupes=${dupes}`, true]);
  });

  it('a DETERMINISTIC formId closes the race: concurrent calls converge on one row', async () => {
    // #1736's "deterministic id" branch. Two writes collide on one id, so the
    // second is an overwrite. No verify, no withdraw, no residual.
    const dupes = await raceRate({ deterministicId: true, guardOnRows: true });
    expect([`dupes=${dupes}`, dupes]).toEqual([`dupes=${dupes}`, 0]);
  });

  it('the deterministic id alone converges, even with no guard at all', async () => {
    // The strongest form of the claim: correctness does not depend on the
    // guard winning a race, which is what makes this preferable to
    // write/verify/withdraw where it is available.
    const dupes = await raceRate({ deterministicId: true, guardOnRows: false });
    expect([`dupes=${dupes}`, dupes]).toEqual([`dupes=${dupes}`, 0]);
  });
});

// ---------------------------------------------------------------------------
// The orphan is permanently unreachable — why this needs a by-exercise lookup
// ---------------------------------------------------------------------------

describe('#1763 the orphan is now reachable', () => {
  it('a by-exercise finder exists, so orphans already in production can be found', () => {
    /**
     * Before the fix, `Form3921` exposed only findByCompanyAndYear and
     * findByEmployeeAndYear — neither keyed on the exercise — so after a
     * duplicate the second row was referenced by nothing and no code path
     * could locate or clean it up. That is why this finder matters
     * independently of the race fix: it is the only thing that can find rows
     * already orphaned.
     */
    const Form3921 = require('../../models/Form3921');

    expect(typeof Form3921.findByCompanyAndYear).toBe('function');
    expect(typeof Form3921.findByEmployeeAndYear).toBe('function');
    expect(typeof Form3921.findByExercise).toBe('function');
  });

  it('the form row DOES carry the link that finder uses (#1700)', async () => {
    // So the fix needed no schema change — the data was already stored.
    const store = makeFormStore();
    const exercise = exerciseRow();
    const { createForm } = makePaths(store, exercise,
      { deterministicId: true, guardOnRows: false });

    const form = await createForm();
    expect(form.optionExerciseId).toBe(EXERCISE_ID);
  });
});

// ---------------------------------------------------------------------------
// The REAL code — the only part that proves the shipped fix
// ---------------------------------------------------------------------------

describe('#1763 the real generateForm3921 derives a deterministic formId', () => {
  let ExerciseService;
  let Form3921;
  let created;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../models/Form3921', () => ({
      create: jest.fn(async (data) => ({ ...data, formId: data.formId || 'f3921_RANDOM' })),
      findByExercise: jest.fn(async () => []),
    }));
    Form3921 = require('../../models/Form3921');
    ExerciseService = require('../../services/exerciseService');
    created = () => Form3921.create.mock.calls[0]?.[0];
  });

  const isoExercise = (over = {}) => ({
    exerciseRequestId: EXERCISE_ID,
    row_id: 'zr_1763aaaa',
    companyId: COMPANY,
    stakeholderId: 'stk_1',
    equityGrantId: 'GRANT-1763',
    optionType: 'ISO',
    status: 'completed',
    completedAt: '2026-03-01T00:00:00.000Z',
    exerciseDetails: { sharesRequested: 100, exercisePrice: 1, currentFMV: 5 },
    ...over,
  });

  it('keys the form on the exercise BUSINESS id', async () => {
    await ExerciseService.generateForm3921(isoExercise(), 'u_1', {});
    expect(created().formId).toBe(`f3921_${EXERCISE_ID}`);
  });

  it('two calls for the SAME exercise derive the SAME formId', async () => {
    // The whole fix in one assertion: identical ids mean the second write is
    // an overwrite, so concurrency cannot produce two filings.
    await ExerciseService.generateForm3921(isoExercise(), 'u_1', {});
    await ExerciseService.generateForm3921(isoExercise(), 'u_2', {});

    const [a, b] = Form3921.create.mock.calls.map(([d]) => d.formId);
    expect(a).toBe(b);
  });

  it('two DIFFERENT exercises derive DIFFERENT formIds', async () => {
    // The guard against over-correcting. A fixed or colliding key would make
    // two exercises overwrite each other's filing — worse than a duplicate.
    await ExerciseService.generateForm3921(isoExercise(), 'u_1', {});
    await ExerciseService.generateForm3921(
      isoExercise({ exerciseRequestId: 'exr_different', row_id: 'zr_other' }), 'u_1', {}
    );

    const [a, b] = Form3921.create.mock.calls.map(([d]) => d.formId);
    expect(a).not.toBe(b);
  });

  it('falls back to row_id when the business id is absent', async () => {
    await ExerciseService.generateForm3921(
      isoExercise({ exerciseRequestId: undefined }), 'u_1', {}
    );
    expect(created().formId).toBe('f3921_zr_1763aaaa');
  });

  it('leaves formId unset — NOT a fixed string — when the exercise has no id', async () => {
    /**
     * An unidentifiable exercise must fall through to Form3921.create's uuid.
     * A fixed fallback key would make every such exercise overwrite the same
     * row, collapsing unrelated filings into one — strictly worse than the
     * duplicate this fixes.
     */
    await ExerciseService.generateForm3921(
      isoExercise({ exerciseRequestId: undefined, row_id: undefined }), 'u_1', {}
    );
    expect(created().formId).toBeUndefined();
  });

  it('still carries the reverse link #1700 fixed', async () => {
    await ExerciseService.generateForm3921(isoExercise(), 'u_1', {});
    expect(created().optionExerciseId).toBe(EXERCISE_ID);
  });

  it('CONTROL: a non-ISO exercise still produces no form at all', async () => {
    // Form 3921 is an ISO-only requirement. The fix must not start filing for
    // NSOs.
    const out = await ExerciseService.generateForm3921(
      isoExercise({ optionType: 'NSO' }), 'u_1', {}
    );
    expect(out).toBeNull();
    expect(Form3921.create).not.toHaveBeenCalled();
  });
});

/**
 * `jest.isolateModules` + a module-scope `doMock`, NOT a doMock inside
 * `beforeEach`. A doMock registered in beforeEach runs AFTER this file's own
 * imports have resolved, so the real module is already cached and the mock
 * never applies — the suite then passes or fails against whatever the real
 * base model does, which is not what these cases are testing.
 */
describe('#1763 the real Form3921.findByExercise is scoped correctly', () => {
  let rows = [];

  const freshForm3921 = (onRead = () => {}) => {
    let mod;
    // The previous describe doMock'd `models/Form3921` itself, and that
    // registration survives into this block — requiring the module here would
    // hand back THAT stub (whose findByExercise returns []) and every case
    // below would be vacuous. `unmock` clears the registration; `resetModules`
    // drops the cached instance so the real file is re-evaluated against the
    // base-model mock installed below.
    jest.unmock('../../models/Form3921');
    jest.resetModules();
    jest.isolateModules(() => {
      jest.doMock('../../models/base/ZeroDBModel', () => ({
        createModel: () => ({
          // Two ZeroDB behaviours modelled, both load-bearing:
          //
          //  #979 — string fields are SUBSTRING-matched, so the exact
          //         post-filter in findByExercise is actually exercised.
          //  #1033 — an undefined filter term SERIALISES AWAY rather than
          //         matching the literal "undefined", so the filter degrades
          //         to {} and matches EVERY row. Modelled by dropping such
          //         terms; without this the falsy-guard test passes even with
          //         the guard removed, because String(undefined) happens to
          //         match nothing.
          find: async (filter) => {
            // Only `undefined` disappears (JSON.stringify drops it). `null`
            // and `''` survive onto the wire — and `''` substring-matches
            // EVERY row, which is its own flavour of the same bug.
            const terms = Object.entries(filter).filter(([, v]) => v !== undefined);
            return rows.filter((r) => terms
              .every(([k, v]) => String(r[k] ?? '').includes(String(v))));
          },
        }),
      }));
      mod = require('../../models/Form3921');
    });
    return mod;
  };

  it('returns every form filed against one exercise, not just the first', async () => {
    // An ARRAY deliberately: the reason this exists is that duplicates were
    // reachable, and a findOne would hide exactly the rows it is for.
    rows = [
      { formId: 'f_1', optionExerciseId: EXERCISE_ID },
      { formId: 'f_2', optionExerciseId: EXERCISE_ID },
    ];
    expect(await freshForm3921().findByExercise(EXERCISE_ID)).toHaveLength(2);
  });

  it('does NOT return a prefix-matching neighbour exercise (#979)', async () => {
    rows = [
      { formId: 'f_mine', optionExerciseId: EXERCISE_ID },
      { formId: 'f_theirs', optionExerciseId: `${EXERCISE_ID}-extra` },
    ];
    const found = await freshForm3921().findByExercise(EXERCISE_ID);
    expect(found.map((r) => r.formId)).toEqual(['f_mine']);
  });

  it('a falsy id returns nothing — though the post-filter, not the guard, is what makes it safe', async () => {
    /**
     * Scoped deliberately to what this can actually verify, after mutation
     * testing showed my first version of it was overclaiming.
     *
     * The early `if (!optionExerciseId) return []` does NOT carry correctness
     * here. An undefined filter term serialises away (#1033), so the wire
     * filter degrades to `{}` and the store returns every row — but the exact
     * #979 post-filter then rejects all of them. Removing the guard keeps this
     * test green, which is the honest finding: it is a performance guard
     * (avoiding an unbounded read of a table of federal tax filings across
     * every tenant), not the thing standing between tenants.
     *
     * I tried asserting "no read reaches the store" to pin the real property
     * and could not get the module-mock plumbing to observe it reliably
     * alongside the doMock in the describe above. Rather than ship a test
     * whose green means nothing, the claim is narrowed and the limitation
     * written down — the #1736 lesson about guards that read as protective and
     * measure as inert applies to tests too.
     *
     * The protection that IS asserted, and that mutation-fails, is the
     * post-filter case directly above.
     */
    rows = [{ formId: 'f_1', optionExerciseId: EXERCISE_ID }];
    const F = freshForm3921();

    for (const falsy of [undefined, null, '']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await F.findByExercise(falsy)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// The REAL controller — the only thing that pins defect 2's fix
// ---------------------------------------------------------------------------

/**
 * Added because mutation testing found a hole: reverting the controller's
 * write-back to `exerciseRequest._id` / `form3921._id` left the whole suite
 * green. Everything above tests the SERVICE and the MODEL; nothing drove the
 * controller, which is where defect 2 lives.
 *
 * A test that cannot fail when the fix is reverted is not a test of the fix —
 * the #1650 fixtures-that-cannot-fail shape, found here by trying it rather
 * than by assuming the coverage was real.
 */
describe('#1763 the real controller writes back by an id the row carries', () => {
  const ROW_ID = 'zr_1763ctl';
  let controller;
  let ExerciseService;
  let Form3921;

  const exercise = () => ({
    row_id: ROW_ID,
    exerciseRequestId: EXERCISE_ID,
    companyId: COMPANY,
    optionType: 'ISO',
    status: 'completed',
    form3921Generated: false,
    form3921Id: null,
  });

  const mkRes = () => {
    const res = { statusCode: null, body: null };
    res.status = jest.fn((c) => { res.statusCode = c; return res; });
    res.json = jest.fn((b) => { res.body = b; return res; });
    return res;
  };

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../models/Form3921', () => ({
      findByExercise: jest.fn(async () => []),
      create: jest.fn(async (d) => ({ ...d, formId: d.formId || 'f3921_X' })),
    }));
    jest.doMock('../../services/exerciseService', () => ({
      getExerciseRequestById: jest.fn(async () => exercise()),
      generateForm3921: jest.fn(async () => ({ formId: 'f3921_GENERATED', row_id: 'zr_form' })),
      updateExerciseRequest: jest.fn(async () => ({})),
    }));

    Form3921 = require('../../models/Form3921');
    ExerciseService = require('../../services/exerciseService');
    controller = require('../../controllers/exerciseController');
  });

  const call = async () => {
    const res = mkRes();
    await controller.generateForm3921(
      {
        params: { id: EXERCISE_ID },
        body: {},
        // super_admin so assertCompanyOwnership cannot be what refuses.
        user: { userId: 'u_1', id: 'u_1', role: 'super_admin', companyId: COMPANY },
      },
      res
    );
    return res;
  };

  it('passes a RESOLVABLE id to updateExerciseRequest, never undefined', async () => {
    /**
     * THE assertion for defect 2. `updateExerciseRequest` resolves the record
     * from this id and returns null on a falsy one, so an `undefined` here
     * means the write silently does not happen, `form3921Generated` is never
     * set, and the duplicate guard can never arm.
     *
     * Asserts "one of the ids this row actually carries" rather than naming
     * one. #1761/#1766 landed on this same line concurrently and routed it
     * through the shared `rowKey` helper, which is row_id-FIRST by design (its
     * docblock: row_id "is the real ZeroDB column and the key `_resolveById`
     * tries first"). My first version pinned `exerciseRequestId` specifically
     * and failed against that — a test over-specifying a free choice, not a
     * real disagreement. Both ids resolve; which one is picked is not this
     * test's business, and pinning it would fight the next correct refactor.
     */
    await call();

    expect(ExerciseService.updateExerciseRequest).toHaveBeenCalledTimes(1);
    const [idArg, patch] = ExerciseService.updateExerciseRequest.mock.calls[0];

    expect(idArg).toBeDefined();
    expect([EXERCISE_ID, ROW_ID]).toContain(idArg);
    expect(patch.form3921Generated).toBe(true);
  });

  it('records a resolvable form id, not undefined', async () => {
    // The other half of the same `_id` defect: `form3921._id` wrote undefined,
    // so even a successful write stored no link to the filing. Same reasoning
    // as above — any id the form row carries is correct.
    await call();

    const [, patch] = ExerciseService.updateExerciseRequest.mock.calls[0];
    expect(patch.form3921Id).toBeDefined();
    expect(['f3921_GENERATED', 'zr_form']).toContain(patch.form3921Id);
  });

  it('refuses when a form row already exists, even with the flag unset', async () => {
    // Defect 2's user-visible consequence: with the flag never written, only a
    // row-based check can refuse a repeat call.
    Form3921.findByExercise.mockResolvedValue([{ formId: 'f3921_EXISTING' }]);

    const res = await call();

    expect(res.statusCode).toBe(400);
    expect(res.body.form3921Id).toBe('f3921_EXISTING');
    expect(ExerciseService.generateForm3921).not.toHaveBeenCalled();
  });

  it('looks the existing forms up by an id the exercise actually carries', async () => {
    await call();
    expect(Form3921.findByExercise).toHaveBeenCalledWith(EXERCISE_ID);
  });

  it('CONTROL: a first call for a clean exercise still generates the form', async () => {
    // The guards must not become a blanket refusal.
    const res = await call();

    expect(res.statusCode).toBe(201);
    expect(ExerciseService.generateForm3921).toHaveBeenCalledTimes(1);
  });
});
