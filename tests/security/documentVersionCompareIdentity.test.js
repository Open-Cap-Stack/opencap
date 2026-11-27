/**
 * Issue #1650 — `compareVersions` returns `_id: version._id` for rows that were
 * read back through `databaseAdapter`, where `_id` does not exist.
 *
 * ## Why this is the quiet half of a defect whose loud half is already fixed
 *
 * #1661 fixed the WRITE sites in this same file. Those failed loudly:
 * `findByIdAndUpdate` refuses a falsy id by design (#818), so passing
 * `row._id` threw and the caller saw a 400.
 *
 * The compare path has no such guard, because it never addresses a row — it
 * only REPORTS one. `_id: undefined` is not an error, and `JSON.stringify`
 * removes an undefined-valued key from its output entirely. So the two identity
 * blocks in the response ship with no id of any kind, over a 200 that looks
 * completely healthy:
 *
 *     { "version1": { "versionNumber": 1, "fileHash": "...", "fileSize": 100 },
 *       "version2": { ... } }
 *
 * A client diffing two versions gets back two anonymous objects. It cannot link
 * either to a row, cannot label which is which beyond a version number, and
 * cannot feed either to restore/publish/delete — all of which take an id. Same
 * silent-success class as #1033 and #1007: a key's ABSENCE reads as "this
 * object has no id", not as a bug, so nothing upstream reports it.
 *
 * ## Why the existing suite is green against it
 *
 * tests/unit/services/documentVersionService.test.js hand-writes
 * `{ _id: 'v1', ... }` in every compareVersions fixture — a row shape the real
 * adapter CANNOT produce — and never asserts on the identity fields at all. It
 * therefore passes both before and after this fix, which is exactly the harness
 * failure mode called out on #1650 for transferApprovalService.
 *
 * Every fixture here is instead built by `adapterRow()`, which performs the
 * adapter's real unwrap. The first test asserts `_id` is absent from what that
 * helper produces, so a later "helpful" edit adding `_id` to the helper cannot
 * quietly make the rest of this file vacuous.
 *
 * ## What the key ordering has to satisfy
 *
 * The id handed back must round-trip: a caller posting it to any
 * `findById`-backed route must resolve the same row. `_resolveById` tries
 * `_id`, then `row_id`, then the model's business-id field
 * (databaseAdapter.js:329-345), and `DocumentVersion` IS registered there as
 * `versionId` (:246). `row_id` is therefore the correct primary — it is the
 * real ZeroDB column and the first key tried.
 *
 * Business-id-first would be wrong here for the reason stated on #1650: a
 * prefixed `DV-` id is the shape ZeroDB substring-matches, so a near-miss can
 * land on a NEIGHBOURING row. That ordering is asserted directly below rather
 * than left implicit, because it is the part a future edit is most likely to
 * "simplify".
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter');
jest.mock('../../services/fileStorageService', () => ({
  uploadFile: jest.fn(),
  downloadFile: jest.fn(),
  deleteFile: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const documentVersionService = require('../../services/documentVersionService');

/**
 * Build a row the way `databaseAdapter._findInZeroDB` actually does:
 *
 *     return { ...item.row_data, row_id: item.row_id };
 *
 * No `_id` is attached, because the stored row has none to read back. Going
 * through the real spread rather than writing the object literally keeps this
 * helper honest about the shape it claims to mimic.
 */
const adapterRow = (rowData, rowId) => {
  const wire = { row_id: rowId, row_data: { ...rowData } };
  return { ...wire.row_data, row_id: wire.row_id };
};

const V1 = () =>
  adapterRow(
    {
      versionId: 'DV-AAAA1111',
      documentId: 'doc-1',
      versionNumber: 1,
      fileHash: 'sha256:aaa',
      fileSize: 100,
      mimeType: 'application/pdf',
      changeSummary: 'Initial',
    },
    'row-abc-111'
  );

const V2 = () =>
  adapterRow(
    {
      versionId: 'DV-BBBB2222',
      documentId: 'doc-1',
      versionNumber: 2,
      fileHash: 'sha256:bbb',
      fileSize: 200,
      mimeType: 'application/pdf',
      changeSummary: 'Updated',
    },
    'row-def-222'
  );

/** Serialise the way Express does, so an undefined-valued key disappears. */
const overTheWire = (obj) => JSON.parse(JSON.stringify(obj));

const stubFindById = (rows) => {
  databaseAdapter.findById.mockImplementation(async (_model, id) => {
    const hit = rows.find((r) => r.row_id === id || r.versionId === id);
    return hit || null;
  });
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#1650 anti-vacuity: the fixtures are the shape the adapter really returns', () => {
  it('adapterRow produces no _id, so a test asserting on _id is testing the real defect', () => {
    const row = V1();

    expect(row).not.toHaveProperty('_id');
    expect(row.row_id).toBe('row-abc-111');
    // The business id IS present on the row — this matters, because it means
    // the fix has a real choice of keys to return and the ordering assertion
    // below is not trivially satisfied.
    expect(row.versionId).toBe('DV-AAAA1111');
  });

  it('the pre-fix expression evaluates to undefined on these fixtures', () => {
    // This is the exact expression the service used before this fix. Pinning it
    // means a reviewer can see the defect is real without rerunning history.
    expect(V1()._id).toBeUndefined();
    expect(V2()._id).toBeUndefined();
  });

  it('an undefined-valued key does not survive JSON serialisation', () => {
    // The mechanism that turns a wrong value into a MISSING field, which is why
    // this failed silently rather than returning a null a client could notice.
    expect(overTheWire({ _id: undefined, versionNumber: 1 })).toEqual({ versionNumber: 1 });
  });
});

describe('#1650 compareVersions returns an id for each side', () => {
  it('both identity blocks carry an id after JSON serialisation', async () => {
    stubFindById([V1(), V2()]);

    const wire = overTheWire(
      await documentVersionService.compareVersions('row-abc-111', 'row-def-222')
    );

    // The assertion the old suite was missing entirely.
    expect(wire.version1).toHaveProperty('_id');
    expect(wire.version2).toHaveProperty('_id');
    expect(wire.version1._id).toBe('row-abc-111');
    expect(wire.version2._id).toBe('row-def-222');
  });

  it('the two sides are distinguishable by id, not only by version number', async () => {
    stubFindById([V1(), V2()]);

    const wire = overTheWire(
      await documentVersionService.compareVersions('row-abc-111', 'row-def-222')
    );

    expect(wire.version1._id).not.toBe(wire.version2._id);
  });

  it('the returned id round-trips: findById resolves the same row from it', async () => {
    stubFindById([V1(), V2()]);

    const wire = overTheWire(
      await documentVersionService.compareVersions('row-abc-111', 'row-def-222')
    );

    // This is the property that actually matters to a client: the id it was
    // handed is usable against the API it will call next.
    const roundTripped = await databaseAdapter.findById('DocumentVersion', wire.version1._id);
    expect(roundTripped).not.toBeNull();
    expect(roundTripped.versionId).toBe('DV-AAAA1111');
  });

  it('prefers row_id over the business id, so no DV- prefix is handed out as _id', async () => {
    stubFindById([V1(), V2()]);

    const wire = overTheWire(
      await documentVersionService.compareVersions('row-abc-111', 'row-def-222')
    );

    // ZeroDB substring-matches string fields, so a prefixed business id can
    // resolve to a NEIGHBOURING row (databaseAdapter.js:341-345). row_id is the
    // real column and the key _resolveById tries first; the business id is a
    // fallback only.
    expect(wire.version1._id).not.toMatch(/^DV-/);
    expect(wire.version1._id).toBe(V1().row_id);
  });

  it('still reports a model-created row by its own _id', async () => {
    // ZeroDBModel.create DOES produce rows carrying _id. The fix must not break
    // them — rowKey falls through row_id -> _id, so a row with only _id works.
    const modelRow = {
      _id: 'mongo-style-id',
      versionId: 'DV-CCCC3333',
      versionNumber: 3,
      fileHash: 'sha256:ccc',
      fileSize: 300,
    };
    databaseAdapter.findById.mockImplementation(async (_m, id) =>
      id === 'mongo-style-id' ? modelRow : V1()
    );

    const wire = overTheWire(
      await documentVersionService.compareVersions('mongo-style-id', 'row-abc-111')
    );

    expect(wire.version1._id).toBe('mongo-style-id');
  });

  it('falls back to the business id when a row carries neither row_id nor _id', async () => {
    // DocumentVersion is registered in databaseAdapter._businessIdField as
    // `versionId` (:246), so _resolveById CAN resolve a DV- id. Returning it is
    // better than returning nothing when it is the only key available.
    const businessOnly = { versionId: 'DV-DDDD4444', versionNumber: 4, fileHash: 'sha256:ddd' };
    databaseAdapter.findById.mockImplementation(async (_m, id) =>
      id === 'DV-DDDD4444' ? businessOnly : V1()
    );

    const wire = overTheWire(
      await documentVersionService.compareVersions('DV-DDDD4444', 'row-abc-111')
    );

    expect(wire.version1._id).toBe('DV-DDDD4444');
  });
});

describe('#1650 the diff itself is unchanged by this fix', () => {
  it('still reports field differences and contentChanged', async () => {
    stubFindById([V1(), V2()]);

    const result = await documentVersionService.compareVersions('row-abc-111', 'row-def-222');

    expect(result.contentChanged).toBe(true);
    expect(result.differences.fileSize).toEqual({ from: 100, to: 200 });
    expect(result.differences.fileHash).toEqual({ from: 'sha256:aaa', to: 'sha256:bbb' });
    expect(result.version1.versionNumber).toBe(1);
    expect(result.version2.versionNumber).toBe(2);
  });

  it('still reports no differences when both sides are the same row', async () => {
    stubFindById([V1()]);

    const result = await documentVersionService.compareVersions('row-abc-111', 'row-abc-111');

    expect(result.contentChanged).toBe(false);
    expect(Object.keys(result.differences)).toHaveLength(0);
    // And the id is still present on both sides, rather than the identity
    // blocks being skipped on the equal path.
    expect(result.version1._id).toBe('row-abc-111');
    expect(result.version2._id).toBe('row-abc-111');
  });

  it('still throws when a version is missing', async () => {
    stubFindById([V1()]);

    await expect(
      documentVersionService.compareVersions('row-abc-111', 'nope')
    ).rejects.toThrow(/not found/);
  });
});
