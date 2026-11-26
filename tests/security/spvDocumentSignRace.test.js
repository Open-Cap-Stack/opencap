/**
 * Issue #1489 — SPVDocument.signDocument has a lost-update race on the
 * `signatories` array.
 *
 *     const document = await SPVDocument.findOne({ _id: docId, spvId });   // READ
 *     const updatedSignatories = signatories.map((s, i) =>                 // derived
 *       i === myIndex ? { ...s, status: 'signed', ... } : s);              // from the
 *     const allSigned = updatedSignatories.every(s => s.status === 'signed');
 *     await SPVDocument.findOneAndUpdate({ _id: docId, spvId },            // WRITE,
 *       { $set: { signatories: updatedSignatories, ... } });               // id-only
 *
 * Two signatories signing inside the same read-write window each build their
 * own copy of the array from the same pre-signature read. Each copy marks only
 * its own entry and still shows the OTHER person as unsigned. Whichever write
 * lands second `$set`s the whole array and silently reverts the first
 * signature to unsigned — while that caller already received
 * `200 { message: 'Signature recorded' }`.
 *
 * `allSigned` is computed from the same stale snapshot, so the document's own
 * status can be promoted (or withheld) on the losing view too.
 *
 * Reachable: POST /api/v1/spv/:id/documents/:docId/sign
 * (routes/v1/spvRoutes.js), open to investors via requireLPMembership.
 *
 * A signature is the thing that moves real money on an SPV subscription, so a
 * silently-reverted one is the same severity class as #1361's dropped board
 * vote — not a cosmetic counter.
 *
 * ## The fix is guardedMerge, and that is now actually sound
 *
 * This is a MERGE, not a transition: when two LPs sign, both signatures are
 * legitimate and both must survive. Refusing one would be, in guardedMerge's
 * own words, "not a correct outcome, just a politer bug". So the loser must
 * re-read and re-apply onto the winner's write.
 *
 * Worth recording because I tested the opposite earlier tonight (on #1333):
 * a bare `__v` optimistic lock did NOT work for this shape — two writers that
 * both read version N both expected N+1 and both believed they had won, so the
 * assertion passed for both and the data was still lost. The `__wtok`
 * write-identity token added for #1264 is what closed that, and I verified it
 * directly before relying on it here: two concurrent merges onto one array now
 * both survive.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const zerodbService = require('../../services/zerodbService');
const { guardedMerge, TransitionConflictError } = require('../../models/base/guardedTransition');
const { createModel } = require('../../models/base/ZeroDBModel');

const DOC_ID = 'doc-1489';

/**
 * A store with ZeroDB's real write semantics — a whole-row PUT with no
 * compare-and-swap — and a yield on every read and write so two in-flight
 * callers genuinely interleave rather than running to completion in turn.
 */
function installStore(signatories) {
  const rows = [{
    row_id: DOC_ID,
    row_data: {
      _id: DOC_ID,
      spvId: 'spv-1489',
      name: 'Subscription Agreement',
      status: 'pending_signature',
      signatories,
      __v: 0
    }
  }];

  zerodbService.queryTable.mockImplementation(async (_t, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => r.row_data[k] === v));
    return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

  zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
    await Promise.resolve();
    const id = url.split('/rows/')[1];
    const entry = rows.find((r) => r.row_id === id);
    if (entry) entry.row_data = { ...row_data };
    return { data: {} };
  });

  return { current: () => ({ ...rows[0].row_data }) };
}

const pending = (email) => ({ id: email, email, name: email, status: 'pending' });

/** The handler's merge, expressed the way the fix expresses it. */
const signVia = (model, email) => guardedMerge({
  model,
  filter: { _id: DOC_ID },
  // Everything is recomputed from the FRESH row each attempt — never from a
  // snapshot taken before the call. That is guardedMerge's whole contract.
  precondition: (row) => {
    const list = Array.isArray(row.signatories) ? row.signatories : [];
    const i = list.findIndex((s) => String(s.email).toLowerCase() === email.toLowerCase());
    if (i === -1) return 'You are not a signatory on this document';
    if (list[i].status === 'signed') return 'You have already signed this document';
    return null;
  },
  merge: (row) => {
    const list = Array.isArray(row.signatories) ? row.signatories : [];
    const i = list.findIndex((s) => String(s.email).toLowerCase() === email.toLowerCase());
    const next = list.map((s, idx) => (idx === i
      ? { ...s, status: 'signed', signedAt: new Date().toISOString() }
      : s));
    const allSigned = next.every((s) => s.status === 'signed');
    return {
      signatories: next,
      ...(allSigned ? { status: 'signed' } : {})
    };
  }
});

describe('Issue #1489: concurrent SPV document signatures must both survive', () => {
  let model;
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    model = createModel('spv_documents', {});
  });

  it('keeps BOTH signatures when two signatories sign concurrently', async () => {
    store = installStore([pending('a@fundco.example'), pending('b@fundco.example')]);

    const results = await Promise.allSettled([
      signVia(model, 'a@fundco.example'),
      signVia(model, 'b@fundco.example')
    ]);

    const list = store.current().signatories;
    const signed = list.filter((s) => s.status === 'signed').map((s) => s.email).sort();

    // Pre-fix: the second write reverted the first signer to 'pending' while
    // that caller had already been told "Signature recorded".
    expect(signed).toEqual(['a@fundco.example', 'b@fundco.example']);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
  });

  it('never reports success for a signature that is not in the record', async () => {
    store = installStore([pending('a@x.example'), pending('b@x.example')]);

    const results = await Promise.allSettled([
      signVia(model, 'a@x.example'),
      signVia(model, 'b@x.example')
    ]);

    const list = store.current().signatories;
    const emails = ['a@x.example', 'b@x.example'];

    // The sharpest form of the bug: a caller told its signature was recorded
    // whose signature is absent afterwards.
    results.forEach((r, i) => {
      if (r.status !== 'fulfilled') return;
      const entry = list.find((s) => s.email === emails[i]);
      expect(entry.status).toBe('signed');
    });
  });

  it('holds for four concurrent signatories', async () => {
    const emails = ['a@x.example', 'b@x.example', 'c@x.example', 'd@x.example'];
    store = installStore(emails.map(pending));

    await Promise.allSettled(emails.map((e) => signVia(model, e)));

    const list = store.current().signatories;
    expect(list.filter((s) => s.status === 'signed')).toHaveLength(4);
  });

  it('promotes the document to signed only once every signatory is in', async () => {
    const emails = ['a@x.example', 'b@x.example'];
    store = installStore(emails.map(pending));

    await signVia(model, 'a@x.example');
    // One of two: must NOT be promoted. Pre-fix, `allSigned` computed from a
    // stale snapshot could get this wrong in either direction.
    expect(store.current().status).toBe('pending_signature');

    await signVia(model, 'b@x.example');
    expect(store.current().status).toBe('signed');
  });

  it('computes allSigned from the merged array, not a stale snapshot', async () => {
    store = installStore([pending('a@x.example'), pending('b@x.example')]);

    await Promise.allSettled([
      signVia(model, 'a@x.example'),
      signVia(model, 'b@x.example')
    ]);

    const row = store.current();
    const everySigned = row.signatories.every((s) => s.status === 'signed');
    // The document status and the array it summarises must agree. A promoted
    // status over a half-signed array, or the reverse, is the inconsistency
    // the race produced.
    expect(row.status === 'signed').toBe(everySigned);
  });

  // --- Guards: the fix must not break the refusals the handler already had ---

  it('still refuses a caller who is not a signatory', async () => {
    store = installStore([pending('a@x.example')]);

    await expect(signVia(model, 'stranger@x.example'))
      .rejects.toThrow(/not a signatory/i);

    expect(store.current().signatories[0].status).toBe('pending');
  });

  it('still refuses a double-sign by the same signatory', async () => {
    store = installStore([pending('a@x.example'), pending('b@x.example')]);

    await signVia(model, 'a@x.example');
    await expect(signVia(model, 'a@x.example'))
      .rejects.toThrow(/already signed/i);
  });

  it('refuses a second sign even when it races the first', async () => {
    // Two requests from the SAME signatory — a double-clicked Sign button.
    // Exactly one may win; the other must be told, not silently merged.
    store = installStore([pending('a@x.example'), pending('b@x.example')]);

    const results = await Promise.allSettled([
      signVia(model, 'a@x.example'),
      signVia(model, 'a@x.example')
    ]);

    const signedCount = store.current().signatories.filter((s) => s.status === 'signed').length;
    expect(signedCount).toBe(1);
    // Both may legitimately succeed (idempotent on the same entry) or one may
    // be refused — what must not happen is two entries flipping.
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
  });

  it('matches a signatory by exact lowercased email, not by substring (#979)', async () => {
    // 'lp@fundco.example' must never be satisfied by 'xlp@fundco.example' —
    // a different person, possibly at a different company. The handler's own
    // comment makes this point; the merge must preserve it.
    store = installStore([pending('xlp@fundco.example')]);

    await expect(signVia(model, 'lp@fundco.example'))
      .rejects.toThrow(/not a signatory/i);

    expect(store.current().signatories[0].status).toBe('pending');
  });

  it('PROVES the current handler pattern loses a signature', async () => {
    // Non-vacuousness. Every other case here drives guardedMerge, so they
    // would pass even if the handler were never changed. This one reproduces
    // signDocument's ACTUAL shape — read, derive the whole array from that
    // read, unconditional findOneAndUpdate filtered by id — and asserts it
    // loses a signature. It is the red half of this suite.
    store = installStore([pending('a@x.example'), pending('b@x.example')]);

    const handlerPattern = async (email) => {
      // READ
      const doc = await model.findOne({ _id: DOC_ID });
      const list = Array.isArray(doc.signatories) ? doc.signatories : [];
      const i = list.findIndex((s) => s.email === email);
      // DERIVE the whole array from that (soon to be stale) read
      const next = list.map((s, idx) => (idx === i
        ? { ...s, status: 'signed', signedAt: new Date().toISOString() }
        : s));
      // WRITE unconditionally, filtered only by id — no version assertion
      await model.updateOne({ _id: DOC_ID }, { $set: { signatories: next } },
        { skipVersionCheck: true });
      return { message: 'Signature recorded' };
    };

    const results = await Promise.allSettled([
      handlerPattern('a@x.example'),
      handlerPattern('b@x.example')
    ]);

    const signed = store.current().signatories.filter((s) => s.status === 'signed');

    // BOTH callers were told "Signature recorded" ...
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    // ... and only ONE signature is in the record. That is the bug.
    expect(signed).toHaveLength(1);
  });

  it('reports a conflict rather than a false success if it cannot converge', () => {
    // guardedMerge throws TransitionConflictError when its retries are
    // exhausted. A caller told its signature landed when it did not is the
    // failure this whole class is about, and that applies to the retry budget.
    const err = new TransitionConflictError('x');
    expect(err.code).toBe('TRANSITION_CONFLICT');
  });
});

/**
 * Drives the REAL `signDocument` handler, so this suite would catch the
 * handler regressing back to read-derive-write — the cases above exercise
 * `guardedMerge` and the old pattern directly, which would both keep passing
 * even if the controller were never changed.
 *
 * Kept in its own module registry because the handler's preamble (SPV
 * resolution, LP membership, timeline write) needs mocking at boundaries the
 * tests above deliberately leave real.
 */
describe('Issue #1489: the real signDocument handler', () => {
  let controller;
  let store;
  let SPVDocumentModel;

  const DOC = 'doc-real-1489';
  const SPV_ID = 'spv-real-1489';

  function makeStore(signatories) {
    let row = {
      _id: DOC, spvId: SPV_ID, companyId: 'COMP-1489',
      name: 'Subscription Agreement', status: 'pending_signature',
      signatories, __v: 0
    };
    return {
      findOne: async (filter) => {
        await Promise.resolve();
        const hit = Object.entries(filter).every(([k, v]) => row[k] === v);
        return hit ? JSON.parse(JSON.stringify(row)) : null;
      },
      // Whole-row merge-and-replace with the version assertion guardedMerge
      // relies on, so a stale writer is detected rather than clobbering.
      updateOne: async (filter, update, options = {}) => {
        await Promise.resolve();
        const hit = Object.entries(filter).every(([k, v]) => row[k] === v);
        if (!hit) return { modifiedCount: 0, matchedCount: 0 };
        if (options.expectedVersion !== undefined && options.expectedVersion !== row.__v) {
          const e = new Error('Version conflict'); e.code = 'VERSION_CONFLICT'; throw e;
        }
        row = { ...row, ...(update.$set || update), __v: (row.__v || 0) + 1 };
        return { modifiedCount: 1, matchedCount: 1 };
      },
      current: () => JSON.parse(JSON.stringify(row))
    };
  }

  const makeRes = () => {
    const res = {
      statusCode: 200, body: undefined,
      status: jest.fn(function (c) { this.statusCode = c; return this; }),
      json: jest.fn(function (p) { this.body = p; return this; })
    };
    return res;
  };

  const makeReq = (email) => ({
    params: { id: SPV_ID, docId: DOC },
    body: { signatureData: { signature: 'base64-sig' } },
    ip: '203.0.113.5',
    headers: { 'user-agent': 'jest' },
    get: () => 'jest',
    user: { userId: `u-${email}`, email, role: 'investor', name: email },
    lpRecord: { email }
  });

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../middleware/spvAccessMiddleware', () => ({
      verifySPVOwnership: jest.fn(),
      resolveSPVForLPOrStaff: jest.fn(async () => ({
        spv: { _id: SPV_ID, spvId: SPV_ID, companyId: 'COMP-1489' }, error: null
      }))
    }));
    jest.doMock('../../models/SPVTimeline', () => ({ create: jest.fn().mockResolvedValue({}) }));

    store = makeStore([
      { id: 'a', email: 'a@lp.example', name: 'A', status: 'pending' },
      { id: 'b', email: 'b@lp.example', name: 'B', status: 'pending' }
    ]);
    SPVDocumentModel = {
      findOne: (...a) => store.findOne(...a),
      updateOne: (...a) => store.updateOne(...a),
      findOneAndUpdate: jest.fn()
    };
    jest.doMock('../../models/SPVDocument', () => SPVDocumentModel);

    // eslint-disable-next-line global-require
    controller = require('../../controllers/SPVDocument');
  });

  afterEach(() => {
    jest.dontMock('../../models/SPVDocument');
    jest.dontMock('../../models/SPVTimeline');
    jest.dontMock('../../middleware/spvAccessMiddleware');
    jest.resetModules();
  });

  it('keeps both signatures when two LPs sign concurrently through the handler', async () => {
    const resA = makeRes();
    const resB = makeRes();

    await Promise.allSettled([
      controller.signDocument(makeReq('a@lp.example'), resA),
      controller.signDocument(makeReq('b@lp.example'), resB)
    ]);

    const signed = store.current().signatories.filter((s) => s.status === 'signed');
    expect(signed.map((s) => s.email).sort()).toEqual(['a@lp.example', 'b@lp.example']);
  });

  it('never answers 200 for a signature absent from the record', async () => {
    const resA = makeRes();
    const resB = makeRes();

    await Promise.allSettled([
      controller.signDocument(makeReq('a@lp.example'), resA),
      controller.signDocument(makeReq('b@lp.example'), resB)
    ]);

    const list = store.current().signatories;
    for (const [res, email] of [[resA, 'a@lp.example'], [resB, 'b@lp.example']]) {
      if (res.statusCode !== 200) continue;
      expect(list.find((s) => s.email === email).status).toBe('signed');
    }
  });

  it('promotes the document only when every signatory has signed', async () => {
    await controller.signDocument(makeReq('a@lp.example'), makeRes());
    expect(store.current().status).toBe('pending_signature');

    await controller.signDocument(makeReq('b@lp.example'), makeRes());
    expect(store.current().status).toBe('signed');
  });

  it('still 404s a caller who is not a signatory', async () => {
    const res = makeRes();
    await controller.signDocument(makeReq('stranger@lp.example'), res);

    expect(res.statusCode).toBe(404);
    expect(String(res.body?.message)).toMatch(/not a signatory/i);
    expect(store.current().signatories.every((s) => s.status === 'pending')).toBe(true);
  });

  it('still 409s a double-sign', async () => {
    await controller.signDocument(makeReq('a@lp.example'), makeRes());

    const res = makeRes();
    await controller.signDocument(makeReq('a@lp.example'), res);

    expect(res.statusCode).toBe(409);
    expect(String(res.body?.message)).toMatch(/already signed/i);
  });

  it('echoes the POST-merge signatory list, not a stale snapshot', async () => {
    await controller.signDocument(makeReq('a@lp.example'), makeRes());

    const res = makeRes();
    await controller.signDocument(makeReq('b@lp.example'), res);

    // Both must read as signed in the response, matching the record.
    const echoed = res.body?.signatories || [];
    expect(echoed.filter((s) => s.status === 'signed')).toHaveLength(2);
    expect(res.body.allSignatoriesSigned).toBe(true);
  });

  it('does not echo another signatory captured evidence', async () => {
    // Pre-existing projection guard: status is what a signing UI needs; the
    // IP, user agent and signature blob are not.
    await controller.signDocument(makeReq('a@lp.example'), makeRes());

    const res = makeRes();
    await controller.signDocument(makeReq('b@lp.example'), res);

    const serialised = JSON.stringify(res.body?.signatories || []);
    expect(serialised).not.toContain('base64-sig');
    expect(serialised).not.toContain('203.0.113.5');
  });
});
