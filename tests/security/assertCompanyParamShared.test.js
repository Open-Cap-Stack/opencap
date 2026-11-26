/**
 * Issue #1148 — the path-param company-ownership check was duplicated across
 * NINE controllers and 53 call sites.
 *
 * The global `verifyCompanyAccess` middleware cannot see path params
 * (#1050/#1051): an `app.use(path, mw)` callback runs before Express has
 * matched the route, so `req.params` is empty there. So each controller added
 * its own local `assertCompanyParam` (#1011/#1016/#1017/#1019) — exactly the
 * drift shape #1007/#1008 spent PR #1076 eliminating for ADMIN_ROLES.
 *
 * WHAT THIS SUITE IS FOR. The value of the change is drift PREVENTION, so the
 * assertions that matter are:
 *
 *   1. the behaviour is UNCHANGED at every migrated site, including both
 *      response envelopes — a refactor that quietly alters an authorization
 *      answer is worse than the duplication it removes; and
 *   2. no controller still carries a local copy, because one straggler
 *      reproduces the whole problem and is invisible once the shared helper
 *      exists (the #1075 partial-sweep shape).
 *
 * A NEAR-MISS RECORDED IN THE HELPER'S OWN COMMENT: five copies gated on
 * `ADMIN_ROLES` and four on `PLATFORM_ROLES`, which reads like two different
 * policies — and merging them would then have let a company-scoped `admin`
 * cross tenants, the #1007 bug itself. It does not, because
 * `ADMIN_ROLES = PLATFORM_ROLES` is the same object. That is asserted here
 * rather than trusted, since the whole refactor rests on it.
 */
process.env.SKIP_DB_SETUP = 'true';

const {
  assertCompanyParam,
  PLATFORM_ROLES,
  ADMIN_ROLES,
  isPlatformRole,
} = require('../../middleware/companyScope');

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
}

const OWN = 'comp_mine';
const OTHER = 'comp_theirs';

function req(user) {
  return { user };
}

describe('#1148 the premise this refactor rests on', () => {
  it('ADMIN_ROLES and PLATFORM_ROLES are the SAME object', () => {
    /**
     * If these ever diverge, the nine migrated sites change authorization
     * silently — five of them had been written against ADMIN_ROLES. This is
     * the single assertion that makes the merge safe, so it is pinned
     * explicitly rather than left as a comment.
     */
    expect(ADMIN_ROLES).toBe(PLATFORM_ROLES);
  });

  it('contains only the platform tier, never company-scoped admin', () => {
    expect(isPlatformRole('super_admin')).toBe(true);
    expect(isPlatformRole('superadmin')).toBe(true);
    // The #1007/#1008 line: `admin` is company-scoped.
    expect(isPlatformRole('admin')).toBe(false);
    expect(isPlatformRole('founder')).toBe(false);
    expect(isPlatformRole('manager')).toBe(false);
  });
});

describe('#1148 assertCompanyParam preserves the behaviour of all nine copies', () => {
  it('allows a caller acting on their own company', () => {
    const res = mockRes();
    expect(assertCompanyParam(req({ role: 'founder', companyId: OWN }), res, OWN)).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('403s a caller naming another company', () => {
    const res = mockRes();
    expect(assertCompanyParam(req({ role: 'founder', companyId: OWN }), res, OTHER)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Access denied: resource belongs to another company',
    });
  });

  it('403s a caller with no company scope rather than treating it as a wildcard', () => {
    // The platform really issues scopeless tokens (#996/#1033), so this is a
    // reachable caller, not a synthetic one.
    for (const companyId of [null, undefined, '']) {
      const res = mockRes();
      expect(assertCompanyParam(req({ role: 'founder', companyId }), res, OWN)).toBe(false);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: 'Access denied: no company scope' });
    }
  });

  it('lets a platform role cross companies', () => {
    const res = mockRes();
    expect(assertCompanyParam(req({ role: 'super_admin', companyId: 'comp_hq' }), res, OTHER)).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('lets a platform role through even with NO company of its own', () => {
    const res = mockRes();
    expect(assertCompanyParam(req({ role: 'super_admin' }), res, OTHER)).toBe(true);
  });

  it('does NOT let a company-scoped admin cross companies (#1007)', () => {
    // The assertion that would catch a future widening of the role set.
    const res = mockRes();
    expect(assertCompanyParam(req({ role: 'admin', companyId: OWN }), res, OTHER)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('normalises role casing, so a stored Super_Admin is still platform (#1007)', () => {
    for (const role of ['Super_Admin', 'SUPER_ADMIN', 'SuperAdmin']) {
      const res = mockRes();
      expect(assertCompanyParam(req({ role, companyId: 'comp_hq' }), res, OTHER)).toBe(true);
    }
  });

  it('refuses an absent req.user rather than throwing', () => {
    const res = mockRes();
    expect(assertCompanyParam({}, res, OWN)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('preserves the {success:false} envelope for the two callers that used it', () => {
    // dilutionController and subscriptionTierController answered
    // `{success:false, error}`. A client switching on `body.success` would
    // start reading undefined if this were flattened to a bare {error}.
    const res = mockRes();
    assertCompanyParam(req({ role: 'founder', companyId: OWN }), res, OTHER, { success: true });
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      error: 'Access denied: resource belongs to another company',
    });
  });

  it('preserves the {success:false} envelope on the no-scope branch too', () => {
    const res = mockRes();
    assertCompanyParam(req({ role: 'founder' }), res, OWN, { success: true });
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      error: 'Access denied: no company scope',
    });
  });

  it('defaults to the bare {error} envelope the other seven used', () => {
    const res = mockRes();
    assertCompanyParam(req({ role: 'founder', companyId: OWN }), res, OTHER);
    const body = res.json.mock.calls[0][0];
    expect(body).not.toHaveProperty('success');
    expect(body).toHaveProperty('error');
  });
});

describe('#1148 no controller still carries a local copy', () => {
  const fs = require('fs');
  const path = require('path');

  /**
   * The nine files #1148 names, plus the five its list omitted. One straggler
   * reproduces the whole problem and is INVISIBLE once the shared helper
   * exists — the #1075 partial-sweep shape, where a fix landed in one function
   * of a file and the rest were assumed done.
   */
  const MIGRATED = [
    'financialAnalyticsController.js',
    'riskAssessmentController.js',
    'fundraisingAnalyticsController.js',
    'advancedAnalyticsController.js',
    'terminationController.js',
    'dilutionController.js',
    'exerciseController.js',
    'investorRightsController.js',
    'subscriptionTierController.js',
  ];

  function codeOf(file) {
    return fs.readFileSync(path.join(__dirname, '../../controllers', file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');
  }

  it.each(MIGRATED)('%s defines no local assertCompanyParam', (file) => {
    const code = codeOf(file);
    expect(code).not.toMatch(/const\s+assertCompanyParam\s*=/);
    // Non-vacuity: the comment strip must not have eaten the module.
    expect(code).toMatch(/module\.exports|exports\./);
  });

  it.each(MIGRATED)('%s imports the shared helper instead', (file) => {
    expect(codeOf(file)).toMatch(/assertCompanyParam/);
    expect(codeOf(file)).toMatch(/require\(.*middleware\/companyScope.*\)/);
  });

  it('repo-wide: no controller defines a local copy any more', () => {
    /**
     * A per-file list can only assert about files someone thought to list —
     * and #1148's own list was 4 of 11. This scans the directory instead, so a
     * NEW controller that hand-rolls the check fails here rather than being
     * discovered by the next sweep.
     */
    const dir = path.join(__dirname, '../../controllers');
    const offenders = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.js'))
      .filter((f) => /const\s+assertCompanyParam\s*=/.test(codeOf(f)));

    expect(offenders).toEqual([]);
  });

  it('self-test: the scan can still match, so an empty result is not vacuous', () => {
    // If the pattern stopped matching anything at all, the assertion above
    // would pass for the wrong reason.
    const probe = 'const assertCompanyParam = (req, res) => true;';
    expect(/const\s+assertCompanyParam\s*=/.test(probe)).toBe(true);
  });
});
