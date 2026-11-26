/**
 * Issue #1322: POST /api/v1/digital-signatures/process-expired swept EVERY
 * company's overdue signature requests.
 *
 *   controllers/digitalSignatureController.js
 *     DigitalSignatureService.expireSignatureRequests()      // no arguments
 *
 *   services/digitalSignatureService.js
 *     databaseAdapter.find('DigitalSignature', {
 *       status: { $in: ['sent', 'in_progress'] },
 *       expiresAt: { $lt: now }
 *     })                                                     // no companyId
 *
 * The route admits hasRole(['super_admin','admin','founder','manager',
 * 'service_provider']) — four of those being ordinary per-company roles
 * (#1007/#1008). So any company's manager could flip every tenant's overdue
 * requests to `expired`, mark every pending/sent/viewed signer `expired`, and
 * append an audit event, platform-wide, in one call.
 *
 * This is a cross-tenant WRITE on legal instruments — offer letters, SAFEs,
 * board resolutions — not a data leak. And it is self-concealing: the forged
 * expiry writes a legitimate-looking `expired` audit entry, so the victim's
 * trail shows the workflow lapsing on schedule rather than being terminated by
 * an outsider.
 *
 * WHY SCOPE THE SWEEP RATHER THAN GATE IT TO PLATFORM ROLES
 *
 * Both were defensible, so I checked rather than picked. Expiring overdue
 * requests reads like scheduled maintenance, which would argue for the
 * platform-only treatment #1118/#1181/#1191 got. But nothing schedules this:
 * grepping for expireSignatureRequests finds the HTTP handler and tests, and
 * no job, cron or worker. The endpoint IS the mechanism, so platform-gating it
 * would remove a tenant's only way to clear their own overdue requests —
 * narrowing away a path a tier relies on.
 *
 * So the sweep is scoped to the caller's company, and a platform role keeps the
 * cross-company sweep that a maintenance caller actually needs. Both directions
 * are pinned below, because a fix that only refuses is as wrong here as one
 * that only allows.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter');

const databaseAdapter = require('../../services/databaseAdapter');
const DigitalSignatureService = require('../../services/digitalSignatureService');
const controller = require('../../controllers/digitalSignatureController');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const COMPANY_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const sig = (id, companyId) => ({
  _id: id,
  row_id: id,
  companyId,
  status: 'sent',
  expiresAt: new Date(Date.now() - 86400000),
  signers: [
    { email: 'a@x.test', status: 'pending' },
    { email: 'b@x.test', status: 'viewed' },
  ],
  auditTrail: [],
});

function build(role, { companyId = OWN, body = {} } = {}) {
  const req = { user: { userId: 'u1', _id: 'u1', role, companyId }, body, params: {}, query: {} };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

/** Every id that was actually written to. */
const writtenIds = () =>
  databaseAdapter.findByIdAndUpdate.mock.calls
    .filter((c) => c[0] === 'DigitalSignature')
    .map((c) => c[1]);

beforeEach(() => {
  jest.clearAllMocks();
  // The store honours the filter it is handed, so a query missing companyId
  // returns every tenant's rows exactly as the real one would. Without this the
  // query-level assertions below would be circular.
  const all = [sig('SIG-OWN', OWN), sig('SIG-VICTIM', VICTIM)];
  databaseAdapter.find = jest.fn(async (_model, filter = {}) =>
    all.filter((r) =>
      Object.entries(filter).every(([k, v]) => {
        if (k === 'status' || k === 'expiresAt') return true; // operator terms
        return v === undefined || r[k] === v;
      })
    )
  );
  databaseAdapter.findByIdAndUpdate = jest.fn().mockResolvedValue({});
});

describe('#1322 the expiry sweep is confined to the caller company', () => {
  it.each(COMPANY_ROLES)('a %s does not expire another company\'s requests', async (role) => {
    const { req, res } = build(role);

    await controller.processExpiredRequests(req, res);

    // The assertion that matters is which rows were MUTATED, not the status
    // code: a handler that answers 200 having already flipped the victim's
    // request has still terminated their workflow.
    expect(writtenIds()).not.toContain('SIG-VICTIM');
  });

  it('scopes the QUERY, not just the result set', async () => {
    const { req, res } = build('manager');

    await controller.processExpiredRequests(req, res);

    const call = databaseAdapter.find.mock.calls.find((c) => c[0] === 'DigitalSignature');
    expect(call).toBeDefined();
    // Filtering after the fact would mean the victim's rows were read before
    // being skipped — and with a sweep, read-then-skip is one refactor away
    // from read-then-write.
    expect(call[1].companyId).toBe(OWN);
  });

  it('still expires the caller\'s own overdue requests', async () => {
    const { req, res } = build('manager');

    await controller.processExpiredRequests(req, res);

    expect(res.statusCode).toBe(200);
    expect(writtenIds()).toContain('SIG-OWN');
    expect(res.payload.expiredCount).toBe(1);
  });

  it('writes the expired status and signer states for its own rows', async () => {
    const { req, res } = build('manager');

    await controller.processExpiredRequests(req, res);

    const update = databaseAdapter.findByIdAndUpdate.mock.calls
      .find((c) => c[1] === 'SIG-OWN')[2];
    expect(update.status).toBe('expired');
    expect(update.signers.every((s) => s.status === 'expired')).toBe(true);
    expect(update.auditTrail.some((e) => e.event === 'expired')).toBe(true);
  });

  it('refuses a caller with no company scope rather than sweeping everything', async () => {
    // An undefined companyId in a filter serialises away and matches every
    // tenant (#1033) — which on a destructive sweep is the whole bug, so a
    // scopeless caller must be refused rather than passed through.
    const { req, res } = build('manager', { companyId: null });

    await controller.processExpiredRequests(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('ignores a companyId named in the body by a non-platform caller', async () => {
    const { req, res } = build('manager', { body: { companyId: VICTIM } });

    await controller.processExpiredRequests(req, res);

    expect(writtenIds()).not.toContain('SIG-VICTIM');
  });

  it.each(['company_id', 'ownerCompany', 'ownerCompanyId', 'parentCompanyId', 'ParentCompanyID'])(
    'ignores the tenancy alias %s from a non-platform caller',
    async (alias) => {
      const { req, res } = build('manager', { body: { [alias]: VICTIM } });

      await controller.processExpiredRequests(req, res);

      expect(writtenIds()).not.toContain('SIG-VICTIM');
    }
  );
});

describe('#1322 a platform role keeps the cross-company sweep', () => {
  it('super_admin expires every company\'s overdue requests', async () => {
    const { req, res } = build('super_admin');

    await controller.processExpiredRequests(req, res);

    // Nothing schedules this endpoint, so it IS the maintenance mechanism.
    // Platform-gating it away would have removed the capability entirely;
    // scoping it away from operators would be the taxDocumentController trap
    // of narrowing a path a tier relies on.
    expect(res.statusCode).toBe(200);
    expect(writtenIds()).toEqual(expect.arrayContaining(['SIG-OWN', 'SIG-VICTIM']));
    expect(res.payload.expiredCount).toBe(2);
  });

  it('super_admin may target one company explicitly', async () => {
    const { req, res } = build('super_admin', { body: { companyId: VICTIM } });

    await controller.processExpiredRequests(req, res);

    expect(writtenIds()).toContain('SIG-VICTIM');
    expect(writtenIds()).not.toContain('SIG-OWN');
  });

  it.each(['SUPER_ADMIN', 'Super_Admin', 'superadmin'])(
    'the platform tier is recognised spelled %s',
    async (role) => {
      // Roles read from a DB record do not guarantee casing (#1252). A casing
      // miss here would silently demote an operator to a single-company sweep,
      // leaving other tenants' overdue requests to accumulate forever — a
      // failure that looks like success.
      const { req, res } = build(role);

      await controller.processExpiredRequests(req, res);

      expect(res.payload.expiredCount).toBe(2);
    }
  );
});

describe('#1322 the service enforces it too, not only the controller', () => {
  it('expireSignatureRequests filters by the company it is given', async () => {
    await DigitalSignatureService.expireSignatureRequests(OWN);

    const call = databaseAdapter.find.mock.calls[0];
    expect(call[1].companyId).toBe(OWN);
    expect(writtenIds()).toEqual(['SIG-OWN']);
  });

  it('expireSignatureRequests with no company keeps the platform-wide sweep', async () => {
    await DigitalSignatureService.expireSignatureRequests(null);

    expect(writtenIds()).toEqual(expect.arrayContaining(['SIG-OWN', 'SIG-VICTIM']));
  });

  it('a row whose company cannot be determined is not swept by a scoped caller', async () => {
    databaseAdapter.find = jest.fn(async () => [sig('SIG-ORPHAN', undefined)]);

    await DigitalSignatureService.expireSignatureRequests(OWN);

    // DigitalSignature.companyId is `required: true` in the model, so a row
    // without one is corrupt data rather than a deliberate global — #970's
    // deny-when-indeterminable rule applies. A platform caller still reaches
    // it, which is the recovery path.
    expect(writtenIds()).not.toContain('SIG-ORPHAN');
  });

  it('still skips rows that are not actually overdue or not in a sweepable status', async () => {
    databaseAdapter.find = jest.fn(async (_m, filter) => {
      // Assert the status/expiry terms survived the companyId addition — the
      // sweep must not widen to completed or future-dated requests.
      expect(filter.status).toEqual({ $in: ['sent', 'in_progress'] });
      expect(filter.expiresAt).toHaveProperty('$lt');
      return [];
    });

    const result = await DigitalSignatureService.expireSignatureRequests(OWN);

    expect(result.expiredCount).toBe(0);
  });
});

describe('#1322 a platform caller may target a company under any tenancy alias', () => {
  // The controller decides "did this caller name a company?" before handing
  // the resolved value to the service. Checking only the literal
  // `req.body.companyId` would mean a platform caller naming a company under
  // one of the five aliases resolveTargetCompanyId honours (#999/#1001) got a
  // platform-wide sweep instead of the targeted one they asked for — a
  // DESTRUCTIVE over-reach, not a refusal, which is why this is asserted
  // rather than assumed.
  it.each(['companyId', 'company_id', 'ownerCompany', 'ownerCompanyId', 'parentCompanyId', 'ParentCompanyID'])(
    'targets only the named company when a platform caller uses %s',
    async (alias) => {
      const { req, res } = build('super_admin', { body: { [alias]: VICTIM } });

      await controller.processExpiredRequests(req, res);

      expect(writtenIds()).toContain('SIG-VICTIM');
      expect(writtenIds()).not.toContain('SIG-OWN');
    }
  );
});
