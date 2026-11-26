/**
 * Issue #881 — PUT/PATCH /spv/:id silently dropped camelCase fields
 *
 * updateSPV read only the capitalized keys:
 *     const { Name, Purpose, Status, ComplianceStatus, SPVID } = req.body;
 * while the frontend sends camelCase throughout (lib/spvService.js's updateSpv
 * does PUT /spv/:id with { status: 'canceled' }; the edit form sends
 * { name, purpose, ... }). So req.body.Status was undefined on every real
 * request, the field was excluded from updateData, and the PUT returned 200
 * having changed nothing — every admin SPV edit and status transition no-opped.
 *
 * Verified live against production before the fix:
 *   PUT /api/v1/spv/spv_9a097271-... {"status":"canceled"}
 *   -> 200, body showed Status "in_review"; a re-read confirmed nothing changed.
 *
 * The second half of this suite is the more important half. Simply accepting
 * `status` here would have let the generic update bypass the lifecycle rules
 * that PUT /spv/:id/status (transitionStatus) enforces — turning a silent
 * no-op into a silent authorization bypass. These tests pin that it does not.
 */

process.env.SKIP_DB_SETUP = 'true';

const TRANSITION_RULES = {
  draft: ['in_review', 'canceled'],
  in_review: ['raising', 'draft', 'canceled'],
  raising: ['closing', 'canceled'],
  closing: ['wired', 'canceled'],
  wired: ['canceled'],
  canceled: []
};

jest.mock('../../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  findByIdAndDelete: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  TRANSITION_RULES: {
    draft: ['in_review', 'canceled'],
    in_review: ['raising', 'draft', 'canceled'],
    raising: ['closing', 'canceled'],
    closing: ['wired', 'canceled'],
    wired: ['canceled'],
    canceled: []
  },
  normalizeStatus: jest.fn((status) => {
    if (!status) return 'draft';
    const lower = String(status).toLowerCase();
    const valid = ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'];
    if (valid.includes(lower)) return lower;
    const map = { active: 'raising', inactive: 'draft', dissolved: 'canceled', pending: 'in_review', closed: 'wired', liquidated: 'canceled' };
    return map[lower] || lower;
  }),
  validateTransition: jest.fn((from, to) => {
    const rules = {
      draft: ['in_review', 'canceled'],
      in_review: ['raising', 'draft', 'canceled'],
      raising: ['closing', 'canceled'],
      closing: ['wired', 'canceled'],
      wired: ['canceled'],
      canceled: []
    };
    if (to === 'canceled') return { valid: true };
    const allowed = rules[from];
    if (!allowed || !allowed.includes(to)) {
      return { valid: false, reason: `Transition from '${from}' to '${to}' is not allowed` };
    }
    return { valid: true };
  })
}));

const httpMocks = require('node-mocks-http');
const spvController = require('../../../controllers/SPV');
const SPV = require('../../../models/SPV');

const SPVID = 'spv_9a097271-4df9-4cf1-8efa-889fa7411a60';

/**
 * Issues #911/#919: updateSPV now verifies the SPV belongs to the caller's
 * company before writing. Neither the `current` row nor the `user` here carried
 * a company, so every case described a scopeless caller updating an untenanted
 * row — which #970 denies by design.
 *
 * Tenancy is added to the two defaults and then merged into each override, so
 * the per-test `current`/`user` objects (which exist to vary STATUS and ROLE,
 * never tenancy) keep saying only what they mean. Fixtures corrected rather
 * than the gate loosened.
 */
const TEST_COMPANY = 'COMPANY001';

const call = async (body, { current, user } = {}) => {
  const row = { SPVID, Status: 'in_review', ParentCompanyID: TEST_COMPANY, ...(current || {}) };
  const caller = { userId: 'admin-1', role: 'admin', companyId: TEST_COMPANY, ...(user || {}) };
  SPV.findOne.mockResolvedValue(row);
  SPV.findOneAndUpdate.mockImplementation(async (_f, u) => ({ SPVID, ...(u.$set || {}) }));
  const req = httpMocks.createRequest({ params: { id: SPVID }, body });
  req.user = caller;
  const res = httpMocks.createResponse();
  await spvController.updateSPV(req, res);
  const written = SPV.findOneAndUpdate.mock.calls[0]?.[1]?.$set;
  return { res, body: res._getData() ? JSON.parse(res._getData()) : null, written };
};

describe('Issue #881 — updateSPV accepts camelCase fields', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('camelCase now persists', () => {
    it('writes Status from a camelCase `status` (the live repro)', async () => {
      const { res, written } = await call({ status: 'canceled' });

      expect(res.statusCode).toBe(200);
      expect(written.Status).toBe('canceled');
    });

    it('writes Name from a camelCase `name`', async () => {
      const { res, written } = await call({ name: 'Renamed SPV' });
      expect(res.statusCode).toBe(200);
      expect(written.Name).toBe('Renamed SPV');
    });

    it('writes Purpose from a camelCase `purpose`', async () => {
      const { written } = await call({ purpose: 'New purpose' });
      expect(written.Purpose).toBe('New purpose');
    });

    it('writes ComplianceStatus from a camelCase `complianceStatus`', async () => {
      const { written } = await call({ complianceStatus: 'Compliant' });
      expect(written.ComplianceStatus).toBe('Compliant');
    });

    it('still accepts the capitalized keys (no regression)', async () => {
      const { written } = await call({ Name: 'Cap Name', Status: 'raising' });
      expect(written.Name).toBe('Cap Name');
      expect(written.Status).toBe('raising');
    });

    it('prefers the capitalized key when both are sent', async () => {
      const { written } = await call({ Name: 'Wins', name: 'Loses' });
      expect(written.Name).toBe('Wins');
    });

    it('no longer 400s a camelCase-only body as "no valid fields"', async () => {
      const { res } = await call({ name: 'Just a rename' });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('does NOT become a lifecycle bypass', () => {
    it('refuses an illegal transition', async () => {
      // draft -> wired is not in TRANSITION_RULES.
      const { res, body } = await call({ status: 'wired' }, { current: { SPVID, Status: 'draft' } });

      expect(res.statusCode).toBe(400);
      expect(body.message).toMatch(/not allowed/i);
      expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it.each(Object.entries(TRANSITION_RULES).flatMap(([from, allowed]) =>
      ['draft', 'in_review', 'raising', 'closing', 'wired']
        .filter((to) => to !== from && !allowed.includes(to))
        .map((to) => [from, to])
    ))('refuses %s -> %s', async (from, to) => {
      const { res } = await call({ status: to }, { current: { SPVID, Status: from } });
      expect(res.statusCode).toBe(400);
      expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('allows a legal transition', async () => {
      const { res, written } = await call({ status: 'raising' }, { current: { SPVID, Status: 'in_review' } });
      expect(res.statusCode).toBe(200);
      expect(written.Status).toBe('raising');
    });

    // Role guards that transitionStatus enforces must hold here too.
    it('refuses closing -> wired for a non-admin', async () => {
      const { res } = await call(
        { status: 'wired' },
        { current: { SPVID, Status: 'closing' }, user: { userId: 'f1', role: 'founder' } }
      );

      expect(res.statusCode).toBe(403);
      expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('allows closing -> wired for an admin', async () => {
      const { res } = await call(
        { status: 'wired' },
        { current: { SPVID, Status: 'closing' }, user: { userId: 'a1', role: 'admin' } }
      );
      expect(res.statusCode).toBe(200);
    });

    it.each(['manager', 'service_provider', 'investor'])(
      'refuses a cancel by "%s" (not admin, founder, or fund lead)',
      async (role) => {
        const { res } = await call(
          { status: 'canceled' },
          { current: { SPVID, Status: 'raising' }, user: { userId: 'u1', role } }
        );

        expect(res.statusCode).toBe(403);
        expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
      }
    );

    // super_admin is strictly MORE privileged than admin, but every lifecycle
    // guard tested `role !== 'admin'` literally and so excluded it. Confirmed
    // live: a Super Admin got 403 cancelling an SPV on both this path and the
    // dedicated /status endpoint, while a plain admin succeeded.
    it.each(['admin', 'super_admin', 'superadmin', 'founder'])(
      'allows a cancel by "%s"',
      async (role) => {
        const { res } = await call(
          { status: 'canceled' },
          { current: { SPVID, Status: 'raising' }, user: { userId: 'u1', role } }
        );
        expect(res.statusCode).toBe(200);
      }
    );

    it('allows super_admin to go closing -> wired', async () => {
      const { res } = await call(
        { status: 'wired' },
        { current: { SPVID, Status: 'closing' }, user: { userId: 'sa1', role: 'super_admin' } }
      );
      expect(res.statusCode).toBe(200);
    });

    it('allows the fund lead to cancel their own SPV', async () => {
      const { res } = await call(
        { status: 'canceled' },
        {
          current: { SPVID, Status: 'raising', fundLead: 'lead-1' },
          user: { userId: 'lead-1', role: 'manager' }
        }
      );
      expect(res.statusCode).toBe(200);
    });

    it('appends a statusHistory entry recording who changed it', async () => {
      const { written } = await call(
        { status: 'raising' },
        {
          current: { SPVID, Status: 'in_review', statusHistory: [{ status: 'draft', changedAt: 'x', changedBy: 'y' }] },
          user: { userId: 'admin-1', role: 'admin' }
        }
      );

      expect(written.statusHistory).toHaveLength(2);
      expect(written.statusHistory[1]).toMatchObject({ status: 'raising', changedBy: 'admin-1' });
    });

    it('does not re-record history for a no-change status write', async () => {
      const { res, written } = await call(
        { status: 'in_review', name: 'Rename only' },
        { current: { SPVID, Status: 'in_review' } }
      );

      expect(res.statusCode).toBe(200);
      expect(written.statusHistory).toBeUndefined();
      expect(written.Name).toBe('Rename only');
    });

    it('404s when the SPV does not exist', async () => {
      SPV.findOne.mockResolvedValue(null);
      SPV.findById.mockResolvedValue(null);
      const req = httpMocks.createRequest({ params: { id: 'nope' }, body: { status: 'canceled' } });
      req.user = { userId: 'a1', role: 'admin' };
      const res = httpMocks.createResponse();
      await spvController.updateSPV(req, res);

      expect(res.statusCode).toBe(404);
      expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('still rejects an entirely invalid status value', async () => {
      const { res } = await call({ status: 'not_a_real_status' });
      expect(res.statusCode).toBe(400);
      expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });
});
