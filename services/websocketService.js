const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const User = require('../models/User');
const Document = require('../models/Document');
const {
  isCompanyScopeSatisfied,
  isPlatformRole,
  resourceCompanyId,
} = require('../middleware/companyScope');

/**
 * Issue #1190: rooms whose NAME encodes a tenant-scoped resource.
 *
 * `joinRoom` took `roomId` verbatim from a client message, added the caller,
 * and replied with the room's full occupant list. The collaboration handlers
 * then broadcast live edit content, cursor positions and typing state to
 * `document:${documentId}` with no check that the sender may see that document.
 *
 * The only gate before any of this was `verifyClient`'s JWT check, which proves
 * the caller is SOME authenticated user — not that they belong to the right
 * company. Document ids are not secrets; several list endpoints return them. So
 * a connected client could join `document:<any id>` and receive a live feed of
 * another company's edits, bypassing every REST-layer ownership check at once.
 *
 * Room names are matched by PREFIX against this map rather than checked ad hoc
 * in each handler, so a future `dataroom:`/`spv:` convention has one obvious
 * place to be added instead of four places to forget (#984).
 */
/**
 * Issue #1764: resolve a document by the ids a client can actually be holding.
 *
 * THE BUG. This map resolved via `Document.findByDocumentId`, which filters on
 * a `documentId` column. `controllers/documentController.js` RETURNS a
 * `documentId` to the caller (`:268`, on the `savedDocument` object) but never
 * PERSISTS one — the `documentData` object actually inserted (`:229-244`)
 * carries `id, _id, fileId, companyId, uploadedBy, uploadedAt, createdAt,
 * updatedAt, status, type, documentType, folderId` and no `documentId`.
 * (Worth checking with a word-boundary match rather than a grep: `documentType`
 * contains `documentId` as a substring and a naive search says the opposite.)
 *
 * So the filter named a column no API-created document row has, and
 * `canAccessRoom` returned falsy for EVERY caller. #1190/#1426's room
 * authorization was closed to everyone, not just to attackers — a fail-closed
 * bug, which is why it reads as a working security control.
 *
 * WHAT A CLIENT CAN ACTUALLY BE HOLDING. Every document read path unwraps with
 * `idFields: ['id', '_id']` (`documentController.js:133`), so the API exposes
 * `id` = `row_id || row_data.id`. `findDocumentById` (`:514-543`) accordingly
 * accepts the stored `id` field, then `row_id`. Those two are the addressable
 * keys; `documentId` is not one of them, and #1773 fixed global search for
 * handing it out for the same reason.
 *
 * `Document.findById` is NOT usable here either: it is `ZeroDBModel.findById`,
 * which tries `_id` ONLY (ZeroDBModel.js:768-781) — never `row_id` — so it
 * would still miss rows created by the raw-insert path
 * (`mercuryImportController.js:106`).
 *
 * ORDER. `id` first because that is the field the create path writes and the
 * read paths prefer; then `row_id`; then `_id` for model-created rows. The
 * legacy `documentId` lookup is kept LAST rather than dropped, so a row that
 * does somehow carry one still resolves instead of becoming newly inaccessible.
 *
 * FAIL-CLOSED IS PRESERVED. This returns the row or a falsy value; every
 * authorization decision still happens in `canAccessRoom`, which denies an
 * absent resource and then applies `isCompanyScopeSatisfied`. Widening
 * RESOLUTION is not widening ACCESS — the company check runs on whatever is
 * found, so a caller resolving another tenant's document is still denied.
 */
const findDocumentForRoom = async (resourceId) => {
  const byId = await Document.findOne({ id: resourceId });
  if (byId) return byId;

  const byRowId = await Document.findOne({ row_id: resourceId });
  if (byRowId) return byRowId;

  const byUnderscoreId = await Document.findOne({ _id: resourceId });
  if (byUnderscoreId) return byUnderscoreId;

  return Document.findByDocumentId(resourceId);
};

const SCOPED_ROOM_PREFIXES = {
  'document:': (resourceId) => findDocumentForRoom(resourceId),
};

/**
 * Issue #1764: fields that carry the FILE ITSELF rather than a fact about it.
 *
 * `controllers/documentController.js:217` embeds an upload directly into the
 * row — `fileMetadata.fileContentBase64 = fileBuffer.toString('base64')` — and
 * that same object is spread into `documentData` at :233 and handed to
 * `broadcastDocumentEvent('created', savedDocument)` at :299. The update
 * (:629) and delete (:675) sites pass a row read back out of ZeroDB, which
 * carries the stored base64 for the same reason. The file header comment above
 * enumerates what a document row carries; the bytes are not metadata.
 *
 * The REST layer already treats this as not-for-transport: :2093 does
 * `delete responseDoc.fileContentBase64` before responding. The socket path did
 * not, so a broadcast shipped the whole document body — which is what makes
 * this a document DISCLOSURE rather than a metadata leak.
 *
 * Stripping is applied REGARDLESS of scoping. Pushing a multi-megabyte base64
 * blob through every colleague's socket on every save is wrong on its own
 * terms, so the two fixes are independent: neither is a substitute for the
 * other, and this one survives any future change to the recipient set.
 *
 * ONLY UNAMBIGUOUS BYTE-CARRYING NAMES ARE LISTED, and that is a correction.
 *
 * My first version also listed `content`, `data`, `buffer`, `base64` and
 * `rawContent`, which was a functional break of exactly the kind this
 * docblock warns about two paragraphs down. `content` is a DECLARED field —
 * `models/Document.js:50` has `content: { type: 'string', default: '' }` — and
 * `documentController.js:283`/`:614` populate it as
 * `savedDocument.content || savedDocument.description`, so blanket-stripping
 * it silently deleted real body and description text from every event. `data`
 * was worse than it looks: `sanitizeForTransport` RECURSES, and
 * `models/Document.js:115-119` sets `data.metadata = {}` and
 * `data.relationships = []` on every row, so a nested `metadata.data` would
 * have been dropped too.
 *
 * `content` genuinely DOES carry file bytes on some production rows — but the
 * repo already knows how to tell the two apart, and the answer is not the
 * field name. `documentController.js:140-165` (`resolveBase64Content`) treats
 * `content` as bytes only when it is "a plausible base64 string of real
 * size", precisely because "`content` is also used for plain-text and
 * description payloads, so [otherwise] a short text note would be served as a
 * corrupt file". The size/shape heuristic below is the same discrimination,
 * and it generalises to names no blocklist can enumerate.
 */
const FILE_CONTENT_FIELDS = [
  'fileContentBase64',
  'fileContent',
  'fileContentBase',
  'fileData',
  'fileBuffer',
  'fileBytes',
  'contentBase64',
];

/**
 * Issue #1764: does this string look like an embedded file payload, under ANY
 * field name?
 *
 * The part of the stripping that actually generalises. A name blocklist only
 * catches the names it already knows, and the next field to carry bytes will
 * be called something else — `attachmentBase64`, say — so the shape of the
 * VALUE is the durable signal.
 *
 * Two thresholds, because the two cases are genuinely different:
 *
 *   BASE64-SHAPED -> 100 chars. Lifted verbatim from
 *   `documentController.js:158-164` (`resolveBase64Content`), which is the
 *   repo's existing answer to this exact question and uses the same alphabet
 *   check, the same 100-char floor and the same `% 4` decode test. Matching it
 *   means a value that path would SERVE as a file is a value this path
 *   STRIPS — the two agree about what "is a file" means instead of drifting.
 *
 *   ANYTHING ELSE -> 4096 chars. Prose, not bytes. `content` is the only
 *   unbounded declared string on a document row (`models/Document.js:50`;
 *   every other declared string is an id, name, path, enum or role), so this
 *   budget is what separates a description that must survive from a body dump
 *   that should not ride a socket. Far above any identifier, title or path,
 *   far below a real file.
 *
 * A short `content` therefore survives and a long or base64-shaped one does
 * not, which is the behaviour pinned in both directions by
 * tests/security/websocketBroadcastTenancy.test.js.
 */
const MAX_TRANSPORTABLE_STRING = 4096;
const MIN_BASE64_PAYLOAD = 100;

const looksLikeEmbeddedPayload = (value) => {
  if (typeof value !== 'string') return false;
  if (value.length > MAX_TRANSPORTABLE_STRING) return true;
  if (value.length < MIN_BASE64_PAYLOAD) return false;
  const stripped = value.replace(/\s/g, '');
  if (stripped.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(stripped);
};

/**
 * Issue #1764: copy a row for transport with the file bytes removed.
 *
 * COPIES rather than deletes in place. `documentController` hands in the SAME
 * object it then returns in the HTTP response (:299 then :309), so mutating it
 * would strip the bytes out of the API response as a side effect — a
 * functional break wearing a security fix's clothes.
 */
/**
 * Values that are `typeof 'object'` but are NOT containers to walk into.
 *
 * Recursing into a `Date` rebuilds it as `{}` — every `Object.entries` of a
 * Date is empty, because its value lives in an internal slot rather than in
 * own properties. Caught by driving a real row through this: `createdAt`
 * arrived on the wire as `{}`, which would have destroyed every timestamp on
 * every document event. A document row carries four of them (`uploadedAt`,
 * `createdAt`, `updatedAt`, `lockedUntil`), so this was not a corner case.
 */
const isOpaqueValue = (value) => (
  value instanceof Date
  || value instanceof RegExp
  || Buffer.isBuffer(value)
);

const sanitizeForTransport = (row) => {
  if (!row || typeof row !== 'object') return row;
  if (Buffer.isBuffer(row)) return undefined;
  if (isOpaqueValue(row)) return row;
  if (Array.isArray(row)) return row.map(sanitizeForTransport);

  const safe = {};
  for (const [key, value] of Object.entries(row)) {
    if (FILE_CONTENT_FIELDS.includes(key)) continue;
    if (Buffer.isBuffer(value)) continue;
    if (looksLikeEmbeddedPayload(value)) continue;
    if (value && typeof value === 'object' && !isOpaqueValue(value)) {
      safe[key] = sanitizeForTransport(value);
    } else {
      safe[key] = value;
    }
  }
  return safe;
};

class WebSocketService {
  constructor() {
    this.wss = null;
    this.clients = new Map(); // Map of userId -> Set of WebSocket connections
    this.rooms = new Map(); // Map of roomId -> Set of userIds
    this.userSessions = new Map(); // Map of userId -> user data
  }

  initialize(server) {
    this.wss = new WebSocket.Server({ 
      server,
      path: '/ws',
      verifyClient: this.verifyClient.bind(this)
    });

    this.wss.on('connection', this.handleConnection.bind(this));
    
    console.log('WebSocket server initialized');
  }

  async verifyClient(info) {
    try {
      const url = new URL(info.req.url, `http://${info.req.headers.host}`);
      const token = url.searchParams.get('token');
      
      if (!token) {
        return false;
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const user = await User.findById(decoded.userId);
      
      if (!user || user.status !== 'active') {
        return false;
      }

      // Store user info for use in connection handler
      info.req.user = user;
      return true;
    } catch (error) {
      console.error('WebSocket authentication error:', error);
      return false;
    }
  }

  handleConnection(ws, req) {
    const user = req.user;
    const userId = user.userId;
    const connectionId = uuidv4();

    // Store connection
    if (!this.clients.has(userId)) {
      this.clients.set(userId, new Set());
    }
    this.clients.get(userId).add(ws);

    // Store user session info
    this.userSessions.set(userId, {
      userId,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      companyId: user.companyId,
      lastActive: new Date()
    });

    // Set up connection metadata
    ws.userId = userId;
    ws.connectionId = connectionId;
    ws.isAlive = true;

    console.log(`WebSocket connected: ${userId} (${connectionId})`);

    // Send welcome message
    this.sendToUser(userId, {
      type: 'connected',
      data: {
        connectionId,
        timestamp: new Date().toISOString()
      }
    });

    // Handle incoming messages
    ws.on('message', (message) => {
      // #1190: handleMessage is async now (room authorization awaits a document
      // lookup). An event listener cannot await, so the rejection is caught
      // here — otherwise it becomes an unhandled rejection, which on Node 15+
      // terminates the process, turning a denied join into a DoS.
      Promise.resolve(this.handleMessage(ws, message)).catch((error) => {
        console.error('Error handling WebSocket message:', error);
      });
    });

    // Handle connection close
    ws.on('close', () => {
      this.handleDisconnection(ws);
    });

    // Handle connection errors
    ws.on('error', (error) => {
      console.error(`WebSocket error for user ${userId}:`, error);
      this.handleDisconnection(ws);
    });

    // Set up heartbeat
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Notify others about user online status
    this.broadcastUserStatus(userId, 'online');
  }

  /**
   * Issue #1190: now async, because the room handlers it dispatches to have to
   * await a document lookup before authorising.
   *
   * The dispatch is awaited rather than fire-and-forget: a rejected
   * authorization would otherwise surface as an unhandled promise rejection
   * (which on Node 15+ terminates the process by default) instead of a quiet
   * denial. `payload` is also defaulted, since it is attacker-controlled and
   * `payload.roomId` on an absent payload used to throw into the catch below.
   */
  async handleMessage(ws, message) {
    try {
      const data = JSON.parse(message);
      const { type, payload = {} } = data;

      switch (type) {
        case 'ping':
          this.sendToConnection(ws, { type: 'pong' });
          break;

        case 'join_room':
          await this.joinRoom(ws.userId, payload.roomId);
          break;

        case 'leave_room':
          this.leaveRoom(ws.userId, payload.roomId);
          break;

        case 'document_update':
          await this.handleDocumentUpdate(ws.userId, payload);
          break;

        case 'cursor_position':
          await this.handleCursorPosition(ws.userId, payload);
          break;

        case 'user_typing':
          await this.handleUserTyping(ws.userId, payload);
          break;

        default:
          console.warn(`Unknown message type: ${type}`);
      }
    } catch (error) {
      console.error('Error handling WebSocket message:', error);
    }
  }

  handleDisconnection(ws) {
    const userId = ws.userId;
    
    if (userId) {
      // Remove connection
      const userConnections = this.clients.get(userId);
      if (userConnections) {
        userConnections.delete(ws);
        if (userConnections.size === 0) {
          this.clients.delete(userId);

          // Issue #1764: broadcast BEFORE deleting the session, not after.
          //
          // `broadcastUserStatus` early-returns unless
          // `userSessions.get(userId)` is present (:481-483) — it needs the
          // session to put the user object in the payload. This deleted the
          // session on the line immediately above the broadcast, so the
          // `offline` notice NEVER fired, while `online` (:193, which runs
          // after the session is set) always did.
          //
          // Net effect: every client's presence list is append-only. A user
          // who disconnects stays shown as online forever, and only a page
          // reload clears it. The `online` half working is what makes this
          // look like a feature that works.
          this.broadcastUserStatus(userId, 'offline');
          this.userSessions.delete(userId);
        }
      }

      // Remove from all rooms
      this.rooms.forEach((users, roomId) => {
        if (users.has(userId) && !this.clients.has(userId)) {
          users.delete(userId);
          this.broadcastToRoom(roomId, {
            type: 'user_left',
            data: { userId, roomId }
          }, userId);
        }
      });

      console.log(`WebSocket disconnected: ${userId} (${ws.connectionId})`);
    }
  }

  // Room management
  /**
   * Issue #1190: may `userId` participate in `roomId`?
   *
   * Returns true for rooms that encode no tenant-scoped resource (the
   * `ping`/presence style rooms this service also carries), and otherwise
   * resolves the named resource and compares its company to the caller's.
   *
   * Denial is deliberately SILENT — no `room_denied` reply. A distinguishable
   * error would turn this into an existence oracle for document ids, which is
   * the enumeration step the attack in the issue depends on. The caller simply
   * never joins and never receives a broadcast.
   */
  async canAccessRoom(userId, roomId) {
    if (typeof roomId !== 'string' || roomId.length === 0) return false;

    const prefix = Object.keys(SCOPED_ROOM_PREFIXES)
      .find((p) => roomId.startsWith(p));

    // Not a tenant-scoped room name — nothing to authorise against.
    if (!prefix) return true;

    const session = this.userSessions.get(userId);
    if (!session) return false;

    // Platform roles legitimately observe across companies (#1007) — and only
    // platform roles, which no longer includes plain `admin`.
    if (isPlatformRole(session.role)) return true;

    // A caller with no company has no company-scoped room to join.
    if (!session.companyId) return false;

    const resourceId = roomId.slice(prefix.length);
    if (!resourceId) return false;

    try {
      const resource = await SCOPED_ROOM_PREFIXES[prefix](resourceId);
      // Absent resource is denied, not allowed: otherwise a typo'd or deleted
      // id would open an unscoped room that later gets populated.
      if (!resource) return false;

      // Shared predicate rather than a local companyId comparison (#984), so
      // this inherits the tenancy aliases #970 found in production.
      return isCompanyScopeSatisfied(resource, {
        companyId: session.companyId,
        role: session.role,
      });
    } catch (error) {
      // Fail CLOSED on a lookup error. The alternative — admitting the caller
      // when the database is unreachable — is the #970 trap of treating
      // indeterminable ownership as permission.
      console.error('WebSocket room authorization error:', error.message);
      return false;
    }
  }

  async joinRoom(userId, roomId) {
    // Issue #1190: authorise BEFORE the room is created or joined. Creating it
    // first would leak existence through `rooms` and let a denied caller still
    // appear in another occupant's `user_joined` broadcast.
    if (!(await this.canAccessRoom(userId, roomId))) {
      return false;
    }

    if (!this.rooms.has(roomId)) {
      this.rooms.set(roomId, new Set());
    }

    this.rooms.get(roomId).add(userId);

    // Notify others in the room
    this.broadcastToRoom(roomId, {
      type: 'user_joined',
      data: { userId, roomId }
    }, userId);

    // Send room info to user
    this.sendToUser(userId, {
      type: 'room_joined',
      data: {
        roomId,
        users: Array.from(this.rooms.get(roomId))
      }
    });

    return true;
  }

  leaveRoom(userId, roomId) {
    const room = this.rooms.get(roomId);
    if (room && room.has(userId)) {
      room.delete(userId);
      
      // Notify others in the room
      this.broadcastToRoom(roomId, {
        type: 'user_left',
        data: { userId, roomId }
      }, userId);

      // Clean up empty rooms
      if (room.size === 0) {
        this.rooms.delete(roomId);
      }
    }
  }

  // Document collaboration
  /**
   * Issue #1190: each broadcast handler authorises independently.
   *
   * It is not enough to gate `joinRoom`. These three are reachable directly
   * from a client message — nothing requires the sender to have joined the room
   * first — so a caller could skip `join_room` entirely and PUSH edits, cursor
   * positions or typing state into another company's live document session.
   * That is a cross-tenant WRITE, not just the eavesdropping the issue
   * describes, and it would be delivered to legitimate occupants as if it came
   * from a participant.
   */
  async handleDocumentUpdate(userId, payload) {
    const { documentId, operation, content } = payload || {};
    if (!(await this.canAccessRoom(userId, `document:${documentId}`))) {
      return false;
    }

    // Broadcast to all users in the document room
    this.broadcastToRoom(`document:${documentId}`, {
      type: 'document_update',
      data: {
        userId,
        documentId,
        operation,
        content,
        timestamp: new Date().toISOString()
      }
    }, userId);
  }

  async handleCursorPosition(userId, payload) {
    const { documentId, position } = payload || {};
    if (!(await this.canAccessRoom(userId, `document:${documentId}`))) {
      return false;
    }

    this.broadcastToRoom(`document:${documentId}`, {
      type: 'cursor_position',
      data: {
        userId,
        documentId,
        position,
        timestamp: new Date().toISOString()
      }
    }, userId);
  }

  async handleUserTyping(userId, payload) {
    const { documentId, isTyping } = payload || {};
    if (!(await this.canAccessRoom(userId, `document:${documentId}`))) {
      return false;
    }

    this.broadcastToRoom(`document:${documentId}`, {
      type: 'user_typing',
      data: {
        userId,
        documentId,
        isTyping,
        timestamp: new Date().toISOString()
      }
    }, userId);
  }

  // Broadcast methods
  sendToConnection(ws, message) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  sendToUser(userId, message) {
    const connections = this.clients.get(userId);
    if (connections) {
      connections.forEach(ws => {
        this.sendToConnection(ws, message);
      });
    }
  }

  broadcastToRoom(roomId, message, excludeUserId = null) {
    const users = this.rooms.get(roomId);
    if (users) {
      users.forEach(userId => {
        if (userId !== excludeUserId) {
          this.sendToUser(userId, message);
        }
      });
    }
  }

  /**
   * Issue #1764: platform-wide delivery. KEPT, but no longer the default.
   *
   * It walks `this.clients` — every connected socket on the instance — and
   * never touches `this.rooms`, so it never reaches `canAccessRoom`. That is
   * why #1190/#1426's room authorization, which is correct, did nothing for
   * the broadcasts: they are not room traffic. Use `broadcastToCompany` unless
   * the message genuinely concerns every tenant (maintenance notices and the
   * like).
   */
  broadcastToAll(message, excludeUserId = null) {
    this.clients.forEach((connections, userId) => {
      if (userId !== excludeUserId) {
        this.sendToUser(userId, message);
      }
    });
  }

  /**
   * Issue #1764: THE scoped delivery primitive — deliver `message` only to
   * sessions whose tenancy satisfies `resource`'s.
   *
   * ONE primitive, not a companyId comparison inlined into each of the five
   * broadcast methods (#984). Eight local copies of that comparison is exactly
   * what #984 documents, and six of them had missed #970's alias fix — so the
   * decision is delegated to `isCompanyScopeSatisfied`, the same predicate
   * `canAccessRoom` uses. Three consequences come for free rather than being
   * re-derived here:
   *
   *   - the #970 tenancy ALIASES (`ownerCompany` on data_rooms rows,
   *     `ParentCompanyID` on spvs rows) resolve, so this does not fail closed
   *     on real production rows and silently break the feature;
   *   - platform roles (#1007: super_admin only, NOT plain admin/founder)
   *     still observe across companies, consistently with room joins;
   *   - a resource with no determinable tenancy is denied.
   *
   * FAIL CLOSED. An unattributable resource reaches NOBODY, not everybody.
   * Falling back to `broadcastToAll` for the one case where ownership is
   * unknown would reinstate the entire bug for precisely the rows most likely
   * to be malformed, and is the #970 trap of reading "no owner" as "no
   * restriction".
   *
   * Recipients are selected from `userSessions` (which carries the tenancy set
   * by `handleConnection`) and then delivered through `sendToUser`, which is
   * the only thing that knows about sockets. A session with no live connection
   * is simply a no-op there.
   */
  broadcastToCompany(resource, message, excludeUserId = null) {
    // An UNATTRIBUTABLE resource has no audience at all — not even a platform
    // role. `isCompanyScopeSatisfied` short-circuits to true for super_admin
    // BEFORE it reads the resource's tenancy, which is right for "may this
    // caller act across companies" and wrong as a broadcast fan-out: it would
    // still ship an orphan row to every platform session. Observing ACROSS
    // companies is not the same as observing a row that belongs to NO company,
    // so the resource must be attributable before anyone is a recipient.
    if (!resourceCompanyId(resource)) return;

    this.userSessions.forEach((session, userId) => {
      if (userId === excludeUserId) return;
      if (!isCompanyScopeSatisfied(resource, {
        companyId: session.companyId,
        role: session.role,
      })) return;
      this.sendToUser(userId, message);
    });
  }

  /**
   * Issue #1764: a user's presence is disclosed to their own company only.
   *
   * The payload embeds the whole session object — first and last name, role,
   * companyId — so broadcasting it platform-wide published a cross-tenant
   * directory of who works where, on every connect and disconnect. The
   * disconnect half only began firing when the session delete moved below the
   * broadcast (see handleDisconnection), which doubled the exposure of a bug
   * that had been half-silent.
   *
   * The session itself is the resource whose tenancy governs: a user with no
   * company has no audience, which is the fail-closed case again.
   */
  broadcastUserStatus(userId, status) {
    const userSession = this.userSessions.get(userId);
    if (userSession) {
      this.broadcastToCompany(userSession, {
        type: 'user_status',
        data: {
          userId,
          status,
          user: userSession,
          timestamp: new Date().toISOString()
        }
      }, userId);
    }
  }

  // Notification methods
  sendNotification(userId, notification) {
    this.sendToUser(userId, {
      type: 'notification',
      data: notification
    });
  }

  /**
   * Issue #1764: the `targetUsers` branch is unchanged and still authoritative
   * — an explicit recipient list means the CALLER has already decided who may
   * see this, which is the contract #1426 relies on for notifyUsers. Only the
   * `else` branch changes: it used to mean "everyone", and now means "the
   * notification's own company".
   */
  broadcastNotification(notification, targetUsers = null) {
    const message = {
      type: 'notification',
      data: notification
    };

    if (targetUsers) {
      targetUsers.forEach(userId => {
        this.sendToUser(userId, message);
      });
    } else {
      this.broadcastToCompany(notification, message);
    }
  }

  // Activity updates
  broadcastActivity(activity) {
    this.broadcastToCompany(activity, {
      type: 'activity_update',
      data: activity
    });
  }

  // Document events
  /**
   * Issue #1764: a document event carries a cap-table document.
   *
   * Two independent defects, fixed independently:
   *   1. it went to every connected client, so one tenant's document reached
   *      every other tenant's open session;
   *   2. the row can carry the FILE, so what leaked was the document body and
   *      not merely its name.
   *
   * `sanitizeForTransport` runs on BOTH branches, including the explicit
   * `targetUsers` one — a caller naming the right recipients has authorised an
   * event, not a file transfer, and the bytes have no business on this channel
   * either way.
   *
   * Tenancy comes from the row itself rather than from a new parameter, so the
   * three call sites in `documentController.js` (:299, :629, :675) keep their
   * current two-argument form and are fixed without being touched.
   */
  broadcastDocumentEvent(eventType, documentData, targetUsers = null) {
    const message = {
      type: 'document_event',
      data: {
        eventType,
        document: sanitizeForTransport(documentData),
        timestamp: new Date().toISOString()
      }
    };

    if (targetUsers) {
      targetUsers.forEach(userId => {
        this.sendToUser(userId, message);
      });
    } else {
      this.broadcastToCompany(documentData, message);
    }
  }

  // SPV events
  broadcastSPVEvent(eventType, spvData, targetUsers = null) {
    const message = {
      type: 'spv_event',
      data: {
        eventType,
        spv: sanitizeForTransport(spvData),
        timestamp: new Date().toISOString()
      }
    };

    if (targetUsers) {
      targetUsers.forEach(userId => {
        this.sendToUser(userId, message);
      });
    } else {
      // #970: an SPV row's tenancy is usually `ParentCompanyID`, which
      // isCompanyScopeSatisfied reads and a local `spvData.companyId`
      // comparison would not — it would deny every real SPV.
      this.broadcastToCompany(spvData, message);
    }
  }

  // Health check and cleanup
  startHeartbeat() {
    setInterval(() => {
      this.wss.clients.forEach(ws => {
        if (ws.isAlive === false) {
          ws.terminate();
          return;
        }
        
        ws.isAlive = false;
        ws.ping();
      });
    }, 30000); // 30 seconds
  }

  // Get active users
  getActiveUsers() {
    return Array.from(this.userSessions.values());
  }

  // Get room users
  getRoomUsers(roomId) {
    const users = this.rooms.get(roomId);
    if (!users) return [];
    
    return Array.from(users).map(userId => this.userSessions.get(userId)).filter(Boolean);
  }

  // Check if user is online
  isUserOnline(userId) {
    return this.clients.has(userId);
  }
}

// Create singleton instance
const websocketService = new WebSocketService();

module.exports = websocketService;