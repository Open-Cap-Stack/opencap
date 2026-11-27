'use strict';

/**
 * Issue #1878 — the two data-room handlers that reach a room BY ID with no
 * ownership check of any kind.
 *
 * WHAT WAS WRONG, AND WHY IT IS A SHARPER SHAPE THAN #1081
 *
 * #1081 found nine sites in this same file whose guard was *present but wrong*
 * in one clause (a trailing `role !== 'admin'` escape hatch). These two have
 * no guard at all:
 *
 *   getDiff        (#655, routes/v1/dataRoomRoutes.js:38)   — returns every
 *                  document's id, name and add/remove/modify timestamp.
 *   logLinkAccess  (#657, routes/v1/dataRoomRoutes.js:42)   — APPENDS a
 *                  caller-controlled entry to the room's accessLog.
 *
 * `DataRoom.findByDataRoomId` is `findOne({ dataRoomId })` with no company
 * term, and neither handler read `req.user.companyId` at all. The only gate
 * was `hasRole([... 'admin', 'founder', 'manager', 'service_provider'])`, which
 * proves the caller holds a privileged role at SOME company — and `admin` is
 * per-company in this product (#1007/#1008), so that is not an ownership
 * check. No middleware closes it either: `verifyCompanyAccess` cannot see
 * `req.params` at a global `app.use` mount (#1050/#1051), and neither request
 * carried a companyId in body or query for it to compare.
 *
 * THE ASYMMETRY THAT MADE THIS SURVIVE A SWEEP OF THE SAME FILE
 *
 * `getAccessLog` READS `accessLog` and carries the full #1081 guard. So the
 * product's own judgement is already that this array is admin-sensitive. The
 * handler that WRITES to it, added by the same issue and sitting one route
 * below it, had nothing. A sweep that checked the read came back clean, which
 * is why #1081 — a sweep of this exact file — did not find it.
 *
 * WHY logLinkAccess IS NOT JUST "ADD isCompanyScopeSatisfied"
 *
 * #657 built this endpoint for an external LINK RECIPIENT, who is by design
 * not a member of the owning company. Requiring company scope outright would
 * delete the feature rather than secure it. So the rule implemented is:
 *
 *     a VALID access token for THIS room, OR a company-scoped admin
 *
 * The token validator already existed (`DataRoom.validateAccessToken`) and
 * `validateExternalAccess`, two handlers up in the same file, already used it.
 * `logLinkAccess` took a parameter with the same name from the body and wrote
 * it verbatim into the field that answers "which share link was this access
 * through?" — never checking it. So an absent token and a forged token were
 * both accepted AND recorded as authoritative.
 *
 * The two harms this closes are about EVIDENCE, not confidentiality, which is
 * why the write matters more than the read:
 *
 *   FORGERY      `documentsViewed` and `ipAddress` were fully caller-chosen
 *                and the entry was unshifted to the FRONT, so it read as the
 *                most recent access. A company examining "who opened our
 *                diligence link and what did they read" in a dispute — the
 *                exact purpose #657 names — was shown fabricated rows
 *                indistinguishable from real ones.
 *
 *   DESTRUCTION  the handler read the whole array, prepended, and wrote it
 *                back with `$set`. No cap, no dedup, last-write-wins. A loop
 *                grew one row without bound and raced legitimate appends away.
 *
 * Note the handler's `catch` still answers 200 on a failed persist, so neither
 * an attacker nor the owner could distinguish a landed write from a dropped
 * one. That is unchanged here (it is a separate availability question), but it
 * is why the refusal must happen BEFORE the write is attempted rather than
 * being inferred from the response.
 *
 * WHY NO TEST CAUGHT EITHER
 *
 * `tests/unit/controllers/dataRoomDiff.test.js` builds its caller as
 * `role: 'admin'` and asserts only the diff arithmetic — bucketing and date
 * handling. It never varies the caller's company, so it passes identically
 * whether the guard is present or absent. The #657 access-log tests are the
 * same shape for `logLinkAccess`: they assert an entry lands, not whose room
 * it lands in. Both suites are correct about what they test; the defect is
 * only visible on an axis neither has.
 *
 * THE POSITIVE CASES ARE NOT DECORATION. A guard that refuses everyone passes
 * every negative assertion above, and #1825's lesson is that an unfailable
 * positive path is how that ships. So every refusal below is paired with a
 * grant, and `getDiff`'s ACL case specifically pins that an invited external
 * reviewer still works — the thing `canViewDataRoom`'s own comment
 * (dataRoomController.js:224-229) warns would be silently revoked by
 * collapsing it into a bare company comparison.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/DataRoom', () => ({
  findByDataRoomId: jest.fn(),
  hasPermission: jest.fn(),
  validateAccessToken: jest.fn(),
  updateOne: jest.fn(),
}));

const DataRoom = require('../../models/DataRoom');
const controller = require('../../controllers/dataRoomController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

// `ownerCompany`, not `companyId` — the #970 alias that data_rooms actually
// carry their tenancy under. A fix comparing `companyId` directly would refuse
// the legitimate owner, which the positive cases below would catch.
const VICTIM_ROOM = {
  dataRoomId: 'dr-victim',
  name: 'VICTIM_ROOM_MARKER',
  ownerCompany: VICTIM_CO,
  status: 'active',
  accessLog: [{ accessId: 'al_real', marker: 'VICTIM_ACCESS_MARKER' }],
  documents: [
    {
      documentId: 'doc-term-sheet',
      name: 'SECRET_TERM_SHEET_MARKER.pdf',
      addedAt: '2026-03-01T00:00:00.000Z',
    },
    {
      documentId: 'doc-pulled',
      name: 'SECRET_WITHDRAWN_MARKER.pdf',
      addedAt: '2026-01-01T00:00:00.000Z',
      removedAt: '2026-03-05T00:00:00.000Z',
    },
    {
      documentId: 'doc-revised',
      name: 'SECRET_REVISED_MARKER.pdf',
      addedAt: '2026-01-01T00:00:00.000Z',
      modifiedAt: '2026-03-07T00:00:00.000Z',
    },
  ],
};

const WINDOW = { from: '2026-02-01T00:00:00.000Z', to: '2026-04-01T00:00:00.000Z' };

const ADMIN_OTHER_CO = { userId: 'atk', role: 'admin', companyId: ATTACKER_CO };
const FOUNDER_OTHER_CO = { userId: 'atk2', role: 'founder', companyId: ATTACKER_CO };
const MANAGER_OTHER_CO = { userId: 'atk3', role: 'manager', companyId: ATTACKER_CO };
const SP_OTHER_CO = { userId: 'atk4', role: 'service_provider', companyId: ATTACKER_CO };
const NO_COMPANY = { userId: 'atk5', role: 'manager' };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };
const OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user, ip: '10.0.0.1' }, res);
  return res;
};

const SECRET_MARKERS = [
  'SECRET_TERM_SHEET_MARKER',
  'SECRET_WITHDRAWN_MARKER',
  'SECRET_REVISED_MARKER',
];

beforeEach(() => {
  jest.resetAllMocks();
  DataRoom.findByDataRoomId.mockResolvedValue(VICTIM_ROOM);
  // No per-room permission: the per-room ACL is a separate, legitimate path
  // and these tests isolate the MISSING ownership check, not the ACL.
  DataRoom.hasPermission.mockReturnValue(false);
  // No valid link either, unless a test says otherwise.
  DataRoom.validateAccessToken.mockResolvedValue(false);
  DataRoom.updateOne.mockResolvedValue({});
});

// ---------------------------------------------------------------------------
// Bug 2 — getDiff: cross-tenant document inventory
// ---------------------------------------------------------------------------

describe('#1878 getDiff — refuses a caller who does not own the room', () => {
  it.each([
    ['plain admin at another company', ADMIN_OTHER_CO],
    ['founder at another company', FOUNDER_OTHER_CO],
    ['manager at another company', MANAGER_OTHER_CO],
    ['service_provider at another company', SP_OTHER_CO],
    ['privileged caller with no company at all', NO_COMPANY],
  ])('%s gets 403 and none of the document names', async (_label, user) => {
    const res = await call('getDiff', user, { params: { id: 'dr-victim' }, query: WINDOW });

    expect(res.statusCode).toBe(403);
    // The leak is the document NAMES and ids, so assert on those rather than
    // on the status alone — a handler could refuse and still have echoed them.
    const serialized = JSON.stringify(res.body);
    for (const marker of SECRET_MARKERS) {
      expect(serialized).not.toContain(marker);
    }
    expect(serialized).not.toContain('doc-term-sheet');
  });

  it('refuses before reading the documents, not after', async () => {
    // The refusal must not be a filter applied to an already-computed diff:
    // the summary string alone discloses HOW MANY documents changed, which is
    // the fundraising-readiness signal #1048 names.
    const res = await call('getDiff', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, query: WINDOW,
    });

    expect(res.statusCode).toBe(403);
    expect(res.body).not.toHaveProperty('summary');
    expect(res.body).not.toHaveProperty('added');
  });

  it('still serves the OWNING company its own diff', async () => {
    const res = await call('getDiff', OWNER, { params: { id: 'dr-victim' }, query: WINDOW });

    expect(res.statusCode).toBe(200);
    // Not just "not 403" — the real payload, so a guard that refused everyone
    // could not pass this.
    expect(res.body.added.map((d) => d.documentId)).toEqual(['doc-term-sheet']);
    expect(res.body.removed.map((d) => d.documentId)).toEqual(['doc-pulled']);
    expect(res.body.modified.map((d) => d.documentId)).toEqual(['doc-revised']);
  });

  it('still serves a platform operator across companies', async () => {
    const res = await call('getDiff', PLATFORM, { params: { id: 'dr-victim' }, query: WINDOW });

    expect(res.statusCode).toBe(200);
    expect(res.body.added).toHaveLength(1);
  });

  it('still serves an INVITED external reviewer who holds a per-room view ACL', async () => {
    // This is the case `canViewDataRoom`'s comment warns a bare company
    // comparison would silently revoke. The reviewer is at another company by
    // construction — that is what makes them external.
    DataRoom.hasPermission.mockImplementation((_room, uid, perm) => uid === 'atk' && perm === 'view');

    const res = await call('getDiff', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, query: WINDOW,
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.added).toHaveLength(1);
  });

  it('still validates its query params before anything else', async () => {
    // A guard inserted in the wrong place would turn a 400 into a 403 and make
    // a missing-parameter bug look like a permissions problem.
    const res = await call('getDiff', OWNER, { params: { id: 'dr-victim' }, query: {} });

    expect(res.statusCode).toBe(400);
  });

  it('a nonexistent room is still 404, not 403', async () => {
    DataRoom.findByDataRoomId.mockResolvedValue(null);

    const res = await call('getDiff', OWNER, { params: { id: 'dr-nope' }, query: WINDOW });

    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Bug 1 — logLinkAccess: cross-tenant audit-log forgery
// ---------------------------------------------------------------------------

describe('#1878 logLinkAccess — refuses an unauthorised append', () => {
  const FORGED = {
    token: 'tok-i-made-up',
    documentsViewed: ['FORGED_VIEW_MARKER'],
    ipAddress: '203.0.113.9',
  };

  it.each([
    ['plain admin at another company', ADMIN_OTHER_CO],
    ['founder at another company', FOUNDER_OTHER_CO],
    ['manager at another company', MANAGER_OTHER_CO],
    ['service_provider at another company', SP_OTHER_CO],
    ['privileged caller with no company at all', NO_COMPANY],
  ])('%s gets 403 and NOTHING is written', async (_label, user) => {
    const res = await call('logLinkAccess', user, { params: { id: 'dr-victim' }, body: FORGED });

    expect(res.statusCode).toBe(403);
    // The assertion that matters: the write did not happen. A 403 with the
    // append already persisted would be the same bug wearing a status code.
    expect(DataRoom.updateOne).not.toHaveBeenCalled();
  });

  it('refuses an INVALID token even from a caller presenting one', async () => {
    // The old handler recorded `token` verbatim without ever validating it, so
    // a forged link id became the authoritative answer to "which link was
    // used?". validateAccessToken already existed and validateExternalAccess
    // two handlers up already used it.
    DataRoom.validateAccessToken.mockResolvedValue(false);

    const res = await call('logLinkAccess', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, body: FORGED,
    });

    expect(res.statusCode).toBe(403);
    expect(DataRoom.updateOne).not.toHaveBeenCalled();
  });

  it('refuses an ABSENT token rather than recording null as authoritative', async () => {
    const res = await call('logLinkAccess', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, body: { documentsViewed: ['x'] },
    });

    expect(res.statusCode).toBe(403);
    expect(DataRoom.updateOne).not.toHaveBeenCalled();
    // And it must not have burned a validator call on an absent token.
    expect(DataRoom.validateAccessToken).not.toHaveBeenCalled();
  });

  it('validates the token against THIS room, not any room', async () => {
    // A validator called with the wrong room id would accept a token minted
    // for the attacker's OWN room as authority over the victim's — the #979
    // "an id you hold is not an entitlement" shape.
    DataRoom.validateAccessToken.mockResolvedValue(true);

    await call('logLinkAccess', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, body: FORGED,
    });

    expect(DataRoom.validateAccessToken).toHaveBeenCalledWith('dr-victim', 'tok-i-made-up');
  });

  it('ACCEPTS a genuine link recipient holding a valid token for this room', async () => {
    // The #657 feature itself. This caller is at another company and holds no
    // room ACL — that is exactly what an external recipient looks like — so a
    // company-scope-only fix would have deleted the feature.
    DataRoom.validateAccessToken.mockResolvedValue(true);

    const res = await call('logLinkAccess', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, body: FORGED,
    });

    expect(res.statusCode).toBe(200);
    expect(DataRoom.updateOne).toHaveBeenCalled();
  });

  it('preserves the existing log when a legitimate entry is appended', async () => {
    // The handler rewrites the WHOLE array with $set, so a fix that reordered
    // the guard could easily drop history. Pin that it does not.
    DataRoom.validateAccessToken.mockResolvedValue(true);

    await call('logLinkAccess', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, body: FORGED,
    });

    const [, update] = DataRoom.updateOne.mock.calls[0];
    const written = update.$set.accessLog;
    expect(written).toHaveLength(2);
    expect(written[1].marker).toBe('VICTIM_ACCESS_MARKER');
  });

  it('ACCEPTS the owning company without requiring a token', async () => {
    // An owner reviewing their own room is not a link recipient and has no
    // token to present.
    const res = await call('logLinkAccess', OWNER, {
      params: { id: 'dr-victim' }, body: { documentsViewed: ['own-review'] },
    });

    expect(res.statusCode).toBe(200);
    expect(DataRoom.updateOne).toHaveBeenCalled();
  });

  it('ACCEPTS a platform operator', async () => {
    const res = await call('logLinkAccess', PLATFORM, {
      params: { id: 'dr-victim' }, body: { documentsViewed: ['ops'] },
    });

    expect(res.statusCode).toBe(200);
  });

  it('ACCEPTS a caller holding the per-room admin ACL', async () => {
    // Matches getAccessLog's rule at :595, which is the read side of this same
    // array — two rules over one resource is how they drift apart (#1130).
    DataRoom.hasPermission.mockImplementation((_r, uid, perm) => uid === 'atk' && perm === 'admin');

    const res = await call('logLinkAccess', ADMIN_OTHER_CO, {
      params: { id: 'dr-victim' }, body: { documentsViewed: ['acl'] },
    });

    expect(res.statusCode).toBe(200);
  });

  it('a nonexistent room is still 404, not 403', async () => {
    DataRoom.findByDataRoomId.mockResolvedValue(null);

    const res = await call('logLinkAccess', OWNER, { params: { id: 'dr-nope' }, body: {} });

    expect(res.statusCode).toBe(404);
    expect(DataRoom.updateOne).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The write side of accessLog must be at least as strict as the read side
// ---------------------------------------------------------------------------

describe('#1878 the accessLog read and write agree on who is authorised', () => {
  it('nobody refused by getAccessLog can append through logLinkAccess', async () => {
    // This is the invariant whose absence WAS the bug: getAccessLog carried
    // the full #1081 guard and logLinkAccess carried none, so a sweep of the
    // read came back clean. Asserted as a property over the same callers
    // rather than as two independent status codes, so it cannot be satisfied
    // by one side being fixed alone.
    const callers = [ADMIN_OTHER_CO, FOUNDER_OTHER_CO, MANAGER_OTHER_CO, SP_OTHER_CO, NO_COMPANY];

    for (const user of callers) {
      jest.clearAllMocks();
      DataRoom.findByDataRoomId.mockResolvedValue(VICTIM_ROOM);
      DataRoom.hasPermission.mockReturnValue(false);
      DataRoom.validateAccessToken.mockResolvedValue(false);
      DataRoom.updateOne.mockResolvedValue({});

      const read = await call('getAccessLog', user, { params: { id: 'dr-victim' } });
      const write = await call('logLinkAccess', user, {
        params: { id: 'dr-victim' }, body: { token: 'x', documentsViewed: ['y'] },
      });

      expect(read.statusCode).toBe(403);
      expect(write.statusCode).toBe(403);
      expect(DataRoom.updateOne).not.toHaveBeenCalled();
    }
  });
});
