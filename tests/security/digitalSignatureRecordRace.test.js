'use strict';

/**
 * Issue #1568 — digitalSignatureService.recordSignature / recordDecline have
 * the #1333-family lost-update race on the `signers` array.
 *
 *     const request = await databaseAdapter.findById('DigitalSignature', id);  // READ
 *     const updatedSigners = [...request.signers];                             // derived
 *     updatedSigners[signerIndex] = { ...signer, status: 'signed', ... };      // from the
 *     const allSigned = updatedSigners.every(s => s.status === 'signed');      // snapshot
 *     await databaseAdapter.findByIdAndUpdate('DigitalSignature', id, {        // WRITE,
 *       signers: updatedSigners, status: allSigned ? 'completed' : 'in_progress', ...
 *     });                                                                      // id-only
 *
 * Two signers on the same multi-signer document, each with a valid token via
 * POST /api/v1/digital-signatures/public/:signatureId/:token/sign, each build
 * their own array from the same pre-write read. Each copy marks only its own
 * entry and still shows the other person as pending. Whichever write lands
 * second overwrites the whole array and silently discards the first signature
 * — while that signer already received a 200 and has no reason to re-sign.
 *
 * `allSigned` is computed from the same stale snapshot, so the request's own
 * status can be wrong in EITHER direction: stuck at `in_progress` when both
 * really signed, or promoted to `completed` off a view that never saw both.
 *
 * `assertRequestActionable` cannot catch this — it only rejects a TERMINAL
 * request status, and the request legitimately stays pending/in_progress while
 * signers work through it. Two people opening a 2-signer SAFE around the same
 * time is routine, not adversarial.
 *
 * ## WHY THE ISSUE'S SUGGESTED FIX WOULD HAVE BEEN INERT
 *
 * #1568 proposed `guardedMerge`, following #1489's proven fix on
 * SPVDocument.signDocument. Right primitive, wrong plumbing:
 *
 *   1. `guardedMerge` reaches its guarantee through `ZeroDBModel.updateOne`'s
 *      `expectedVersion`/`__wtok` machinery. These writes went through
 *      `services/databaseAdapter.js`, which has ZERO `__v` handling
 *      (`grep -c '__v'` -> 0) and whose `findByIdAndUpdate` docblock says
 *      `options` is accepted "for call-site compatibility" and ignored. A
 *      guard routed through the adapter does nothing at all.
 *
 *   2. `digitalSignatureService.js:155` creates these rows with
 *      `databaseAdapter.create`, so every existing production row is
 *      PERMANENTLY versionless. Per #1550's own stated limit, the first
 *      guarded write on a versionless row cannot be fully prevented — it
 *      backfills `__v` and every later write is genuinely guarded.
 *
 * For a 2-signer document that limit lands exactly on the first-vs-second
 * collision this issue is about. So the fix must work on a versionless row,
 * which is why the versionless cases below are not an edge case — they are the
 * production population, and they are asserted first-class.
 *
 * What saves it is that `__wtok` (#1264) is a write-IDENTITY token, not a
 * counter: #1550 extended it to the versionless-but-guarded write, so the row
 * read back answers "is this the row I wrote?" even on the backfilling write.
 * That detects the loser, which is precisely what this issue needs — the bug
 * is two callers both being told they won.
 *
 * ## WHAT THIS FILE ASSERTS
 *
 * Against the REAL model and a store with ZeroDB's real write semantics
 * (whole-row PUT, no compare-and-swap) and a yield on every read and write so
 * two in-flight callers genuinely interleave. A sequential test passes on the
 * pre-fix code and would prove nothing.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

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

/**
 * databaseAdapter is mocked for READS only, and its read is wired to the same
 * store the real model writes through (see installStore). Two reasons it is
 * not left real:
 *
 *   - it refuses to run without AINATIVE_API_TOKEN, so the suite would test
 *     nothing but that error, and
 *   - `findByIdAndUpdate` is deliberately NOT provided here. If the fix ever
 *     regresses to calling it, the test fails loudly on a missing function
 *     rather than silently passing through an unguarded write. The structural
 *     check at the bottom is the belt; this is the braces.
 */
jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  initialize: jest.fn(),
}));

const fs = require('fs');
const path = require('path');
const zerodbService = require('../../services/zerodbService');
const databaseAdapter = require('../../services/databaseAdapter');

const SIG_ID = 'SIG-1568ABCD';
const ROW_ID = 'row-1568';

/**
 * A store with ZeroDB's real write semantics — whole-row PUT, no CAS — and a
 * yield on every read and write so two in-flight callers interleave instead of
 * running to completion in turn.
 *
 * `versioned: false` reproduces the production population: rows created
 * through databaseAdapter.create, which never sets `__v`.
 */
function installStore(signers, { versioned = false, status = 'in_progress' } = {}) {
  const base = {
    _id: ROW_ID,
    signatureId: SIG_ID,
    companyId: 'COMP-1568',
    title: 'Two-signer SAFE',
    status,
    signers,
    auditTrail: []
  };
  if (versioned) base.__v = 0;

  const rows = [{ row_id: ROW_ID, row_data: base }];
  let puts = 0;

  zerodbService.queryTable.mockImplementation(async (_t, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => r.row_data[k] === v));
    return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

  zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
    await Promise.resolve();
    puts += 1;
    const id = url.split('/rows/')[1];
    const entry = rows.find((r) => r.row_id === id);
    if (entry) entry.row_data = { ...row_data };
    return { data: {} };
  });

  zerodbService.updateRows.mockImplementation(async (_t, filter, update) => {
    await Promise.resolve();
    puts += 1;
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => r.row_data[k] === v));
    matched.forEach((r) => { r.row_data = { ...r.row_data, ...update }; });
    return { modified_count: matched.length };
  });

  // The adapter's read, wired to the SAME store — including its _resolveById
  // behaviour of accepting an internal id or the business signatureId, which
  // the real one does and which the service's callers rely on.
  databaseAdapter.findById.mockImplementation(async (_model, id) => {
    await Promise.resolve();
    const entry = rows.find((r) => r.row_id === id
      || r.row_data._id === id
      || r.row_data.signatureId === id);
    return entry ? { ...entry.row_data } : null;
  });

  return {
    current: () => ({ ...rows[0].row_data }),
    puts: () => puts
  };
}

const pending = (email) => ({
  id: email,
  email,
  name: email.split('@')[0],
  role: 'investor',
  status: 'pending'
});

const signedEmails = (store) => (store.current().signers || [])
  .filter((s) => s.status === 'signed')
  .map((s) => s.email)
  .sort();

// Required ONCE, deliberately. An earlier version of this file called
// jest.resetModules() in beforeEach and re-required the service, which handed
// the service a FRESH databaseAdapter module object while installStore had
// wired the mock on the old one — so every read returned undefined and the
// behavioural tests failed with "Signature request not found" regardless of
// the fix. The symptom looked exactly like a broken fix; the cause was the
// harness. Keeping a single module instance is what makes the store wiring
// reach the code under test.
// eslint-disable-next-line global-require
const DigitalSignatureService = require('../../services/digitalSignatureService');

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// The race itself — the versionless row is the production case
// ---------------------------------------------------------------------------

describe('#1568 two concurrent signatures must BOTH survive', () => {
  it('keeps both signatures on a VERSIONLESS row (the production population)', async () => {
    // Rows created through databaseAdapter.create have no __v and never will.
    // If the fix only worked on versioned rows it would be inert in
    // production, which is the #1550 failure mode this guards against.
    const store = installStore([pending('a@example.com'), pending('b@example.com')], {
      versioned: false
    });

    const results = await Promise.allSettled([
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua-a'),
      DigitalSignatureService.recordSignature(SIG_ID, 'b@example.com', { sig: 'B' }, '2.2.2.2', 'ua-b')
    ]);

    // Nobody may be told their signature was recorded unless it IS recorded.
    const fulfilled = results
      .map((r, i) => ({ r, email: i === 0 ? 'a@example.com' : 'b@example.com' }))
      .filter(({ r }) => r.status === 'fulfilled')
      .map(({ email }) => email);

    expect(signedEmails(store)).toEqual(['a@example.com', 'b@example.com']);
    // Every caller that got a success must appear in the persisted record.
    fulfilled.forEach((email) => {
      expect(signedEmails(store)).toContain(email);
    });
  });

  it('keeps both signatures on a versioned row', async () => {
    const store = installStore([pending('a@example.com'), pending('b@example.com')], {
      versioned: true
    });

    await Promise.allSettled([
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'),
      DigitalSignatureService.recordSignature(SIG_ID, 'b@example.com', { sig: 'B' }, '2.2.2.2', 'ua')
    ]);

    expect(signedEmails(store)).toEqual(['a@example.com', 'b@example.com']);
  });

  it('promotes status to completed only once BOTH signatures are persisted', async () => {
    // The half the issue calls worse: `allSigned` computed off a stale array
    // could leave the request stuck at in_progress with every signer signed,
    // or mark it completed from a view that never saw both.
    const store = installStore([pending('a@example.com'), pending('b@example.com')]);

    await Promise.allSettled([
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'),
      DigitalSignatureService.recordSignature(SIG_ID, 'b@example.com', { sig: 'B' }, '2.2.2.2', 'ua')
    ]);

    const row = store.current();
    const allSigned = row.signers.every((s) => s.status === 'signed');
    expect(allSigned).toBe(true);
    // Status must agree with the persisted array, not with either snapshot.
    expect(row.status).toBe('completed');
    expect(row.completedAt).toBeDefined();
  });

  it('does not promote to completed while a signer is still pending', async () => {
    const store = installStore([
      pending('a@example.com'),
      pending('b@example.com'),
      pending('c@example.com')
    ]);

    await Promise.allSettled([
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'),
      DigitalSignatureService.recordSignature(SIG_ID, 'b@example.com', { sig: 'B' }, '2.2.2.2', 'ua')
    ]);

    const row = store.current();
    expect(row.status).toBe('in_progress');
    expect(row.completedAt).toBeUndefined();
    expect(signedEmails(row ? store : store)).toEqual(['a@example.com', 'b@example.com']);
  });

  it('keeps every audit-trail entry from both concurrent writers', async () => {
    // The audit trail is appended from the same stale snapshot, so it loses
    // entries by the identical mechanism. For a legal signature record that
    // is arguably the worst of the three losses.
    const store = installStore([pending('a@example.com'), pending('b@example.com')]);

    await Promise.allSettled([
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua-a'),
      DigitalSignatureService.recordSignature(SIG_ID, 'b@example.com', { sig: 'B' }, '2.2.2.2', 'ua-b')
    ]);

    const trail = store.current().auditTrail || [];
    const signEvents = trail.filter((e) => e.event === 'signed').map((e) => e.signerEmail).sort();
    expect(signEvents).toEqual(['a@example.com', 'b@example.com']);
    // And exactly one completion event, not one per writer.
    expect(trail.filter((e) => e.event === 'completed')).toHaveLength(1);
  });

  it('scales past two: three concurrent signers all survive', async () => {
    const store = installStore([
      pending('a@example.com'),
      pending('b@example.com'),
      pending('c@example.com')
    ]);

    await Promise.allSettled([
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'),
      DigitalSignatureService.recordSignature(SIG_ID, 'b@example.com', { sig: 'B' }, '2.2.2.2', 'ua'),
      DigitalSignatureService.recordSignature(SIG_ID, 'c@example.com', { sig: 'C' }, '3.3.3.3', 'ua')
    ]);

    expect(signedEmails(store)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    expect(store.current().status).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// recordDecline — same array, and it also flips the whole request's status
// ---------------------------------------------------------------------------

describe('#1568 recordDecline merges the same array', () => {
  it('a concurrent sign and decline never report success without persisting', async () => {
    // My first version of this asserted BOTH entries end up written. That was
    // wrong, and the test caught my error rather than a code defect: a decline
    // sets the whole request to `declined`, which is TERMINAL, so if the
    // decline lands first the signature is correctly REFUSED by #981's guard
    // rather than silently lost. Both orderings are legitimate.
    //
    // The invariant that actually matters — and the one the bug violated — is
    // that no caller is told its write succeeded unless the persisted row
    // reflects it. So assert exactly that, for whichever ordering occurred.
    const store = installStore([pending('a@example.com'), pending('b@example.com')]);

    const [signResult, declineResult] = await Promise.allSettled([
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'),
      DigitalSignatureService.recordDecline(SIG_ID, 'b@example.com', 'not my deal', '2.2.2.2', 'ua')
    ]);

    const byEmail = Object.fromEntries(
      store.current().signers.map((s) => [s.email, s.status])
    );

    if (signResult.status === 'fulfilled') {
      expect(byEmail['a@example.com']).toBe('signed');
    }
    if (declineResult.status === 'fulfilled') {
      expect(byEmail['b@example.com']).toBe('declined');
    }
    // And at least one of the two must have gone through — a deadlock where
    // both lose would be its own bug.
    expect(
      [signResult, declineResult].filter((r) => r.status === 'fulfilled').length
    ).toBeGreaterThanOrEqual(1);
  });

  it('a decline landing first correctly REFUSES a concurrent signature', async () => {
    // The deterministic version of the ordering above, so the refusal path is
    // asserted rather than left to scheduling.
    const store = installStore([pending('a@example.com'), pending('b@example.com')]);

    await DigitalSignatureService.recordDecline(
      SIG_ID, 'b@example.com', 'not my deal', '2.2.2.2', 'ua'
    );

    await expect(
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua')
    ).rejects.toThrow(/Cannot sign a signature request in declined status/);

    // Refused, not silently dropped: the signer stays pending in the record.
    const byEmail = Object.fromEntries(
      store.current().signers.map((s) => [s.email, s.status])
    );
    expect(byEmail['a@example.com']).toBe('pending');
    expect(byEmail['b@example.com']).toBe('declined');
  });

  it('a signature landing first is preserved by a later decline', async () => {
    // The other ordering: the decline must merge onto the signature rather
    // than overwrite it. This is the direction the old unconditional write
    // actually broke.
    const store = installStore([pending('a@example.com'), pending('b@example.com')]);

    await DigitalSignatureService.recordSignature(
      SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'
    );
    await DigitalSignatureService.recordDecline(
      SIG_ID, 'b@example.com', 'not my deal', '2.2.2.2', 'ua'
    );

    const byEmail = Object.fromEntries(
      store.current().signers.map((s) => [s.email, s.status])
    );
    expect(byEmail['a@example.com']).toBe('signed');
    expect(byEmail['b@example.com']).toBe('declined');
  });

  it('a decline still sets the request status to declined', async () => {
    // Behaviour-preserving: one decline kills the request. The merge must not
    // quietly turn that into something softer.
    const store = installStore([pending('a@example.com'), pending('b@example.com')]);

    await DigitalSignatureService.recordDecline(
      SIG_ID, 'b@example.com', 'not my deal', '2.2.2.2', 'ua'
    );

    expect(store.current().status).toBe('declined');
  });

  it('records the decline reason and keeps the audit entry', async () => {
    const store = installStore([pending('a@example.com'), pending('b@example.com')]);

    await DigitalSignatureService.recordDecline(
      SIG_ID, 'b@example.com', 'terms changed', '2.2.2.2', 'ua-b'
    );

    const row = store.current();
    const signer = row.signers.find((s) => s.email === 'b@example.com');
    expect(signer.status).toBe('declined');
    expect(signer.declineReason).toBe('terms changed');
    expect(signer.declinedAt).toBeDefined();
    const declines = (row.auditTrail || []).filter((e) => e.event === 'declined');
    expect(declines).toHaveLength(1);
    expect(declines[0].reason).toBe('terms changed');
  });
});

// ---------------------------------------------------------------------------
// The existing contracts must not drift — controllers match on these strings
// ---------------------------------------------------------------------------

describe('#1568 the pre-existing refusals are unchanged', () => {
  it('a missing request still throws "Signature request not found"', async () => {
    installStore([pending('a@example.com')]);
    await expect(
      DigitalSignatureService.recordSignature('SIG-NOPE', 'a@example.com', {}, '1.1.1.1', 'ua')
    ).rejects.toThrow(/Signature request not found/);
  });

  it('an unknown signer still throws "Signer not found"', async () => {
    installStore([pending('a@example.com')]);
    await expect(
      DigitalSignatureService.recordSignature(SIG_ID, 'nobody@example.com', {}, '1.1.1.1', 'ua')
    ).rejects.toThrow(/Signer not found/);
  });

  it('signing twice still throws "Document already signed by this signer"', async () => {
    // The controller's public handler matches /already signed/i to return a
    // 400 the signer can act on rather than a bad-link 404, so this exact
    // wording is load-bearing across files.
    //
    // THREE signers deliberately. My first version of this used one signer,
    // and the second attempt was refused with "Cannot sign a signature request
    // in completed status" instead — because a single signer signing completes
    // the request, so #981's terminal guard fires before the per-signer check
    // ever runs. That is correct pre-existing behaviour, not a regression, but
    // it means a one-signer fixture cannot test this message at all.
    installStore([
      pending('a@example.com'),
      pending('b@example.com'),
      pending('c@example.com')
    ]);
    await DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { s: 1 }, '1.1.1.1', 'ua');
    await expect(
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { s: 2 }, '1.1.1.1', 'ua')
    ).rejects.toThrow(/already signed/i);
  });

  it('a single signer signing completes the request, so a re-sign hits #981', async () => {
    // Pinning the behaviour the case above had to work around, so the
    // interaction is recorded rather than rediscovered.
    installStore([pending('a@example.com')]);
    await DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { s: 1 }, '1.1.1.1', 'ua');
    await expect(
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', { s: 2 }, '1.1.1.1', 'ua')
    ).rejects.toThrow(/Cannot sign a signature request in completed status/);
  });

  it('#981 still holds: a terminal request refuses further signer activity', async () => {
    installStore([pending('a@example.com')], { status: 'voided' });
    await expect(
      DigitalSignatureService.recordSignature(SIG_ID, 'a@example.com', {}, '1.1.1.1', 'ua')
    ).rejects.toThrow(/Cannot sign a signature request in voided status/);
  });

  it('#981 still holds for decline too', async () => {
    installStore([pending('a@example.com')], { status: 'completed' });
    await expect(
      DigitalSignatureService.recordDecline(SIG_ID, 'a@example.com', 'r', '1.1.1.1', 'ua')
    ).rejects.toThrow(/Cannot decline a signature request in completed status/);
  });

  it('a single signature still returns the updated row, as callers expect', async () => {
    // Both controllers do res.status(200).json(result), so returning
    // undefined would silently turn a success into an empty 200.
    installStore([pending('a@example.com'), pending('b@example.com')]);
    const result = await DigitalSignatureService.recordSignature(
      SIG_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'
    );
    expect(result).toBeTruthy();
    expect(result.signatureId).toBe(SIG_ID);
    expect(result.signers.find((s) => s.email === 'a@example.com').status).toBe('signed');
  });

  it('resolves a row by its internal _id as well as its business signatureId', async () => {
    // The authenticated route passes req.params.id, which may be either form;
    // the public route passes request.signatureId. databaseAdapter resolved
    // both via _resolveById, so a model-based filter must not regress that.
    installStore([pending('a@example.com'), pending('b@example.com')]);
    const result = await DigitalSignatureService.recordSignature(
      ROW_ID, 'a@example.com', { sig: 'A' }, '1.1.1.1', 'ua'
    );
    expect(result).toBeTruthy();
    expect(result.signers.find((s) => s.email === 'a@example.com').status).toBe('signed');
  });
});

// ---------------------------------------------------------------------------
// Structural: the write must not go back through the unguarded adapter
// ---------------------------------------------------------------------------

describe('#1568 the two writes do not route through databaseAdapter', () => {
  const SRC = fs.readFileSync(
    path.join(__dirname, '..', '..', 'services', 'digitalSignatureService.js'),
    'utf8'
  );

  /** Source with comments stripped, so a comment quoting the old call never counts. */
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

  const bodyOf = (name) => {
    const start = code.indexOf(`static async ${name}(`);
    if (start === -1) return '';
    // Up to the next static method, which is enough to scope the write.
    const rest = code.slice(start + 1);
    const next = rest.indexOf('\n  static async ');
    return next === -1 ? rest : rest.slice(0, next);
  };

  it('the body extractor actually finds both methods (not vacuous)', () => {
    expect(bodyOf('recordSignature').length).toBeGreaterThan(200);
    expect(bodyOf('recordDecline').length).toBeGreaterThan(200);
  });

  it.each(['recordSignature', 'recordDecline'])(
    '%s uses guardedMerge, not databaseAdapter.findByIdAndUpdate',
    (name) => {
      const body = bodyOf(name);
      // databaseAdapter.findByIdAndUpdate ignores its options argument
      // entirely and has zero __v handling, so any guard routed through it is
      // inert. That is the whole reason this issue's suggested fix needed
      // re-plumbing.
      expect(body).not.toMatch(/databaseAdapter\s*\.\s*findByIdAndUpdate/);
      expect(body).toMatch(/guardedMerge/);
    }
  );

  it('databaseAdapter\'s UPDATE path still has no __v handling, so that reasoning holds', () => {
    // Pinned rather than asserted once in a comment: if the adapter ever
    // gains version support, the constraint above can be revisited
    // deliberately instead of being rediscovered.
    //
    // ISSUE #1604 NARROWED THIS CHECK, AND THE TRIPWIRE WORKED AS DESIGNED.
    //
    // It used to assert `not.toMatch(/__v/)` against the WHOLE file. #1604 made
    // `databaseAdapter.create` seed `__v: 0` on new rows — because #1550's
    // fail-closed locking only heals a row on its FIRST guarded write, so every
    // adapter-created row carried one unprotected window — and this assertion
    // went red. That is precisely the "revisit deliberately instead of
    // rediscovering" this test was written for, so it is revisited here rather
    // than deleted or loosened.
    //
    // THE CONSTRAINT ABOVE STILL HOLDS, AND IS RE-VERIFIED RATHER THAN ASSUMED.
    // What makes a guard routed through the adapter inert is that
    // `findByIdAndUpdate` ignores its `options` argument and performs no
    // version comparison — it tries `_id`, then `row_id`, then the business id,
    // and writes. Seeding a version at CREATE time does not change that: a row
    // now carries a version that the adapter's update path still neither reads,
    // asserts, nor increments. So `recordSignature` and `recordDecline` must
    // still go through `guardedMerge`, exactly as asserted above.
    //
    // The check is therefore scoped to the update methods, which is what it
    // meant all along.
    const adapter = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'databaseAdapter.js'),
      'utf8'
    );

    // Strip comments so neither the prose above nor #1604's rationale inside
    // the adapter can satisfy or trip this check.
    const adapterCode = adapter
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    const methodBody = (name) => {
      const start = adapterCode.indexOf(`async ${name}(`);
      if (start === -1) return '';
      const rest = adapterCode.slice(start + 1);
      const next = rest.search(/\n {2}(?:async |_)/);
      return next === -1 ? rest : rest.slice(0, next);
    };

    // Not vacuous: the extractor must actually find the methods it checks.
    expect(methodBody('findByIdAndUpdate').length).toBeGreaterThan(200);
    expect(methodBody('create').length).toBeGreaterThan(200);

    // The UPDATE path must remain version-blind. If it ever gains `__v`
    // handling, the "route the guard through the model, not the adapter"
    // constraint above becomes revisitable — deliberately.
    expect(methodBody('findByIdAndUpdate')).not.toMatch(/__v/);

    // And what #1604 added is confined to create.
    expect(methodBody('create')).toMatch(/__v/);
  });
});
