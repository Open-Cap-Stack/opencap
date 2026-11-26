/**
 * opencap-frontend#267 / saas-backend#752: LPs get no in-app notifications for
 * SPV lifecycle events, and the `investor` role cannot read notifications at
 * all.
 *
 * WHAT ALREADY EXISTED (verified before building, so this does not duplicate it)
 *
 *   - 6 SPV lifecycle email templates in services/emailService.js, and 5 of the
 *     6 are genuinely wired to real events: sendSPVInvite (SPVInvestor:238),
 *     sendSPVCommitmentConfirmed (:948), sendSPVWireInstructions
 *     (SPVWire:209), sendSPVWireReceived (:395), sendSPVStatusChange
 *     (SPV.js:1205, via notifyLPsOfStatusChange).
 *   - sendSPVCapitalCall is a complete template with NO caller and no route —
 *     the one dead one.
 *
 * So the email half of #267 is largely built. The gaps are the other two
 * bullets of that issue: "no in-app notifications for investors" and "no
 * capital call notices".
 *
 * THE TRAP THIS AVOIDS
 *
 * The obvious fix for "investor cannot read notifications" is to add
 * `investor` to routes/v1/notificationRoutes.js's hasRole list. That ALONE
 * returns nothing, and would ship a visibly-empty notification centre:
 * buildNotificationFilter scopes by company, and for a caller with no
 * companyId it deliberately sets
 *
 *     filter.companyId = '__no_company_scope__'
 *
 * so the query cannot match any row. An LP is by definition at a different
 * company from the SPV sponsor — or, since #851, at none — so company is the
 * wrong axis for them entirely. It is the same trap #896 fell into on
 * /documents, and #1393's `stakeholderId` dead end.
 *
 * An LP's notifications are scoped by RECIPIENT IDENTITY instead, which the
 * model already supports (`recipient` is a required field, and
 * models/Notification.js has findByRecipient).
 */

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  count: jest.fn().mockResolvedValue(0),
  create: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../services/emailService', () => ({
  sendSPVInvite: jest.fn().mockResolvedValue(undefined),
  sendSPVCommitmentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendSPVWireInstructions: jest.fn().mockResolvedValue(undefined),
  sendSPVWireReceived: jest.fn().mockResolvedValue(undefined),
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
  sendSPVCapitalCall: jest.fn().mockResolvedValue(undefined),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const notificationController = require('../../controllers/Notification');

const SPONSOR = 'comp_sponsor';

/** A self-registered LP: role investor, NO companyId (#851). */
const LP = {
  userId: 'u_lp_1', id: 'u_lp_1', _id: 'u_lp_1',
  role: 'investor', email: 'lp@fundco.example', name: 'Fund Co',
};

/** An LP who has a company of their own — their investment firm. */
const LP_WITH_COMPANY = { ...LP, userId: 'u_lp_2', companyId: 'comp_lp_firm' };

const STAFF = {
  userId: 'u_staff', id: 'u_staff', role: 'founder',
  email: 'f@sponsor.example', companyId: SPONSOR,
};

const ROWS = [
  { notificationId: 'n1', recipient: 'u_lp_1', companyId: SPONSOR, title: 'SPV now raising', message: 'Growth Fund I is raising', notificationType: 'system', isRead: false, Timestamp: '2026-11-26T20:00:00Z' },
  { notificationId: 'n2', recipient: 'u_lp_1', companyId: SPONSOR, title: 'Wire instructions ready', message: 'Fund your commitment', notificationType: 'system', isRead: false, Timestamp: '2026-11-26T21:00:00Z' },
  // Another LP's notification on the same SPV — must never be returned.
  { notificationId: 'n3', recipient: 'u_other_lp', companyId: SPONSOR, title: 'SPV now raising', message: '...', notificationType: 'system', isRead: false, Timestamp: '2026-11-26T20:00:00Z' },
  // A staff notification at the sponsor company.
  { notificationId: 'n4', recipient: 'u_staff', companyId: SPONSOR, title: 'New commitment', message: '...', notificationType: 'system', isRead: false, Timestamp: '2026-11-26T20:30:00Z' },
];

function mockReqRes(user, query = {}) {
  return {
    req: { params: {}, body: {}, query, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0][0];
const idsOf = (res) => {
  const b = bodyOf(res);
  const list = b.notifications || b.data?.notifications || b.data || [];
  return (Array.isArray(list) ? list : []).map((n) => n.notificationId).sort();
};

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.count.mockResolvedValue(0);
  // The adapter mock honours ONE equality key, as ZeroDB does. A mock that
  // ignored the filter would hide the scoping defect entirely.
  databaseAdapter.find.mockImplementation(async (model, filter) => {
    if (model !== 'Notification') return [];
    return ROWS.filter((r) => {
      if (filter?.recipient !== undefined) return r.recipient === filter.recipient;
      if (filter?.companyId !== undefined) return r.companyId === filter.companyId;
      return true;
    });
  });
});

describe('#267 an investor must be able to read their OWN notifications', () => {
  it('returns the LP\'s notifications rather than an empty list', async () => {
    // THE BUG: pre-fix a company-less caller got
    // filter.companyId = '__no_company_scope__', which matches nothing — a
    // visibly-empty notification centre.
    const { req, res } = mockReqRes(LP);
    await notificationController.getNotifications(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(idsOf(res)).toEqual(['n1', 'n2']);
  });

  it('scopes an LP by recipient, not by company', async () => {
    const { req, res } = mockReqRes(LP);
    await notificationController.getNotifications(req, res);

    const [, filter] = databaseAdapter.find.mock.calls[0];
    expect(filter.recipient).toBe('u_lp_1');
    expect(filter.companyId).toBeUndefined();
  });

  it('works for an LP who DOES have a company of their own', async () => {
    // Scoping such a caller by their own company would return nothing: the
    // rows carry the SPONSOR's company. Recipient is the right axis either way.
    databaseAdapter.find.mockImplementation(async (model, filter) => {
      if (model !== 'Notification') return [];
      return [{ notificationId: 'n9', recipient: 'u_lp_2', companyId: SPONSOR, title: 'x', message: 'y', notificationType: 'system', isRead: false, Timestamp: '2026-11-26T20:00:00Z' }]
        .filter((r) => filter?.recipient === undefined || r.recipient === filter.recipient);
    });

    const { req, res } = mockReqRes(LP_WITH_COMPANY);
    await notificationController.getNotifications(req, res);

    expect(idsOf(res)).toEqual(['n9']);
  });
});

describe('#267 an investor must NOT read anyone else\'s notifications', () => {
  it('excludes another LP\'s rows on the same SPV', async () => {
    const { req, res } = mockReqRes(LP);
    await notificationController.getNotifications(req, res);

    expect(idsOf(res)).not.toContain('n3');
  });

  it('excludes the sponsor\'s own staff notifications', async () => {
    const { req, res } = mockReqRes(LP);
    await notificationController.getNotifications(req, res);

    expect(idsOf(res)).not.toContain('n4');
  });

  it('ignores a client-supplied recipient naming someone else', async () => {
    // The whole attack. An investor must not be able to read another user's
    // notification feed by asking for it.
    const { req, res } = mockReqRes(LP, { recipient: 'u_other_lp' });
    await notificationController.getNotifications(req, res);

    const [, filter] = databaseAdapter.find.mock.calls[0];
    expect(filter.recipient).toBe('u_lp_1');
    expect(idsOf(res)).not.toContain('n3');
  });

  it('ignores a client-supplied companyId from an investor', async () => {
    const { req, res } = mockReqRes(LP, { companyId: SPONSOR });
    await notificationController.getNotifications(req, res);

    const [, filter] = databaseAdapter.find.mock.calls[0];
    expect(filter.companyId).toBeUndefined();
    expect(idsOf(res)).toEqual(['n1', 'n2']);
  });

  it('refuses an investor with no resolvable identity', async () => {
    const { req, res } = mockReqRes({ role: 'investor' });
    await notificationController.getNotifications(req, res);

    // Must not fall through to an unfiltered read.
    const calls = databaseAdapter.find.mock.calls.filter((c) => c[0] === 'Notification');
    for (const [, filter] of calls) {
      expect(filter.recipient === undefined && filter.companyId === undefined).toBe(false);
    }
    expect(idsOf(res)).toEqual([]);
  });
});

describe('#267 an investor must be able to read ONE of their own by id', () => {
  // getNotificationById gates on isCompanyScopeSatisfied, which an LP can
  // never satisfy — so adding `investor` to that route without this change
  // would be a guaranteed 404 on a row that genuinely belongs to them.
  beforeEach(() => {
    databaseAdapter.findById = jest.fn(async (model, id) =>
      ROWS.find((r) => r.notificationId === id) || null);
  });

  it('serves a notification addressed to the caller', async () => {
    const { req, res } = mockReqRes(LP);
    req.params.id = 'n1';
    await notificationController.getNotificationById(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res).notification.notificationId).toBe('n1');
  });

  it('404s another LP\'s notification', async () => {
    const { req, res } = mockReqRes(LP);
    req.params.id = 'n3';
    await notificationController.getNotificationById(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('404s a sponsor staff notification', async () => {
    const { req, res } = mockReqRes(LP);
    req.params.id = 'n4';
    await notificationController.getNotificationById(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('#267 an investor must be able to clear their OWN unread badge', () => {
  beforeEach(() => {
    databaseAdapter.findById = jest.fn(async (model, id) =>
      ROWS.find((r) => r.notificationId === id) || null);
    databaseAdapter.findByIdAndUpdate = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    databaseAdapter.update = jest.fn().mockResolvedValue({ modifiedCount: 2 });
  });

  it('marks their own ids read', async () => {
    const { req, res } = mockReqRes(LP);
    req.body = { notificationIds: ['n1', 'n2'] };
    await notificationController.markNotificationsRead(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledTimes(2);
  });

  it('skips another LP\'s id in a mixed batch rather than writing it', async () => {
    const { req, res } = mockReqRes(LP);
    req.body = { notificationIds: ['n1', 'n3'] };
    await notificationController.markNotificationsRead(req, res);

    const written = databaseAdapter.findByIdAndUpdate.mock.calls.map((c) => c[1]);
    expect(written).toContain('n1');
    expect(written).not.toContain('n3');
  });

  it('markAll clears only the caller\'s own, never a whole company', async () => {
    // markAll previously required a company scope and 403'd without one. For
    // an LP it must scope by recipient — and must NOT become a mass write
    // across the sponsor's company, which is what a companyId scope would do
    // if one were somehow resolvable for them.
    const { req, res } = mockReqRes(LP);
    req.body = { markAll: true };
    await notificationController.markNotificationsRead(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [, filter] = databaseAdapter.update.mock.calls[0];
    expect(filter.recipient).toBe('u_lp_1');
    expect(filter.companyId).toBeUndefined();
  });

  it('markAll still refuses an investor with no resolvable identity', async () => {
    const { req, res } = mockReqRes({ role: 'investor' });
    req.body = { markAll: true };
    await notificationController.markNotificationsRead(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.update).not.toHaveBeenCalled();
  });

  it('markAll still scopes STAFF by company, not recipient', async () => {
    const { req, res } = mockReqRes(STAFF);
    req.body = { markAll: true };
    await notificationController.markNotificationsRead(req, res);

    const [, filter] = databaseAdapter.update.mock.calls[0];
    expect(filter.companyId).toBe(SPONSOR);
    expect(filter.recipient).toBeUndefined();
  });

  it('markAll still 403s a scopeless non-investor', async () => {
    const { req, res } = mockReqRes({ userId: 'u_x', role: 'manager' });
    req.body = { markAll: true };
    await notificationController.markNotificationsRead(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(databaseAdapter.update).not.toHaveBeenCalled();
  });
});

describe('#267 staff behaviour must be unchanged', () => {
  // The whole risk of this change is altering the staff path while adding the
  // investor one. Staff stay company-scoped exactly as before.
  it('still scopes staff by company, not by recipient', async () => {
    const { req, res } = mockReqRes(STAFF);
    await notificationController.getNotifications(req, res);

    const [, filter] = databaseAdapter.find.mock.calls[0];
    expect(filter.companyId).toBe(SPONSOR);
    expect(filter.recipient).toBeUndefined();
  });

  it('still returns every notification in the staff caller\'s company', async () => {
    const { req, res } = mockReqRes(STAFF);
    await notificationController.getNotifications(req, res);

    expect(idsOf(res)).toEqual(['n1', 'n2', 'n3', 'n4']);
  });

  it('still blocks a scopeless non-investor caller from reading everything', async () => {
    const { req, res } = mockReqRes({ userId: 'u_x', role: 'manager', email: 'm@x.example' });
    await notificationController.getNotifications(req, res);

    const [, filter] = databaseAdapter.find.mock.calls[0];
    expect(filter.companyId).toBe('__no_company_scope__');
  });
});

describe('#267 route wiring', () => {
  const routesSource = require('fs').readFileSync(
    require('path').join(__dirname, '../../routes/v1/notificationRoutes.js'),
    'utf8'
  );

  it('the list route admits the investor role', () => {
    const m = routesSource.match(/router\.get\('\/'[\s\S]{0,200}?\)/);
    expect(m).toBeTruthy();
    expect(m[0]).toContain("'investor'");
  });

  it('mark-read admits the investor role, so an LP can clear their own', () => {
    const m = routesSource.match(/router\.post\('\/mark-read'[\s\S]{0,200}?\)/);
    expect(m).toBeTruthy();
    expect(m[0]).toContain("'investor'");
  });

  it('does NOT admit the investor role on create', () => {
    // An LP must not be able to manufacture notifications for other users.
    const m = routesSource.match(/router\.post\('\/'[\s\S]{0,200}?\)/);
    expect(m).toBeTruthy();
    expect(m[0]).not.toContain("'investor'");
  });

  it('does NOT admit the investor role on delete', () => {
    const m = routesSource.match(/router\.delete\('\/:id'[\s\S]{0,200}?\)/);
    expect(m).toBeTruthy();
    expect(m[0]).not.toContain("'investor'");
  });
});
