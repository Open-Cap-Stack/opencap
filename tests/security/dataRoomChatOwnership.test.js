/**
 * Regression tests for #1130.
 *
 * WHY A CHAT ENDPOINT IS WORSE THAN AN ORDINARY BY-ID READ LEAK.
 *
 * `POST /data-rooms/:id/chat` passed `req.params.id` straight to
 * `dealRoomChatService.chat()` with no ownership check, and the service scopes
 * its vector search by `dataRoomId` alone — so there was no second layer. Any
 * founder/manager/service_provider could ask an AI question against another
 * company's confidential data room and receive real document excerpts back.
 *
 * An unscoped by-ID read returns ONE record the attacker already had to know to
 * ask for. An unscoped chat endpoint turns the whole room into a QUERYABLE
 * SURFACE: whatever is retrieved becomes answerable in natural language, so the
 * attacker needs neither to enumerate documents nor to know what is in them.
 * "What is the valuation in the latest term sheet?" is a complete attack.
 *
 * Same class as #1040, where `companyId` selected an AI memory namespace — a
 * tenant id used as a CONTEXT SELECTOR rather than as a filter. Worth watching
 * for anywhere else a tenant id reaches a retrieval or storage key.
 *
 * THE FIX REUSES THE CONTROLLER'S EXISTING RULE rather than growing a second
 * one. `canViewDataRoom` is already used by three handlers in
 * dataRoomController; it is now exported so the inline chat route applies the
 * same predicate. Two rules over one resource is the bug class behind ten of
 * this sweep's findings — #1134 and #1136 were both "the file already had the
 * right pattern and this handler was missed".
 *
 * AND IT IS DELIBERATELY RICHER THAN A COMPANY COMPARISON. canViewDataRoom
 * honours per-room ACLs via DataRoom.hasPermission, which is how an invited
 * external counterparty legitimately reaches a room they do not own. Collapsing
 * it into isCompanyScopeSatisfied would have revoked every invited reviewer's
 * access — the same ACL/platform-role distinction the other agent preserved in
 * #1081, and the same judgement as #1089's accountant marketplace, where
 * imposing company scope would have broken legitimate cross-tenant work.
 *
 * VERIFIED BY LIVE HTTP EXECUTION, not only by unit assertions. A missing
 * binding (this route needed a new `DataRoom` require) would be swallowed by
 * the handler's own catch into a 500 and read as a service error — the trap
 * that cost the other agent two handlers today, where a static "uses it AND
 * imports it" grep felt conclusive and missed one. Driving a real request
 * through the mounted router produced:
 *
 *   foreign room + question    -> 403 Access denied
 *   foreign room, no question  -> 400 question is required
 *   missing room               -> 404 Data room not found
 *   OWN room + question        -> reached the LLM call
 *
 * That last line is the one that matters most: it proves the guard admits
 * legitimate access rather than failing closed on everything.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/dealRoomChatService', () => ({
  chat: jest.fn().mockResolvedValue({ answer: 'ok', sources: [] })
}));

// Mocked as a MODULE rather than stubbed on the imported object: buildApp()
// called jest.resetModules(), which made the router re-require the REAL
// authMiddleware and discard a property stub — every request came back 401 and
// the guard was never reached. A 401 where a 403 is expected looks like a
// broken fixture rather than a broken mock strategy, which is why it is worth
// recording.
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = global.__TEST_USER__;
    next();
  },
  verifyToken: (req, res, next) => next()
}));

jest.mock('../../models/DataRoom', () => ({
  findByDataRoomId: jest.fn(),
  findByCompany: jest.fn().mockResolvedValue([]),
  hasPermission: jest.fn().mockReturnValue(false),
  create: jest.fn()
}));

const express = require('express');
const request = require('supertest');

const DataRoom = require('../../models/DataRoom');
const dealRoomChatService = require('../../services/dealRoomChatService');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

// Content that must never reach a foreign caller.
const ROOM_MARKER = 'victim-term-sheet-valuation-and-diligence';

// The mocked authenticateToken reads this, so a test can change the caller
// without rebuilding the app — no resetModules, so the mocks stay installed.
const setUser = (user) => { global.__TEST_USER__ = user; };

const app = express();
app.use(express.json());
app.use('/api/v1/data-rooms', require('../../routes/v1/dataRoomRoutes'));

const victimRoom = (overrides = {}) => ({
  dataRoomId: 'DR-VICTIM',
  ownerCompany: VICTIM,
  name: ROOM_MARKER,
  documents: [],
  ...overrides
});

// `admin` is included: #1007 (d29647d) confined it to its own company, and
// PLATFORM_ROLES — which canViewDataRoom consults — is super_admin only.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

describe('POST /data-rooms/:id/chat requires ownership (#1130)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    DataRoom.hasPermission.mockReturnValue(false);
    DataRoom.findByDataRoomId.mockResolvedValue(victimRoom());
    dealRoomChatService.chat.mockResolvedValue({ answer: 'ok', sources: [] });
    setUser({ userId: 'u', id: 'u', role: 'founder', companyId: OWN });
  });

  it.each(SCOPED_ROLES)("refuses a %s asking against another company's room", async (role) => {
    setUser({ userId: 'u', id: 'u', role, companyId: OWN });

    const res = await request(app)
      .post('/api/v1/data-rooms/DR-VICTIM/chat')
      .send({ question: 'What is the valuation in the latest term sheet?' });

    expect(res.status).toBe(403);
    // The service must never run — a status assertion alone would not show
    // that the retrieval and the LLM call were both prevented.
    expect(dealRoomChatService.chat).not.toHaveBeenCalled();
  });

  it('never leaks the room name or company in the refusal', async () => {
    const res = await request(app)
      .post('/api/v1/data-rooms/DR-VICTIM/chat')
      .send({ question: 'anything' });

    const body = JSON.stringify(res.body);
    expect(body).not.toContain(ROOM_MARKER);
    expect(body).not.toContain(VICTIM);
  });

  it("serves the caller's own room", async () => {
    DataRoom.findByDataRoomId.mockResolvedValue(victimRoom({ ownerCompany: OWN }));

    const res = await request(app)
      .post('/api/v1/data-rooms/DR-OWN/chat')
      .send({ question: 'What is the valuation?' });

    expect(res.status).toBe(200);
    expect(dealRoomChatService.chat).toHaveBeenCalled();
  });

  it('serves a platform caller across companies', async () => {
    setUser({ userId: 'su', id: 'su', role: 'super_admin' });

    const res = await request(app)
      .post('/api/v1/data-rooms/DR-VICTIM/chat')
      .send({ question: 'q?' });

    expect(res.status).toBe(200);
  });

  it('serves an invited counterparty via the per-room ACL', async () => {
    // The reason the fix reuses canViewDataRoom instead of a bare tenancy
    // check: an external reviewer legitimately reaches a room they do not own,
    // through DataRoom.hasPermission. Collapsing this into
    // isCompanyScopeSatisfied would have revoked every invited reviewer's
    // access — #1081's ACL/platform-role distinction, and #1089's marketplace
    // judgement.
    DataRoom.hasPermission.mockReturnValue(true);

    const res = await request(app)
      .post('/api/v1/data-rooms/DR-VICTIM/chat')
      .send({ question: 'q?' });

    expect(res.status).toBe(200);
    expect(dealRoomChatService.chat).toHaveBeenCalled();
  });

  it('refuses a caller with no company and no ACL grant', async () => {
    setUser({ userId: 'u', id: 'u', role: 'manager' });

    const res = await request(app)
      .post('/api/v1/data-rooms/DR-VICTIM/chat')
      .send({ question: 'q?' });

    expect(res.status).toBe(403);
    expect(dealRoomChatService.chat).not.toHaveBeenCalled();
  });

  it('refuses a room whose ownerCompany is absent entirely', async () => {
    // #970: tenancy that cannot be established is denied, not assumed. Note
    // data rooms carry tenancy under `ownerCompany`, not `companyId` — the
    // alias that left 19 real spacetime-industries rooms readable before #970.
    DataRoom.findByDataRoomId.mockResolvedValue(victimRoom({ ownerCompany: undefined }));

    const res = await request(app)
      .post('/api/v1/data-rooms/DR-X/chat')
      .send({ question: 'q?' });

    expect(res.status).toBe(403);
  });

  it('answers 404 for a genuinely missing room', async () => {
    DataRoom.findByDataRoomId.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/v1/data-rooms/DR-NOSUCH/chat')
      .send({ question: 'q?' });

    expect(res.status).toBe(404);
    expect(dealRoomChatService.chat).not.toHaveBeenCalled();
  });

  it('still answers 400 for a missing question, not 403', async () => {
    // Validation runs FIRST, so a malformed request reads as malformed rather
    // than as an authorization failure. Ordering a scope refusal before
    // validation broke legitimate SPV creation earlier in this sweep.
    const res = await request(app).post('/api/v1/data-rooms/DR-VICTIM/chat').send({});

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/question/i);
  });

  it('never passes a foreign dataRoomId to the retrieval step', async () => {
    // The service scopes its vector search by dataRoomId ALONE, so the route is
    // the only control. Asserting on the argument rather than the status makes
    // that dependency explicit: if the guard is ever moved or weakened, this
    // fails on the thing that actually matters.
    await request(app).post('/api/v1/data-rooms/DR-VICTIM/chat').send({ question: 'q?' });

    expect(dealRoomChatService.chat).not.toHaveBeenCalled();
  });
});

describe('the chat route reuses the controller rule, not a copy (#1130)', () => {
  it('canViewDataRoom is exported and used by the route', () => {
    // Structural: two rules over one resource is the bug class behind ten of
    // this sweep's findings (#1134 and #1136 were both "the file already had
    // the right pattern and this handler was missed"). Asserted so a future
    // edit cannot quietly reintroduce a second, divergent predicate.
    const fs = require('fs');
    const path = require('path');

    const controller = require('../../controllers/dataRoomController');
    expect(typeof controller.canViewDataRoom).toBe('function');

    const routeSrc = fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'dataRoomRoutes.js'),
      'utf8'
    );
    const code = routeSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).toContain('dataRoomController.canViewDataRoom');
    // And the route must not have grown its own tenancy comparison.
    expect(code).not.toMatch(/ownerCompany\s*===\s*req\.user/);

    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toContain("router.post('/:id/chat'");
  });

  it('the route file declares every binding it uses', () => {
    // This fix needed a NEW `DataRoom` require in the route file. A missing
    // binding would be swallowed by the handler's catch into a 500 and read as
    // a service error — the trap that cost the other agent two handlers today,
    // where a static "uses it AND imports it" grep felt conclusive and missed
    // one. Verified separately by driving a real request through the mounted
    // router; this is the cheap guard against it regressing.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'dataRoomRoutes.js'),
      'utf8'
    );

    expect(src).toMatch(/const DataRoom = require\(['"]\.\.\/\.\.\/models\/DataRoom['"]\)/);
    expect(src).toContain('DataRoom.findByDataRoomId');
  });

  it('stays greppable — no NUL bytes', () => {
    const fs = require('fs');
    const path = require('path');

    for (const rel of ['routes/v1/dataRoomRoutes.js', 'controllers/dataRoomController.js']) {
      expect(fs.readFileSync(path.join(__dirname, '..', '..', rel)).includes(0)).toBe(false);
    }
  });
});
