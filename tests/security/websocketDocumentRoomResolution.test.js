'use strict';

/**
 * Issue #1764 — `canAccessRoom`'s `document:` prefix resolved via
 * `Document.findByDocumentId`, a filter on a column no API-created document row
 * has. So it returned falsy for EVERY caller: #1190/#1426's room authorization
 * was closed to everyone, not just to attackers.
 *
 * THE ROOT CAUSE, WHICH IS SHARPER THAN A NAMING MISMATCH.
 *
 * `controllers/documentController.js` RETURNS a `documentId` to the caller
 * (`:268`, on `savedDocument`) but never PERSISTS one. The `documentData`
 * object actually inserted (`:229-244`) carries exactly:
 *
 *     id, _id, fileId, companyId, uploadedBy, uploadedAt, createdAt,
 *     updatedAt, status, type, documentType, folderId
 *
 * No `documentId`. So a client holding the `documentId` it was handed is
 * holding a value stored nowhere, and the lookup cannot be fixed by telling
 * clients to send something else.
 *
 * WHY THE EXISTING SUITE PASSES AGAINST THIS.
 *
 * `tests/security/websocketRoomAuthorization.test.js` mocks
 * `Document.findByDocumentId` to resolve fixtures shaped
 * `{ documentId: 'DOC-MINE', companyId }` — a row shape production cannot
 * produce. Its 23 tests are honest about the authorization LOGIC (and that
 * logic is correct) but say nothing about whether the resolution step can ever
 * find a real row. Same trap as #1650/#1666/#1696: a fixture expressing an
 * impossible shape pins the bug as the expectation.
 *
 * So this suite's fixtures carry the keys a real document row carries, and
 * NONE of them carries a `documentId`.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/User', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/Document', () => ({
  findByDocumentId: jest.fn(),
  findOne: jest.fn(),
}));

const fs = require('fs');
const path = require('path');
const Document = require('../../models/Document');
const websocketService = require('../../services/websocketService');

const OWNER_CO = 'COMP-OWNER';
const OTHER_CO = 'COMP-OTHER';

const OWNER = 'user-owner';
const ATTACKER = 'user-attacker';
const PLATFORM = 'user-platform';
const NO_SCOPE = 'user-noscope';

/**
 * A document row exactly as the create path stores it: `id` and `_id` set to
 * the generated uuid, plus ZeroDB's `row_id`. Deliberately NO `documentId` —
 * that is the whole point, and a fixture carrying one would be vacuous.
 */
const storedDoc = (overrides = {}) => ({
  id: 'doc-uuid-1111',
  _id: 'doc-uuid-1111',
  row_id: 'row-aaaa',
  companyId: OWNER_CO,
  name: 'Series A docs',
  ...overrides,
});

/**
 * A row from the RAW insert path (`mercuryImportController.js:106`), which
 * writes neither `id` nor `_id` — only ZeroDB's own `row_id` exists. This is
 * why `Document.findById` (= `ZeroDBModel.findById`, `_id` only) is not a
 * sufficient fix either.
 */
const rawInsertedDoc = (overrides = {}) => ({
  row_id: 'row-bbbb',
  companyId: OWNER_CO,
  name: 'Mercury import',
  ...overrides,
});

const seedSessions = () => {
  websocketService.userSessions.set(OWNER, {
    userId: OWNER, role: 'founder', companyId: OWNER_CO,
  });
  websocketService.userSessions.set(ATTACKER, {
    userId: ATTACKER, role: 'founder', companyId: OTHER_CO,
  });
  websocketService.userSessions.set(PLATFORM, {
    userId: PLATFORM, role: 'super_admin', companyId: null,
  });
  websocketService.userSessions.set(NO_SCOPE, {
    userId: NO_SCOPE, role: 'founder', companyId: null,
  });
};

/**
 * Wire the Document mock to a small in-memory table, matching on whichever
 * field the service chooses to filter by. This is what makes the suite able to
 * detect the bug: nothing here invents a `documentId`, so a resolver that asks
 * for one finds nothing — exactly as in production.
 */
const seedTable = (rows) => {
  Document.findOne.mockImplementation(async (filter = {}) => {
    const [[field, value]] = Object.entries(filter);
    return rows.find((r) => r[field] !== undefined && r[field] === value) || null;
  });
  Document.findByDocumentId.mockImplementation(async (value) =>
    rows.find((r) => r.documentId !== undefined && r.documentId === value) || null);
};

describe('#1764 a document room resolves by the ids a client can actually hold', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    websocketService.rooms.clear();
    websocketService.clients.clear();
    websocketService.userSessions.clear();
    seedSessions();
    jest.spyOn(websocketService, 'broadcastToRoom').mockImplementation(() => {});
    jest.spyOn(websocketService, 'sendToUser').mockImplementation(() => {});
    jest.spyOn(websocketService, 'broadcastToAll').mockImplementation(() => {});
    // #1764 part 2: the presence notice is now company-scoped, so the spy that
    // observes it moved to the scoped primitive. The property these cases pin
    // is unchanged — that the offline notice FIRES AT ALL, which the ordering
    // bug suppressed — not which audience it reaches. Who receives it is
    // tests/security/websocketBroadcastTenancy.test.js's subject.
    jest.spyOn(websocketService, 'broadcastToCompany').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  // -------------------------------------------------------------------------
  // The premise. If a real document row ever did carry a documentId, this
  // issue would not exist and every test below would be testing nothing.
  // -------------------------------------------------------------------------
  describe('the premise this bug depends on', () => {
    it('the create path persists no documentId', () => {
      // Parsed with a word-boundary key match, not a grep: `documentType`
      // contains `documentId` as a substring and a naive search inverts this.
      const src = fs.readFileSync(
        path.join(__dirname, '..', '..', 'controllers', 'documentController.js'),
        'utf8'
      );
      const start = src.indexOf('const documentData = {');
      const end = src.indexOf('await zerodbService.insertRow(TABLE_NAME, documentData)');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);

      const persisted = src.slice(start, end);
      expect(/^\s*documentId:/m.test(persisted)).toBe(false);
    });

    it('but the create path RETURNS a documentId to the caller', () => {
      // Which is how a client ends up holding a value stored nowhere.
      const src = fs.readFileSync(
        path.join(__dirname, '..', '..', 'controllers', 'documentController.js'),
        'utf8'
      );
      const start = src.indexOf('const savedDocument = {');
      const returned = src.slice(start, src.indexOf('};', start));
      expect(/^\s*documentId:/m.test(returned)).toBe(true);
    });

    it('the fixtures carry no documentId, so a documentId lookup must miss', async () => {
      seedTable([storedDoc()]);
      expect(storedDoc().documentId).toBeUndefined();
      await expect(Document.findByDocumentId('doc-uuid-1111')).resolves.toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // The fix: the owner can join with the id the API actually handed them.
  // Pre-fix every one of these was `false`.
  // -------------------------------------------------------------------------
  describe('a legitimate owner can join', () => {
    it('by the stored `id` — the value every read path exposes', async () => {
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom(OWNER, 'document:doc-uuid-1111'))
        .resolves.toBe(true);
    });

    it('by `row_id` — what unwrapRows prefers for `id`', async () => {
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom(OWNER, 'document:row-aaaa'))
        .resolves.toBe(true);
    });

    it('by `row_id` alone, on a raw-inserted row with no id/_id at all', async () => {
      // mercuryImportController.js:106. `Document.findById` would miss this
      // because ZeroDBModel.findById tries `_id` only.
      seedTable([rawInsertedDoc()]);
      await expect(websocketService.canAccessRoom(OWNER, 'document:row-bbbb'))
        .resolves.toBe(true);
    });

    it('and joinRoom actually admits them', async () => {
      seedTable([storedDoc()]);
      await expect(websocketService.joinRoom(OWNER, 'document:doc-uuid-1111'))
        .resolves.toBe(true);
      expect(websocketService.rooms.get('document:doc-uuid-1111')).toContain(OWNER);
    });

    it('still resolves a legacy row that DOES carry a documentId', async () => {
      // The legacy lookup is kept last rather than dropped, so a row that
      // somehow has one does not become newly inaccessible.
      seedTable([{ documentId: 'DOC-LEGACY', companyId: OWNER_CO, name: 'old' }]);
      await expect(websocketService.canAccessRoom(OWNER, 'document:DOC-LEGACY'))
        .resolves.toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // THE HALF THAT MATTERS MOST. This is a fail-CLOSED bug, so the danger of
  // fixing it is turning denied-to-all into a cross-tenant leak. These are
  // weighted at least as heavily as the allow cases above.
  // -------------------------------------------------------------------------
  describe('widening resolution does NOT widen access', () => {
    it("denies another company's document, by every resolvable key", async () => {
      seedTable([storedDoc({ companyId: OTHER_CO })]);
      for (const key of ['doc-uuid-1111', 'row-aaaa']) {
        await expect(websocketService.canAccessRoom(OWNER, `document:${key}`))
          .resolves.toBe(false);
      }
    });

    it('denies a nonexistent id rather than opening an unscoped room', async () => {
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom(OWNER, 'document:does-not-exist'))
        .resolves.toBe(false);
    });

    it('denies a caller with no company scope', async () => {
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom(NO_SCOPE, 'document:doc-uuid-1111'))
        .resolves.toBe(false);
    });

    it('denies a caller with no session', async () => {
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom('ghost', 'document:doc-uuid-1111'))
        .resolves.toBe(false);
    });

    it('still allows a platform role across companies (#1007)', async () => {
      seedTable([storedDoc({ companyId: OTHER_CO })]);
      await expect(websocketService.canAccessRoom(PLATFORM, 'document:doc-uuid-1111'))
        .resolves.toBe(true);
    });

    it('denies an empty resource id', async () => {
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom(OWNER, 'document:')).resolves.toBe(false);
    });

    it('a PREFIX of a real id does not resolve to it', async () => {
      // The resolver now tries three fields; each must be an exact match, or a
      // near-miss could land on a neighbouring row (#979's substring hazard).
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom(OWNER, 'document:doc-uuid-111'))
        .resolves.toBe(false);
    });

    it('a lookup failure denies rather than admits', async () => {
      Document.findOne.mockRejectedValue(new Error('db unreachable'));
      Document.findByDocumentId.mockRejectedValue(new Error('db unreachable'));
      await expect(websocketService.canAccessRoom(OWNER, 'document:doc-uuid-1111'))
        .resolves.toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // The disconnect-ordering bug. `broadcastUserStatus` early-returns unless the
  // session is present (:481-483), and handleDisconnection deleted it on the
  // line immediately BEFORE the broadcast — so `offline` never fired while
  // `online` always did. Every client's presence list was append-only.
  // -------------------------------------------------------------------------
  describe('the offline notice actually fires', () => {
    const connectUser = () => {
      const ws = { userId: OWNER, connectionId: 'c1' };
      websocketService.clients.set(OWNER, new Set([ws]));
      return ws;
    };

    it('broadcasts offline on the last connection closing', () => {
      const ws = connectUser();
      websocketService.handleDisconnection(ws);

      expect(websocketService.broadcastToCompany).toHaveBeenCalledWith(
        expect.objectContaining({ userId: OWNER, companyId: OWNER_CO }),
        expect.objectContaining({
          type: 'user_status',
          data: expect.objectContaining({ userId: OWNER, status: 'offline' }),
        }),
        OWNER
      );
    });

    it('includes the user session in the payload, which is why ordering matters', () => {
      const ws = connectUser();
      websocketService.handleDisconnection(ws);

      const [, message] = websocketService.broadcastToCompany.mock.calls[0];
      expect(message.data.user).toEqual(
        expect.objectContaining({ userId: OWNER, companyId: OWNER_CO })
      );
    });

    it('still removes the session afterwards, so state is not leaked', () => {
      const ws = connectUser();
      websocketService.handleDisconnection(ws);
      expect(websocketService.userSessions.has(OWNER)).toBe(false);
      expect(websocketService.clients.has(OWNER)).toBe(false);
    });

    it('does NOT broadcast offline while another connection remains', () => {
      const ws1 = { userId: OWNER, connectionId: 'c1' };
      const ws2 = { userId: OWNER, connectionId: 'c2' };
      websocketService.clients.set(OWNER, new Set([ws1, ws2]));

      websocketService.handleDisconnection(ws1);

      expect(websocketService.broadcastToCompany).not.toHaveBeenCalled();
      expect(websocketService.broadcastToAll).not.toHaveBeenCalled();
      expect(websocketService.userSessions.has(OWNER)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Anti-vacuity (#1635).
  // -------------------------------------------------------------------------
  describe('anti-vacuity', () => {
    it('the table stub is actually consulted', async () => {
      seedTable([storedDoc()]);
      await websocketService.canAccessRoom(OWNER, 'document:doc-uuid-1111');
      expect(Document.findOne).toHaveBeenCalled();
    });

    it('an unscoped room name is still unauthenticated-by-design', async () => {
      // Proves the prefix matcher is what gates this, so the allow cases above
      // are not passing simply because everything is allowed.
      seedTable([storedDoc()]);
      await expect(websocketService.canAccessRoom(ATTACKER, 'lobby')).resolves.toBe(true);
    });
  });
});
