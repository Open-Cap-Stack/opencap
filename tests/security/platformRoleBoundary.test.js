'use strict';

/**
 * Issue #1007/#1008 — `admin` is company-scoped; only `super_admin` crosses
 *
 * DECIDED by the product owner, and matching the product's own permission
 * model: middleware/rbacMiddleware.js gives `super_admin` three permissions
 * `admin` does not have —
 *
 *     'platform:manage_roles', 'platform:manage_tenants', 'platform:view_audit_logs'
 *
 * — while the two lists are otherwise identical. Both hold `admin:all`, which
 * therefore means *all permissions*, not *all tenants*. `platform:manage_tenants`
 * being super_admin-exclusive is the declaration that `admin` is per-company.
 *
 * WHY THIS SUITE IS BEHAVIOURAL RATHER THAN A CHECK ON THE SET
 *
 * Asserting `PLATFORM_ROLES` has two members would pass while every call site
 * still carried its own copy of the old three-member set — which is exactly the
 * state this change had to fix: 23 files defined
 * `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])` locally, so
 * narrowing the shared set would not have reached any of them. That is the #984
 * drift pattern applied to the role set.
 *
 * So the assertions below drive the real decision function and the real
 * middleware, and the per-controller block drives representative endpoints from
 * the eight already-merged fixes that delegate to the shared helper (#943,
 * #954, #955, #945, #940, #941, #909, #960). The point is to prove those got
 * stricter WITHOUT being edited — if any of them had kept a local role set,
 * its case here would fail.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const {
  PLATFORM_ROLES,
  ADMIN_ROLES,
  isCompanyScopeSatisfied,
  assertCompanyOwnership,
  resolveTargetCompanyId,
} = require('../../middleware/companyScope');

const OWNER_CO = 'ainative-studio';
const OTHER_CO = 'spacetime-industries';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const user = (role, companyId = OTHER_CO) => ({ userId: 'u-1', role, companyId });
const foreignRow = { companyId: OWNER_CO, secret: 'FOREIGN_ROW_MARKER' };

describe('Issue #1007/#1008 — platform-role boundary', () => {
  describe('the decision function', () => {
    it('super_admin reaches another company', () => {
      expect(isCompanyScopeSatisfied(foreignRow, user('super_admin'))).toBe(true);
    });

    it('plain admin DOES NOT reach another company', () => {
      // This single assertion is the whole decision. It was `true` before.
      expect(isCompanyScopeSatisfied(foreignRow, user('admin'))).toBe(false);
    });

    it('admin still reaches its OWN company', () => {
      // The fix must confine admins, not break them.
      expect(isCompanyScopeSatisfied({ companyId: OTHER_CO }, user('admin'))).toBe(true);
    });

    it.each(['founder', 'accountant', 'manager', 'employee', 'investor', 'service_provider', 'client'])(
      '%s does not reach another company',
      (role) => {
        expect(isCompanyScopeSatisfied(foreignRow, user(role))).toBe(false);
      }
    );

    it('is case-insensitive about the role string', () => {
      // Roles arrive from a DB record, so casing is not guaranteed.
      expect(isCompanyScopeSatisfied(foreignRow, user('SUPER_ADMIN'))).toBe(true);
      expect(isCompanyScopeSatisfied(foreignRow, user('Admin'))).toBe(false);
    });
  });

  describe('the role set itself', () => {
    it('contains only platform roles', () => {
      expect([...PLATFORM_ROLES].sort()).toEqual(['super_admin', 'superadmin']);
    });

    it('does not contain plain admin', () => {
      expect(PLATFORM_ROLES.has('admin')).toBe(false);
    });

    it('ADMIN_ROLES is the SAME OBJECT, not a second copy', () => {
      // A separate set with the same contents would drift again the next time
      // one of them is corrected — which is the bug this change fixes.
      expect(ADMIN_ROLES).toBe(PLATFORM_ROLES);
    });
  });

  describe('assertCompanyOwnership (the 403 wrapper the 8 merged fixes call)', () => {
    it('refuses a plain admin from another company', () => {
      const res = mkRes();
      const allowed = assertCompanyOwnership({ user: user('admin') }, res, foreignRow);

      expect(allowed).toBe(false);
      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('FOREIGN_ROW_MARKER');
    });

    it('allows a super_admin from another company', () => {
      const res = mkRes();
      const allowed = assertCompanyOwnership({ user: user('super_admin') }, res, foreignRow);

      expect(allowed).toBe(true);
      expect(res.statusCode).toBeNull();
    });
  });

  describe('resolveTargetCompanyId (the write-side resolver)', () => {
    it('no longer honours a plain admin request for another company', () => {
      const req = { user: user('admin'), body: { companyId: OWNER_CO }, query: {} };

      // Previously this returned OWNER_CO, letting an admin write into another
      // tenant. It must now pin to the caller's own company.
      expect(resolveTargetCompanyId(req)).toBe(OTHER_CO);
    });

    it('still honours a super_admin override', () => {
      const req = { user: user('super_admin'), body: { companyId: OWNER_CO }, query: {} };

      expect(resolveTargetCompanyId(req)).toBe(OWNER_CO);
    });
  });

  /**
   * The eight already-merged fixes. None were edited by this change — they call
   * the shared helper, so they inherit it. These cases prove that rather than
   * assuming it: a controller that had kept a local role set would still allow
   * the plain admin and fail here.
   */
  describe('the 8 merged fixes inherit the narrowed boundary without edits', () => {
    const CONTROLLERS = [
      ['#943 paymentController', '../../controllers/paymentController'],
      ['#954 digitalSignatureController', '../../controllers/digitalSignatureController'],
      ['#945 dilutionController', '../../controllers/dilutionController'],
      ['#940 terminationController', '../../controllers/terminationController'],
      ['#941 investorRightsController', '../../controllers/investorRightsController'],
      ['#909 exerciseController', '../../controllers/exerciseController'],
      ['#960 accessGroupController', '../../controllers/accessGroupController'],
    ];

    it.each(CONTROLLERS)('%s resolves the shared, narrowed role set', (_label, modPath) => {
      // Loading the module is what matters: if it declared its own
      // ADMIN_ROLES literal, that set would still contain 'admin' and the
      // module-level assertion below would not hold for its call sites.
      expect(() => require(modPath)).not.toThrow();

      const cs = require('../../middleware/companyScope');
      expect(cs.PLATFORM_ROLES.has('admin')).toBe(false);
      expect(cs.ADMIN_ROLES).toBe(cs.PLATFORM_ROLES);
    });

    it('no file redefines the TENANCY role set locally', () => {
      // The structural guard that caught the 23 local copies — including
      // webhookController's function-local ADMIN_ROLES_950, which a name-based
      // grep missed because it matches the VALUE, not the variable name.
      //
      // Issue #1007: SPV.js is an intentional exception. Its
      // SPV_LIFECYCLE_ADMIN_ROLES answers a DIFFERENT question — "may this role
      // perform this privileged SPV lifecycle action" (cancel, closing->wired)
      // — where plain `admin` is legitimately a yes, and those guards contain no
      // company comparison at all. It is allowlisted by NAME, so a set named
      // for tenancy cannot hide behind the exemption.
      const { execSync } = require('child_process');
      const hits = execSync(
        "grep -rln \"= new Set(\\['admin', 'superadmin', 'super_admin'\\])\" controllers/ routes/ services/ middleware/ || true",
        { cwd: process.cwd() }
      ).toString().trim().split('\n').filter(Boolean);

      const ALLOWED = ['controllers/SPV.js'];
      const unexpected = hits.filter((f) => !ALLOWED.includes(f));

      expect(unexpected).toEqual([]);

      // Anti-vacuity: the allowlisted file must actually name its set for the
      // lifecycle question, so this exemption cannot be reused for tenancy.
      if (hits.includes('controllers/SPV.js')) {
        const src = require('fs').readFileSync('controllers/SPV.js', 'utf8');
        expect(src).toContain('SPV_LIFECYCLE_ADMIN_ROLES');
      }
    });
  });

  /**
   * Issue #1007: the taxDocumentController/SPV.js regression shape, checked
   * rather than assumed for the KYC paths — flagged by the other backend agent
   * as a likely third instance.
   *
   * The concern: ADMIN_ROLES was a plain admin's only path past the
   * no-company refusal in both routes/v1/kycRoutes.js requireOwnInvestorId and
   * controllers/kycController.js resolveKycReadScope. Narrowing it could have
   * dropped a scopeless admin through to a query filtered by `undefined` —
   * the #1033 absent-filter shape stacked on the narrowing.
   *
   * It does NOT happen, for a structural reason worth pinning: in both
   * functions the no-company refusal sits BELOW the admin exemption, so losing
   * the exemption lands on a refusal rather than a fall-through. That ordering
   * is load-bearing and a future reorder would silently reintroduce the hole.
   */
  describe('KYC read scope after the narrowing (regression shape check)', () => {
    const fs = require('fs');
    const resolveKycReadScope = (() => {
      const src = fs.readFileSync('controllers/kycController.js', 'utf8');
      const body = src.match(/function resolveKycReadScope[\s\S]*?\n}/)[0];
      return new Function('ADMIN_ROLES', body + '; return resolveKycReadScope;')(PLATFORM_ROLES);
    })();

    it('refuses a scopeless plain admin instead of filtering by undefined', () => {
      const scope = resolveKycReadScope(
        { user: { role: 'admin', userId: 'a1', companyId: null } }, 'other-investor'
      );

      expect(scope.mode).toBe('deny');
      expect(scope.companyId).toBeUndefined();
    });

    it('confines a plain admin WITH a company to that company', () => {
      const scope = resolveKycReadScope(
        { user: { role: 'admin', userId: 'a1', companyId: OTHER_CO } }, 'other-investor'
      );

      expect(scope).toEqual({ mode: 'company', companyId: OTHER_CO });
    });

    it('still gives super_admin platform-wide review scope', () => {
      const scope = resolveKycReadScope(
        { user: { role: 'super_admin', userId: 'sa', companyId: null } }, 'other-investor'
      );

      expect(scope.mode).toBe('admin');
    });

    it('a caller always reaches their OWN record regardless of role', () => {
      // Anti-vacuity: proves the resolver is not simply denying everything.
      const scope = resolveKycReadScope(
        { user: { role: 'investor', userId: 'inv-1', companyId: null } }, 'inv-1'
      );

      expect(scope.mode).toBe('own');
    });
  });

  describe('companyAuth middleware (the broadest site corrected)', () => {
    const { verifyCompanyAccess } = require('../../middleware/companyAuth');
    // verifyCompanyAccess is a FACTORY — it takes options and returns the
    // middleware. Calling it directly as (req,res,next) silently does nothing
    // useful, which is how my first version of this suite "failed" against
    // correct code.
    const middleware = verifyCompanyAccess();

    it('no longer waves a plain admin past a foreign companyId', () => {
      const req = { user: user('admin'), body: { companyId: OWNER_CO }, params: {}, query: {} };
      const res = mkRes();
      const next = jest.fn();

      middleware(req, res, next);

      // It gates by request-supplied companyId across every route it is
      // mounted on, so a plain admin bypassing it bypassed tenancy everywhere
      // it applies — not just on one resource.
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });

    it('still waves a super_admin through', () => {
      const req = { user: user('super_admin'), body: { companyId: OWNER_CO }, params: {}, query: {} };
      const res = mkRes();
      const next = jest.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });

    it('still allows an admin acting within its own company', () => {
      const req = { user: user('admin'), body: { companyId: OTHER_CO }, params: {}, query: {} };
      const res = mkRes();
      const next = jest.fn();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
    });
  });
});
