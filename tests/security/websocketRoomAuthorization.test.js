'use strict';

/**
 * Issue #1190 — websocketService.joinRoom had no authorization check at all.
 *
 *     joinRoom(userId, roomId) {
 *       if (!this.rooms.has(roomId)) this.rooms.set(roomId, new Set());
 *       this.rooms.get(roomId).add(userId);
 *       ... replies with Array.from(this.rooms.get(roomId))
 *     }
 *
 * `roomId` arrived verbatim in a client `{ type: 'join_room' }` message. The
 * only gate before reaching it was `verifyClient`'s JWT check, which proves the
 * caller is SOME authenticated user — not that they belong to the right
 * company. Document ids are not secrets; several list endpoints return them.
 *
 * So any connected client could join `document:<any id>`, immediately receive
 * the occupant list, and then receive every subsequent `document_update` (live
 * edit content), `cursor_position` and `user_typing` broadcast for another
 * company's document — a live cross-tenant collaboration feed that bypasses
 * every REST-layer ownership check at once.
 *
 * THE HALF THE ISSUE DID NOT NAME: IT IS ALSO A WRITE
 *
 * Gating `joinRoom` alone is insufficient. `handleDocumentUpdate`,
 * `handleCursorPosition` and `handleUserTyping` are reachable DIRECTLY from a
 * client message — nothing requires the sender to have joined the room first.
 * So a caller could skip `join_room` entirely and PUSH edits into another
 * company's live document session, delivered to the legitimate occupants as if
 * from a participant. That is cross-tenant tampering, not just eavesdropping,
 * and each handler is therefore authorized independently. Four of the tests
 * below exist only because of that, and they fail against a joinRoom-only fix.
 *
 * REACHABILITY — LATENT, NOT LIVE, AND THE TESTS SAY SO
 *
 * `websocketService.initialize(server)` is called from exactly one file,
 * `scripts/server-with-websocket.js`. The deployed entry point is
 * `app.js` (package.json main/start, Dockerfile CMD), which never calls it — so
 * `this.wss` is never created and no client ever connects. This is landmine
 * removal, in the #843 shape, and the last test pins that reachability claim so
 * it stays verifiable rather than drifting into folklore.
 *
 * WHY DENIAL IS SILENT
 *
 * No `room_denied` reply. A distinguishable error would turn this into an
 * existence oracle for document ids, which is the enumeration step the attack
 * depends on. The caller simply never joins and never receives a broadcast —
 * so every test below asserts on the ROOM STATE and the BROADCASTS, never on an
 * error message the service deliberately does not send.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

jest.mock('../../models/User', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/Document', () => ({
  findByDocumentId: jest.fn(),
  findOne: jest.fn(),
}));

const Document = require('../../models/Document');
const websocketService = require('../../services/websocketService');

const MY_CO = 'COMP-MINE';
const VICTIM_CO = 'COMP-VICTIM';

const MY_DOC = { documentId: 'DOC-MINE', companyId: MY_CO, name: 'My Doc' };
const VICTIM_DOC = { documentId: 'DOC-VICTIM', companyId: VICTIM_CO, name: 'Their Doc' };

const ATTACKER = 'user-attacker';
const OWNER = 'user-owner';
const PLATFORM = 'user-platform';
const NO_SCOPE = 'user-noscope';

/** Seed userSessions the way handleConnection does after verifyClient. */
const seedSessions = () => {
  websocketService.userSessions.set(ATTACKER, {
    userId: ATTACKER, role: 'founder', companyId: MY_CO,
  });
  websocketService.userSessions.set(OWNER, {
    userId: OWNER, role: 'founder', companyId: VICTIM_CO,
  });
  websocketService.userSessions.set(PLATFORM, {
    userId: PLATFORM, role: 'super_admin', companyId: null,
  });
  websocketService.userSessions.set(NO_SCOPE, {
    userId: NO_SCOPE, role: 'founder', companyId: null,
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  websocketService.rooms.clear();
  websocketService.clients.clear();
  websocketService.userSessions.clear();
  seedSessions();

  Document.findByDocumentId.mockImplementation(async (id) => {
    if (id === MY_DOC.documentId) return { ...MY_DOC };
    if (id === VICTIM_DOC.documentId) return { ...VICTIM_DOC };
    return null;
  });

  // Spy on the broadcast primitive so "was anything delivered?" is observable
  // without standing up real sockets.
  jest.spyOn(websocketService, 'broadcastToRoom').mockImplementation(() => {});
  jest.spyOn(websocketService, 'sendToUser').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

// ---------------------------------------------------------------------------
// 1. joinRoom
// ---------------------------------------------------------------------------

describe('#1190 joinRoom refuses another company\'s document room', () => {
  test('the attacker does not join, and the room is not even created', async () => {
    const allowed = await websocketService.joinRoom(ATTACKER, `document:${VICTIM_DOC.documentId}`);

    expect(allowed).toBe(false);
    // Authorising BEFORE creating the room matters: creating it first would
    // leak existence and let a denied caller appear in an occupant's
    // user_joined broadcast.
    expect(websocketService.rooms.has(`document:${VICTIM_DOC.documentId}`)).toBe(false);
    expect(websocketService.broadcastToRoom).not.toHaveBeenCalled();
    // And no occupant list is handed back — step 2 of the attack in the issue.
    expect(websocketService.sendToUser).not.toHaveBeenCalled();
  });

  test('an existing room is not joined either, and its occupants are not disclosed', async () => {
    // The owner is legitimately in the room first.
    await websocketService.joinRoom(OWNER, `document:${VICTIM_DOC.documentId}`);
    jest.clearAllMocks();

    const allowed = await websocketService.joinRoom(ATTACKER, `document:${VICTIM_DOC.documentId}`);

    expect(allowed).toBe(false);
    const occupants = websocketService.rooms.get(`document:${VICTIM_DOC.documentId}`);
    expect(Array.from(occupants)).toEqual([OWNER]);
    expect(websocketService.sendToUser).not.toHaveBeenCalled();
  });

  test('the owner CAN still join their own document room', async () => {
    const allowed = await websocketService.joinRoom(OWNER, `document:${VICTIM_DOC.documentId}`);

    expect(allowed).toBe(true);
    expect(Array.from(websocketService.rooms.get(`document:${VICTIM_DOC.documentId}`))).toEqual([OWNER]);
    expect(websocketService.sendToUser).toHaveBeenCalled();
  });

  test('a platform role may observe across companies', async () => {
    const allowed = await websocketService.joinRoom(PLATFORM, `document:${VICTIM_DOC.documentId}`);
    expect(allowed).toBe(true);
  });

  test('a caller with no company scope joins nothing', async () => {
    const allowed = await websocketService.joinRoom(NO_SCOPE, `document:${MY_DOC.documentId}`);
    expect(allowed).toBe(false);
  });

  test('an unknown document is denied, not treated as unowned', async () => {
    // Otherwise a typo'd or deleted id opens an unscoped room that later gets
    // populated — the #970 trap of reading "no owner" as "no restriction".
    const allowed = await websocketService.joinRoom(ATTACKER, 'document:DOC-NONEXISTENT');

    expect(allowed).toBe(false);
    expect(websocketService.rooms.has('document:DOC-NONEXISTENT')).toBe(false);
  });

  test('a caller with no session at all is denied', async () => {
    const allowed = await websocketService.joinRoom('ghost-user', `document:${MY_DOC.documentId}`);
    expect(allowed).toBe(false);
  });

  test('non-resource rooms are unaffected', async () => {
    // This service also carries presence-style rooms that encode no tenant
    // resource. Gating those would break them for no security gain.
    const allowed = await websocketService.joinRoom(ATTACKER, 'global-presence');

    expect(allowed).toBe(true);
    expect(websocketService.rooms.has('global-presence')).toBe(true);
  });

  test('a malformed roomId is rejected without throwing', async () => {
    for (const bad of [undefined, null, '', 42, {}, 'document:']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(websocketService.joinRoom(ATTACKER, bad)).resolves.toBe(false);
    }
  });

  test('a lookup failure fails CLOSED', async () => {
    Document.findByDocumentId.mockRejectedValue(new Error('db unreachable'));

    const allowed = await websocketService.joinRoom(OWNER, `document:${VICTIM_DOC.documentId}`);

    // Admitting the caller when the database is down is the #970 trap of
    // treating indeterminable ownership as permission.
    expect(allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. The broadcast handlers — reachable without ever joining
// ---------------------------------------------------------------------------

describe('#1190 the collaboration handlers authorize independently of joinRoom', () => {
  test('handleDocumentUpdate cannot push an edit into another company\'s document', async () => {
    // The cross-tenant WRITE. Nothing requires the sender to have joined, so a
    // joinRoom-only fix would leave this wide open.
    const sent = await websocketService.handleDocumentUpdate(ATTACKER, {
      documentId: VICTIM_DOC.documentId,
      operation: 'insert',
      content: 'INJECTED BY ATTACKER',
    });

    expect(sent).toBe(false);
    expect(websocketService.broadcastToRoom).not.toHaveBeenCalled();
  });

  test('handleCursorPosition is gated the same way', async () => {
    const sent = await websocketService.handleCursorPosition(ATTACKER, {
      documentId: VICTIM_DOC.documentId, position: { line: 1, ch: 0 },
    });

    expect(sent).toBe(false);
    expect(websocketService.broadcastToRoom).not.toHaveBeenCalled();
  });

  test('handleUserTyping is gated the same way', async () => {
    const sent = await websocketService.handleUserTyping(ATTACKER, {
      documentId: VICTIM_DOC.documentId, isTyping: true,
    });

    expect(sent).toBe(false);
    expect(websocketService.broadcastToRoom).not.toHaveBeenCalled();
  });

  test('the owner\'s own edits still broadcast', async () => {
    await websocketService.handleDocumentUpdate(OWNER, {
      documentId: VICTIM_DOC.documentId, operation: 'insert', content: 'legitimate',
    });

    expect(websocketService.broadcastToRoom).toHaveBeenCalledWith(
      `document:${VICTIM_DOC.documentId}`,
      expect.objectContaining({ type: 'document_update' }),
      OWNER,
    );
  });

  test('an absent payload is refused rather than throwing', async () => {
    // payload is attacker-controlled; `payload.documentId` on undefined used to
    // throw into handleMessage's catch.
    await expect(websocketService.handleDocumentUpdate(ATTACKER, undefined)).resolves.toBe(false);
    await expect(websocketService.handleCursorPosition(ATTACKER, null)).resolves.toBe(false);
    await expect(websocketService.handleUserTyping(ATTACKER, {})).resolves.toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. The client message path end-to-end
// ---------------------------------------------------------------------------

describe('#1190 a crafted client message cannot reach another tenant', () => {
  const ws = (userId) => ({ userId, send: jest.fn(), readyState: 1 });

  test('a join_room message for a victim document is a no-op', async () => {
    await websocketService.handleMessage(
      ws(ATTACKER),
      JSON.stringify({ type: 'join_room', payload: { roomId: `document:${VICTIM_DOC.documentId}` } }),
    );

    expect(websocketService.rooms.has(`document:${VICTIM_DOC.documentId}`)).toBe(false);
    expect(websocketService.sendToUser).not.toHaveBeenCalled();
  });

  test('a document_update message for a victim document broadcasts nothing', async () => {
    await websocketService.handleMessage(
      ws(ATTACKER),
      JSON.stringify({
        type: 'document_update',
        payload: { documentId: VICTIM_DOC.documentId, operation: 'insert', content: 'x' },
      }),
    );

    expect(websocketService.broadcastToRoom).not.toHaveBeenCalled();
  });

  test('a message with no payload does not throw', async () => {
    // `payload.roomId` on an absent payload. handleMessage now defaults it.
    await expect(
      websocketService.handleMessage(ws(ATTACKER), JSON.stringify({ type: 'join_room' })),
    ).resolves.not.toThrow();
  });

  test('ping still works, and needs no authorization', async () => {
    const socket = ws(ATTACKER);
    jest.spyOn(websocketService, 'sendToConnection').mockImplementation(() => {});

    await websocketService.handleMessage(socket, JSON.stringify({ type: 'ping' }));

    expect(websocketService.sendToConnection).toHaveBeenCalledWith(socket, { type: 'pong' });
  });
});

// ---------------------------------------------------------------------------
// 4. Structural claims
// ---------------------------------------------------------------------------

describe('#1190 structural guarantees', () => {
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../services/websocketService.js'), 'utf8');

  test('the message listener catches the now-async dispatch', () => {
    // handleMessage became async (authorization awaits a document lookup). An
    // event listener cannot await, so an uncaught rejection would — on Node
    // 15+ — terminate the process, turning a denied join into a DoS.
    const listener = SRC.slice(SRC.indexOf("ws.on('message'"), SRC.indexOf("ws.on('pong'"));
    expect(listener).toMatch(/catch/);
  });

  test('room authorization uses the shared company-scope predicate', () => {
    // #984: a local companyId comparison would not inherit the tenancy aliases
    // #970 found in production.
    expect(SRC).toMatch(/require\(['"]\.\.\/middleware\/companyScope['"]\)/);
    expect(SRC).toMatch(/isCompanyScopeSatisfied/);
  });

  test('scoped room prefixes are declared in one table, not per handler', () => {
    // So a future dataroom:/spv: convention has one place to be added rather
    // than four places to forget.
    expect(SRC).toMatch(/SCOPED_ROOM_PREFIXES/);
    expect((SRC.match(/SCOPED_ROOM_PREFIXES/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  test('this surface is still not wired into the deployed entry point', () => {
    // Pins the issue's reachability claim so it stays verifiable. If someone
    // adopts the websocket entry point, this fails and points them here.
    const appSrc = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
    expect(appSrc).not.toMatch(/websocketService\s*\.\s*initialize/);
  });
});
