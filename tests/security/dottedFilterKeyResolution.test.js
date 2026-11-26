/**
 * Issue #1260 — dotted filter keys ('metadata.companyId', 'actor.userId')
 *
 * Six-plus live query sites build a read filter whose key is a DOTTED PATH into
 * the stored JSON blob rather than a top-level field. Nothing in the chain
 * (databaseAdapter.find -> zerodbService.queryTable) flattened, translated or
 * resolved such a key, so the question "does a dotted key actually match?" was
 * answered differently depending on which engine served the query:
 *
 *   - LOCAL FALLBACK (`useLocalFallback`, every dev/test run and any
 *     environment where ZeroDB init fails outside production):
 *     `_localMatchesFilter` did `item[key]`, a FLAT property lookup, so
 *     `item['metadata.companyId']` was always `undefined`.
 *
 *   - REMOTE ZeroDB: undocumented, unverified.
 *
 * Both failure directions are silent, and they are not symmetric:
 *
 *   1. EQUALITY on a dotted key matched NOTHING -> an endpoint that #989 and
 *      #1134 consider "scoped and fixed" returns `[]` for every legitimate
 *      caller. That reads as "correctly scoped, this tenant has no audit
 *      entries" and is indistinguishable from a working fix from the outside,
 *      while actually being a total outage of the compliance trail.
 *
 *   2. `$ne` on a dotted key matched EVERYTHING, including other tenants'
 *      rows, because `undefined !== <value>` is true for every row. That is
 *      the #1033 leak direction, and it is strictly worse than (1).
 *
 *   3. The WRITE-side exact-match post-filter in updateRows/deleteRows
 *      (`data[key] !== undefined ? data[key] : row[key]`) is flat too, so a
 *      dotted-key update post-filtered to zero rows and reported a silent
 *      0-modified no-op — the #1142 class.
 *
 * These tests pin all three directions against the LOCAL engine, which is
 * deterministic and needs no credential. The separate tenancy-boundary tests
 * below pin that the four company-scoped audit sites no longer DEPEND on a
 * dotted key resolving at all, so they stay correct whichever way the
 * unverified remote semantics turn out — and additionally stay correct under
 * #979 (ZeroDB read filters substring-match, so a dotted companyId filter
 * could over-match a tenant whose id is a prefix of another's).
 */

/**
 * OPT OUT OF THE GLOBAL zerodbService MOCK — load-bearing.
 *
 * `tests/setup.js` replaces `services/zerodbService` for EVERY suite via
 * `setupFilesAfterEnv` in `config/jest.config.js`. This suite drives the REAL
 * local-fallback engine (`_localMatchesFilter`, `queryTable`, `updateRows`,
 * `deleteRows`) and the real `_rowMatchesFilterExactly`, so the mock is
 * actively unwanted: against it, `queryTable` returns a different shape and 19
 * of 19 tests die on `Cannot read properties of undefined (reading 'map')`.
 *
 * My own oversight when this file shipped with #1260: bare `npx jest` does NOT
 * load config/jest.config.js, so the suite was green run directly and red under
 * `npm test`. Same root cause as the #1033 guard's failure, fixed the same way
 * — see the note at the top of tests/setup.js.
 *
 * `unmock` rather than teaching the setup.js factory about dotted paths, which
 * would assert against a reimplementation of the very resolution logic this
 * file exists to pin, and make every test here vacuous.
 */
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

const TENANT = 'ainative-studio';
const OTHER = 'other-co';

/**
 * A row shaped like a real document_audit_trails row: the tenancy lives at
 * `metadata.companyId` and the acting user at `actor.userId`, both NESTED.
 * Written that way by both audit write paths
 * (documentAuditMiddleware.buildMetadata and
 * documentAuditController.logAuditEntry).
 */
function auditRow(rowId, companyId, userId, extra = {}) {
  return {
    row_id: rowId,
    row_data: {
      _id: rowId,
      documentId: `DOC-${rowId}`,
      actionType: 'viewed',
      timestamp: '2026-11-01T00:00:00.000Z',
      actor: { userId, email: `${userId}@example.com`, name: userId },
      metadata: { companyId },
      ...extra
    }
  };
}

describe('Issue #1260: dotted filter keys resolve into nested row data', () => {
  let originalFallback;
  let originalStore;

  beforeEach(() => {
    originalFallback = zerodbService.useLocalFallback;
    originalStore = zerodbService._localStore;

    zerodbService.useLocalFallback = true;
    zerodbService._localStore = {
      document_audit_trails: [
        auditRow('r1', TENANT, 'u1'),
        auditRow('r2', OTHER, 'u2'),
        auditRow('r3', TENANT, 'u2')
      ]
    };
  });

  afterEach(() => {
    zerodbService.useLocalFallback = originalFallback;
    zerodbService._localStore = originalStore;
  });

  // ---------------------------------------------------------------------
  // Direction 1: equality on a dotted key must MATCH, not silently return []
  // ---------------------------------------------------------------------

  it('matches rows by a dotted tenancy key instead of silently returning zero rows', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'metadata.companyId': TENANT }
    });

    // Before the fix this was 0 — a silent outage that looks like a clean
    // "this tenant has no audit entries" response.
    expect(result.total).toBe(2);
    expect(result.data.map((r) => r.row_id).sort()).toEqual(['r1', 'r3']);
  });

  it('matches rows by a dotted actor key', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'actor.userId': 'u2' }
    });

    expect(result.total).toBe(2);
    expect(result.data.map((r) => r.row_id).sort()).toEqual(['r2', 'r3']);
  });

  it('combines a dotted key with a flat key conjunctively', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'metadata.companyId': TENANT, 'actor.userId': 'u2' }
    });

    // r3 only: TENANT *and* u2. r1 is TENANT but u1; r2 is u2 but OTHER.
    expect(result.data.map((r) => r.row_id)).toEqual(['r3']);
  });

  // ---------------------------------------------------------------------
  // Non-vacuity controls: the resolution must be a real lookup, not a
  // blanket "dotted keys always pass". A fix that simply SKIPPED unresolvable
  // keys would turn direction 1 green while making the leak far worse, so
  // these are the tests that distinguish a real fix from a fake one.
  // ---------------------------------------------------------------------

  it('does NOT match a dotted tenancy value belonging to another tenant', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'metadata.companyId': 'COMP-NO-SUCH-TENANT' }
    });

    expect(result.total).toBe(0);
    expect(result.data).toEqual([]);
  });

  it('does NOT match when the dotted path does not exist on the row at all', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'metadata.noSuchField': TENANT }
    });

    expect(result.total).toBe(0);
  });

  it('does NOT treat a dotted path as a prefix/substring match (#979)', async () => {
    zerodbService._localStore.document_audit_trails.push(
      auditRow('r4', `${TENANT}-team`, 'u4')
    );

    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'metadata.companyId': TENANT }
    });

    // 'ainative-studio' must not pull in 'ainative-studio-team'.
    expect(result.data.map((r) => r.row_id).sort()).toEqual(['r1', 'r3']);
  });

  it('does not crash when an intermediate path segment is a non-object', async () => {
    zerodbService._localStore.document_audit_trails.push({
      row_id: 'r5',
      row_data: { _id: 'r5', metadata: 'not-an-object', actor: null }
    });

    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'metadata.companyId': TENANT }
    });

    expect(result.data.map((r) => r.row_id).sort()).toEqual(['r1', 'r3']);
  });

  it('still resolves a LITERAL key that itself contains a dot, when one exists', async () => {
    // A row whose row_data genuinely has a flat key with a dot in it must keep
    // working — the fix must prefer the literal key and only fall back to path
    // traversal, never the other way round.
    zerodbService._localStore.flat_dotted = [
      { row_id: 'f1', row_data: { 'metadata.companyId': TENANT } }
    ];

    const result = await zerodbService.queryTable('flat_dotted', {
      filter: { 'metadata.companyId': TENANT }
    });

    expect(result.data.map((r) => r.row_id)).toEqual(['f1']);
  });

  // ---------------------------------------------------------------------
  // Direction 2: the LEAK direction. `$ne` on an unresolvable dotted key
  // matched EVERY row of EVERY tenant, because `undefined !== value`.
  // ---------------------------------------------------------------------

  it('does not let $ne on a dotted key match every tenant (#1033 leak direction)', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'metadata.companyId': { $ne: TENANT } }
    });

    // Before the fix this returned all 3 rows — including both of TENANT's
    // own, i.e. a filter meant to EXCLUDE a tenant matched that tenant.
    expect(result.data.map((r) => r.row_id)).toEqual(['r2']);
  });

  it('resolves $in against a dotted key', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'actor.userId': { $in: ['u1'] } }
    });

    expect(result.data.map((r) => r.row_id)).toEqual(['r1']);
  });

  it('resolves $regex against a dotted key (searchAuditTrail keyword search)', async () => {
    const result = await zerodbService.queryTable('document_audit_trails', {
      filter: { 'actor.email': { $regex: 'u1@', $options: 'i' } }
    });

    expect(result.data.map((r) => r.row_id)).toEqual(['r1']);
  });

  // ---------------------------------------------------------------------
  // Direction 3: the WRITE side. updateRows/deleteRows post-filter for exact
  // match using the same flat lookup, so a dotted-key write silently
  // post-filtered to zero rows and reported 0 modified (#1142 class).
  // ---------------------------------------------------------------------

  it('updateRows applies a dotted-key filter instead of silently no-opping', async () => {
    const result = await zerodbService.updateRows('document_audit_trails', {
      filter: { 'metadata.companyId': TENANT },
      update: { $set: { actionType: 'archived' } }
    });

    expect(result.modified_count).toBe(2);

    const rows = zerodbService._localStore.document_audit_trails;
    expect(rows.find((r) => r.row_id === 'r1').row_data.actionType).toBe('archived');
    expect(rows.find((r) => r.row_id === 'r3').row_data.actionType).toBe('archived');
    // The other tenant's row must be untouched.
    expect(rows.find((r) => r.row_id === 'r2').row_data.actionType).toBe('viewed');
  });

  it('deleteRows applies a dotted-key filter and spares other tenants', async () => {
    const result = await zerodbService.deleteRows('document_audit_trails', {
      filter: { 'metadata.companyId': OTHER }
    });

    expect(result.deleted_count).toBe(1);
    expect(
      zerodbService._localStore.document_audit_trails.map((r) => r.row_id).sort()
    ).toEqual(['r1', 'r3']);
  });
});

/**
 * Issue #1260 x #979 — the interaction that makes this urgent rather than
 * merely latent.
 *
 * #1260 framed the read-side risk as contingent on undocumented REMOTE
 * behaviour: maybe ZeroDB resolves a dotted key, maybe it does not, nobody had
 * checked. #979 (PR #1346) then extended `_rowMatchesFilterExactly` to the READ
 * path as a client-side exact-match pass over whatever the remote returned.
 *
 * That is correct for #979's purpose and it changes #1260's severity: the
 * predicate did a flat `data[key]` lookup, so a dotted key yielded `undefined`
 * and `String(undefined) === String(value)` was false for EVERY row. So after
 * #979, a dotted-key read returns empty *regardless of what the remote does* —
 * the uncertainty became a certainty, and the compliance-trail outage stopped
 * being conditional. Neither issue could see this alone.
 *
 * These tests go through `_rowMatchesFilterExactly` directly, which is the
 * shared choke point all three post-filters (read, update, delete) now call, so
 * a regression in any one of them trips here.
 */
describe('#1260 x #979: the shared exact-match predicate resolves dotted keys', () => {
  const row = {
    row_id: 'r1',
    row_data: {
      documentId: 'D1',
      metadata: { companyId: TENANT },
      actor: { userId: 'u1' }
    }
  };

  it('keeps a row whose dotted tenancy matches, instead of dropping every row', () => {
    expect(
      zerodbService._rowMatchesFilterExactly(row, { 'metadata.companyId': TENANT })
    ).toBe(true);
  });

  it('drops a row whose dotted tenancy belongs to another tenant', () => {
    expect(
      zerodbService._rowMatchesFilterExactly(row, { 'metadata.companyId': OTHER })
    ).toBe(false);
  });

  it('still drops a prefix-sibling tenant, which is the whole point of #979', () => {
    // 'ainative-studio' must not admit 'ainative-studio-team'. Both are real
    // companies on this platform, so resolving dotted keys must not reopen the
    // substring hole #979 closed.
    const sibling = {
      row_id: 'r2',
      row_data: { metadata: { companyId: `${TENANT}-team` } }
    };
    expect(
      zerodbService._rowMatchesFilterExactly(sibling, { 'metadata.companyId': TENANT })
    ).toBe(false);
  });

  it('drops a row that lacks the dotted path entirely', () => {
    expect(
      zerodbService._rowMatchesFilterExactly(
        { row_id: 'r3', row_data: { documentId: 'D3' } },
        { 'metadata.companyId': TENANT }
      )
    ).toBe(false);
  });

  it('leaves #979 flat-key behaviour exactly as it was', () => {
    expect(zerodbService._rowMatchesFilterExactly(row, { documentId: 'D1' })).toBe(true);
    expect(zerodbService._rowMatchesFilterExactly(row, { documentId: 'D10' })).toBe(false);
    // row_id is a real top-level ZeroDB column, not a row_data key.
    expect(zerodbService._rowMatchesFilterExactly(row, { row_id: 'r1' })).toBe(true);
  });

  it('does not throw on a malformed row where a path segment is a primitive', () => {
    expect(() =>
      zerodbService._rowMatchesFilterExactly(
        { row_id: 'r4', row_data: { metadata: 'not-an-object' } },
        { 'metadata.companyId': TENANT }
      )
    ).not.toThrow();
  });
});
