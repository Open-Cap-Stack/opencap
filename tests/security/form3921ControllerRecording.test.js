/**
 * Issue #1761 — `POST /exercise-requests/:id/generate-form-3921` must actually
 * record the filing it made, and must not report success when it did not.
 *
 * THE BUG. The controller's recording write passed two ids that are both
 * `undefined` on real rows:
 *
 *     await ExerciseService.updateExerciseRequest(exerciseRequest._id, {
 *       form3921Id: form3921._id, form3921Generated: true, … });
 *
 * `exerciseRequest` is a ZeroDB row (`row_id` + `exerciseRequestId`, no `_id`),
 * and `Form3921` is a ZeroDB model whose business id is `formId`.
 *
 * WHY IT IS WORSE THAN A LOST LINK, and what this suite is therefore built
 * around. The duplicate guard 14 lines above the write reads
 * `exerciseRequest.form3921Generated` — the field this write is the ONLY thing
 * that sets. The write never landed, so the flag stayed falsy forever, the
 * guard never tripped, and `generateForm3921` (which succeeds, being called
 * BEFORE the broken write) filed another Form 3921 on every call. Unbounded
 * duplicate IRS filings for one ISO exercise, each answered 201.
 *
 * So the load-bearing assertions here are about STORED STATE across repeated
 * calls, not about call shape. A suite asserting only "updateExerciseRequest
 * was called with the right id" would pass against a handler that still
 * answers 201 when the write returns null — and the duplicate filings come
 * from the 201, not from the argument.
 *
 * The service double enforces the post-#1700 contract: it resolves the id and
 * returns `null` on a miss. A bare `jest.fn()` resolving happily is what makes
 * this whole family invisible (#1650), so it is deliberately not used.
 *
 * NON-VACUITY: reverting the controller turns the defect tests red. Controls
 * that pass on both sides are marked as such.
 */

const EXERCISE_ROW_ID = 'zr_exreq_1761';
const EXERCISE_BUSINESS_ID = 'exr_1761-aaaa-bbbb';

describe('#1761 generate-form-3921 records the filing', () => {
  let ctrl;
  let ExerciseService;
  let store;
  let filings;

  const res = () => {
    const r = {};
    r.status = jest.fn(() => r);
    r.json = jest.fn(() => r);
    return r;
  };

  const req = (overrides = {}) => ({
    params: { id: EXERCISE_BUSINESS_ID },
    body: {},
    user: { userId: 'u1', _id: 'u1', role: 'founder', companyId: 'COMP-1761' },
    ...overrides,
  });

  beforeEach(() => {
    jest.resetModules();
    filings = [];

    // The exercise request as ZeroDB really stores it. `form3921Generated`
    // starts falsy, which is the state the duplicate guard reads.
    store = {
      row_id: EXERCISE_ROW_ID,
      exerciseRequestId: EXERCISE_BUSINESS_ID,
      companyId: 'COMP-1761',
      stakeholderId: 'stk_1',
      equityGrantId: 'GRANT-1761',
      optionType: 'ISO',
      status: 'completed',
      completedAt: new Date().toISOString(),
      exerciseDetails: { sharesRequested: 100, exercisePrice: 1, currentFMV: 5 },
    };

    jest.doMock('../../services/exerciseService', () => ({
      // Reads the live store, so a recorded flag is visible to the NEXT call —
      // which is what makes the duplicate-guard assertions meaningful.
      getExerciseRequestById: jest.fn(async (id) => (
        (id === EXERCISE_BUSINESS_ID || id === EXERCISE_ROW_ID) ? { ...store } : null
      )),

      // Succeeds and records the filing, as the real one does — it is called
      // BEFORE the recording write, which is why duplicates accumulated.
      generateForm3921: jest.fn(async () => {
        const form = {
          formId: `f3921_${filings.length}`,
          row_id: `zr_form_${filings.length}`,
          taxYear: new Date().getFullYear(),
        };
        filings.push(form);
        return form;
      }),

      // The post-#1700 contract: resolve by a real key, return null on a miss.
      updateExerciseRequest: jest.fn(async (id, data) => {
        if (id !== EXERCISE_BUSINESS_ID && id !== EXERCISE_ROW_ID) {
          return null;
        }
        Object.assign(store, data);
        return { ...store };
      }),
    }));

    jest.doMock('../../middleware/companyScope', () => ({
      assertCompanyOwnership: jest.fn(() => true),
      assertCompanyParam: jest.fn(() => true),
      resolveTargetCompanyId: jest.fn(() => 'COMP-1761'),
      isPlatformRole: jest.fn(() => false),
      stripTenancyFields: jest.fn((x) => x),
      PLATFORM_ROLES: new Set(['super_admin']),
    }));

    ExerciseService = require('../../services/exerciseService');
    ctrl = require('../../controllers/exerciseController');
  });

  // DEFECT TEST — red before the fix: the id was `undefined`.
  //
  // A CORRECTION I MADE TO MYSELF, recorded because the next reader will be
  // tempted the same way (and because another agent hit it independently on
  // #1714). I first asserted the BUSINESS id here and the fix proved me wrong:
  // `rowKey` tries `row_id` FIRST (utils/rowKey.js, "KEY ORDER, AND WHY"),
  // because it is the real ZeroDB column and the key `_resolveById` tries
  // first. The fix is right and my expectation was wrong, so the expectation
  // is corrected rather than the ordering. Said here so nobody "fixes" the
  // order back to match an intuition about business ids.
  it('addresses the exercise request by a resolvable id, never undefined', async () => {
    await ctrl.generateForm3921(req(), res());

    expect(ExerciseService.updateExerciseRequest).toHaveBeenCalledTimes(1);
    const [id] = ExerciseService.updateExerciseRequest.mock.calls[0];
    expect(id).toBeDefined();
    expect(id).toBe(EXERCISE_ROW_ID);
  });

  // The id must be one the service can actually resolve — which is the
  // property that matters, and is weaker than pinning a specific key. Both
  // ids resolve, so this holds under either ordering and guards the fix
  // against a future reordering of `rowKey` rather than against `rowKey`.
  it('the id it passes is one updateExerciseRequest can resolve', async () => {
    await ctrl.generateForm3921(req(), res());

    const [id] = ExerciseService.updateExerciseRequest.mock.calls[0];
    expect([EXERCISE_ROW_ID, EXERCISE_BUSINESS_ID]).toContain(id);
    expect(store.form3921Generated).toBe(true);
  });

  // DEFECT TEST — red before the fix: `form3921._id` was `undefined`.
  // Same `row_id`-first ordering as above.
  it('stores a resolvable form3921Id, never undefined', async () => {
    await ctrl.generateForm3921(req(), res());

    const [, data] = ExerciseService.updateExerciseRequest.mock.calls[0];
    expect(data.form3921Id).toBeDefined();
    expect(data.form3921Id).toBe('zr_form_0');
    // The link must name the form that was actually filed, whichever key it
    // uses — that is the audit-trail property, not the key choice.
    expect([filings[0].row_id, filings[0].formId]).toContain(data.form3921Id);
  });

  // DEFECT TEST — the one that matters. Red before the fix: the flag was never
  // written, so it stayed falsy.
  it('the write actually lands, so form3921Generated becomes true', async () => {
    await ctrl.generateForm3921(req(), res());

    expect(store.form3921Generated).toBe(true);
    // `row_id`-first, per the note on the first defect test above.
    expect(store.form3921Id).toBe('zr_form_0');
    expect(store.form3921GeneratedAt).toBeTruthy();
  });

  // DEFECT TEST — the user-visible harm, asserted on state across calls.
  // Before the fix this produced THREE filings and three 201s.
  it('a second call is refused by the duplicate guard, so only ONE filing exists', async () => {
    const first = res();
    await ctrl.generateForm3921(req(), first);
    expect(filings).toHaveLength(1);

    const second = res();
    await ctrl.generateForm3921(req(), second);

    expect(second.status).toHaveBeenCalledWith(400);
    expect(second.json.mock.calls[0][0].error)
      .toMatch(/already been generated/i);
    // The load-bearing assertion: no second IRS filing was created.
    expect(filings).toHaveLength(1);
  });

  it('does not accumulate one IRS filing per attempt', async () => {
    await ctrl.generateForm3921(req(), res());
    await ctrl.generateForm3921(req(), res());
    await ctrl.generateForm3921(req(), res());
    await ctrl.generateForm3921(req(), res());

    expect(filings).toHaveLength(1);
    expect(ExerciseService.generateForm3921).toHaveBeenCalledTimes(1);
  });

  // DEFECT TEST — the 201 is what hid the loop. Red before the fix, which
  // answered 201 having recorded nothing.
  it('answers 201 only when the filing was actually recorded', async () => {
    const r = res();
    await ctrl.generateForm3921(req(), r);

    expect(r.status).toHaveBeenCalledWith(201);
    // The 201 and the stored flag must agree — that is the invariant the
    // duplicate guard depends on.
    expect(store.form3921Generated).toBe(true);
  });

  // DEFECT TEST — the inverse, and the guard against this regressing quietly.
  // If the record write fails, the handler must NOT claim success, because a
  // retry would file another form.
  it('does NOT answer 201 when the recording write fails', async () => {
    ExerciseService.updateExerciseRequest.mockResolvedValue(null);
    const r = res();

    await ctrl.generateForm3921(req(), r);

    expect(r.status).not.toHaveBeenCalledWith(201);
    expect(r.status).toHaveBeenCalledWith(500);
    expect(r.json.mock.calls[0][0].error).toMatch(/could not be recorded/i);
  });

  // CONTROL — passes on both sides. A non-completed exercise is refused before
  // anything is filed, so the tests above are not passing by the handler
  // having stopped guarding.
  it('CONTROL: a non-completed exercise files nothing', async () => {
    store.status = 'approved';
    const r = res();

    await ctrl.generateForm3921(req(), r);

    expect(r.status).toHaveBeenCalledWith(400);
    expect(filings).toHaveLength(0);
    expect(ExerciseService.updateExerciseRequest).not.toHaveBeenCalled();
  });

  // CONTROL — passes on both sides. Form 3921 is an ISO-only obligation.
  it('CONTROL: a non-ISO exercise files nothing', async () => {
    store.optionType = 'NSO';
    const r = res();

    await ctrl.generateForm3921(req(), r);

    expect(r.status).toHaveBeenCalledWith(400);
    expect(filings).toHaveLength(0);
  });

  // CONTROL — passes on both sides. An unknown exercise still 404s.
  it('CONTROL: an unknown exercise request 404s and files nothing', async () => {
    const r = res();
    await ctrl.generateForm3921(req({ params: { id: 'exr_nope' } }), r);

    expect(r.status).toHaveBeenCalledWith(404);
    expect(filings).toHaveLength(0);
  });

  // RATCHET — this file had exactly two `_id` sites and both were defects.
  // Cheaper than a third rediscovery of the same family.
  it('RATCHET: no bare `._id` argument survives in exerciseController', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../controllers/exerciseController.js'),
      'utf8'
    );
    // Strip comments: the docblocks legitimately discuss `._id`, and a ratchet
    // that forbids explaining the bug it guards gets deleted by whoever next
    // needs to explain it. `req.user._id` is excluded because
    // middleware/authMiddleware populates it deliberately, with a
    // `|| user.userId` fallback in every branch.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/req\.user\??\._id/g, '<<user>>');

    expect(code).not.toMatch(/\.\s*_id\b/);
  });
});
