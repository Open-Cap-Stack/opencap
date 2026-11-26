'use strict';

/**
 * Issue #1060 — ownership checks that live only in the controller, applied to
 * #973's own siblings.
 *
 * #973's fix added a service-layer guard with this reasoning, quoted from the
 * code it added:
 *
 *   "The check lives HERE rather than only in the controller because the
 *    service is the enforcement point — any other caller of waiveRight() would
 *    bypass a controller-only guard. That is #973's lesson, where I closed an
 *    issue having guarded the controller and left the service open."
 *
 * That lesson had not been applied to the siblings in the same file, nor to
 * two other services. None were exploitable through the wired controller — each
 * pre-scopes correctly today — but each was one new caller away from a
 * cross-tenant write: a script, another service, an MCP tool, a future route.
 *
 * THE THREE SHAPES, WORST FIRST
 *
 * 1. `riskAssessmentService.resolveAlert(alertId, resolution, companyId = null)`
 *    guarded itself with `if (companyId) { ...check... }`. The comment directly
 *    above cited #973 and #1011 by number and described the risk correctly —
 *    while the code it described was conditional on its own DEFAULTED
 *    parameter. Any caller omitting the third argument skipped the entire
 *    check. A comment asserting a guard that is not there is worse than no
 *    comment, which is #984's lesson.
 *
 *    It also carried a second, nested fail-open: `existing.companyId &&
 *    existing.companyId !== companyId` admits a row whose own companyId is
 *    falsy to ANY caller — #970's null-passthrough, reimplemented locally.
 *
 * 2. `investorRightsService.updateRight/exerciseRight/waiveRight` take
 *    `(id, data, userId)` — no company parameter at all, no comparison
 *    anywhere. They findById and mutate.
 *
 * 3. `auditLogService.getAuditLogById(logId)` has no company parameter either,
 *    so tenancy could not be checked at that layer under any circumstance.
 *
 * THE DESIGN CONSTRAINT THAT SHAPES THE FIX
 *
 * Option (a) from the issue — require a scope argument and refuse when absent
 * — cannot be "throw if falsy", because `riskAssessmentController` passes
 * `null` DELIBERATELY for a platform caller:
 *
 *     isPlatformCaller(req) ? null : req.user?.companyId
 *
 * Refusing falsy would break super_admin, which is the #1007 trap exactly
 * (that fix broke SPV lifecycle transitions by failing closed on a case that
 * was legitimate). So "no scope" must be EXPRESSIBLE but never IMPLICIT: an
 * explicit platform-scope sentinel is accepted, and an omitted argument is
 * refused. Omission is the bug; deliberate platform access is not.
 */

jest.unmock('../../services/databaseAdapter');
jest.unmock('../../services/zerodbService');

const PLATFORM = require('../../middleware/companyScope');

describe('#1060.1 — riskAssessmentService.resolveAlert', () => {
  let service;
  let adapter;

  const ALERT = { logId: 'AL-1', alertId: 'AL-1', companyId: 'ainative-studio', status: 'open' };

  beforeEach(() => {
    jest.resetModules();
    adapter = require('../../services/databaseAdapter');
    service = require('../../services/riskAssessmentService');
    jest.spyOn(adapter, 'findByIdAndUpdate').mockResolvedValue({ ...ALERT, status: 'resolved' });
  });

  afterEach(() => jest.restoreAllMocks());

  it('refuses when the company scope argument is OMITTED', async () => {
    // The core defect. `companyId = null` defaulted, and `if (companyId)`
    // skipped the whole check — so any caller that simply did not know to pass
    // a third argument wrote across tenants with no error.
    jest.spyOn(adapter, 'findById').mockResolvedValue({ ...ALERT });

    await expect(service.resolveAlert('AL-1', { resolvedBy: 'u1' })).rejects.toThrow();
    expect(adapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a foreign company', async () => {
    jest.spyOn(adapter, 'findById').mockResolvedValue({ ...ALERT });

    await expect(
      service.resolveAlert('AL-1', { resolvedBy: 'u1' }, 'spacetime-industries')
    ).rejects.toThrow(/not found/i);
    expect(adapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('allows the owning company', async () => {
    jest.spyOn(adapter, 'findById').mockResolvedValue({ ...ALERT });

    const out = await service.resolveAlert('AL-1', { resolvedBy: 'u1' }, 'ainative-studio');

    expect(out).toBeTruthy();
    expect(adapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('refuses a row whose OWN companyId is falsy — #970 null-passthrough', async () => {
    // The second, nested fail-open: `existing.companyId && existing.companyId
    // !== companyId` admitted an untenanted row to any caller. Tenancy that
    // cannot be established is denied, per #970's production-measured decision.
    jest.spyOn(adapter, 'findById').mockResolvedValue({ ...ALERT, companyId: null });

    await expect(
      service.resolveAlert('AL-1', { resolvedBy: 'u1' }, 'ainative-studio')
    ).rejects.toThrow(/not found/i);
    expect(adapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('a PLATFORM caller may still resolve any alert, via an explicit sentinel', async () => {
    // The #1007 guard. riskAssessmentController deliberately passes a
    // platform scope for super_admin; refusing that would break it. The
    // point is that platform access must be EXPLICIT, never the result of an
    // omitted argument.
    jest.spyOn(adapter, 'findById').mockResolvedValue({ ...ALERT });

    const out = await service.resolveAlert(
      'AL-1', { resolvedBy: 'u1' }, service.PLATFORM_SCOPE
    );

    expect(out).toBeTruthy();
    expect(adapter.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('still refuses a missing alert', async () => {
    jest.spyOn(adapter, 'findById').mockResolvedValue(null);

    await expect(
      service.resolveAlert('AL-NOPE', { resolvedBy: 'u1' }, 'ainative-studio')
    ).rejects.toThrow(/not found/i);
  });
});

describe('#1060.2 — investorRightsService mutators', () => {
  let service;
  let adapter;

  const RIGHT = {
    rightId: 'IR-1',
    row_id: 'rid-1',
    companyId: 'ainative-studio',
    rightType: 'PRO_RATA',
    status: 'ACTIVE',
    auditTrail: [],
  };

  const scenarios = [
    ['updateRight', (s, scope) => s.updateRight('IR-1', { notes: 'x' }, 'u1', scope)],
    ['exerciseRight', (s, scope) => s.exerciseRight('IR-1', { notes: 'x' }, 'u1', scope)],
    ['waiveRight', (s, scope) => s.waiveRight('IR-1', { reason: 'x' }, 'u1', scope)],
  ];

  beforeEach(() => {
    jest.resetModules();
    adapter = require('../../services/databaseAdapter');
    service = require('../../services/investorRightsService');
    jest.spyOn(adapter, 'findByIdAndUpdate').mockResolvedValue({ ...RIGHT });
    jest.spyOn(adapter, 'find').mockResolvedValue([]);
  });

  afterEach(() => jest.restoreAllMocks());

  describe.each(scenarios)('%s', (name, run) => {
    it('refuses when the company scope is omitted', async () => {
      jest.spyOn(adapter, 'findById').mockResolvedValue({ ...RIGHT });

      await expect(run(service, undefined)).rejects.toThrow();
      expect(adapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('refuses a foreign company', async () => {
      jest.spyOn(adapter, 'findById').mockResolvedValue({ ...RIGHT });

      await expect(run(service, 'spacetime-industries')).rejects.toThrow(/not found/i);
      expect(adapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('refuses a right whose own companyId is falsy (#970)', async () => {
      jest.spyOn(adapter, 'findById').mockResolvedValue({ ...RIGHT, companyId: null });

      await expect(run(service, 'ainative-studio')).rejects.toThrow(/not found/i);
      expect(adapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      jest.spyOn(adapter, 'findById').mockResolvedValue({ ...RIGHT });

      await expect(run(service, 'ainative-studio')).resolves.toBeTruthy();
      expect(adapter.findByIdAndUpdate).toHaveBeenCalled();
    });

    it('allows an explicit platform scope', async () => {
      jest.spyOn(adapter, 'findById').mockResolvedValue({ ...RIGHT });

      await expect(run(service, service.PLATFORM_SCOPE)).resolves.toBeTruthy();
    });
  });
});

describe('#1060.3 — auditLogService.getAuditLogById', () => {
  let service;

  const LOG = {
    logId: 'LOG-1',
    companyId: 'ainative-studio',
    action: 'DELETE_DOCUMENT',
    userId: 'u1',
  };

  const stubQuery = (rows) => {
    const zerodbService = require('../../services/zerodbService');
    jest.spyOn(zerodbService, 'queryTable').mockResolvedValue({ data: rows, total: rows.length });
  };

  beforeEach(() => {
    jest.resetModules();
    service = require('../../services/auditLogService');
  });

  afterEach(() => jest.restoreAllMocks());

  it('refuses when the company scope is omitted', async () => {
    // Previously `getAuditLogById(logId)` — no company parameter at all, so
    // tenancy could not be checked at this layer under any circumstance. An
    // audit log records who did what inside a company: actor, action, resource.
    stubQuery([{ row_data: LOG }]);

    await expect(service.getAuditLogById('LOG-1')).rejects.toThrow();
  });

  it('returns null for a foreign company rather than the row', async () => {
    // null, not a throw, and byte-identical to genuinely-missing, so logIds
    // cannot be enumerated across tenants — mirroring the controller's #1015
    // decision rather than inventing a second rule.
    stubQuery([{ row_data: LOG }]);

    await expect(
      service.getAuditLogById('LOG-1', 'spacetime-industries')
    ).resolves.toBeNull();
  });

  it('returns the row for the owning company', async () => {
    stubQuery([{ row_data: LOG }]);

    const out = await service.getAuditLogById('LOG-1', 'ainative-studio');

    expect(out).toMatchObject({ logId: 'LOG-1' });
  });

  it('returns null for a log whose own companyId is falsy (#970)', async () => {
    stubQuery([{ row_data: { ...LOG, companyId: null } }]);

    await expect(service.getAuditLogById('LOG-1', 'ainative-studio')).resolves.toBeNull();
  });

  it('allows an explicit platform scope', async () => {
    stubQuery([{ row_data: LOG }]);

    const out = await service.getAuditLogById('LOG-1', service.PLATFORM_SCOPE);

    expect(out).toMatchObject({ logId: 'LOG-1' });
  });

  it('still returns null when the log genuinely does not exist', async () => {
    stubQuery([]);

    await expect(
      service.getAuditLogById('LOG-NOPE', 'ainative-studio')
    ).resolves.toBeNull();
  });
});

describe('#1060 — the guard is shared, not reimplemented four times', () => {
  /**
   * #984's lesson: six controllers independently copy-pasted the same
   * ownership comparison, and when #970 fixed the shared helper the copies
   * drifted. Four new service-layer guards would be four new copies, so they
   * all route through one exported helper and the sentinel is a single value.
   */
  it('every patched service exposes the SAME PLATFORM_SCOPE sentinel', () => {
    const risk = require('../../services/riskAssessmentService');
    const rights = require('../../services/investorRightsService');
    const audit = require('../../services/auditLogService');

    expect(risk.PLATFORM_SCOPE).toBeDefined();
    expect(rights.PLATFORM_SCOPE).toBe(risk.PLATFORM_SCOPE);
    expect(audit.PLATFORM_SCOPE).toBe(risk.PLATFORM_SCOPE);
  });

  it('the sentinel is not a value a companyId could ever collide with', () => {
    const { PLATFORM_SCOPE } = require('../../middleware/companyScope');

    // Must not be falsy — the whole point is that omission is distinguishable
    // from deliberate platform access.
    expect(PLATFORM_SCOPE).toBeTruthy();
    // Must not look like a real tenant id (COMP-*, ainative-studio, ...).
    expect(PLATFORM_SCOPE).not.toMatch(/^(COMP-|[a-z]+-[a-z]+$)/);
    expect(PLATFORM_SCOPE.length).toBeGreaterThan(20);
  });

  it('the sentinel survives jest.resetModules() — it is NOT a Symbol', () => {
    // A real regression guard, not hypothetical. The first implementation used
    // a Symbol, and riskAlertScoping.test.js (which calls resetModules() then
    // re-requires the controller) failed with two identical-LOOKING values:
    // the controller's fresh module instance held a different Symbol from the
    // test's. A sentinel whose job is to be recognised must not depend on
    // module identity, so identity has to survive a reload.
    const before = require('../../middleware/companyScope').PLATFORM_SCOPE;
    jest.resetModules();
    const after = require('../../middleware/companyScope').PLATFORM_SCOPE;

    expect(after).toBe(before);
    expect(typeof after).toBe('string');
  });

  it('companyScope still exposes PLATFORM_ROLES, which controllers map from', () => {
    // The sentinel is a SERVICE-layer concept; deciding who deserves it stays
    // a controller/middleware concern, and that decision already has one home.
    expect(PLATFORM.PLATFORM_ROLES).toBeDefined();
    expect(PLATFORM.PLATFORM_ROLES.has('super_admin')).toBe(true);
    expect(PLATFORM.PLATFORM_ROLES.has('admin')).toBe(false);
  });
});
