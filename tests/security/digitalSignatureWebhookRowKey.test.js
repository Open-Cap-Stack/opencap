'use strict';

/**
 * Issue #1650 (digitalSignatureService) — `handleProviderCallback` addresses
 * the row it just read by `request._id`, a field a ZeroDB row never carries.
 *
 *     const request = await databaseAdapter.findOne('DigitalSignature', {
 *       externalSignatureId                                  // <- real read, real row
 *     });
 *     ...
 *     case 'signature_completed':
 *       await this.recordSignature(request._id, ...);        // <- ALWAYS undefined
 *     case 'signature_declined':
 *       await this.recordDecline(request._id, ...);          // <- ALWAYS undefined
 *
 * #1661's sweep reached the two sites immediately below these — the
 * `envelope_completed` and `envelope_voided` branches of the SAME switch now
 * read `rowKey(request)`. These two did not, because they do not call
 * `findByIdAndUpdate` directly; they pass the id down a level. The grep that
 * found the others could not see them.
 *
 * ## WHY THIS IS WORSE THAN A "NOT FOUND"
 *
 * `recordSignature`'s first act is `databaseAdapter.findById('DigitalSignature',
 * undefined)`, and the adapter does NOT refuse a falsy id on the READ path —
 * `findByIdAndUpdate` does (#818), but `findById` -> `_resolveById` has no such
 * guard. `_resolveById` sends `{ _id: undefined }` to `_findInZeroDB`, where:
 *
 *   - `_extractIdClause` returns null for an undefined value, so #978's
 *     client-side id filtering never engages;
 *   - `_warnOnEvaporatingTenancyFilter` inspects only TENANCY keys, so `_id`
 *     draws no warning;
 *   - `JSON.stringify({ _id: undefined })` is `'{}'`.
 *
 * So the wire filter is EMPTY and the query matches every row in
 * `digital_signatures`, limit 1. The webhook does not fail — it resolves to an
 * arbitrary OTHER tenant's signature request and writes to it.
 *
 * This is #1033's "the constraint serialises away and matches every tenant"
 * shape, reached through `_id` rather than `companyId`.
 *
 * ## WHY THE BLAST RADIUS IS NOT THEORETICAL
 *
 * `POST /api/v1/digital-signatures/webhook` is UNAUTHENTICATED
 * (routes/v1/digitalSignatureRoutes.js:14) — the only gate is an HMAC that is
 * skipped entirely when `DIGITAL_SIGNATURE_WEBHOOK_SECRET` is unset. The
 * caller controls `externalSignatureId`, `signerEmail` and `type`.
 *
 * ## WHAT THIS FILE ASSERTS
 *
 * Against the REAL `databaseAdapter` resolution chain and a store with
 * ZeroDB's real response shape. The fixture row carries NO `_id` — the shape
 * `databaseAdapter.create` actually produces (`{ ...row_data, row_id }`,
 * databaseAdapter.js:168-173). A fixture that hand-writes an `_id` re-pins the
 * bug as the expectation, which is how this family keeps passing broken suites
 * (see #1650's harness warning on transferApprovalService: 32/32 green against
 * the defect).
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
  updateRow: jest.fn(),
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
const databaseAdapter = require('../../services/databaseAdapter');
const DigitalSignatureService = require('../../services/digitalSignatureService');

const VICTIM_ROW_ID = 'row-victim-other-tenant';
const TARGET_ROW_ID = 'row-target-0001';
const EXTERNAL_ID = 'ext-sig-target-0001';

/**
 * Two rows in `digital_signatures`, belonging to DIFFERENT companies.
 *
 * The victim sorts FIRST, which is what an unconstrained `limit: 1` read
 * returns. That ordering is the whole point: with the bug, the webhook's
 * `findById(undefined)` resolves to the victim rather than to the row the
 * webhook actually named.
 *
 * Neither row carries `_id`. That is not a simplification — it is the
 * production shape.
 */
function installStore() {
  const rows = [
    {
      row_id: VICTIM_ROW_ID,
      row_data: {
        signatureId: 'SIG-VICTIM1',
        companyId: 'COMP-OTHER-TENANT',
        externalSignatureId: 'ext-sig-victim',
        title: "Another tenant's board consent",
        status: 'in_progress',
        signers: [
          { email: 'victim@other-tenant.test', name: 'Victim Signer', status: 'pending' }
        ],
        auditTrail: []
      }
    },
    {
      row_id: TARGET_ROW_ID,
      row_data: {
        signatureId: 'SIG-TARGET1',
        companyId: 'COMP-1650',
        externalSignatureId: EXTERNAL_ID,
        title: 'The document the webhook actually names',
        status: 'in_progress',
        signers: [
          { email: 'signer@comp-1650.test', name: 'Real Signer', status: 'pending' }
        ],
        auditTrail: []
      }
    }
  ];

  const writes = [];

  // ZeroDB's real matching: the filter is applied to row_data, and a filter
  // with no surviving keys matches EVERYTHING. That last part is the defect's
  // mechanism, so it is modelled rather than special-cased away.
  // `row_id` is a real, queryable column — it is the row's identity, not a
  // field inside `row_data`. Matching only against `row_data` would make
  // `{ row_id: ... }` match nothing, which silently breaks `_resolveById`'s
  // second resolution step and would make the FIX look broken.
  const fieldOf = (r, k) => (k === 'row_id' ? r.row_id : r.row_data[k]);

  zerodbService.queryTable.mockImplementation(async (_t, { filter = {}, limit } = {}) => {
    await Promise.resolve();
    // JSON round-trip, because that is what the real wire does — and it is
    // exactly how `{ _id: undefined }` becomes `{}` and matches everything.
    const effective = JSON.parse(JSON.stringify(filter ?? {}));
    const matched = rows.filter((r) =>
      Object.entries(effective).every(([k, v]) => fieldOf(r, k) === v));
    const sliced = typeof limit === 'number' && limit > 0 ? matched.slice(0, limit) : matched;
    return { data: sliced.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

  const applyWrite = async (rowId, newRowData) => {
    await Promise.resolve();
    const row = rows.find((r) => r.row_id === rowId);
    if (!row) return { data: [] };
    writes.push({ rowId, update: JSON.parse(JSON.stringify(newRowData)) });
    Object.assign(row.row_data, newRowData);
    return { data: [{ row_id: rowId, row_data: { ...row.row_data } }] };
  };

  // ZeroDBModel.updateOne's row_id fast path (ZeroDBModel.js:891-914) writes a
  // WHOLE replacement row through `zerodbService.client.put`, not through
  // `updateRows`. Mocking it as a bare jest.fn() — the usual shortcut — makes
  // every write silently vanish, which would make this suite green against the
  // defect for the wrong reason. So the PUT is wired to the store.
  zerodbService.client.put.mockImplementation(async (url, body) => {
    const rowId = String(url).split('/rows/')[1];
    await applyWrite(rowId, body.row_data);
    return { data: {} };
  });

  // The filter-based fallback the model uses when a row has no row_id. Real
  // call shape is `(tableName, { filter, update })` — a positional
  // `(t, filter, update)` mock silently matches nothing.
  zerodbService.updateRows.mockImplementation(async (_t, { filter = {}, update = {} } = {}) => {
    await Promise.resolve();
    const effective = JSON.parse(JSON.stringify(filter ?? {}));
    const patch = update.$set || update;
    const matched = rows.filter((r) =>
      Object.entries(effective).every(([k, v]) => fieldOf(r, k) === v));
    for (const r of matched) await applyWrite(r.row_id, { ...r.row_data, ...patch });
    return {
      modified_count: matched.length,
      matched_count: matched.length,
      data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } }))
    };
  });

  return { rows, writes, rowFor: (id) => rows.find((r) => r.row_id === id).row_data };
}

describe('#1650 — handleProviderCallback must address the row it read by a real id', () => {
  let store;

  beforeEach(async () => {
    jest.clearAllMocks();
    store = installStore();
    // The real adapter, really initialised — `_ensureInitialized` throws
    // otherwise, and a suite that only proves THAT would prove nothing here.
    await databaseAdapter.initialize('test-token');
  });

  /**
   * The load-bearing control. If `findById(undefined)` threw or returned null,
   * the webhook would merely fail — bad, but contained. It does neither: it
   * resolves to an unrelated row, which is what makes this cross-tenant.
   *
   * This asserts the ADAPTER's behaviour directly, so the finding survives any
   * later change to the service.
   */
  it('findById with an undefined id resolves to an arbitrary row, it does not refuse', async () => {
    const resolved = await databaseAdapter.findById('DigitalSignature', undefined);

    expect(resolved).not.toBeNull();
    expect(resolved.row_id).toBe(VICTIM_ROW_ID);
    expect(resolved.companyId).toBe('COMP-OTHER-TENANT');
  });

  it('signature_completed records the signature on the named row, not another tenant\'s', async () => {
    await DigitalSignatureService.handleProviderCallback({
      type: 'signature_completed',
      externalSignatureId: EXTERNAL_ID,
      signerEmail: 'signer@comp-1650.test',
      timestamp: new Date().toISOString()
    }).catch(() => { /* a refusal is an acceptable outcome; a WRONG WRITE is not */ });

    // The victim must be untouched, byte for byte.
    const victim = store.rowFor(VICTIM_ROW_ID);
    expect(victim.signers[0].status).toBe('pending');
    expect(victim.status).toBe('in_progress');
    expect(victim.auditTrail).toHaveLength(0);

    // No write may have been addressed to the victim at all.
    expect(store.writes.filter((w) => w.rowId === VICTIM_ROW_ID)).toHaveLength(0);

    // And the real target must have been signed.
    const target = store.rowFor(TARGET_ROW_ID);
    expect(target.signers[0].status).toBe('signed');
  });

  it('signature_declined records the decline on the named row, not another tenant\'s', async () => {
    await DigitalSignatureService.handleProviderCallback({
      type: 'signature_declined',
      externalSignatureId: EXTERNAL_ID,
      signerEmail: 'signer@comp-1650.test',
      reason: 'Not the signer on this document'
    }).catch(() => { /* see above */ });

    const victim = store.rowFor(VICTIM_ROW_ID);
    expect(victim.signers[0].status).toBe('pending');
    expect(victim.status).toBe('in_progress');
    expect(store.writes.filter((w) => w.rowId === VICTIM_ROW_ID)).toHaveLength(0);

    const target = store.rowFor(TARGET_ROW_ID);
    expect(target.signers[0].status).toBe('declined');
  });

  /**
   * The signer email is attacker-supplied on an unauthenticated route. With the
   * bug, a `signerEmail` that matches nobody on the named document but DOES
   * match a signer on whichever row sorts first would record a signature there.
   *
   * After the fix the resolution is pinned to the named row, so this must be a
   * clean refusal with no write anywhere.
   */
  it('a signer email belonging to a different tenant\'s document signs nothing', async () => {
    await DigitalSignatureService.handleProviderCallback({
      type: 'signature_completed',
      externalSignatureId: EXTERNAL_ID,
      signerEmail: 'victim@other-tenant.test',
      timestamp: new Date().toISOString()
    }).catch(() => { /* expected: Signer not found on the named row */ });

    const victim = store.rowFor(VICTIM_ROW_ID);
    expect(victim.signers[0].status).toBe('pending');
    expect(victim.auditTrail).toHaveLength(0);
    expect(store.writes).toHaveLength(0);
  });

  /**
   * The destructive case, and the reason this is filed as a cross-tenant
   * write rather than a dropped update.
   *
   * `guardedMerge`'s precondition is the only thing standing between the
   * mis-resolved row and a write: it refuses when no signer on the resolved
   * row matches `signerEmail`. So in the general case the bug presents as "the
   * real signature is silently never recorded" — bad, but contained.
   *
   * It stops being contained the moment the SAME email appears on both rows,
   * which is routine: one person signs documents at two companies, a founder
   * who is also an investor elsewhere, a service provider on several cap
   * tables. Then the precondition passes on the WRONG row and the write lands.
   *
   * The signer email is attacker-controlled on an unauthenticated route, so
   * this does not require coincidence either.
   */
  it('a signer email present on BOTH rows does not sign the other tenant\'s document', async () => {
    const shared = 'shared.signer@example.test';
    store.rowFor(VICTIM_ROW_ID).signers[0].email = shared;
    store.rowFor(TARGET_ROW_ID).signers[0].email = shared;

    await DigitalSignatureService.handleProviderCallback({
      type: 'signature_completed',
      externalSignatureId: EXTERNAL_ID,
      signerEmail: shared,
      timestamp: new Date().toISOString()
    }).catch(() => { /* a refusal is acceptable; a WRONG WRITE is not */ });

    // The other tenant's board consent must NOT have been signed.
    const victim = store.rowFor(VICTIM_ROW_ID);
    expect(victim.signers[0].status).toBe('pending');
    expect(victim.auditTrail).toHaveLength(0);
    expect(store.writes.filter((w) => w.rowId === VICTIM_ROW_ID)).toHaveLength(0);

    // The named document must have been.
    expect(store.rowFor(TARGET_ROW_ID).signers[0].status).toBe('signed');
  });

  /**
   * Structural ratchet. The two sites #1661 missed are the only ones in this
   * file that pass an id DOWN a level instead of into `findByIdAndUpdate`,
   * which is exactly why a grep for the adapter call could not see them.
   *
   * Asserted on the source so a regression is caught even if someone changes
   * the behavioural harness.
   */
  it('digitalSignatureService.js reads no `._id` off a row it addresses', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../services/digitalSignatureService.js'), 'utf8');

    const offenders = src
      .split('\n')
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      // `requestFilter` legitimately probes `_id` first for MODEL-created rows,
      // and the file's header comment explains the bug. Neither addresses a row.
      .filter(({ line }) => !line.startsWith('*') && !line.startsWith('//'))
      .filter(({ line }) => /\brequest\._id\b/.test(line))
      .filter(({ line }) => !line.includes('if (request._id) return'));

    expect(offenders).toEqual([]);
  });
});
