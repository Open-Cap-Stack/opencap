/**
 * opencap-frontend#267 / #752, second half: SPV lifecycle events must create
 * IN-APP notifications for LPs, not only emails.
 *
 * `notifyLPsOfStatusChange` (controllers/SPV.js) already emails every real LP
 * on a status transition and is well-built — it skips non-notifiable internal
 * statuses, skips `@invite.invalid` placeholder rows, skips declined LPs, and
 * never throws. #267's remaining asks are "no in-app notifications for
 * investors" and the Timeline being founder-only.
 *
 * So this extends that one loop rather than adding a second notification path.
 * Everything the email loop already decided about WHO should hear about a
 * transition is reused — duplicating that judgement is how the two diverge.
 */

jest.mock('../../../models/SPV', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findBySPVID: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  normalizeStatus: jest.fn((s) => s),
  normalizeSpvType: jest.fn((t) => t || 'fund_lead'),
  // The real model gates each edge; these tests are about what happens AFTER
  // a valid transition, so every edge is allowed here.
  validateTransition: jest.fn(() => ({ valid: true })),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  VALID_SPV_TYPES: ['fund_lead', 'founder_self_raise', 'syndicate_lead'],
  REQUIRED_STEPS_FOR_REVIEW: [],
}));

jest.mock('../../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findBySPV: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: {
    isValidStatus: (s) => ['invited', 'applied', 'committed', 'wired', 'declined'].includes(s),
    isValidEmail: (e) => /.+@.+\..+/.test(e),
  },
}));

jest.mock('../../../services/emailService', () => ({
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
  sendSPVInvite: jest.fn().mockResolvedValue(undefined),
  sendSPVCommitmentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendSPVWireInstructions: jest.fn().mockResolvedValue(undefined),
  sendSPVWireReceived: jest.fn().mockResolvedValue(undefined),
  sendSPVCapitalCall: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn().mockResolvedValue({}),
  update: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
  count: jest.fn().mockResolvedValue(0),
}));

const SPV = require('../../../models/SPV');
const SPVInvestor = require('../../../models/SPVInvestor');
const emailService = require('../../../services/emailService');
const databaseAdapter = require('../../../services/databaseAdapter');
const controller = require('../../../controllers/SPV');

const SPV_ID = 'spv_9a097271-4df9-4cf1-8efa-889fa7411a60';
const SPONSOR = 'comp_sponsor';

const SPV_ROW = {
  SPVID: SPV_ID, Name: 'Growth Fund I', ParentCompanyID: SPONSOR,
  Status: 'raising', spvType: 'fund_lead',
};

const LPS = [
  { _id: 'lp1', spvId: SPV_ID, email: 'a@lp.example', name: 'LP A', userId: 'u_a', status: 'committed' },
  { _id: 'lp2', spvId: SPV_ID, email: 'b@lp.example', name: 'LP B', userId: 'u_b', status: 'wired' },
  // Placeholder anchoring an unclaimed invite token — not a person.
  { _id: 'lp3', spvId: SPV_ID, email: 'tok@invite.invalid', name: null, status: 'invited' },
  // Opted out of the deal.
  { _id: 'lp4', spvId: SPV_ID, email: 'd@lp.example', name: 'LP D', userId: 'u_d', status: 'declined' },
];

const notificationsCreated = () =>
  databaseAdapter.create.mock.calls
    .filter((c) => c[0] === 'Notification')
    .map((c) => c[1]);

function mockReqRes(body, user) {
  return {
    req: { params: { id: SPV_ID }, body, query: {}, user, originalUrl: `/api/v1/spv/${SPV_ID}/status` },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

/**
 * `admin`, not `founder`: the real per-edge guard for raising -> closing is
 * "admin or the fund lead" (controllers/SPV.js), so a plain founder 403s
 * before the notify step is ever reached. Discovered by probing the real
 * handler rather than assuming — a `founder` fixture made every assertion here
 * fail for a reason that had nothing to do with notifications.
 *
 * `admin` is company-scoped since #1007/#1008, so this is still a caller
 * confined to the sponsor company, not a platform role.
 */
const STAFF = {
  userId: 'u_admin', id: 'u_admin', role: 'admin',
  email: 'a@sponsor.example', companyId: SPONSOR, name: 'Sponsor Admin',
};

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findBySPVID.mockResolvedValue({ ...SPV_ROW });
  SPV.findOne.mockResolvedValue({ ...SPV_ROW });
  SPV.findById.mockResolvedValue(null);
  SPV.findOneAndUpdate.mockImplementation(async (_f, u) => ({ ...SPV_ROW, ...(u.$set || u) }));
  SPV.findByIdAndUpdate.mockImplementation(async (_i, u) => ({ ...SPV_ROW, ...(u.$set || u) }));
  SPVInvestor.find.mockResolvedValue(LPS.map((l) => ({ ...l })));
  SPVInvestor.findBySPV.mockResolvedValue(LPS.map((l) => ({ ...l })));
  databaseAdapter.create.mockResolvedValue({});
});

describe('#267 a status transition creates in-app notifications for real LPs', () => {
  it('creates one notification per notifiable LP', async () => {
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    const created = notificationsCreated();
    // LP A and LP B only: the @invite.invalid placeholder and the declined LP
    // are excluded by the same rules the email loop already applies.
    expect(created).toHaveLength(2);
  });

  it('addresses each notification to the LP, not to the founder', async () => {
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    const recipients = notificationsCreated().map((n) => n.recipient).sort();
    expect(recipients).toEqual(['u_a', 'u_b']);
  });

  it('skips the @invite.invalid placeholder row', async () => {
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    const serialised = JSON.stringify(notificationsCreated());
    expect(serialised).not.toContain('invite.invalid');
    expect(serialised).not.toContain('lp3');
  });

  it('skips an LP who declined', async () => {
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    expect(notificationsCreated().map((n) => n.recipient)).not.toContain('u_d');
  });

  it('names the SPV and the new status in the message', async () => {
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    const first = notificationsCreated()[0];
    expect(`${first.title} ${first.message}`).toContain('Growth Fund I');
    expect(`${first.title} ${first.message}`.toLowerCase()).toContain('closing');
  });

  it('carries the sponsor company and the spv id for filtering', async () => {
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    const first = notificationsCreated()[0];
    // companyId is the SPONSOR's, so the sponsor's own staff feed can show it
    // too; the LP reaches it by `recipient`, which is their axis (#267).
    expect(first.companyId).toBe(SPONSOR);
    expect(JSON.stringify(first)).toContain(SPV_ID);
  });

  it('satisfies the Notification model\'s required fields', async () => {
    // notificationId, notificationType, title, message, recipient, Timestamp
    // and UserInvolved are all required (models/Notification.js). A row
    // missing one would be rejected at write time and the LP would silently
    // get no notification.
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    for (const n of notificationsCreated()) {
      expect(n.notificationId).toBeTruthy();
      expect(n.notificationType).toBe('system');
      expect(n.title).toBeTruthy();
      expect(n.message).toBeTruthy();
      expect(n.recipient).toBeTruthy();
      expect(n.Timestamp).toBeTruthy();
      expect(n.UserInvolved).toBeTruthy();
      expect(n.isRead).toBe(false);
    }
  });

  it('still sends the emails — the in-app path is additive', async () => {
    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    expect(emailService.sendSPVStatusChange).toHaveBeenCalledTimes(2);
  });
});

describe('#2066 wound_up is announced to LPs', () => {
  it('emails each real LP when an SPV moves to wound_up', async () => {
    await controller._notifyLPsOfStatusChange({ ...SPV_ROW, Status: 'wound_up' }, 'wound_up');

    expect(emailService.sendSPVStatusChange).toHaveBeenCalledTimes(2);
    for (const [args] of emailService.sendSPVStatusChange.mock.calls) {
      expect(args.status).toBe('wound_up');
    }
    expect(notificationsCreated()).toHaveLength(2);
  });
});

describe('#267 internal pre-launch statuses must stay silent', () => {
  // 'draft' and 'in_review' are internal states an LP should not hear about.
  // The email loop already encodes that; the in-app path must not diverge.
  ['draft', 'in_review'].forEach((status) => {
    it(`creates no notification for '${status}'`, async () => {
      const { req, res } = mockReqRes({ status }, STAFF);
      await controller.transitionStatus(req, res);

      expect(notificationsCreated()).toHaveLength(0);
    });
  });
});

describe('#267 notification failures must not break the transition', () => {
  it('still answers 200 when a notification write fails', async () => {
    // The transition already succeeded by the time notifications are written.
    // Failing the request would tell the caller their status change did not
    // happen when it did — worse than a missing notification.
    databaseAdapter.create.mockRejectedValue(new Error('zerodb down'));

    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('one failed recipient does not stop the rest', async () => {
    let n = 0;
    databaseAdapter.create.mockImplementation(async (model) => {
      if (model !== 'Notification') return {};
      n += 1;
      if (n === 1) throw new Error('bad row');
      return {};
    });

    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(databaseAdapter.create.mock.calls.filter((c) => c[0] === 'Notification')).toHaveLength(2);
  });

  it('still answers 200 when the LP lookup itself fails', async () => {
    SPVInvestor.find.mockRejectedValue(new Error('zerodb down'));

    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('#267 an LP with no user account gets an email but no in-app row', () => {
  it('skips an LP row carrying no userId', async () => {
    // An invited LP who has not registered has an email but no account, so
    // there is no `recipient` to address an in-app notification to. Writing
    // one keyed on their email would create a row nobody can ever read.
    SPVInvestor.find.mockResolvedValue([
      { _id: 'lpx', spvId: SPV_ID, email: 'noaccount@lp.example', name: 'No Account', status: 'committed' },
    ]);

    const { req, res } = mockReqRes({ status: 'closing' }, STAFF);
    await controller.transitionStatus(req, res);

    expect(notificationsCreated()).toHaveLength(0);
    // The email still goes out — that is the channel that works for them.
    expect(emailService.sendSPVStatusChange).toHaveBeenCalledTimes(1);
  });
});
