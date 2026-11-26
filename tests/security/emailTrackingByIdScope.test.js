'use strict';

/**
 * emailTrackingController by-ID handlers — the gap #988's sweep left (#1078)
 *
 * WHY THIS EXISTS
 *
 * #988/#989 (PR #997) fixed `listEmailTracking` in this file and nothing else.
 * #1029 then fixed `getAnalytics`, #1028 `getEngagementReport`, #1150 the
 * bounced/suppressed lists — five passes over one file, each stopping at the
 * function boundary. The two by-ID handlers were never covered by any of them:
 *
 *   getEmailTracking             GET /api/v1/email-tracking/:id
 *   getEmailTrackingByMessageId  GET /api/v1/email-tracking/message/:messageId
 *
 * Neither compared anything to req.user.companyId. Not the override pattern
 * #988 corrected — nothing at all between the route param and the service call.
 *
 * WHAT LEAKS
 *
 * An EmailTracking row is recipient address, sender, subject, template id,
 * send/delivery timestamps and open/click engagement. That is the record of who
 * a company has been emailing and whether they engaged — investor updates,
 * board communications, fundraising outreach. The `/message/:messageId` variant
 * matters more than the opaque-id one: messageId is the PROVIDER's id, which
 * appears in email headers, so anyone who has ever received a message from a
 * tenant holds a valid lookup key for that tenant's record.
 *
 * Reachability: routes/v1/emailTrackingRoutes.js gates both with
 * hasRole(['super_admin','admin','founder','manager','service_provider']). Per
 * middleware/companyScope.js PLATFORM_ROLES only super_admin is platform-wide
 * (#1007/#1008), so the other four are ordinary per-company callers.
 *
 * WHY 404 AND NOT 403
 *
 * Anti-enumeration. Both lookup keys are guessable-ish (a messageId is
 * externally visible), so a distinguishable 403 would confirm which ids name
 * real records somewhere on the platform. Absent and not-yours are deliberately
 * indistinguishable, which is why this uses isCompanyScopeSatisfied — the
 * decision without the response, which #984 split out for exactly this case —
 * rather than assertCompanyOwnership's 403.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * Every denial case is paired with a positive control on the SAME handler: the
 * caller's own record must still be served, and super_admin must still cross.
 * A fix that simply 404'd everything would fail those. The untenanted-row case
 * asserts the #970 deny rather than assuming it.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const OWN = 'company-attacker';
const VICTIM = 'company-victim';

jest.mock('../../services/emailTrackingService', () => ({
  getEmailRecord: jest.fn(),
  getEmailRecordByMessageId: jest.fn(),
  listEmailRecords: jest.fn().mockResolvedValue({ records: [], total: 0 }),
  createEmailRecord: jest.fn(),
  getAnalytics: jest.fn().mockResolvedValue({}),
  getEngagementReport: jest.fn().mockResolvedValue({}),
  getBouncedEmails: jest.fn().mockResolvedValue([]),
  getSuppressedEmails: jest.fn().mockResolvedValue([]),
  isEmailSuppressed: jest.fn().mockResolvedValue(false),
  removeSuppression: jest.fn(),
  recordOpen: jest.fn().mockResolvedValue({}),
  recordClick: jest.fn().mockResolvedValue({}),
  processWebhook: jest.fn().mockResolvedValue({ processed: true }),
}));

const emailTrackingService = require('../../services/emailTrackingService');
const controller = require('../../controllers/emailTrackingController');

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function req(role, { params = {}, query = {}, body = {} } = {}) {
  return { user: { _id: 'u-1', role, companyId: OWN }, params, query, body };
}

/** The victim's tracking row, with the fields that actually matter if leaked. */
const victimRecord = {
  row_id: 'row-victim',
  trackingId: 'TRK-VICTIM',
  messageId: 'msg-victim-abc123',
  companyId: VICTIM,
  recipientEmail: 'lp@victim-investor.example',
  senderEmail: 'founder@victim.example',
  subject: 'Series B term sheet',
  openCount: 3,
};

const ownRecord = {
  row_id: 'row-own',
  trackingId: 'TRK-OWN',
  messageId: 'msg-own-def456',
  companyId: OWN,
  recipientEmail: 'lp@my-investor.example',
  subject: 'Our update',
};

const PER_COMPANY_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

describe('#1078 getEmailTracking (:id) must be company-scoped', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(PER_COMPANY_ROLES)('denies a %s reading another company\'s record', async (role) => {
    emailTrackingService.getEmailRecord.mockResolvedValue(victimRecord);
    const res = makeRes();

    await controller.getEmailTracking(req(role, { params: { id: 'row-victim' } }), res);

    // 404, not 403 — a distinguishable 403 would confirm the id names a real
    // record somewhere on the platform.
    expect(res.status).toHaveBeenCalledWith(404);

    // The decisive check: none of the leaked fields reached the response body.
    const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
    expect(body).not.toContain('victim-investor.example');
    expect(body).not.toContain('Series B term sheet');
    expect(body).not.toContain(VICTIM);
  });

  it('still serves the caller their OWN record', async () => {
    emailTrackingService.getEmailRecord.mockResolvedValue(ownRecord);
    const res = makeRes();

    await controller.getEmailTracking(req('manager', { params: { id: 'row-own' } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({ companyId: OWN });
  });

  it('lets super_admin through, since only super_admin is platform-wide', async () => {
    emailTrackingService.getEmailRecord.mockResolvedValue(victimRecord);
    const res = makeRes();

    await controller.getEmailTracking(req('super_admin', { params: { id: 'row-victim' } }), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('still 404s a record that does not exist', async () => {
    emailTrackingService.getEmailRecord.mockResolvedValue(null);
    const res = makeRes();

    await controller.getEmailTracking(req('manager', { params: { id: 'nope' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  /**
   * models/EmailTracking.js declares `companyId: { type: 'string', default: null }`,
   * so an untenanted row is genuinely producible here — unlike a model that
   * requires one. #970's rule is deny: an unattributable row must not be
   * readable by every authenticated caller.
   */
  it('denies an untenanted row rather than treating null as a match (#970)', async () => {
    emailTrackingService.getEmailRecord.mockResolvedValue({
      ...victimRecord, companyId: null,
    });
    const res = makeRes();

    await controller.getEmailTracking(req('manager', { params: { id: 'row-orphan' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('#1078 getEmailTrackingByMessageId must be company-scoped', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(PER_COMPANY_ROLES)(
    'denies a %s looking up another company\'s record by provider messageId',
    async (role) => {
      emailTrackingService.getEmailRecordByMessageId.mockResolvedValue(victimRecord);
      const res = makeRes();

      await controller.getEmailTrackingByMessageId(
        req(role, { params: { messageId: 'msg-victim-abc123' } }), res
      );

      expect(res.status).toHaveBeenCalledWith(404);
      const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
      expect(body).not.toContain('victim-investor.example');
      expect(body).not.toContain('Series B term sheet');
    }
  );

  it('still serves the caller their OWN record by messageId', async () => {
    emailTrackingService.getEmailRecordByMessageId.mockResolvedValue(ownRecord);
    const res = makeRes();

    await controller.getEmailTrackingByMessageId(
      req('manager', { params: { messageId: 'msg-own-def456' } }), res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({ companyId: OWN });
  });

  it('lets super_admin cross companies by messageId', async () => {
    emailTrackingService.getEmailRecordByMessageId.mockResolvedValue(victimRecord);
    const res = makeRes();

    await controller.getEmailTrackingByMessageId(
      req('super_admin', { params: { messageId: 'msg-victim-abc123' } }), res
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('denies an untenanted row by messageId too (#970)', async () => {
    emailTrackingService.getEmailRecordByMessageId.mockResolvedValue({
      ...victimRecord, companyId: undefined,
    });
    const res = makeRes();

    await controller.getEmailTrackingByMessageId(
      req('manager', { params: { messageId: 'msg-victim-abc123' } }), res
    );

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('#1078 createEmailTracking must not let the body choose the company', () => {
  // Not named in the issue, found in the same file: createEmailTracking passed
  // req.body straight to the service, which reads companyId off that payload.
  // Birth-time assignment is the hardest of these to detect afterwards, because
  // the resulting row looks legitimately owned.
  beforeEach(() => jest.clearAllMocks());

  it.each(PER_COMPANY_ROLES)('pins a %s to their own company', async (role) => {
    emailTrackingService.createEmailRecord.mockResolvedValue(ownRecord);

    await controller.createEmailTracking(
      req(role, { body: { messageId: 'm', recipientEmail: 'a@b.c', companyId: VICTIM } }),
      makeRes()
    );

    const written = emailTrackingService.createEmailRecord.mock.calls[0][0];
    expect(written.companyId).toBe(OWN);
    expect(written.companyId).not.toBe(VICTIM);
  });

  it('strips tenancy aliases, not just companyId (#1182)', async () => {
    // Stripping only `companyId` leaves `ownerCompanyId`/`ParentCompanyID`
    // writable, and those WIN the precedence order in requestedCompanyId — the
    // inverted and more dangerous half of this bug class.
    emailTrackingService.createEmailRecord.mockResolvedValue(ownRecord);

    await controller.createEmailTracking(
      req('manager', {
        body: { messageId: 'm', ownerCompanyId: VICTIM, company_id: VICTIM },
      }), makeRes()
    );

    const written = emailTrackingService.createEmailRecord.mock.calls[0][0];
    expect(written).not.toHaveProperty('ownerCompanyId');
    expect(written).not.toHaveProperty('company_id');
    expect(written.companyId).toBe(OWN);
  });

  it('refuses a scopeless caller rather than writing an untenanted row', async () => {
    // An untenanted row is exactly what the #970 deny case above has to refuse
    // on read, so writing one is the same leak from the other side.
    const res = makeRes();
    await controller.createEmailTracking(
      { user: { _id: 'u-3', role: 'manager' }, params: {}, query: {}, body: { messageId: 'm' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(emailTrackingService.createEmailRecord).not.toHaveBeenCalled();
  });
});

describe('#1078 the handlers already fixed by #988/#1028/#1029/#1150 stay fixed', () => {
  // The lesson of this issue is that a partial sweep is easy to repeat in the
  // other direction, so pin the neighbours rather than only the new fix.
  beforeEach(() => jest.clearAllMocks());

  it('listEmailTracking still ignores a query-named company', async () => {
    await controller.listEmailTracking(
      req('manager', { query: { companyId: VICTIM } }), makeRes()
    );

    expect(emailTrackingService.listEmailRecords.mock.calls[0][0].companyId).toBe(OWN);
  });

  it('getAnalytics still ignores a query-named company', async () => {
    await controller.getAnalytics(req('manager', { query: { companyId: VICTIM } }), makeRes());

    expect(emailTrackingService.getAnalytics.mock.calls[0][0]).toBe(OWN);
  });

  it('getEngagementReport still refuses a scopeless caller', async () => {
    await controller.getEngagementReport(
      { user: { _id: 'u-4', role: 'manager' }, params: {}, query: {}, body: {} }, makeRes()
    );

    expect(emailTrackingService.getEngagementReport).not.toHaveBeenCalled();
  });

  it('getBouncedEmails still refuses a scopeless caller', async () => {
    const res = makeRes();
    await controller.getBouncedEmails(
      { user: { _id: 'u-5', role: 'manager' }, params: {}, query: {}, body: {} }, res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(emailTrackingService.getBouncedEmails).not.toHaveBeenCalled();
  });
});

describe('#1078 the fixture itself cannot make this pass vacuously', () => {
  it('keeps the two companies distinct and the records attributed', () => {
    expect(OWN).not.toBe(VICTIM);
    expect(victimRecord.companyId).toBe(VICTIM);
    expect(ownRecord.companyId).toBe(OWN);
  });

  it('uses only roles that are genuinely NOT platform-wide', () => {
    // Read fresh from the shared definition: if `admin` were ever re-added to
    // the platform tier, these cases would become false expectations rather
    // than silently passing (#1007/#1008).
    const { PLATFORM_ROLES } = require('../../middleware/companyScope');
    for (const role of PER_COMPANY_ROLES) {
      expect(PLATFORM_ROLES.has(role)).toBe(false);
    }
    expect(PLATFORM_ROLES.has('super_admin')).toBe(true);
  });
});
