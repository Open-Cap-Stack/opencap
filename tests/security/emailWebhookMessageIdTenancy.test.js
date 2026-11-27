'use strict';

/**
 * Issue #1925 — the email-tracking webhook resolved records by a caller-supplied
 * `messageId` with NO company term, then wrote to them.
 *
 * WHY THE SUPPRESSION WRITE IS THE SERIOUS ONE
 *
 * `EmailSuppression` rows carry no `companyId` — there is no
 * `models/EmailSuppression.js` at all, and no write path stamps one. So a
 * suppression is PLATFORM-GLOBAL by construction, which `removeSuppression`'s
 * own comment states and relies on:
 *
 *   "The suppression list is deliberately GLOBAL... But that is precisely why
 *    REMOVAL has to be privileged — there is no owner to compare a caller
 *    against."
 *
 * #1348 acted on that and reduced `DELETE /suppression/:email` to platform
 * roles only. It did not touch CREATION, which this webhook reaches from a
 * route admitting `admin`, `founder`, `manager` and `service_provider`.
 *
 * The asymmetry is the finding: hardening removal made the forged entry
 * UNRECOVERABLE by the victim's own admins. A tenant could permanently stop
 * every tenant on the platform from emailing another tenant's recipient, and
 * only a super_admin could undo it.
 *
 * The `unsubscribe` branch is worse in kind than in degree: it writes reason
 * `'unsubscribed'`, which is indistinguishable from a genuine recipient
 * opt-out — the record the platform relies on for CAN-SPAM/GDPR. So this could
 * fabricate evidence of consent withdrawal, not merely deny mail.
 *
 * FOUR WRITES, ONE RESOLVER
 *
 *   spam/complaint   suppressEmail(record.recipientEmail, 'spam_report')
 *   unsubscribe      suppressEmail(..., 'unsubscribed')
 *   bounce           handleBounce — and `bounceType` is CALLER-SUPPLIED, so
 *                    'hard' suppresses immediately and 'soft' escalates a
 *                    counter toward the threshold
 *   open/click       recordOpen/recordClick with caller-supplied timestamp,
 *                    ip, userAgent and url — forged engagement on another
 *                    tenant's analytics (the data #1889 just corrected)
 *   (fall-through)   updateDeliveryStatus, which repeats the SAME unscoped
 *                    findOne({ messageId }) and is independently reachable
 *
 * WHY messageId IS A DIFFERENT SHAPE FROM THE USUAL `_id` FINDING
 *
 * `messageId` is not an internal row id — it is the PROVIDER's external id,
 * supplied by the caller at creation (`createEmailRecord`'s
 * `messageId: emailData.messageId`). So it is attacker-chosen on the way in as
 * well as attacker-supplied on the way back, and a tenant who was ever cc'd or
 * saw a provider dashboard may legitimately hold another tenant's value. This
 * is #979's "an id you hold is not an entitlement" with the extra wrinkle that
 * the id space is not even ours.
 *
 * WHY THE FIX IS A POST-FETCH CHECK RATHER THAN A FILTER TERM
 *
 * Resolving with `findOne({ messageId, companyId })` would have been the
 * obvious move and is the wrong one here. `createEmailRecord` writes
 * `companyId: emailData.companyId || null`, so a row CAN carry null — rows
 * predating #1078/#1354 do. A scoped filter against those matches nothing,
 * turning a cross-tenant leak into a silent fail-closed that refuses the
 * legitimate owner too: the #1764 shape, where a room-authorization "fix"
 * refused every caller including real ones and nobody noticed because a
 * refusal looks like security working.
 *
 * So this uses the file's existing `isCompanyScopeSatisfied` rule, which per
 * #970 DENIES a resource whose tenancy cannot be determined under any known
 * field rather than allowing it. An untenanted legacy row is therefore
 * refused — correctly, and the same way the by-ID read handlers already refuse
 * it via `scopedRecordOr404` — instead of being invisible.
 *
 * ONE RULE, NOT TWO. The check lives in the service beside the resolver, not
 * in the controller, because `updateDeliveryStatus` is reachable from callers
 * other than this webhook. A controller-side guard would leave that second
 * door open, which is the #1130/#1702 shape of a guard verified at the layer
 * that has it while a second path reaches the same surface.
 *
 * WHAT THIS DOES NOT DECIDE, deliberately: whether this route should exist at
 * all. A real provider webhook is an unauthenticated server-to-server callback
 * carrying a provider signature and no OCS JWT, so it could never satisfy the
 * scoping below — meaning either nothing legitimate calls this route or real
 * webhooks arrive elsewhere. That is a route-fate decision of the #1316/#1494
 * kind and is left to the issue. The scoping here is correct under either
 * answer, which is why it is worth landing on its own.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

// Every adapter method these paths touch. An omission here throws
// "X is not a function" from inside the handler, which reads as a code bug
// rather than a harness gap — I lost a cycle to exactly that on `findById`,
// which recordOpen/recordClick use and processWebhook reaches.
jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const emailTrackingService = require('../../services/emailTrackingService');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

const VICTIM_RECORD = {
  row_id: 'etr-victim',
  trackingId: 'trk-victim',
  messageId: 'provider-msg-abc123',
  recipientEmail: 'lp@victim-investor.com',
  companyId: VICTIM_CO,
  status: 'sent',
  openCount: 0,
  clickCount: 0,
};

/** A row predating #1078/#1354 — created before companyId was forced. */
const UNTENANTED_RECORD = {
  ...VICTIM_RECORD,
  row_id: 'etr-legacy',
  messageId: 'provider-msg-legacy',
  companyId: null,
};

const ATTACKER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const VICTIM_OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };
const NO_COMPANY = { userId: 'nc', role: 'manager' };

/**
 * Every mutating path the webhook can reach. Asserted as a set rather than one
 * representative call, because the resolver is shared and a fix applied to one
 * branch would leave the others open.
 */
const WRITE_SINKS = ['create', 'updateOne', 'findByIdAndUpdate', 'findByIdAndDelete'];

const noWritesHappened = () => {
  for (const sink of WRITE_SINKS) {
    expect(databaseAdapter[sink]).not.toHaveBeenCalled();
  }
};

beforeEach(() => {
  jest.resetAllMocks();
  // The resolver's lookup finds the victim's row by messageId, as it did
  // before the fix — the defect was never a failure to FIND, it was acting on
  // what was found.
  databaseAdapter.findOne.mockResolvedValue(VICTIM_RECORD);
  databaseAdapter.findById.mockResolvedValue(VICTIM_RECORD);
  databaseAdapter.findByIdAndUpdate.mockResolvedValue({});
  databaseAdapter.updateOne.mockResolvedValue({ modifiedCount: 1 });
  databaseAdapter.create.mockImplementation((_m, doc) => doc);
});

// ---------------------------------------------------------------------------
// The suppression writes — the unrecoverable ones
// ---------------------------------------------------------------------------

describe('#1925 processWebhook refuses a cross-tenant messageId', () => {
  it.each([
    ['spamreport', 'spamreport'],
    ['spam', 'spam'],
    ['complaint', 'complaint'],
    ['unsubscribe', 'unsubscribe'],
  ])('a foreign tenant cannot globally suppress via %s', async (_label, event) => {
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event,
      messageId: 'provider-msg-abc123',
      callerCompanyId: ATTACKER_CO,
      callerRole: 'founder',
    });

    expect(result.processed).toBe(false);
    // A suppression is platform-global and, since #1348, removable only by a
    // super_admin. So the assertion that matters is that NOTHING was written —
    // a refusal after the row landed would be the same bug with a nicer
    // return value.
    noWritesHappened();
  });

  it.each([
    ['hard', 'hard'],
    ['soft', 'soft'],
    ['undetermined', undefined],
  ])('a foreign tenant cannot escalate a bounce with bounceType=%s', async (_label, bounceType) => {
    // bounceType is caller-supplied: 'hard' suppresses immediately, 'soft'
    // walks softBounceCount toward the threshold. Three forged softs achieve
    // what one forged hard does.
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event: 'bounce',
      messageId: 'provider-msg-abc123',
      bounceType,
      callerCompanyId: ATTACKER_CO,
      callerRole: 'founder',
    });

    expect(result.processed).toBe(false);
    noWritesHappened();
  });

  it.each([
    ['open', 'open'],
    ['click', 'click'],
    ['delivered', 'delivered'],
    ['dropped', 'dropped'],
  ])('a foreign tenant cannot write %s onto another tenant row', async (_label, event) => {
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event,
      messageId: 'provider-msg-abc123',
      url: 'https://evil.example/x',
      ip: '203.0.113.9',
      callerCompanyId: ATTACKER_CO,
      callerRole: 'founder',
    });

    expect(result.processed).toBe(false);
    noWritesHappened();
  });

  it('refuses a caller with NO company at all', async () => {
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event: 'spam',
      messageId: 'provider-msg-abc123',
      callerCompanyId: NO_COMPANY.companyId,
      callerRole: NO_COMPANY.role,
    });

    expect(result.processed).toBe(false);
    noWritesHappened();
  });

  it('does not leak whether the messageId exists', async () => {
    // Anti-enumeration: a cross-tenant messageId must be indistinguishable
    // from a nonexistent one, or this becomes an oracle for "has company B
    // emailed this person?" — which is itself the disclosure, independent of
    // the write.
    const crossTenant = await emailTrackingService.processWebhook({
      provider: 'sendgrid', event: 'spam', messageId: 'provider-msg-abc123',
      callerCompanyId: ATTACKER_CO, callerRole: 'founder',
    });

    databaseAdapter.findOne.mockResolvedValue(null);
    const nonexistent = await emailTrackingService.processWebhook({
      provider: 'sendgrid', event: 'spam', messageId: 'no-such-message',
      callerCompanyId: ATTACKER_CO, callerRole: 'founder',
    });

    expect(crossTenant).toEqual(nonexistent);
  });
});

// ---------------------------------------------------------------------------
// The legitimate paths, which must keep working
// ---------------------------------------------------------------------------

describe('#1925 the owning tenant and platform operators still work', () => {
  it('the OWNING company still processes its own spam report', async () => {
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event: 'spam',
      messageId: 'provider-msg-abc123',
      callerCompanyId: VICTIM_CO,
      callerRole: 'founder',
    });

    expect(result.processed).toBe(true);
    // Not merely "not refused" — the suppression must actually LAND, or this
    // fix would have silently disabled list hygiene for everyone, which is
    // the failure mode that looks like success.
    //
    // Asserted as "some write happened" rather than `create` specifically:
    // suppressEmail takes its update branch when a suppression row already
    // exists for the address, and this mock's single `findOne` answers both
    // the tracking lookup and the suppression lookup. Pinning `create` made
    // this test fail for a mock-shape reason while the code was correct —
    // a false red is as much a defect in a guard as a false green.
    expect(
      WRITE_SINKS.some((sink) => databaseAdapter[sink].mock.calls.length > 0)
    ).toBe(true);
  });

  it('the OWNING company still records an open', async () => {
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event: 'open',
      messageId: 'provider-msg-abc123',
      callerCompanyId: VICTIM_CO,
      callerRole: 'founder',
    });

    expect(result.processed).toBe(true);
    expect(result.event).toBe('open');
    // recordOpen's $inc lands through findByIdAndUpdate, so pin a write
    // actually occurred rather than trusting the return value alone.
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('a platform operator still crosses companies', async () => {
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event: 'spam',
      messageId: 'provider-msg-abc123',
      callerCompanyId: ATTACKER_CO,
      callerRole: 'super_admin',
    });

    expect(result.processed).toBe(true);
  });

  it('an ABSENT caller identity is unscoped, preserving every internal caller', async () => {
    // Load-bearing back-compatibility, and the reason the check is opt-in on
    // the presence of a caller rather than mandatory. processWebhook and
    // updateDeliveryStatus are called from places that are not an HTTP request
    // with a req.user — a provider callback, a job, a retry. Making the check
    // unconditional would have fail-closed every one of those, which is the
    // #1764 shape: a refusal looks like security working, so nobody notices
    // the feature died. The HTTP surface is where the untrusted caller is, and
    // that is where the identity is supplied.
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event: 'spam',
      messageId: 'provider-msg-abc123',
    });

    expect(result.processed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The untenanted legacy row — the fail-closed trap
// ---------------------------------------------------------------------------

describe('#1925 a row with no companyId is denied, not matched by everyone', () => {
  beforeEach(() => {
    databaseAdapter.findOne.mockResolvedValue(UNTENANTED_RECORD);
    databaseAdapter.findById.mockResolvedValue(UNTENANTED_RECORD);
  });

  it('refuses every scoped caller, including one whose own companyId is null', async () => {
    // #970: tenancy that cannot be determined under ANY known field is denied,
    // not allowed. The dangerous near-miss is a caller with companyId
    // undefined matching a row with companyId null — `undefined === null` is
    // false, but a filter-term fix would have serialised the undefined away
    // and matched EVERY row (#1033). This is why the fix is a post-fetch rule
    // and not a filter term.
    for (const caller of [ATTACKER, VICTIM_OWNER, NO_COMPANY]) {
      jest.clearAllMocks();
      databaseAdapter.findOne.mockResolvedValue(UNTENANTED_RECORD);
      databaseAdapter.findById.mockResolvedValue(UNTENANTED_RECORD);
      databaseAdapter.create.mockImplementation((_m, d) => d);

      const result = await emailTrackingService.processWebhook({
        provider: 'sendgrid',
        event: 'spam',
        messageId: 'provider-msg-legacy',
        callerCompanyId: caller.companyId,
        callerRole: caller.role,
      });

      expect(result.processed).toBe(false);
      noWritesHappened();
    }
  });

  it('a platform operator can still act on an untenanted legacy row', async () => {
    // Which is what makes the denial above recoverable rather than a dead end:
    // the rows exist and an operator must be able to reach them.
    const result = await emailTrackingService.processWebhook({
      provider: 'sendgrid',
      event: 'spam',
      messageId: 'provider-msg-legacy',
      callerCompanyId: PLATFORM.companyId,
      callerRole: PLATFORM.role,
    });

    expect(result.processed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// updateDeliveryStatus — the second door through the same resolver
// ---------------------------------------------------------------------------

describe('#1925 updateDeliveryStatus carries the same scope rule', () => {
  it('refuses a cross-tenant messageId', async () => {
    // Independently reachable, so a controller-side guard would have left this
    // open — the #1130/#1702 shape of two paths to one surface.
    await expect(
      emailTrackingService.updateDeliveryStatus(
        'provider-msg-abc123', 'bounced', {},
        { companyId: ATTACKER_CO, role: 'founder' },
      )
    ).rejects.toThrow();

    noWritesHappened();
  });

  it('still updates for the owning company', async () => {
    await emailTrackingService.updateDeliveryStatus(
      'provider-msg-abc123', 'delivered', {},
      { companyId: VICTIM_CO, role: 'founder' },
    );

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('still updates when no caller identity is supplied', async () => {
    await emailTrackingService.updateDeliveryStatus('provider-msg-abc123', 'delivered', {});

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The CONTROLLER — the actual attack surface
// ---------------------------------------------------------------------------

/**
 * THIS BLOCK EXISTS BECAUSE A MUTATION TEST CAUGHT THE SUITE ABOVE BEING BLIND
 * TO HALF THE FIX, and that is worth recording rather than quietly fixing.
 *
 * Deleting the controller's two caller-identity lines — the whole mechanism by
 * which the service ever learns who is calling — left all 22 cases above
 * GREEN. They call `processWebhook` directly and hand it `callerCompanyId`
 * themselves, so they verify the service's rule while assuming the plumbing
 * that feeds it. The service is where the rule lives; the controller is where
 * the untrusted caller is. A suite that only exercises the former proves the
 * guard works and not that it is reachable — #1725's exact shape, where a URL
 * emitted by one module and authorised by another had both halves correctly
 * tested and the defect lived only in the gap.
 *
 * So these cases go through `handleWebhook` with a real `req.user`, and the
 * payload is a genuine SendGrid-shaped body parsed by the real
 * `parseWebhookPayload`, so the `sg_message_id` → `messageId` mapping is
 * exercised too rather than stubbed.
 */
describe('#1925 handleWebhook passes the caller identity, not the body', () => {
  const controller = require('../../controllers/emailTrackingController');

  const mkRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = jest.fn((c) => { res.statusCode = c; return res; });
    res.json = jest.fn((b) => { res.body = b; return res; });
    return res;
  };

  const postWebhook = async (user, body) => {
    const res = mkRes();
    await controller.handleWebhook(
      { params: { provider: 'sendgrid' }, body, user, query: {} },
      res,
    );
    return res;
  };

  const sendgridSpam = (overrides = {}) => ([{
    event: 'spam',
    sg_message_id: 'provider-msg-abc123.filterdrecv.p1',
    timestamp: 1700000000,
    ...overrides,
  }]);

  it('a foreign tenant gets 0 processed and NO write through the real route', async () => {
    const res = await postWebhook(ATTACKER, sendgridSpam());

    expect(res.statusCode).toBe(200);
    // The route answers 200 by design (providers retry on non-2xx), so the
    // load-bearing assertions are the processed count and the absence of a
    // write — not the status.
    expect(res.body.processed).toBe(0);
    expect(res.body.total).toBe(1);
    noWritesHappened();
  });

  it('the owning tenant is processed through the real route', async () => {
    const res = await postWebhook(VICTIM_OWNER, sendgridSpam());

    expect(res.body.processed).toBe(1);
    expect(
      WRITE_SINKS.some((sink) => databaseAdapter[sink].mock.calls.length > 0)
    ).toBe(true);
  });

  it('a body-supplied callerCompanyId cannot override the real caller', async () => {
    // The injection the parameter ordering defeats: a caller declaring itself
    // the owner, which is the #1126/#1182 birth-time-assignment shape.
    const res = await postWebhook(ATTACKER, sendgridSpam({
      callerCompanyId: VICTIM_CO,
      callerRole: 'super_admin',
    }));

    expect(res.body.processed).toBe(0);
    noWritesHappened();
  });

  it('the injection is defeated by ORDERING, not only by the parser — proved via parseWebhookPayload', () => {
    // HONEST SCOPE NOTE, because the case above does not prove what it looks
    // like it proves. Reverting the identity to spread BEFORE `...event` keeps
    // that case green, because every *supported* provider branch of
    // parseWebhookPayload builds a fresh object with a fixed key set, so a
    // body key never survives into the spread. The ordering is therefore
    // currently belt-and-braces rather than the only thing holding.
    //
    // It is not merely decorative, though: parseWebhookPayload's `default`
    // branch is `return [payload]` — the raw body, every key intact.
    // `handleWebhook`'s supportedProviders allowlist is the only reason that
    // branch is unreachable, so the safety of the spread order rests on an
    // allowlist in a different function. Adding a provider to that list
    // without a parse branch would hand an attacker the override.
    //
    // Asserted structurally rather than behaviourally, since the behaviour is
    // unreachable by construction today: if this ever stops being the
    // `default`, or the allowlist and the switch disagree, someone must look
    // at the spread order again.
    const fs = require('fs');
    const src = fs.readFileSync(
      require('path').join(__dirname, '../../controllers/emailTrackingController.js'),
      'utf8',
    );

    // The raw pass-through still exists and is still only the default branch.
    expect(src).toContain('return [payload];');

    // The identity must come AFTER the body spread at the call site, so that
    // if the default branch ever becomes reachable the override still fails.
    const callSite = src.slice(src.indexOf('events.map(event =>'));
    const spreadAt = callSite.indexOf('...event');
    const identityAt = callSite.indexOf('callerCompanyId: req.user');
    expect(spreadAt).toBeGreaterThan(-1);
    expect(identityAt).toBeGreaterThan(-1);
    expect(identityAt).toBeGreaterThan(spreadAt);

    // And every provider the allowlist admits must have its own parse branch,
    // or it silently falls through to the raw-body default.
    const allowlist = /supportedProviders = \[([^\]]+)\]/.exec(src)[1]
      .split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean);
    expect(allowlist.length).toBeGreaterThan(0);
    for (const provider of allowlist) {
      expect(src).toContain(`case '${provider}':`);
    }
  });

  it('a caller with no company at all is refused through the real route', async () => {
    const res = await postWebhook(NO_COMPANY, sendgridSpam());

    expect(res.body.processed).toBe(0);
    noWritesHappened();
  });

  it('a platform operator is processed through the real route', async () => {
    const res = await postWebhook(PLATFORM, sendgridSpam());

    expect(res.body.processed).toBe(1);
  });

  it('an unsupported provider is still rejected before anything is read', async () => {
    const res = await postWebhook(VICTIM_OWNER, sendgridSpam());
    expect(res.body.processed).toBe(1);

    jest.clearAllMocks();
    const bad = mkRes();
    await controller.handleWebhook(
      { params: { provider: 'not-a-provider' }, body: sendgridSpam(), user: PLATFORM, query: {} },
      bad,
    );

    expect(bad.statusCode).toBe(400);
    expect(databaseAdapter.findOne).not.toHaveBeenCalled();
  });
});
