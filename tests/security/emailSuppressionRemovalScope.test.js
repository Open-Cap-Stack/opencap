/**
 * Issue #1348: DELETE /api/v1/email-tracking/suppression/:email removed an
 * address from the email suppression list with no scope check of any kind.
 *
 *     exports.removeSuppression = async (req, res) => {
 *       const { email } = req.params;
 *       const result = await emailTrackingService.removeSuppression(email);
 *       ...
 *
 * The route admits hasRole(['super_admin','admin','founder','manager',
 * 'service_provider']). Per #1007/#1008 only super_admin is platform-wide, so
 * four ordinary per-company roles could reach it.
 *
 * WHY GLOBAL-BY-DESIGN MAKES THIS WORSE, NOT BETTER
 *
 * EmailSuppression rows carry no companyId at all, and that is correct: a
 * hard-bounced or spam-reporting address should not be re-emailed by anyone on
 * the platform. But that is exactly why REMOVAL must be privileged — the list
 * is the shared deliverability and compliance control, so there is no owner to
 * compare a caller against and "scope it to the tenant" is not available as a
 * fix.
 *
 * Two concrete consequences, both cross-tenant:
 *   - Un-suppressing an address another tenant hard-bounced puts it back in
 *     the send pool. Repeated sends to known-bad addresses damage the shared
 *     sending domain's reputation, so the cost lands on every tenant.
 *   - processWebhook auto-suppresses on `unsubscribe` and `spam_report`, so
 *     that row IS the enforcement of a recipient's opt-out. Deleting it
 *     re-enables mail to someone who explicitly opted out — a CAN-SPAM / GDPR
 *     problem, not only hygiene.
 *
 * THE FIX IS OPTION 1 OF THE TWO THE ISSUE OFFERS
 *
 * Option 1: restrict removal to platform roles. Matches the data model — the
 * list has no owner, so only an operator should edit it.
 *
 * Option 2 (give EmailSuppression an owner and scope removal to it) is the
 * better end state IF tenant-managed suppression is a requirement, but it is a
 * schema change plus a backfill, and it must keep platform-global entries
 * (hard bounces, spam reports) un-removable by tenants or it reintroduces the
 * deliverability half of the bug. That is a product decision and is not made
 * here; a test below pins that the model still has no tenancy field, so if
 * someone later adds one this suite fails and the decision is revisited
 * deliberately rather than by drift.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/emailTrackingService');

const fs = require('fs');
const path = require('path');
const emailTrackingService = require('../../services/emailTrackingService');
const controller = require('../../controllers/emailTrackingController');

const repoRoot = path.resolve(__dirname, '../..');

/** The four company-scoped roles the route admits. */
const COMPANY_ROLES = ['admin', 'founder', 'manager', 'service_provider'];
/** The only platform role (#1007/#1008). */
const PLATFORM_ROLE = 'super_admin';

const VICTIM_EMAIL = 'opted.out@another-tenant.example';

function build(role, { params = {}, companyId = 'COMP-OWN' } = {}) {
  const req = { user: { userId: 'u1', role, companyId }, params, body: {}, query: {} };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  emailTrackingService.removeSuppression = jest.fn().mockResolvedValue({ removed: true, email: VICTIM_EMAIL });
  emailTrackingService.isEmailSuppressed = jest.fn().mockResolvedValue(true);
});

describe('#1348 removeSuppression is restricted to platform roles', () => {
  it.each(COMPANY_ROLES)('refuses a %s, and removes nothing', async (role) => {
    const { req, res } = build(role, { params: { email: VICTIM_EMAIL } });

    await controller.removeSuppression(req, res);

    expect(res.statusCode).toBe(403);
    // The assertion that matters: not merely a 403, but that the destructive
    // call never happened. A handler that 403s after deleting the row has
    // still deleted it, and this row cannot be recovered — nothing records
    // which address was suppressed or why once it is gone.
    expect(emailTrackingService.removeSuppression).not.toHaveBeenCalled();
  });

  it('allows a super_admin', async () => {
    const { req, res } = build(PLATFORM_ROLE, { params: { email: VICTIM_EMAIL } });

    await controller.removeSuppression(req, res);

    expect(res.statusCode).toBe(200);
    expect(emailTrackingService.removeSuppression).toHaveBeenCalledWith(VICTIM_EMAIL);
  });

  it('refuses a caller with no role at all', async () => {
    const { req, res } = build(undefined, { params: { email: VICTIM_EMAIL } });

    await controller.removeSuppression(req, res);

    expect(res.statusCode).toBe(403);
    expect(emailTrackingService.removeSuppression).not.toHaveBeenCalled();
  });

  it('refuses a caller whose company scope happens to be absent', async () => {
    // A scopeless token is not a platform caller. The list having no owner
    // must not be read as "anyone unowned may edit it".
    const { req, res } = build('admin', { params: { email: VICTIM_EMAIL }, companyId: null });

    await controller.removeSuppression(req, res);

    expect(res.statusCode).toBe(403);
    expect(emailTrackingService.removeSuppression).not.toHaveBeenCalled();
  });

  it.each(['SUPER_ADMIN', 'Super_Admin', 'superadmin'])(
    'accepts the platform role spelled %s (casing must not deny an operator)',
    async (role) => {
      // Roles read from a DB user record do not guarantee casing (#1252), and
      // the shared isPlatformRole normalises it. Using a bare Set.has() here
      // would lock out a real operator from the only path that can edit the
      // shared list.
      const { req, res } = build(role, { params: { email: VICTIM_EMAIL } });

      await controller.removeSuppression(req, res);

      expect(res.statusCode).toBe(200);
    }
  );

  it('refuses before the service is consulted, so a missing email is also 403', async () => {
    // The pre-existing 404 for an address not on the list must not survive as
    // a way for a non-operator to probe whether a given address is suppressed.
    emailTrackingService.removeSuppression.mockResolvedValue(null);
    const { req, res } = build('founder', { params: { email: 'not-on-list@example.com' } });

    await controller.removeSuppression(req, res);

    expect(res.statusCode).toBe(403);
    expect(emailTrackingService.removeSuppression).not.toHaveBeenCalled();
  });

  it('still answers 404 for a platform caller when the address is not listed', async () => {
    emailTrackingService.removeSuppression.mockResolvedValue(null);
    const { req, res } = build(PLATFORM_ROLE, { params: { email: 'not-on-list@example.com' } });

    await controller.removeSuppression(req, res);

    expect(res.statusCode).toBe(404);
  });

  it('explains why, pointing at the decision rather than the symptom', async () => {
    const { req, res } = build('manager', { params: { email: VICTIM_EMAIL } });

    await controller.removeSuppression(req, res);

    expect(JSON.stringify(res.payload)).toMatch(/1348/);
  });
});

describe('#1348 checkEmailSuppression — the lesser finding, handled as such', () => {
  // The issue correctly rates this much weaker: it reads only a boolean about
  // a global list, so there is no tenant's data in the response. It is still
  // an existence oracle over addresses, reachable by four per-company roles,
  // and leaving it beside a newly-gated sibling is the #1094 shape — a visible
  // control that stops a reviewer looking further. So it keeps working for the
  // roles that legitimately need it (a tenant checking before a send is a real
  // use) and is pinned here so its weaker status is a recorded decision rather
  // than an oversight.
  it.each([...COMPANY_ROLES, PLATFORM_ROLE])('still answers for a %s', async (role) => {
    const { req, res } = build(role, { params: { email: VICTIM_EMAIL } });

    await controller.checkEmailSuppression(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual({ email: VICTIM_EMAIL, suppressed: true });
  });

  it('does not disclose anything beyond the boolean', async () => {
    const { req, res } = build('founder', { params: { email: VICTIM_EMAIL } });

    await controller.checkEmailSuppression(req, res);

    // No bounce counts, no timestamps, no reason — those would turn a weak
    // oracle into a record of another tenant's sending history.
    expect(Object.keys(res.payload).sort()).toEqual(['email', 'suppressed']);
  });
});

describe('#1348 the data model is unchanged — option 2 stays an open decision', () => {
  it('EmailSuppression still declares no tenancy field', () => {
    const candidates = [
      path.join(repoRoot, 'models/EmailSuppression.js'),
      path.join(repoRoot, 'models/EmailTracking.js'),
    ];
    const existing = candidates.filter((p) => fs.existsSync(p));
    // If a companyId is ever added to this model, option 2 has become
    // feasible and the role gate above should be revisited rather than left
    // in place by inertia — so this fails loudly instead of silently
    // outdating the reasoning.
    for (const p of existing) {
      const src = fs.readFileSync(p, 'utf8');
      const suppressionBlock = src.match(/EmailSuppression[\s\S]{0,1200}/);
      if (suppressionBlock) {
        expect(suppressionBlock[0]).not.toMatch(/companyId\s*:/);
      }
    }
  });

  it('the service still resolves a suppression by email alone', () => {
    // Recorded so the service-level shape is visible: there is no owner to
    // compare against, which is why the fix is a role gate and not an
    // ownership check. A future change that adds a company filter here makes
    // option 2 real.
    const src = fs.readFileSync(path.join(repoRoot, 'services/emailTrackingService.js'), 'utf8');
    expect(src).toMatch(/async removeSuppression\s*\(\s*email\s*\)/);
  });
});
