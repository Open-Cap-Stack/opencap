'use strict';

/**
 * Issues #1252 and #1165 — middleware/rbacMiddleware.js role matching.
 *
 * #1252: hasRole() compared `roles.includes(req.user.role)` case-sensitively,
 * while every call site passes lowercase literals. A stored 'ADMIN' /
 * 'Super_Admin' / 'Founder' was therefore 403'd on all 109 route files that
 * mount this gate. It failed closed (a lockout, not an escalation) but the
 * highest-privilege accounts on the platform were the ones affected, and the
 * 403 text blamed permissions rather than string casing.
 *
 * #1165: 'security_analyst' and 'finance' appeared in hasRole gates but in no
 * role map, so those gate entries matched nobody — gates that read as broader
 * than they were.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');

const {
  hasRole,
  hasPermission,
  getUserPermissions,
  rolePermissions,
} = require('../../middleware/rbacMiddleware');
const { isPlatformRole } = require('../../middleware/companyScope');

function run(middleware, user) {
  const req = { user };
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  const next = jest.fn();
  middleware(req, res, next);
  return { res, next };
}

describe('Issue #1252: hasRole() is case-insensitive on both sides', () => {
  describe('admits non-lowercase spellings of an allowed role', () => {
    const SPELLINGS = ['super_admin', 'SUPER_ADMIN', 'Super_Admin', 'sUpEr_AdMiN'];

    it.each(SPELLINGS)('admits %s against a super_admin gate', (storedRole) => {
      const { res, next } = run(hasRole(['super_admin']), { role: storedRole });
      expect(next).toHaveBeenCalled();
      expect(res.statusCode).toBeNull();
    });

    it.each(['admin', 'ADMIN', 'Admin'])('admits %s against an admin gate', (storedRole) => {
      const { res, next } = run(hasRole(['admin', 'founder']), { role: storedRole });
      expect(next).toHaveBeenCalled();
      expect(res.statusCode).toBeNull();
    });

    it.each(['founder', 'Founder', 'FOUNDER'])('admits %s against a founder gate', (storedRole) => {
      const { next } = run(hasRole(['admin', 'founder']), { role: storedRole });
      expect(next).toHaveBeenCalled();
    });

    it('admits a non-lowercase role passed as a bare string rather than an array', () => {
      const { next } = run(hasRole('accountant'), { role: 'Accountant' });
      expect(next).toHaveBeenCalled();
    });

    it('normalises the gate side too, so a mixed-case literal still matches', () => {
      const { next } = run(hasRole(['Admin']), { role: 'admin' });
      expect(next).toHaveBeenCalled();
    });
  });

  describe('still fails closed — no widening beyond casing', () => {
    it('refuses a genuinely unprivileged role', () => {
      const { res, next } = run(hasRole(['admin', 'founder']), { role: 'employee' });
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });

    it.each(['EMPLOYEE', 'Employee', 'eMpLoYeE'])(
      'refuses %s — casing does not buy privilege',
      (storedRole) => {
        const { res, next } = run(hasRole(['admin', 'super_admin']), { role: storedRole });
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(403);
      }
    );

    it('refuses an unknown role entirely', () => {
      const { res } = run(hasRole(['admin']), { role: 'wizard' });
      expect(res.statusCode).toBe(403);
    });

    it('refuses an empty / missing role', () => {
      expect(run(hasRole(['admin']), { role: '' }).res.statusCode).toBe(403);
      expect(run(hasRole(['admin']), {}).res.statusCode).toBe(403);
      expect(run(hasRole(['admin']), { role: null }).res.statusCode).toBe(403);
    });

    it('does not let an empty gate list admit anyone', () => {
      expect(run(hasRole([]), { role: 'super_admin' }).res.statusCode).toBe(403);
    });

    it('still 401s an unauthenticated request', () => {
      const { res, next } = run(hasRole(['admin']), undefined);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
    });

    it('does not admit admin on a super_admin-only gate', () => {
      expect(run(hasRole(['super_admin']), { role: 'admin' }).res.statusCode).toBe(403);
      expect(run(hasRole(['super_admin']), { role: 'ADMIN' }).res.statusCode).toBe(403);
    });
  });

  describe("unifies the platform tier with companyScope's isPlatformRole", () => {
    it.each(['superadmin', 'SUPERADMIN', 'SuperAdmin'])(
      'admits %s wherever super_admin is admitted',
      (storedRole) => {
        // PLATFORM_ROLES deliberately recognises 'superadmin' as an alternate
        // spelling, but no hasRole call site lists it. Previously refused.
        expect(isPlatformRole(storedRole)).toBe(true);
        const { next } = run(hasRole(['super_admin', 'admin']), { role: storedRole });
        expect(next).toHaveBeenCalled();
      }
    );

    it('does NOT widen a gate that omits super_admin', () => {
      // A gate written as founder-only stays founder-only: the platform
      // fallthrough is keyed on the gate itself naming super_admin.
      const { res, next } = run(hasRole(['founder']), { role: 'superadmin' });
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });
  });
});

describe('Issue #1252: getUserPermissions/hasPermission normalise the role too', () => {
  it('resolves role permissions for a stored ADMIN', () => {
    const perms = getUserPermissions({ role: 'ADMIN' });
    expect(perms).toContain('read:companies');
    expect(perms).toContain('admin:all');
  });

  it('resolves role permissions for a stored Founder', () => {
    expect(getUserPermissions({ role: 'Founder' })).toContain('write:equity');
  });

  it('hasPermission admits a stored ADMIN on a permission gate', () => {
    const { next } = run(hasPermission('write:companies'), { role: 'ADMIN' });
    expect(next).toHaveBeenCalled();
  });

  it('hasPermission still refuses a role that lacks the permission', () => {
    const { res, next } = run(hasPermission('delete:companies'), { role: 'EMPLOYEE' });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it('preserves explicitly assigned permissions regardless of role casing', () => {
    const perms = getUserPermissions({ role: 'Employee', permissions: ['custom:thing'] });
    expect(perms).toContain('custom:thing');
    expect(perms).toContain('read:own_equity');
  });

  it('returns only explicit permissions for an unknown role', () => {
    expect(getUserPermissions({ role: 'wizard', permissions: ['x'] })).toEqual(['x']);
  });
});

describe('Issue #1165: no hasRole gate names a role that does not exist', () => {
  const SEARCH_DIRS = ['routes', 'controllers', 'middleware'];

  /** Every role string literal passed to a hasRole(...) call, with its file. */
  function collectGatedRoles() {
    const hits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
          const src = fs.readFileSync(full, 'utf8');
          // Match hasRole( ... ) up to the closing paren of the argument list.
          const calls = src.match(/hasRole\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")/g) || [];
          for (const call of calls) {
            for (const lit of call.match(/['"]([a-zA-Z_][a-zA-Z_0-9]*)['"]/g) || []) {
              hits.push({ role: lit.replace(/['"]/g, ''), file: path.relative(REPO_ROOT, full) });
            }
          }
        }
      }
    };
    for (const d of SEARCH_DIRS) walk(path.join(REPO_ROOT, d));
    return hits;
  }

  it('finds hasRole gates to check (guard is not vacuous)', () => {
    const hits = collectGatedRoles();
    expect(hits.length).toBeGreaterThan(100);
  });

  it('every gated role is defined in rolePermissions', () => {
    const known = new Set(Object.keys(rolePermissions));
    const unknown = collectGatedRoles().filter((h) => !known.has(h.role));
    const detail = unknown.map((h) => `${h.role} @ ${h.file}`).sort();
    expect(detail).toEqual([]);
  });

  it("'finance' no longer appears in any hasRole gate", () => {
    const roles = collectGatedRoles().map((h) => h.role);
    expect(roles).not.toContain('finance');
  });

  it("'security_analyst' is now a defined role, so its gate entry is live", () => {
    expect(Object.keys(rolePermissions)).toContain('security_analyst');
    const { next } = run(hasRole(['admin', 'security_analyst']), { role: 'security_analyst' });
    expect(next).toHaveBeenCalled();
  });

  it('security_analyst is read-only — it must not carry admin:all or platform management', () => {
    const perms = rolePermissions.security_analyst;
    expect(perms).not.toContain('admin:all');
    expect(perms).not.toContain('platform:manage_roles');
    expect(perms).not.toContain('platform:manage_tenants');
    expect(perms.filter((p) => p.startsWith('write:') || p.startsWith('delete:'))).toEqual([]);
    expect(perms).toContain('platform:view_audit_logs');
  });

  it("taxDocumentRoutes' PUT gate still admits exactly admin and accountant", () => {
    // Removing the phantom 'finance' must be a strict no-op on who can write.
    const src = fs.readFileSync(path.join(REPO_ROOT, 'routes/v1/taxDocumentRoutes.js'), 'utf8');
    expect(src).toContain("hasRole(['admin', 'accountant'])");
    // Asserted against the extracted gate literals rather than the raw file, so
    // the explanatory comment that names the removed role does not trip it.
    const gated = collectGatedRoles()
      .filter((h) => h.file === 'routes/v1/taxDocumentRoutes.js')
      .map((h) => h.role);
    expect(gated).not.toContain('finance');

    expect(run(hasRole(['admin', 'accountant']), { role: 'admin' }).next).toHaveBeenCalled();
    expect(run(hasRole(['admin', 'accountant']), { role: 'accountant' }).next).toHaveBeenCalled();
    expect(run(hasRole(['admin', 'accountant']), { role: 'founder' }).res.statusCode).toBe(403);
    expect(run(hasRole(['admin', 'accountant']), { role: 'employee' }).res.statusCode).toBe(403);
  });
});
