'use strict';

/**
 * Issue #2008 — `transformDataRoom` read nine keys off each stored document
 * reference while the only writer writes three, and defaulted the missing ones
 * to `0` / `'unknown'` / `'application/octet-stream'`.
 *
 * THE READ (controllers/dataRoomController.js:107-119, pre-fix)
 *
 *   fileSize:    doc.fileSize    || 0
 *   accessCount: doc.accessCount || 0
 *   contentType: doc.contentType || 'application/octet-stream'
 *   documentType: doc.documentType || 'unknown'
 *
 * THE WRITE — the only one (models/DataRoom.js:109)
 *
 *   { documentId, addedBy, addedAt: new Date().toISOString() }
 *
 * Three keys. `removeDocument` only filters; nothing else touches the array.
 *
 * WHY `0` IS THE DAMAGING PART, not the absence
 *
 * `fileSize: 0` and `accessCount: 0` are LEGITIMATE values. A user reading
 * "0 accesses" cannot distinguish "nobody opened this" from "we never recorded
 * it", and a data room showing every file at 0 bytes reads as a broken upload
 * rather than as missing metadata. `|| 0` converts "no such field" into a
 * confident wrong answer — the #1873/#1869/#1906 class.
 *
 * `accessCount` and `lastAccessedAt` are the sharpest case: grep across
 * controllers/ services/ models/ routes/ utils/ middleware/ finds ONE
 * occurrence of each, the read itself. They are not unfilled fields; they are
 * fields that do not exist. Nothing in this repo records data-room document
 * access at all.
 *
 * WHAT THIS FIX DOES, AND WHAT IT DELIBERATELY DOES NOT
 *
 * Option 1 of #2008: stop inventing values. A key whose data was never stored
 * is OMITTED, so a client can tell absent from zero. That is decision-free.
 *
 * NOT done here: hydrating these fields from the `documents` table. The
 * sibling handler `getDataRoomDocuments` already does that correctly, INCLUDING
 * #1876's per-row tenancy scoping (`isCompanyScopeSatisfied`, deny on
 * undeterminable). Reusing that is the right eventual answer, but it turns four
 * cheap responses into table reads and `getDataRooms` is a LIST endpoint, so it
 * is an N+1 unless the lookup is shared across the page. That is a contract
 * question about what a data-room list should cost, and it is #2008's option 2.
 *
 * Critically, hydration could not fix `accessCount`/`lastAccessedAt` anyway —
 * there is no source to hydrate them from. Those must either leave the contract
 * or become a new feature. Reporting `0` for an untracked counter stops either
 * way, which is why this half is worth landing on its own.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

// Mock the MODEL, not the adapter: `getDataRooms` calls
// `DataRoom.findByCompany`, so an adapter mock never reaches the shaper. My
// first version mocked the adapter and every assertion got `undefined` —
// including the anti-regression one, which is what made the harness error
// obvious rather than looking like the fix had stripped real fields.
jest.mock('../../models/DataRoom', () => ({
  findByCompany: jest.fn(),
  findByDataRoomId: jest.fn(),
}));

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * A stored data-room row, shaped as the WRITER leaves it.
 *
 * This is the whole point of the fixture: `documents` entries carry exactly
 * the three keys `DataRoom.addDocument` writes. A fixture that helpfully
 * included `fileSize` would test a shape the store never produces — the same
 * error that let #1979 and #1873 survive.
 */
const storedRoom = (overrides = {}) => ({
  dataRoomId: 'DR-001',
  name: 'Series A Diligence',
  description: 'Diligence materials',
  ownerCompany: 'COMP-001',
  createdBy: 'u1',
  status: 'active',
  documents: [
    {
      documentId: 'b3f1c2d4-5e6a-7b8c-9d0e-1f2a3b4c5d6e',
      addedBy: 'u1',
      addedAt: '2026-11-01T09:00:00.000Z',
    },
  ],
  permissions: [],
  ...overrides,
});

/** The document object as the API renders it. */
const renderDoc = async (room) => {
  const DataRoom = require('../../models/DataRoom');
  const controller = require('../../controllers/dataRoomController');
  DataRoom.findByCompany.mockResolvedValue([room]);

  const req = {
    user: { userId: 'u1', companyId: 'COMP-001', role: 'admin' },
    query: {},
    params: {},
  };
  let body;
  const res = {
    status: () => res,
    json: (payload) => { body = payload; return res; },
    set: () => res,
  };

  await controller.getDataRooms(req, res);

  // `getDataRooms` answers a bare array (`:94`).
  const rooms = Array.isArray(body) ? body : (body?.dataRooms || body?.data || []);
  return rooms[0]?.documents?.[0];
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#2008 the premise — the writer stores three keys, not nine', () => {
  it('DataRoom.addDocument writes only documentId, addedBy and addedAt', () => {
    // Pinned from source: if a future change starts denormalising metadata into
    // the stored ref, this fails and the omissions below should be revisited.
    const src = fs.readFileSync(path.join(REPO_ROOT, 'models', 'DataRoom.js'), 'utf8');
    expect(src).toMatch(/\{\s*documentId,\s*addedBy,\s*addedAt:\s*new Date\(\)\.toISOString\(\)\s*\}/);
  });

  it('accessCount and lastAccessedAt have no writer anywhere in live code', () => {
    // The grep from the issue, as an assertion. These are not unfilled fields;
    // nothing in this repo records data-room document access at all. If a
    // writer ever appears, this fails and the contract can be restored.
    const liveDirs = ['controllers', 'services', 'models', 'routes', 'utils', 'middleware'];
    const files = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && e.name.endsWith('.js')) files.push(full);
      }
    };
    liveDirs.forEach((d) => walk(path.join(REPO_ROOT, d)));

    for (const field of ['accessCount', 'lastAccessedAt']) {
      const hits = files.filter((f) => fs.readFileSync(f, 'utf8').includes(field))
        .map((f) => path.relative(REPO_ROOT, f));
      // Only dataRoomController may mention them, and only in a comment after
      // this fix — so zero or one file, never a second module.
      expect(hits.filter((h) => h !== 'controllers/dataRoomController.js')).toEqual([]);
    }
  });
});

describe('#2008 a never-stored field is omitted, not invented', () => {
  it('does not report fileSize 0 for a document whose size was never stored', async () => {
    // The damaging one: 0 is a legitimate size, so a confident 0 is
    // indistinguishable from a real empty file.
    const doc = await renderDoc(storedRoom());

    expect(doc).toBeDefined();
    expect(doc.fileSize).toBeUndefined();
    expect(doc).not.toHaveProperty('fileSize');
  });

  it('does not report accessCount 0 for a counter nothing records', async () => {
    const doc = await renderDoc(storedRoom());

    expect(doc.accessCount).toBeUndefined();
    expect(doc).not.toHaveProperty('accessCount');
  });

  it('does not invent a contentType or documentType', async () => {
    const doc = await renderDoc(storedRoom());

    expect(doc).not.toHaveProperty('contentType');
    expect(doc).not.toHaveProperty('documentType');
  });

  it('still returns the three keys that ARE stored', async () => {
    // Anti-regression: the fix must not strip real data. These three are what
    // the writer actually persists.
    const doc = await renderDoc(storedRoom());

    expect(doc.documentId).toBe('b3f1c2d4-5e6a-7b8c-9d0e-1f2a3b4c5d6e');
    expect(doc.uploadedBy).toBe('u1');
    expect(doc.uploadedAt).toBe('2026-11-01T09:00:00.000Z');
    expect(doc._id).toBe('b3f1c2d4-5e6a-7b8c-9d0e-1f2a3b4c5d6e');
  });

  it('documentName falls back to the id, which is honest and already did', async () => {
    // Unchanged behaviour, asserted so the fix is not read as having removed
    // it. The real name lives in the `documents` table; the id is a truthful
    // stand-in, unlike `fileSize: 0`.
    const doc = await renderDoc(storedRoom());

    expect(doc.documentName).toBe('b3f1c2d4-5e6a-7b8c-9d0e-1f2a3b4c5d6e');
  });
});

describe('#2008 a value that IS present survives', () => {
  it('passes through metadata when a ref actually carries it', async () => {
    // Forward compatibility: if option 2 (hydration) lands later, or a future
    // writer denormalises these, the shaper must report the real values rather
    // than having been hard-coded to omit them. This is the test that keeps the
    // fix a "stop inventing" change rather than a "stop reporting" one.
    const room = storedRoom();
    room.documents[0] = {
      ...room.documents[0],
      fileSize: 48219,
      contentType: 'application/pdf',
      documentType: 'agreement',
      documentName: 'Series A SPA.pdf',
      accessCount: 7,
      lastAccessedAt: '2026-11-20T12:00:00.000Z',
    };

    const doc = await renderDoc(room);

    expect(doc.fileSize).toBe(48219);
    expect(doc.contentType).toBe('application/pdf');
    expect(doc.documentType).toBe('agreement');
    expect(doc.documentName).toBe('Series A SPA.pdf');
    expect(doc.accessCount).toBe(7);
    expect(doc.lastAccessedAt).toBe('2026-11-20T12:00:00.000Z');
  });

  it('reports a genuine zero size as 0, not as absent', async () => {
    // The flip side, and the reason the fix must test presence rather than
    // truthiness: a real empty file has `fileSize: 0`, and `|| 0` and
    // `!== undefined` agree on the OUTPUT here but differ on what it MEANS.
    // Using `'fileSize' in doc` keeps a stored 0 reportable.
    const room = storedRoom();
    room.documents[0] = { ...room.documents[0], fileSize: 0, accessCount: 0 };

    const doc = await renderDoc(room);

    expect(doc.fileSize).toBe(0);
    expect(doc.accessCount).toBe(0);
  });
});
