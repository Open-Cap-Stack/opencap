'use strict';

/**
 * Issue #1764 — the broadcasts bypass rooms, so the room authorization fixed by
 * #1190/#1426 never applies to them.
 *
 * THE MECHANISM, PRECISELY
 *
 * `broadcastToAll` walks `this.clients` — the map of EVERY connected socket,
 * keyed by userId — and sends the message to each. It never touches
 * `this.rooms`, so it never reaches `canAccessRoom`. Five public methods ended
 * in it with no recipient list:
 *
 *     broadcastDocumentEvent(type, documentData)   -> broadcastToAll(message)
 *     broadcastSPVEvent(type, spvData)             -> broadcastToAll(message)
 *     broadcastActivity(activity)                  -> broadcastToAll({...})
 *     broadcastNotification(notification)          -> broadcastToAll(message)
 *     broadcastUserStatus(userId, status)          -> broadcastToAll({...})
 *
 * and `services/eventStreamingService.js:359` (`broadcastEvent`) calls
 * `broadcastToAll` directly.
 *
 * So on a cap-table product, one tenant's document row went to every other
 * tenant's open session. That is worse than a metadata leak, because the row
 * can carry the FILE: `controllers/documentController.js:217` embeds the upload
 * as `fileMetadata.fileContentBase64 = fileBuffer.toString('base64')` and the
 * same object is spread into `documentData` at :233 and handed to
 * `broadcastDocumentEvent('created', savedDocument)` at :299. The update
 * (:629) and delete (:675) sites pass a row read straight back out of ZeroDB,
 * which carries the stored base64 for the same reason. The REST layer knows
 * this is sensitive — :2093 does `delete responseDoc.fileContentBase64` before
 * responding — and the socket path did not.
 *
 * WHY THIS SUITE IS BEHAVIOURAL, NOT A SOURCE GREP
 *
 * tests/security/websocketServiceDormant.test.js already pins the SOURCE shape
 * (that these sites fall back to broadcastToAll), and that is the right tool
 * for pinning dormancy. It is the wrong tool for proving a fix, because the
 * property that matters is "who received the message", and a source assertion
 * can be satisfied by code that still delivers cross-tenant. So every case
 * here drives the real methods against seeded sessions and asserts on the
 * actual delivery set.
 *
 * ANTI-VACUITY — THE FIXTURE CANNOT PASS TRIVIALLY
 *
 * The decisive design choice: there are always TWO sessions in DIFFERENT
 * companies connected at once. A broadcast that reached both is therefore
 * detectably wrong, and a broadcast that reached NEITHER is also detectably
 * wrong, because every "must not deliver to the other tenant" case is paired
 * with a NEGATIVE CONTROL asserting the same-company recipient still gets it.
 *
 * That pairing is the whole point. A fix of the form `return;` at the top of
 * every broadcast method would satisfy the cross-tenant half of this suite
 * perfectly and break the feature — the positive controls are what make that
 * impossible, and they are the reason this is not a "delete the service in
 * disguise" change.
 *
 * `expect(delivered).toEqual([OWNER])` is used throughout rather than
 * `not.toContain(OUTSIDER)`: an exact recipient set catches both over-delivery
 * and under-delivery in one assertion, where a `not.toContain` passes on a
 * broadcast that went nowhere.
 *
 * REACHABILITY — STILL DEAD, AND THAT IS NOT A REASON TO LEAVE IT
 *
 * Re-verified on this tree: `app.js` contains no `websocketService` reference,
 * so `initialize()` is never called and no client ever connects. The dormancy
 * guard's 9 cases still pass. This suite is landmine removal in the #843 shape
 * — make the code safe AS WRITTEN, so that whoever eventually wires the server
 * up does not ship the leak. Whether the service is deleted or revived remains
 * a separate product decision, exactly as #1147/#1494 concluded for the dormant
 * graph stack; this change deletes nothing and keeps every public signature.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/User', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/Document', () => ({
  findByDocumentId: jest.fn(),
  findOne: jest.fn(),
}));

const websocketService = require('../../services/websocketService');

const OWNER_CO = 'COMP-OWNER';
const OUTSIDER_CO = 'COMP-OUTSIDER';

const OWNER = 'user-owner';           // in OWNER_CO
const COLLEAGUE = 'user-colleague';   // also in OWNER_CO
const OUTSIDER = 'user-outsider';     // in OUTSIDER_CO  <- must never receive
const PLATFORM = 'user-platform';     // super_admin, no company
const NO_SCOPE = 'user-noscope';      // authenticated, no company

/** Who actually received a message, in the order delivered. */
let delivered;

/**
 * Seed sessions AND clients the way handleConnection does: `userSessions` holds
 * the tenancy, `clients` holds the sockets. Both matter — `broadcastToAll`
 * walks `clients`, so a fixture that seeded only `userSessions` would make
 * every broadcast a no-op and the suite vacuous.
 */
const seed = () => {
  const register = (userId, role, companyId) => {
    websocketService.userSessions.set(userId, { userId, role, companyId, lastActive: new Date() });
    websocketService.clients.set(userId, new Set([{ readyState: 1, send: () => {} }]));
  };
  register(OWNER, 'founder', OWNER_CO);
  register(COLLEAGUE, 'employee', OWNER_CO);
  register(OUTSIDER, 'founder', OUTSIDER_CO);
  register(PLATFORM, 'super_admin', null);
  register(NO_SCOPE, 'founder', null);
};

beforeEach(() => {
  jest.restoreAllMocks();
  websocketService.rooms.clear();
  websocketService.clients.clear();
  websocketService.userSessions.clear();
  seed();

  delivered = [];
  // Intercept at the single delivery primitive, so every higher-level method is
  // measured the same way regardless of which path it takes to get there.
  jest.spyOn(websocketService, 'sendToUser').mockImplementation((userId, message) => {
    delivered.push({ userId, message });
  });
});

afterEach(() => jest.restoreAllMocks());

const recipients = () => delivered.map((d) => d.userId).sort();
const payloads = () => delivered.map((d) => d.message);

/**
 * The exact recipient set for a resource owned by OWNER_CO.
 *
 * PLATFORM is in it deliberately and is not a concession: `canAccessRoom`
 * already admits platform roles to any company's room (#1007), so a broadcast
 * that excluded them would be INCONSISTENT with the room authorization this
 * fix is meant to extend — two different answers to the same question, which
 * is the drift #984 is about.
 *
 * Spelling it out as a named constant rather than inlining the array keeps the
 * distinction visible: OUTSIDER's absence is the security property, PLATFORM's
 * presence is a deliberate product carve-out, and NO_SCOPE's absence is the
 * fail-closed case. An exact-set assertion is still used everywhere so that
 * under-delivery (a broadcast that went nowhere) fails just as loudly as
 * over-delivery.
 */
const OWNER_CO_AUDIENCE = [OWNER, COLLEAGUE, PLATFORM].sort();

// ---------------------------------------------------------------------------
// 0. The fixture is real — guards against a vacuous suite
// ---------------------------------------------------------------------------

describe('#1764 the fixture itself cannot make this suite pass trivially', () => {
  test('two DIFFERENT companies are connected at once', () => {
    // If both sessions were in one company, "did not cross tenants" would be
    // true of a platform-wide broadcast and every case below would prove
    // nothing.
    const companies = new Set(
      [...websocketService.userSessions.values()].map((s) => s.companyId)
    );
    expect(companies.has(OWNER_CO)).toBe(true);
    expect(companies.has(OUTSIDER_CO)).toBe(true);
    expect(OWNER_CO).not.toBe(OUTSIDER_CO);
  });

  test('every seeded session also has a connected socket', () => {
    // broadcastToAll walks `clients`, not `userSessions`. A fixture missing the
    // sockets makes every broadcast a silent no-op.
    for (const userId of websocketService.userSessions.keys()) {
      expect(websocketService.clients.has(userId)).toBe(true);
    }
  });

  test('the unscoped primitive really would reach everyone', () => {
    // The positive control for the LEAK itself: broadcastToAll is kept (other
    // callers may legitimately want platform-wide), and this proves the
    // measurement apparatus can observe a cross-tenant delivery at all. If
    // this ever stopped reaching OUTSIDER, every assertion below would pass
    // for the wrong reason.
    websocketService.broadcastToAll({ type: 'probe' });

    expect(recipients()).toContain(OUTSIDER);
    expect(recipients()).toContain(OWNER);
  });
});

// ---------------------------------------------------------------------------
// 1. Document events — the leak that matters most, because of the file bytes
// ---------------------------------------------------------------------------

describe('#1764 broadcastDocumentEvent is confined to the document owner company', () => {
  const OWNER_DOC = {
    id: 'DOC-1',
    companyId: OWNER_CO,
    title: 'Series A SPA',
    fileContentBase64: 'QUJDREVGRw==',
    size: 7,
  };

  test('a document event does NOT reach another company', () => {
    websocketService.broadcastDocumentEvent('created', OWNER_DOC);

    // Exact set, not not.toContain: catches over- AND under-delivery at once.
    expect(recipients()).toEqual(OWNER_CO_AUDIENCE);
  });

  test('NEGATIVE CONTROL: the owning company still receives it', () => {
    websocketService.broadcastDocumentEvent('updated', OWNER_DOC);

    expect(recipients()).toContain(OWNER);
    expect(payloads()[0].type).toBe('document_event');
    expect(payloads()[0].data.eventType).toBe('updated');
  });

  test('an explicit targetUsers list is still honoured (signature unchanged)', () => {
    websocketService.broadcastDocumentEvent('deleted', OWNER_DOC, [OWNER]);

    expect(recipients()).toEqual([OWNER]);
  });

  test('a document with NO determinable company reaches nobody, not everybody', () => {
    // The #970 trap inverted: "no owner" must not mean "no restriction". An
    // unattributable row is the one case where delivering to all connected
    // clients is maximally wrong, so it must fail CLOSED.
    websocketService.broadcastDocumentEvent('created', { id: 'DOC-ORPHAN', title: 'x' });

    expect(recipients()).toEqual([]);
  });

  test('tenancy aliases are honoured via the shared predicate (#970/#984)', () => {
    // `ownerCompany` is a real spelling found in production data_rooms rows.
    // Reusing isCompanyScopeSatisfied/resourceCompanyId rather than a local
    // `===` is what makes this pass without a second comparison to maintain.
    websocketService.broadcastDocumentEvent('created', {
      id: 'DOC-ALIAS', ownerCompany: OWNER_CO, title: 'aliased',
    });

    expect(recipients()).toContain(OWNER);
    expect(recipients()).not.toContain(OUTSIDER);
  });
});

// ---------------------------------------------------------------------------
// 2. The file bytes — stripped regardless of who the recipient is
// ---------------------------------------------------------------------------

describe('#1764 a document payload never carries the file content', () => {
  // A plausible encoded file: over resolveBase64Content's 100-char floor,
  // decodes cleanly, and contains a marker the wire-level assertion hunts for.
  const SECRET_B64 = Buffer.from('SECRET BYTES'.repeat(40)).toString('base64');

  const FAT_DOC = {
    id: 'DOC-FAT',
    companyId: OWNER_CO,
    title: 'Cap Table.xlsx',
    contentType: 'application/vnd.ms-excel',
    size: 40321,
    uploadedBy: 'user-owner',
    // Realistic: the upload path writes a full base64 encoding of the file.
    // `content` carries a base64-shaped blob here on purpose, because that is
    // the production shape documentController.js:140-165 describes — a SHORT
    // `content` is a description and has its own test below asserting it
    // survives.
    fileContentBase64: SECRET_B64,
    fileContent: SECRET_B64,
    fileData: SECRET_B64,
    content: SECRET_B64,
    rawContent: SECRET_B64,
    fileBuffer: Buffer.from('SECRET BYTES'),
  };

  const docPayload = () => payloads()[0].data.document;

  test('every file-content field is stripped, even for the rightful company', () => {
    // Scoping and stripping are INDEPENDENT fixes. Pushing a 40MB base64 blob
    // through every colleague's socket is wrong on its own terms, and the
    // REST layer already agreed (documentController.js:2093 deletes this field
    // before responding).
    websocketService.broadcastDocumentEvent('created', FAT_DOC);

    expect(recipients()).toContain(OWNER);
    const doc = docPayload();
    for (const field of [
      'fileContentBase64', 'fileContent', 'fileData',
      'content', 'rawContent', 'fileBuffer',
    ]) {
      expect(doc).not.toHaveProperty(field);
    }
  });

  test('the identifiers and metadata a client needs DO survive', () => {
    // The negative control for the stripping: a payload stripped down to
    // nothing would pass the assertion above and break the feature.
    websocketService.broadcastDocumentEvent('created', FAT_DOC);

    const doc = docPayload();
    expect(doc.id).toBe('DOC-FAT');
    expect(doc.title).toBe('Cap Table.xlsx');
    expect(doc.companyId).toBe(OWNER_CO);
    expect(doc.contentType).toBe('application/vnd.ms-excel');
    expect(doc.size).toBe(40321);
  });

  test('no base64-shaped blob survives anywhere in the serialised message', () => {
    // A field-name blocklist only catches the names it knows. This asserts the
    // PROPERTY — the secret string does not appear in what goes on the wire —
    // so a future `attachmentBase64` field is caught by this case even though
    // the case above would miss it.
    websocketService.broadcastDocumentEvent('created', FAT_DOC);

    const wire = JSON.stringify(payloads());
    expect(wire).not.toMatch(/SECRET BYTES/);
    expect(wire).not.toContain(SECRET_B64);
    // And the marker really is present in the INPUT, or this proves nothing.
    expect(Buffer.from(SECRET_B64, 'base64').toString()).toMatch(/SECRET BYTES/);
  });

  /**
   * The `content` field is the sharp edge of the stripping, and both
   * directions are pinned mechanically rather than left as a comment someone
   * has to remember.
   *
   * `content` is DECLARED (`models/Document.js:50`) and populated as
   * `savedDocument.content || savedDocument.description`
   * (`documentController.js:283`/`:614`), so a name-based strip deletes real
   * description text. But it genuinely DOES hold base64 file bytes on some
   * production rows — `documentController.js:140-165` exists for exactly that
   * ambiguity and resolves it by the value's SHAPE, not its name: bytes only
   * when "a plausible base64 string of real size", because otherwise "a short
   * text note would be served as a corrupt file".
   *
   * So the rule under test is the same rule that path already applies.
   */
  describe('#1764 `content` is judged by shape, not by name', () => {
    const sendWithContent = (content) => {
      delivered = [];
      websocketService.broadcastDocumentEvent('updated', {
        id: 'DOC-C', companyId: OWNER_CO, content,
      });
      return payloads()[0].data.document;
    };

    test('a short description in `content` SURVIVES', () => {
      // The direction a blanket name-blocklist got wrong: this is the
      // description text the vector-indexing path reads, and dropping it is a
      // functional break, not a hardening.
      const doc = sendWithContent('Board approved the Series A on 2026-03-01.');

      expect(doc.content).toBe('Board approved the Series A on 2026-03-01.');
    });

    test('a base64-shaped payload in `content` does NOT survive', () => {
      // Real base64 of a real byte string: over resolveBase64Content's
      // 100-char floor, decodes cleanly, and is exactly what that function
      // would serve AS A FILE. If that path calls it a file, this path must
      // strip it.
      //
      // Built with Buffer.toString('base64') rather than by repeating a
      // literal: my first draft used `'QUJDRA=='.repeat(20)`, which carries
      // interior `=` padding and so is NOT valid base64 — it failed the
      // alphabet check and survived, correctly. A hand-written blob that is
      // not actually base64 would have pinned the wrong thing.
      const blob = Buffer.from('f'.repeat(200)).toString('base64');
      expect(blob.length % 4).toBe(0);
      expect(blob.length).toBeGreaterThan(100);

      const doc = sendWithContent(blob);

      expect(doc).not.toHaveProperty('content');
    });

    test('a long prose body does NOT survive even when it is not base64', () => {
      // The second threshold. Not bytes, but not an event payload either — a
      // 40KB body dump has no business on this channel.
      const doc = sendWithContent('The parties hereby agree. '.repeat(400));

      expect(doc).not.toHaveProperty('content');
    });

    test('the two thresholds are set below real values, not above them', () => {
      // Guards against a pin that passes because it is unreachable. `content`
      // is the ONLY unbounded declared string on a document row — every other
      // declared field is an id, name, path, enum, role, number or date — so a
      // realistic description must sit comfortably under the prose budget and
      // a realistic file comfortably over the base64 floor.
      const realisticDescription = 'Amended and Restated Certificate of Incorporation, '
        + 'filed with the Delaware Secretary of State.';
      expect(realisticDescription.length).toBeLessThan(4096);
      expect(sendWithContent(realisticDescription).content).toBe(realisticDescription);

      // A 1KB file is small, and still 10x the base64 floor.
      const smallFile = Buffer.from('x'.repeat(1024)).toString('base64');
      expect(smallFile.length).toBeGreaterThan(100);
      expect(sendWithContent(smallFile)).not.toHaveProperty('content');
    });

    test('a nested object on the row is preserved, not flattened away', () => {
      // sanitizeForTransport RECURSES, and models/Document.js:115-119 sets
      // `metadata = {}` and `relationships = []` on every row. An earlier
      // draft listed `data` as a byte field, which would have dropped a
      // nested `metadata.data` — caught in review before it shipped.
      delivered = [];
      websocketService.broadcastDocumentEvent('updated', {
        id: 'DOC-N',
        companyId: OWNER_CO,
        metadata: { data: 'pages=12', source: 'upload' },
        relationships: [{ relatedDocument: 'DOC-OTHER', kind: 'amends' }],
      });
      const doc = payloads()[0].data.document;

      expect(doc.metadata).toEqual({ data: 'pages=12', source: 'upload' });
      expect(doc.relationships).toEqual([{ relatedDocument: 'DOC-OTHER', kind: 'amends' }]);
    });

    test('Date fields survive instead of becoming {}', () => {
      // Found by driving a real row through the sanitizer rather than by
      // inspection, and it was a genuine break: a Date is `typeof 'object'`,
      // so the recursion rebuilt it from `Object.entries` — which is EMPTY for
      // a Date, since its value lives in an internal slot. Every timestamp
      // arrived on the wire as `{}`.
      //
      // A document row carries four of them (`uploadedAt`, `createdAt`,
      // `updatedAt`, `lockedUntil`), so this would have corrupted every
      // document event, not an edge case. The assertion is on the ISO value,
      // not just `instanceof`, because `{}` is also not an instanceof failure
      // in some serialisation paths.
      delivered = [];
      const when = new Date('2026-01-02T03:04:05.000Z');
      websocketService.broadcastDocumentEvent('updated', {
        id: 'DOC-D', companyId: OWNER_CO, createdAt: when, updatedAt: when,
      });
      const doc = payloads()[0].data.document;

      expect(doc.createdAt instanceof Date).toBe(true);
      expect(doc.createdAt.toISOString()).toBe('2026-01-02T03:04:05.000Z');
      // And it must survive JSON serialisation as a timestamp, which is what
      // actually goes over the socket.
      expect(JSON.parse(JSON.stringify(doc)).updatedAt).toBe('2026-01-02T03:04:05.000Z');
    });

    test('arrays and numbers are preserved intact', () => {
      delivered = [];
      websocketService.broadcastDocumentEvent('updated', {
        id: 'DOC-A', companyId: OWNER_CO, tags: ['legal', 'signed'], size: 12, version: 3,
      });
      const doc = payloads()[0].data.document;

      expect(doc.tags).toEqual(['legal', 'signed']);
      expect(doc.size).toBe(12);
      expect(doc.version).toBe(3);
    });

    test('bytes nested inside metadata are still stripped', () => {
      // The recursion earning its keep: a payload hidden one level down, under
      // a name the blocklist does know.
      delivered = [];
      websocketService.broadcastDocumentEvent('updated', {
        id: 'DOC-NB',
        companyId: OWNER_CO,
        metadata: { fileContentBase64: 'U0VDUkVUIEJZVEVT', pages: 12 },
      });
      const doc = payloads()[0].data.document;

      expect(doc.metadata.pages).toBe(12);
      expect(doc.metadata).not.toHaveProperty('fileContentBase64');
    });
  });

  test('stripping does not mutate the caller\'s row', () => {
    // documentController hands in the SAME object it then returns in the HTTP
    // response (:299 then :309). Deleting the field in place would strip the
    // bytes out of the API response as a side effect — a functional break
    // disguised as a security fix.
    const row = { id: 'DOC-M', companyId: OWNER_CO, fileContentBase64: SECRET_B64 };
    websocketService.broadcastDocumentEvent('created', row);

    // Stripped on the wire...
    expect(payloads()[0].data.document).not.toHaveProperty('fileContentBase64');
    // ...but intact on the object the HTTP response will return.
    expect(row.fileContentBase64).toBe(SECRET_B64);
  });
});

// ---------------------------------------------------------------------------
// 3. SPV events
// ---------------------------------------------------------------------------

describe('#1764 broadcastSPVEvent is confined to the SPV parent company', () => {
  test('an SPV event does NOT reach another company', () => {
    websocketService.broadcastSPVEvent('closed', { spvId: 'SPV-1', companyId: OWNER_CO });

    expect(recipients()).toEqual(OWNER_CO_AUDIENCE);
  });

  test('NEGATIVE CONTROL: the owning company still receives it', () => {
    websocketService.broadcastSPVEvent('closed', { spvId: 'SPV-1', companyId: OWNER_CO });

    expect(recipients()).toContain(OWNER);
    expect(payloads()[0].type).toBe('spv_event');
  });

  test('the SPV spelling of tenancy, ParentCompanyID, resolves (#970)', () => {
    // SPV rows carry `ParentCompanyID`, measured on 8 production rows. A local
    // `spvData.companyId` comparison would fail CLOSED here and silently break
    // the feature for every real SPV — which is why the shared predicate is
    // the requirement, not a nicety.
    websocketService.broadcastSPVEvent('created', {
      spvId: 'SPV-2', ParentCompanyID: OWNER_CO,
    });

    expect(recipients()).toContain(OWNER);
    expect(recipients()).not.toContain(OUTSIDER);
  });

  test('an unattributable SPV reaches nobody', () => {
    websocketService.broadcastSPVEvent('created', { spvId: 'SPV-ORPHAN' });

    expect(recipients()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. Activities
// ---------------------------------------------------------------------------

describe('#1764 broadcastActivity is confined to the activity company', () => {
  test('an activity does NOT reach another company', () => {
    websocketService.broadcastActivity({
      activityId: 'ACT-1', companyId: OWNER_CO, action: 'share_issued',
    });

    expect(recipients()).toEqual(OWNER_CO_AUDIENCE);
  });

  test('NEGATIVE CONTROL: the owning company still receives it', () => {
    websocketService.broadcastActivity({
      activityId: 'ACT-1', companyId: OWNER_CO, action: 'share_issued',
    });

    expect(recipients()).toContain(OWNER);
    expect(payloads()[0].type).toBe('activity_update');
    expect(payloads()[0].data.action).toBe('share_issued');
  });

  test('an unattributable activity reaches nobody', () => {
    websocketService.broadcastActivity({ activityId: 'ACT-ORPHAN' });

    expect(recipients()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Notifications
// ---------------------------------------------------------------------------

describe('#1764 broadcastNotification is confined to the notification company', () => {
  test('a notification does NOT reach another company', () => {
    websocketService.broadcastNotification({
      type: 'document_created',
      title: 'New Document Created',
      message: 'Series A SPA has been created',
      companyId: OWNER_CO,
    });

    expect(recipients()).toEqual(OWNER_CO_AUDIENCE);
  });

  test('NEGATIVE CONTROL: the owning company still receives it', () => {
    websocketService.broadcastNotification({
      type: 'document_created', message: 'x', companyId: OWNER_CO,
    });

    expect(recipients()).toContain(OWNER);
    expect(payloads()[0].type).toBe('notification');
  });

  test('an explicit targetUsers list is still honoured (signature unchanged)', () => {
    // This is the path #1426 (notifyUsers scoping) already relies on; it must
    // keep working untouched.
    websocketService.broadcastNotification({ type: 'x', message: 'y' }, [OUTSIDER]);

    expect(recipients()).toEqual([OUTSIDER]);
  });

  test('an unattributable notification reaches nobody', () => {
    websocketService.broadcastNotification({ type: 'x', message: 'y' });

    expect(recipients()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 6. Presence
// ---------------------------------------------------------------------------

describe('#1764 broadcastUserStatus does not disclose presence across companies', () => {
  test('an online notice does NOT reach another company', () => {
    // The payload embeds the whole session object — name, role, companyId — so
    // this was also a cross-tenant directory of who works where.
    websocketService.broadcastUserStatus(OWNER, 'online');

    // OWNER is excluded from their own status broadcast (excludeUserId); the
    // rest of their company audience, platform role included, receives it.
    expect(recipients()).toEqual([COLLEAGUE, PLATFORM].sort());
  });

  test('NEGATIVE CONTROL: a colleague in the same company still sees it', () => {
    websocketService.broadcastUserStatus(OWNER, 'online');

    expect(recipients()).toContain(COLLEAGUE);
    expect(payloads()[0].type).toBe('user_status');
    expect(payloads()[0].data.status).toBe('online');
  });

  test('the offline notice is scoped the same way (#1764 ordering fix)', () => {
    // The offline half only started firing when the broadcast was moved above
    // the session delete; it must not fire platform-wide now that it works.
    websocketService.broadcastUserStatus(COLLEAGUE, 'offline');

    expect(recipients()).toEqual([OWNER, PLATFORM].sort());
  });

  test('a user with no company discloses presence to nobody', () => {
    websocketService.broadcastUserStatus(NO_SCOPE, 'online');

    expect(recipients()).toEqual([]);
  });

  test('a user with no session at all broadcasts nothing', () => {
    websocketService.broadcastUserStatus('ghost-user', 'online');

    expect(recipients()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 7. Platform roles, and the shared-predicate requirement
// ---------------------------------------------------------------------------

describe('#1764 platform roles still observe across companies (#1007)', () => {
  test('a super_admin receives a document event for a company they are not in', () => {
    // Same carve-out canAccessRoom already makes. Reusing the predicate is how
    // this stays consistent with room joins instead of drifting (#984).
    websocketService.broadcastDocumentEvent('created', { id: 'D', companyId: OUTSIDER_CO });

    expect(recipients()).toContain(PLATFORM);
    expect(recipients()).toContain(OUTSIDER);
    expect(recipients()).not.toContain(OWNER);
  });

  test('a plain founder in another company is NOT treated as a platform role', () => {
    // The #1007 correction: `admin`/`founder` are per-company roles. If this
    // ever passes, the carve-out above has been widened into the leak.
    websocketService.broadcastDocumentEvent('created', { id: 'D', companyId: OUTSIDER_CO });

    expect(recipients()).not.toContain(OWNER);
    expect(recipients()).not.toContain(COLLEAGUE);
  });
});

describe('#1764 the scoping reuses the shared predicate rather than a copy (#984)', () => {
  test('broadcastToCompany exists as the single scoped primitive', () => {
    // One place to fix, one place to audit — the structural requirement, not a
    // style preference. Eight local copies of a companyId comparison is what
    // #984 is about, and six of them had missed the #970 alias fix.
    expect(typeof websocketService.broadcastToCompany).toBe('function');
  });

  test('every scoped broadcast routes through it', () => {
    const spy = jest.spyOn(websocketService, 'broadcastToCompany');

    websocketService.broadcastDocumentEvent('created', { id: 'D', companyId: OWNER_CO });
    websocketService.broadcastSPVEvent('created', { spvId: 'S', companyId: OWNER_CO });
    websocketService.broadcastActivity({ companyId: OWNER_CO });
    websocketService.broadcastNotification({ message: 'n', companyId: OWNER_CO });
    websocketService.broadcastUserStatus(OWNER, 'online');

    expect(spy).toHaveBeenCalledTimes(5);
  });

  test('it inherits the tenancy aliases, which a local === would not', () => {
    // Driven through the primitive directly: a hand-rolled
    // `session.companyId === resource.companyId` returns false for every one
    // of these spellings, all of which exist in production rows.
    for (const alias of ['companyId', 'company_id', 'ownerCompany', 'ParentCompanyID']) {
      delivered = [];
      websocketService.broadcastToCompany({ [alias]: OWNER_CO }, { type: 'probe' });
      expect(recipients()).toContain(OWNER);
      expect(recipients()).not.toContain(OUTSIDER);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. The platform-wide primitive is kept, deliberately
// ---------------------------------------------------------------------------

describe('#1764 nothing is deleted — every public method still works', () => {
  test('broadcastToAll is still available for genuinely platform-wide messages', () => {
    // The fix-or-delete decision is out of scope (#1147/#1494). Removing the
    // primitive would break services/eventStreamingService.js:359 at require
    // time rather than making it safe, and that call site's own tenancy is a
    // separate issue — eventStreamingTenancy.test.js owns it.
    expect(typeof websocketService.broadcastToAll).toBe('function');

    websocketService.broadcastToAll({ type: 'maintenance' });
    expect(recipients().length).toBeGreaterThan(1);
  });

  test('the public surface is unchanged', () => {
    for (const method of [
      'initialize', 'verifyClient', 'handleConnection', 'handleMessage',
      'handleDisconnection', 'canAccessRoom', 'joinRoom', 'leaveRoom',
      'handleDocumentUpdate', 'handleCursorPosition', 'handleUserTyping',
      'sendToConnection', 'sendToUser', 'broadcastToRoom', 'broadcastToAll',
      'broadcastUserStatus', 'sendNotification', 'broadcastNotification',
      'broadcastActivity', 'broadcastDocumentEvent', 'broadcastSPVEvent',
      'startHeartbeat', 'getActiveUsers', 'getRoomUsers', 'isUserOnline',
    ]) {
      expect(typeof websocketService[method]).toBe('function');
    }
  });
});
