'use strict';

/**
 * Issue #1175 — un-normalised `ADMIN_ROLES.has(req.user?.role)` platform-role
 * checks in paymentController and safeController.
 *
 * `ADMIN_ROLES` is the shared `PLATFORM_ROLES` Set from middleware/companyScope.js,
 * whose members are lowercase only ('superadmin', 'super_admin'). A raw `.has()`
 * against it therefore misses a stored 'Super_Admin' / 'SUPER_ADMIN', and the
 * platform-operator tier is DENIED. Roles arrive from a DB user record rather
 * than a validated enum — #1252 established that this codebase demonstrably
 * writes non-lowercase role values — so the casing is not hypothetical.
 *
 * Direction matters: these checks fail CLOSED, so the bug is a lockout of a
 * legitimate operator, not an escalation. The tests below therefore assert both
 * halves: a non-lowercase platform role is admitted, AND no non-platform role
 * (in any casing) gains anything.
 *
 * Three call sites, all fixed by routing through the shared `isPlatformRole`:
 *   - paymentController.assertCustomerOwnership  (gates addPaymentMethod,
 *     removePaymentMethod, getPaymentMethods, setDefaultPaymentMethod)
 *   - safeController.getCompanySAFEs
 *   - safeController.getCompanySummary
 */

const PLATFORM_SPELLINGS = ['super_admin', 'SUPER_ADMIN', 'Super_Admin', 'sUpEr_AdMiN',
  'superadmin', 'SUPERADMIN', 'SuperAdmin'];

// Casings of roles that are NOT platform tier. #1007/#1008 deliberately
// narrowed PLATFORM_ROLES to super_admin only — 'admin' is company-scoped — so
// none of these may cross a tenant boundary, whatever their casing.
const NON_PLATFORM_SPELLINGS = ['admin', 'ADMIN', 'Admin', 'founder', 'Founder',
  'accountant', 'employee', 'EMPLOYEE', 'investor'];

const OWN_COMPANY = 'company-caller';
const OTHER_COMPANY = 'company-victim';

function makeRes() {
  return {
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
}

jest.mock('../../services/paymentService', () => ({
  getCustomerCompanyId: jest.fn(),
  addPaymentMethod: jest.fn(),
  removePaymentMethod: jest.fn(),
  getPaymentMethods: jest.fn(),
  setDefaultPaymentMethod: jest.fn(),
}));

jest.mock('../../models/SAFE', () => ({
  find: jest.fn(),
  getTotalFundedAmount: jest.fn(),
  getPendingConversion: jest.fn(),
}));

const paymentService = require('../../services/paymentService');
const SAFE = require('../../models/SAFE');
const paymentController = require('../../controllers/paymentController');
const safeController = require('../../controllers/safeController');
const { PLATFORM_ROLES, isPlatformRole } = require('../../middleware/companyScope');

describe('Issue #1175: PLATFORM_ROLES is lowercase-only, so a raw .has() is a trap', () => {
  it('holds only lowercase members — the precondition for the whole bug', () => {
    expect(PLATFORM_ROLES.size).toBeGreaterThan(0);
    for (const role of PLATFORM_ROLES) {
      expect(role).toBe(role.toLowerCase());
    }
  });

  it.each(['Super_Admin', 'SUPER_ADMIN'])(
    'raw .has(%s) is false while isPlatformRole() is true — the exact drift',
    (stored) => {
      expect(PLATFORM_ROLES.has(stored)).toBe(false);
      expect(isPlatformRole(stored)).toBe(true);
    }
  );
});

// ---------------------------------------------------------------------------
// paymentController.assertCustomerOwnership
// ---------------------------------------------------------------------------

describe('Issue #1175: paymentController payment-method handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The customer belongs to a DIFFERENT company than the caller, so the only
    // thing that can admit the caller is the platform-role branch. That makes
    // each assertion below actually about role normalisation.
    paymentService.getCustomerCompanyId.mockResolvedValue(OTHER_COMPANY);
    paymentService.getPaymentMethods.mockResolvedValue([{ id: 'pm_1' }]);
    paymentService.removePaymentMethod.mockResolvedValue({ removed: true });
    paymentService.setDefaultPaymentMethod.mockResolvedValue({ default: 'pm_1' });
    paymentService.addPaymentMethod.mockResolvedValue({ id: 'pm_new' });
  });

  describe('getPaymentMethods', () => {
    it.each(PLATFORM_SPELLINGS)(
      'admits a platform operator whose stored role is %s',
      async (role) => {
        const req = {
          params: { customerId: 'cus_1' },
          query: {},
          user: { role, companyId: OWN_COMPANY },
        };
        const res = makeRes();
        await paymentController.getPaymentMethods(req, res, jest.fn());

        expect(res.statusCode).toBe(200);
        // Non-vacuous: the service was actually reached, not short-circuited.
        expect(paymentService.getPaymentMethods).toHaveBeenCalledWith('cus_1', {});
      }
    );

    it.each(NON_PLATFORM_SPELLINGS)(
      'still refuses %s on another company\'s customer — no widening',
      async (role) => {
        const req = {
          params: { customerId: 'cus_1' },
          query: {},
          user: { role, companyId: OWN_COMPANY },
        };
        const res = makeRes();
        await paymentController.getPaymentMethods(req, res, jest.fn());

        expect(res.statusCode).toBe(403);
        expect(paymentService.getPaymentMethods).not.toHaveBeenCalled();
      }
    );

    it('still admits a company-scoped caller on their OWN customer', async () => {
      paymentService.getCustomerCompanyId.mockResolvedValue(OWN_COMPANY);
      const req = {
        params: { customerId: 'cus_1' },
        query: {},
        user: { role: 'admin', companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await paymentController.getPaymentMethods(req, res, jest.fn());

      expect(res.statusCode).toBe(200);
      expect(paymentService.getPaymentMethods).toHaveBeenCalled();
    });

    it('still refuses a caller with no company scope at all', async () => {
      const req = {
        params: { customerId: 'cus_1' },
        query: {},
        user: { role: 'admin' },
      };
      const res = makeRes();
      await paymentController.getPaymentMethods(req, res, jest.fn());

      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({ error: 'Access denied: no company scope' });
    });

    it('still refuses an empty / missing role', async () => {
      for (const role of [undefined, null, '']) {
        jest.clearAllMocks();
        paymentService.getCustomerCompanyId.mockResolvedValue(OTHER_COMPANY);
        const req = {
          params: { customerId: 'cus_1' },
          query: {},
          user: { role, companyId: OWN_COMPANY },
        };
        const res = makeRes();
        await paymentController.getPaymentMethods(req, res, jest.fn());

        expect(res.statusCode).toBe(403);
      }
    });
  });

  describe('removePaymentMethod', () => {
    it.each(PLATFORM_SPELLINGS)('admits stored role %s', async (role) => {
      const req = {
        params: { customerId: 'cus_1', methodId: 'pm_1' },
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await paymentController.removePaymentMethod(req, res, jest.fn());

      expect(res.statusCode).toBe(200);
      expect(paymentService.removePaymentMethod).toHaveBeenCalledWith('pm_1', 'cus_1');
    });

    it.each(NON_PLATFORM_SPELLINGS)('still refuses %s cross-tenant', async (role) => {
      const req = {
        params: { customerId: 'cus_1', methodId: 'pm_1' },
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await paymentController.removePaymentMethod(req, res, jest.fn());

      expect(res.statusCode).toBe(403);
      expect(paymentService.removePaymentMethod).not.toHaveBeenCalled();
    });
  });

  describe('setDefaultPaymentMethod', () => {
    it.each(PLATFORM_SPELLINGS)('admits stored role %s', async (role) => {
      const req = {
        params: { customerId: 'cus_1', methodId: 'pm_1' },
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await paymentController.setDefaultPaymentMethod(req, res, jest.fn());

      expect(res.statusCode).toBe(200);
      expect(paymentService.setDefaultPaymentMethod).toHaveBeenCalledWith('pm_1', 'cus_1');
    });

    it.each(NON_PLATFORM_SPELLINGS)('still refuses %s cross-tenant', async (role) => {
      const req = {
        params: { customerId: 'cus_1', methodId: 'pm_1' },
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await paymentController.setDefaultPaymentMethod(req, res, jest.fn());

      expect(res.statusCode).toBe(403);
      expect(paymentService.setDefaultPaymentMethod).not.toHaveBeenCalled();
    });
  });

  describe('addPaymentMethod', () => {
    it.each(PLATFORM_SPELLINGS)(
      'admits stored role %s on an already-owned customer',
      async (role) => {
        const req = {
          params: { customerId: 'cus_1' },
          body: { type: 'card', last4: '4242' },
          user: { role, companyId: OWN_COMPANY },
        };
        const res = makeRes();
        await paymentController.addPaymentMethod(req, res, jest.fn());

        expect(res.statusCode).toBe(201);
        expect(paymentService.addPaymentMethod).toHaveBeenCalled();
        // The write stays stamped with the EXISTING owner, so admitting the
        // operator does not retenant the payment method.
        expect(paymentService.addPaymentMethod.mock.calls[0][0].companyId)
          .toBe(OTHER_COMPANY);
      }
    );

    it.each(NON_PLATFORM_SPELLINGS)('still refuses %s cross-tenant', async (role) => {
      const req = {
        params: { customerId: 'cus_1' },
        body: { type: 'card', last4: '4242' },
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await paymentController.addPaymentMethod(req, res, jest.fn());

      expect(res.statusCode).toBe(403);
      expect(paymentService.addPaymentMethod).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// safeController.getCompanySAFEs / getCompanySummary
// ---------------------------------------------------------------------------

describe('Issue #1175: safeController.getCompanySAFEs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SAFE.find.mockResolvedValue([
      { safeId: 'SAFE-1', companyId: OTHER_COMPANY, investmentAmount: 100, status: 'active' },
    ]);
  });

  it.each(PLATFORM_SPELLINGS)(
    'admits a platform operator whose stored role is %s reading another company',
    async (role) => {
      const req = {
        params: { companyId: OTHER_COMPANY },
        query: {},
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await safeController.getCompanySAFEs(req, res);

      expect(res.statusCode).toBeNull();
      // Non-vacuous: the read actually happened, and against the REQUESTED
      // company rather than silently falling back to the caller's own.
      expect(SAFE.find).toHaveBeenCalled();
      expect(SAFE.find.mock.calls[0][0]).toMatchObject({ companyId: OTHER_COMPANY });
      expect(res.body.success).toBe(true);
    }
  );

  it.each(NON_PLATFORM_SPELLINGS)(
    'still 403s %s requesting another company — no widening',
    async (role) => {
      const req = {
        params: { companyId: OTHER_COMPANY },
        query: {},
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await safeController.getCompanySAFEs(req, res);

      expect(res.statusCode).toBe(403);
      expect(SAFE.find).not.toHaveBeenCalled();
    }
  );

  it('still reads the caller\'s own company for a non-platform role', async () => {
    const req = {
      params: { companyId: OWN_COMPANY },
      query: {},
      user: { role: 'admin', companyId: OWN_COMPANY },
    };
    const res = makeRes();
    await safeController.getCompanySAFEs(req, res);

    expect(res.statusCode).toBeNull();
    expect(SAFE.find.mock.calls[0][0]).toMatchObject({ companyId: OWN_COMPANY });
  });

  it('still returns nothing, not everything, when the scope resolves falsy', async () => {
    const req = {
      params: { companyId: 'default' },
      query: {},
      user: { role: 'Super_Admin' },
    };
    const res = makeRes();
    await safeController.getCompanySAFEs(req, res);

    expect(res.body).toMatchObject({ success: true, data: [] });
    expect(SAFE.find).not.toHaveBeenCalled();
  });
});

describe('Issue #1175: safeController.getCompanySummary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SAFE.find.mockResolvedValue([
      { safeId: 'SAFE-1', companyId: OTHER_COMPANY, investmentAmount: 250, status: 'active' },
    ]);
    SAFE.getTotalFundedAmount.mockResolvedValue(250);
    SAFE.getPendingConversion.mockResolvedValue([]);
  });

  it.each(PLATFORM_SPELLINGS)(
    'admits a platform operator whose stored role is %s',
    async (role) => {
      const req = {
        params: { companyId: OTHER_COMPANY },
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await safeController.getCompanySummary(req, res);

      expect(res.statusCode).toBeNull();
      expect(SAFE.find).toHaveBeenCalledWith({ companyId: OTHER_COMPANY });
      expect(res.body).toMatchObject({ success: true, data: { total: 1 } });
    }
  );

  it.each(NON_PLATFORM_SPELLINGS)(
    'still 403s %s requesting another company — no widening',
    async (role) => {
      const req = {
        params: { companyId: OTHER_COMPANY },
        user: { role, companyId: OWN_COMPANY },
      };
      const res = makeRes();
      await safeController.getCompanySummary(req, res);

      expect(res.statusCode).toBe(403);
      expect(SAFE.find).not.toHaveBeenCalled();
    }
  );

  it('still admits a non-platform caller on their own company', async () => {
    const req = {
      params: { companyId: OWN_COMPANY },
      user: { role: 'founder', companyId: OWN_COMPANY },
    };
    const res = makeRes();
    await safeController.getCompanySummary(req, res);

    expect(res.statusCode).toBeNull();
    expect(SAFE.find).toHaveBeenCalledWith({ companyId: OWN_COMPANY });
  });
});

// ---------------------------------------------------------------------------
// Static ratchet — catches the next reintroduction of the raw .has() pattern,
// in the style of the existing *Guard.test.js files.
// ---------------------------------------------------------------------------

describe('Issue #1175: ratchet against un-normalised platform-role checks', () => {
  const fs = require('fs');
  const path = require('path');

  const REPO_ROOT = path.resolve(__dirname, '../..');
  const SCAN_DIRS = ['controllers', 'middleware', 'services', 'routes'];
  const RAW_ROLE_HAS =
    /\b(?:ADMIN_ROLES|PLATFORM_ROLES)\s*\.has\(\s*[A-Za-z_$][\w$]*(?:\??\.[\w$]+)*\??\.role\b/;

  function walk(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        walk(full, out);
      } else if (entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
    return out;
  }

  const files = SCAN_DIRS.flatMap((d) => walk(path.join(REPO_ROOT, d)));

  it('found files to scan — the ratchet is not vacuous', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('no ADMIN_ROLES/PLATFORM_ROLES .has() reads a role property directly', () => {
    // Matches `.has(req.user?.role)` / `.has(user.role)` — a role read straight
    // off an object and handed to the lowercase-only Set. The correct forms are
    // isPlatformRole(role) or SET.has(String(x.role || '').toLowerCase()).
    //
    // Deliberately keyed on the PROPERTY ACCESS (`.role`) rather than on a bare
    // identifier: `ADMIN_ROLES.has(role)` is fine and common in this codebase,
    // where `role` is a local already normalised on a prior line
    // (apiKeyController, kycController, taxDocumentController all do this). A
    // ratchet that flagged those would be noise and would get deleted.
    const offending = [];

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      src.split('\n').forEach((line, i) => {
        // Skip comments — several files legitimately quote the old bad form
        // when documenting why it was removed.
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
        if (RAW_ROLE_HAS.test(line) && !/toLowerCase\(\)/.test(line)) {
          offending.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${trimmed}`);
        }
      });
    }

    expect(offending).toEqual([]);
  });

  it('the ratchet pattern actually fires on the three forms #1175 fixed', () => {
    // Guards the regex itself, so a future edit cannot quietly neuter it.
    expect(RAW_ROLE_HAS.test('if (ADMIN_ROLES.has(req.user?.role)) {')).toBe(true);
    expect(RAW_ROLE_HAS.test('const isAdmin = ADMIN_ROLES.has(req.user.role);')).toBe(true);
    expect(RAW_ROLE_HAS.test('PLATFORM_ROLES.has(user.role)')).toBe(true);

    // ...and does NOT fire on the two correct forms, nor on a pre-normalised local.
    expect(RAW_ROLE_HAS.test("ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase())")).toBe(false);
    expect(RAW_ROLE_HAS.test('const isAdmin = isPlatformRole(req.user?.role);')).toBe(false);
    expect(RAW_ROLE_HAS.test('if (ADMIN_ROLES.has(role)) {')).toBe(false);
  });
});
