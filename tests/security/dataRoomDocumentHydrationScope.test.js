'use strict';

/**
 * Issue #1876 — data room document hydration was a live cross-tenant
 * file-content leak, composed from two halves that each look defensible.
 *
 * WRITE: `addDocument` authorized the ROOM thoroughly and stored the
 * caller-supplied `documentId` verbatim (#1852's shape).
 *
 * READ: `getDataRoomDocuments` then hydrated that reference from
 * `queryTable('documents', { limit: 1000 })` — the WHOLE table, unscoped —
 * checked nothing about the resolved row's tenancy, and returned
 * `{ ...doc, ... }`, spreading the entire row including `fileContentBase64`.
 *
 * Measured before the fix: filename, `companyId`, and the file bytes of
 * another tenant's document, in a 200.
 *
 * ## WHAT THESE TESTS ARE BUILT TO AVOID
 *
 * 1. **An existence-only check passing as a tenancy check.** The pre-fix code
 *    resolved foreign ids perfectly well — that IS the bug. So a suite that
 *    only exercises a NONEXISTENT documentId proves nothing. Every refusal
 *    case here uses a document that really exists at another company.
 *
 * 2. **Over-denial, which is the larger hazard of this particular fix.** If
 *    the tenancy comparison is wrong in the strict direction, every data room
 *    in the product renders as a list of raw uuids. #1688's own first revision
 *    shipped that class of mistake and #1764 is a standing example of a
 *    fail-closed resolver that denied everyone. So the allow cases are
 *    weighted at least as heavily, and include the two callers whose own
 *    companyId is NOT the room's (a platform role and a permissioned external
 *    user) — comparing against `req.user.companyId` instead of the room's
 *    would pass every refusal test here and break both of those.
 *
 * 3. **One fix masking another.** The leak needs all three faults, so each is
 *    asserted independently: content stripping is asserted on the caller's OWN
 *    document (where tenancy passes), and tenancy is asserted on a row with no
 *    content field (where stripping is irrelevant).
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/DataRoom', () => ({
  findByDataRoomId: jest.fn(),
  hasPermission: jest.fn(() => false),
  addDocument: jest.fn(),
  logActivity: jest.fn(),
}));
jest.mock('../../models/Document', () => ({
  findOne: jest.fn(),
  findByDocumentId: jest.fn(),
}));
jest.mock('../../services/zerodbService', () => ({ queryTable: jest.fn() }));

const DataRoom = require('../../models/DataRoom');
const Document = require('../../models/Document');
const zerodbService = require('../../services/zerodbService');
const controller = require('../../controllers/dataRoomController');

const ROOM_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const FOUNDER = { userId: 'u-f', role: 'founder', companyId: ROOM_CO };
const PLATFORM = { userId: 'u-s', role: 'super_admin', companyId: 'comp_platform' };
const EXTERNAL = { userId: 'u-x', role: 'service_provider', companyId: 'comp_outside' };

const SECRET_BYTES = 'VklDVElNLVNFQ1JFVC1CWVRFUw==';

/** A documents row as the real create path stores it. */
const row = (rowId, data) => ({ row_id: rowId, row_data: data });

const OUR_DOC = row('rid_ours', {
  id: 'sid_ours', companyId: ROOM_CO, name: 'our-deck.pdf',
  contentType: 'application/pdf', fileContentBase64: 'T1VSLUJZVEVT'
});
const VICTIM_DOC = row('rid_victim', {
  id: 'sid_victim', companyId: VICTIM_CO, name: 'VICTIM-cap-table.pdf',
  contentType: 'application/pdf', fileContentBase64: SECRET_BYTES
});
/** No content field at all, so tenancy is the ONLY thing under test. */
const VICTIM_DOC_NO_BYTES = row('rid_victim2', {
  id: 'sid_victim2', companyId: VICTIM_CO, name: 'VICTIM-board-minutes.pdf'
});
/** No company under any alias — #970 says deny, not allow. */
const ORPHAN_DOC = row('rid_orphan', { id: 'sid_orphan', name: 'orphan.pdf' });

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

const makeRoom = (refs, overrides = {}) => ({
  dataRoomId: 'DR-1',
  // data_rooms spell tenancy `ownerCompany`, documents spell it `companyId`.
  // Asserting the real spelling, because assuming `companyId` here is the
  // mistake that left 19 real rooms readable (see dataRoomController:460).
  ownerCompany: ROOM_CO,
  documents: refs,
  ...overrides,
});

const getDocs = async (user, room, tableRows) => {
  DataRoom.findByDataRoomId.mockResolvedValue(room);
  zerodbService.queryTable.mockResolvedValue({ data: tableRows });
  const res = mkRes();
  await controller.getDataRoomDocuments({ params: { id: 'DR-1' }, user }, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  DataRoom.hasPermission.mockReturnValue(false);
  Document.findOne.mockResolvedValue(null);
  Document.findByDocumentId.mockResolvedValue(null);
});

describe('#1876 read: hydration never resolves another tenant\'s document', () => {
  it('does NOT leak a victim document\'s file bytes, name or tenancy', async () => {
    const res = await getDocs(
      FOUNDER,
      makeRoom([{ documentId: 'rid_victim', addedBy: 'u-f', addedAt: '2026-01-01' }]),
      [OUR_DOC, VICTIM_DOC]
    );

    expect(res.statusCode).toBe(200);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(SECRET_BYTES);
    expect(serialized).not.toContain('VICTIM-cap-table.pdf');
    expect(serialized).not.toContain(VICTIM_CO);
  });

  it('refuses a FOREIGN BUT REAL document that carries no content field at all', async () => {
    // Isolates the tenancy check from the content-stripping fix: there is
    // nothing to strip, so only scoping can keep this out.
    const res = await getDocs(
      FOUNDER,
      makeRoom([{ documentId: 'rid_victim2' }]),
      [VICTIM_DOC_NO_BYTES]
    );

    expect(JSON.stringify(res.body)).not.toContain('VICTIM-board-minutes.pdf');
    expect(res.body[0].name).toBe('rid_victim2');
  });

  it('refuses a document with NO determinable tenancy (#970 deny-on-undeterminable)', async () => {
    const res = await getDocs(FOUNDER, makeRoom([{ documentId: 'rid_orphan' }]), [ORPHAN_DOC]);

    expect(JSON.stringify(res.body)).not.toContain('orphan.pdf');
  });

  it('refuses when the ROOM itself has no determinable company', async () => {
    // The caller must REACH the hydration for this to mean anything. With no
    // ownerCompany, a plain founder is denied 403 by canViewDataRoom and
    // hydration never runs — so this test would pass on the pre-fix code for
    // entirely the wrong reason, which I checked rather than assumed. A
    // PLATFORM caller passes the view gate regardless of the room's company,
    // so the request genuinely arrives at the hydration with nothing to
    // anchor documents to.
    const res = await getDocs(
      PLATFORM,
      makeRoom([{ documentId: 'rid_ours' }], { ownerCompany: undefined }),
      [OUR_DOC]
    );

    expect(res.statusCode).toBe(200);
    // Nothing to anchor the documents to, so nothing hydrates. Fail closed.
    expect(JSON.stringify(res.body)).not.toContain('our-deck.pdf');
    expect(res.body[0].name).toBe('rid_ours');
  });

  it('a foreign reference is INDISTINGUISHABLE from a dangling one, so it is no oracle', async () => {
    const foreign = await getDocs(
      FOUNDER, makeRoom([{ documentId: 'rid_victim' }]), [VICTIM_DOC]);
    const dangling = await getDocs(
      FOUNDER, makeRoom([{ documentId: 'rid_victim' }]), []);

    expect(foreign.statusCode).toBe(dangling.statusCode);
    expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(dangling.body));
  });

  it('still ACCOUNTS for a foreign reference rather than silently dropping it', async () => {
    // Dropping it would be a different bug: the room would under-report its
    // own contents, which is the behaviour the pre-existing "stored form"
    // branch exists to avoid.
    const res = await getDocs(
      FOUNDER,
      makeRoom([{ documentId: 'rid_victim' }, { documentId: 'rid_ours' }]),
      [OUR_DOC, VICTIM_DOC]
    );

    expect(res.body).toHaveLength(2);
    expect(res.body.map((d) => d.documentId)).toEqual(['rid_victim', 'rid_ours']);
  });
});

describe('#1876 read: the room\'s OWN documents still hydrate — the over-denial control', () => {
  it('hydrates by row_id, with the real name, for the owning company', async () => {
    const res = await getDocs(FOUNDER, makeRoom([{ documentId: 'rid_ours' }]), [OUR_DOC]);

    expect(res.body[0].name).toBe('our-deck.pdf');
    expect(res.body[0].contentType).toBe('application/pdf');
  });

  it('hydrates by the STORED id too, not just row_id', async () => {
    const res = await getDocs(FOUNDER, makeRoom([{ documentId: 'sid_ours' }]), [OUR_DOC]);

    expect(res.body[0].name).toBe('our-deck.pdf');
  });

  it('hydrates for a PLATFORM caller, whose own companyId is not the room\'s', async () => {
    // Comparing the document against req.user.companyId instead of the room's
    // would pass every refusal test above and break this. That is why the
    // check is anchored to the room.
    const res = await getDocs(PLATFORM, makeRoom([{ documentId: 'rid_ours' }]), [OUR_DOC]);

    expect(res.body[0].name).toBe('our-deck.pdf');
  });

  it('hydrates for a permissioned EXTERNAL user, whose companyId is not the room\'s', async () => {
    DataRoom.hasPermission.mockReturnValue(true);
    const res = await getDocs(EXTERNAL, makeRoom([{ documentId: 'rid_ours' }]), [OUR_DOC]);

    expect(res.body[0].name).toBe('our-deck.pdf');
  });

  it('a room with no documents is still an empty array, not an error', async () => {
    const res = await getDocs(FOUNDER, makeRoom([]), [OUR_DOC]);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual([]);
  });
});

describe('#1876 read: file content never leaves this list endpoint, even for your OWN document', () => {
  it('strips fileContentBase64 from the caller\'s own hydrated document', async () => {
    // Tenancy PASSES here, so this isolates the stripping fix. Matches the
    // house rule documentController.js:1991 already establishes
    // (`delete responseDoc.fileContentBase64`).
    const res = await getDocs(FOUNDER, makeRoom([{ documentId: 'rid_ours' }]), [OUR_DOC]);

    expect(res.body[0].name).toBe('our-deck.pdf');
    expect(res.body[0].fileContentBase64).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('T1VSLUJZVEVT');
  });

  it('strips every content-bearing field, not only fileContentBase64', async () => {
    const heavy = row('rid_h', {
      id: 'sid_h', companyId: ROOM_CO, name: 'h.pdf',
      fileContentBase64: 'QQ==', content: 'RAW TEXT BODY',
      fileBuffer: 'QkJC', fileData: 'Q0ND'
    });
    const res = await getDocs(FOUNDER, makeRoom([{ documentId: 'rid_h' }]), [heavy]);

    expect(res.body[0].name).toBe('h.pdf');
    for (const field of ['fileContentBase64', 'content', 'fileBuffer', 'fileData']) {
      expect(res.body[0][field]).toBeUndefined();
    }
    expect(JSON.stringify(res.body)).not.toContain('RAW TEXT BODY');
  });
});

describe('#1876 write: addDocument resolves and scopes the documentId it stores', () => {
  const addDoc = async (user, documentId, room = makeRoom([])) => {
    DataRoom.findByDataRoomId.mockResolvedValue(room);
    const res = mkRes();
    await controller.addDocument({
      params: { id: 'DR-1' }, body: { documentId }, user
    }, res);
    return res;
  };

  /** Documents addressable by the key each real write path actually uses. */
  const docStore = (docs) => {
    Document.findOne.mockImplementation(async (filter) => {
      const [key, value] = Object.entries(filter)[0];
      const hit = docs.find((d) => d.byKey === key && d.value === value);
      return hit ? hit.row : null;
    });
    Document.findByDocumentId.mockImplementation(async (id) => {
      const hit = docs.find((d) => d.byKey === 'documentId' && d.value === id);
      return hit ? hit.row : null;
    });
  };

  beforeEach(() => {
    DataRoom.hasPermission.mockReturnValue(true);
    docStore([]);
  });

  it('refuses a document that really exists at another company, and writes NOTHING', async () => {
    docStore([{ byKey: 'id', value: 'DOC-V', row: { id: 'DOC-V', companyId: VICTIM_CO } }]);

    const res = await addDoc(FOUNDER, 'DOC-V');

    expect(res.statusCode).toBe(404);
    expect(DataRoom.addDocument).not.toHaveBeenCalled();
  });

  it('refuses a documentId that resolves to nothing', async () => {
    const res = await addDoc(FOUNDER, 'DOC-ABSENT');

    expect(res.statusCode).toBe(404);
    expect(DataRoom.addDocument).not.toHaveBeenCalled();
  });

  it('foreign and nonexistent are byte-identical', async () => {
    docStore([{ byKey: 'id', value: 'DOC-V', row: { id: 'DOC-V', companyId: VICTIM_CO } }]);
    const foreign = await addDoc(FOUNDER, 'DOC-V');
    docStore([]);
    const absent = await addDoc(FOUNDER, 'DOC-ABSENT');

    expect(foreign.statusCode).toBe(absent.statusCode);
    expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(absent.body));
  });

  it('ACCEPTS the room company\'s own document, by `id`', async () => {
    docStore([{ byKey: 'id', value: 'DOC-1', row: { id: 'DOC-1', companyId: ROOM_CO } }]);

    const res = await addDoc(FOUNDER, 'DOC-1');

    expect(res.statusCode).toBe(201);
    expect(DataRoom.addDocument).toHaveBeenCalledWith('DR-1', 'DOC-1', 'u-f');
  });

  it('ACCEPTS by `row_id`, the spelling a client is normally handed', async () => {
    docStore([{ byKey: 'row_id', value: 'zr_9', row: { row_id: 'zr_9', companyId: ROOM_CO } }]);

    const res = await addDoc(FOUNDER, 'zr_9');

    expect(res.statusCode).toBe(201);
    expect(DataRoom.addDocument).toHaveBeenCalled();
  });

  it('ACCEPTS by `_id`, and a legacy row that really carries a documentId', async () => {
    docStore([{ byKey: '_id', value: 'DOC-2', row: { _id: 'DOC-2', companyId: ROOM_CO } }]);
    expect((await addDoc(FOUNDER, 'DOC-2')).statusCode).toBe(201);

    jest.clearAllMocks();
    DataRoom.hasPermission.mockReturnValue(true);
    docStore([{ byKey: 'documentId', value: 'legacy-1', row: { documentId: 'legacy-1', companyId: ROOM_CO } }]);
    expect((await addDoc(FOUNDER, 'legacy-1')).statusCode).toBe(201);
  });

  it('ACCEPTS a document tenanted under `ownerCompany`, the schema spelling', async () => {
    // models/Document declares ownerCompany; the create path writes companyId.
    // A literal comparison against either alone is wrong for half the rows.
    docStore([{ byKey: 'id', value: 'DOC-3', row: { id: 'DOC-3', ownerCompany: ROOM_CO } }]);

    expect((await addDoc(FOUNDER, 'DOC-3')).statusCode).toBe(201);
  });

  it('ACCEPTS for a platform caller, anchored to the room rather than the caller', async () => {
    docStore([{ byKey: 'id', value: 'DOC-1', row: { id: 'DOC-1', companyId: ROOM_CO } }]);

    expect((await addDoc(PLATFORM, 'DOC-1')).statusCode).toBe(201);
  });

  it('refuses even a platform caller a THIRD company\'s document: consistency, not access', async () => {
    // isCompanyScopeSatisfied short-circuits on a platform role, so the guard
    // passes only a companyId and no role. Simplifying it to pass req.user
    // turns this green-to-red.
    docStore([{ byKey: 'id', value: 'DOC-V', row: { id: 'DOC-V', companyId: VICTIM_CO } }]);

    const res = await addDoc(PLATFORM, 'DOC-V');

    expect(res.statusCode).toBe(404);
    expect(DataRoom.addDocument).not.toHaveBeenCalled();
  });

  it('a throwing lookup fails CLOSED, with its own reason rather than "not found"', async () => {
    Document.findOne.mockImplementation(async () => { throw new Error('zerodb down'); });
    Document.findByDocumentId.mockImplementation(async () => { throw new Error('zerodb down'); });

    const res = await addDoc(FOUNDER, 'DOC-1');

    expect(DataRoom.addDocument).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
  });

  it('still rejects a missing documentId before anything else', async () => {
    const res = await addDoc(FOUNDER, undefined);

    expect(res.statusCode).toBe(400);
    expect(Document.findOne).not.toHaveBeenCalled();
    expect(DataRoom.addDocument).not.toHaveBeenCalled();
  });

  it('checks the ROOM\'s permission first, so an outsider learns nothing about documents', async () => {
    DataRoom.hasPermission.mockReturnValue(false);
    docStore([{ byKey: 'id', value: 'DOC-1', row: { id: 'DOC-1', companyId: ROOM_CO } }]);

    const res = await addDoc({ userId: 'u-nobody', role: 'founder', companyId: 'comp_other' }, 'DOC-1');

    expect(res.statusCode).toBe(403);
    expect(Document.findOne).not.toHaveBeenCalled();
    expect(DataRoom.addDocument).not.toHaveBeenCalled();
  });
});
