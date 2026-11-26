/**
 * Regression tests for issues #1094 and #1087.
 *
 * ONE ROOT CAUSE, NOT TWO COINCIDENCES: both files hand-rolled an access check
 * instead of using the shared helper, and both diverged from it in the same
 * direction — toward permitting.
 *
 * #1094 — settingsController's check READ AS PRESENT AND WAS UNCONDITIONALLY
 * TRUE. getCompanySettings accepted `permissions.includes('read:companies')`
 * as an override. Enumerated from rolePermissions rather than read by eye:
 *
 *     read:companies    9/9  super_admin admin founder accountant investor
 *                            manager employee service_provider client
 *     write:companies   4/9  super_admin admin founder manager
 *     admin:all         2/9  super_admin admin
 *
 * So `hasAccess` was true for ANY authenticated caller and the 403 beneath it
 * was unreachable: any logged-in user could read any company's settings.
 * updateCompanySettings had the same shape with `write:companies`, which still
 * includes founder and manager — ordinary per-company roles.
 *
 * This is the most convincing possible disguise for no check at all. A reviewer
 * sees a `hasAccess` computation and a 403 and moves on. It is #1068's lesson
 * one layer up: there a control referenced the right value without enforcing
 * it; here a control computes a decision from a permission everyone holds.
 *
 * A THIRD INSTANCE WAS NOT IN THE REPORT. resetCompanySettings DID compare the
 * company, but `admin:all` short-circuited it — and `admin:all` means "all
 * permissions", not "all tenants". That is exactly the confusion #1007/#1008
 * settled. So any admin could RESET (delete) any company's settings: the
 * DESTRUCTIVE handler had the most permissive bypass. Found by auditing every
 * handler rather than the two named.
 *
 * #1087 — documentController has TWO access gates with different rules.
 * getDocumentById/updateDocumentById/deleteDocumentById use the shared
 * assertCompanyOwnership (correct); downloadDocument, getDocumentPreview,
 * getDocumentAccess and logDocumentAccess used checkDocumentAccess, which
 * crossed tenants three independent ways:
 *
 *   1. `role === 'founder'` (and 'admin') returned true unconditionally, so a
 *      founder at any company could DOWNLOAD any other company's documents.
 *   2. `accessLevel === 'public'` returned true with NO company term — and
 *      "public" here means "open within the company", not "open to the
 *      internet".
 *   3. The owner and sharedWith branches compared only user ids, so a
 *      per-document grant could carry a document out of its tenant.
 *
 * Company scope is now a PRECONDITION rather than one branch among several.
 *
 * The two gates are deliberately NOT collapsed: checkDocumentAccess answers a
 * richer question (access levels, ownership, share lists), so merging them
 * would lose real behaviour. What they must agree on is TENANCY, and the last
 * describe block asserts exactly that — the property, not the implementation.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Settings', () => ({
  getCompanySettings: jest.fn(),
  createCompanySettings: jest.fn((id) => Promise.resolve({ companyId: id, created: true })),
  updateCompanySettings: jest.fn((id, u) => Promise.resolve({ companyId: id, ...u })),
  getUserSettings: jest.fn(),
  createUserSettings: jest.fn(),
  updateUserSettings: jest.fn(),
  companySettingsModel: { deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }) }
}));

jest.mock('../../models/User', () => ({
  findByUserId: jest.fn(),
  findById: jest.fn()
}));

jest.mock('../../models/Company', () => ({
  findByCompanyId: jest.fn(),
  findById: jest.fn()
}));

const settingsController = require('../../controllers/settingsController');
const Settings = require('../../models/Settings');
const User = require('../../models/User');
const Company = require('../../models/Company');

const rbac = require('../../middleware/rbacMiddleware');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';
const SETTINGS_MARKER = 'victim-company-security-and-billing-settings';

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const sent = (res) => JSON.stringify(res.json.mock.calls);

// Every non-platform role. `admin` included: #1007 (d29647d) confined it to its
// own company; only super_admin crosses.
const SCOPED_ROLES = ['admin', 'founder', 'accountant', 'investor', 'manager', 'employee', 'service_provider', 'client'];

describe('the permission map is about WHAT, never WHOSE (#1094)', () => {
  // Executable record of the fact that made the bug, so a future reader does
  // not have to take the issue's word for it — and so that widening these
  // permissions later cannot silently re-enable an override of this shape.
  const map = rbac.rolePermissions || rbac.ROLE_PERMISSIONS;

  it('read:companies is held by EVERY role, so it can never gate tenancy', () => {
    const roles = Object.keys(map);
    const holders = roles.filter((r) => (map[r] || []).includes('read:companies'));

    expect(roles.length).toBeGreaterThanOrEqual(9);
    expect(holders).toHaveLength(roles.length);
  });

  it('write:companies includes ordinary per-company roles', () => {
    // founder and manager are not platform tiers, so this cannot gate tenancy
    // either — the narrower permission was still the wrong kind of check.
    const holders = Object.keys(map).filter((r) => (map[r] || []).includes('write:companies'));

    expect(holders).toContain('founder');
    expect(holders).toContain('manager');
  });

  it('admin:all is held by admin, which is company-scoped since #1007', () => {
    // So treating admin:all as cross-tenant scope grants a company-scoped role
    // platform reach. "All permissions" is not "all tenants".
    const holders = Object.keys(map).filter((r) => (map[r] || []).includes('admin:all'));

    expect(holders).toContain('admin');
    expect(holders).not.toContain('founder');
  });

  it('no company-settings handler consults the permission map for tenancy', () => {
    // Structural, and matched by VALUE rather than variable name, per the
    // other agent's webhookController finding that a name-based grep misses
    // function-local declarations.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'settingsController.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).not.toContain("permissions.includes('read:companies')");
    expect(code).not.toContain("permissions.includes('write:companies')");
    expect(code).not.toContain("permissions.includes('admin:all')");

    // Anti-vacuity: the stripper must not have blanked the file.
    expect(code).toContain('getCompanySettings');
  });
});

describe('company settings are company-scoped (#1094)', () => {
  const handlers = ['getCompanySettings', 'updateCompanySettings', 'resetCompanySettings'];

  beforeEach(() => {
    jest.clearAllMocks();
    Company.findByCompanyId.mockResolvedValue({ companyId: VICTIM, name: 'Victim Co' });
    Settings.getCompanySettings.mockResolvedValue({
      companyId: VICTIM,
      security: SETTINGS_MARKER
    });
    Settings.createCompanySettings.mockResolvedValue({ companyId: VICTIM });
    Settings.updateCompanySettings.mockResolvedValue({ companyId: VICTIM });
  });

  const req = (role, companyId, permissions, params = { id: VICTIM }) => {
    User.findByUserId.mockResolvedValue({
      userId: 'u',
      role,
      companyId,
      // Deliberately generous: the real permission sets. If the fix still
      // consulted them, these would re-enable the bypass.
      permissions: permissions || ['read:companies', 'write:companies', 'admin:all']
    });
    return { params, body: { security: { mfaRequired: true } }, query: {}, user: { userId: 'u', role, companyId } };
  };

  describe.each(handlers)('%s', (handler) => {
    it.each(SCOPED_ROLES)("refuses a %s acting on another company", async (role) => {
      const res = makeRes();
      await settingsController[handler](req(role, OWN), res);

      expect(res.status).toHaveBeenCalledWith(403);
    });

    it.each(SCOPED_ROLES)('never leaks the victim settings to a %s', async (role) => {
      const res = makeRes();
      await settingsController[handler](req(role, OWN), res);

      expect(sent(res)).not.toContain(SETTINGS_MARKER);
    });

    it('refuses even when the caller holds every permission in the map', async () => {
      // The headline bug: holding read:companies / write:companies / admin:all
      // must not substitute for belonging to the company.
      const res = makeRes();
      await settingsController[handler](
        req('manager', OWN, ['read:companies', 'write:companies', 'admin:all']),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('refuses a caller with no company at all', async () => {
      const res = makeRes();
      await settingsController[handler](req('manager', null), res);

      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('serves super_admin across companies', async () => {
      const res = makeRes();
      await settingsController[handler](req('super_admin', null), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('still answers 404 for a company that does not exist', async () => {
      // Scope must not mask the ordinary not-found.
      Company.findByCompanyId.mockResolvedValue(null);
      Company.findById.mockResolvedValue(null);

      const res = makeRes();
      await settingsController[handler](req('manager', OWN, null, { id: 'NOSUCH' }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe("the caller's own company still works", () => {
    beforeEach(() => {
      Company.findByCompanyId.mockResolvedValue({ companyId: OWN, name: 'Own Co' });
      Settings.getCompanySettings.mockResolvedValue({ companyId: OWN });
      Settings.updateCompanySettings.mockResolvedValue({ companyId: OWN });
      Settings.createCompanySettings.mockResolvedValue({ companyId: OWN });
    });

    it.each(['founder', 'manager'])('%s can read their own company settings', async (role) => {
      const res = makeRes();
      await settingsController.getCompanySettings(req(role, OWN, null, { id: OWN }), res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it.each(['founder', 'manager'])('%s can update their own company settings', async (role) => {
      const res = makeRes();
      await settingsController.updateCompanySettings(req(role, OWN, null, { id: OWN }), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('an admin of the company can still RESET its settings', async () => {
      // The #1007 trap: narrowing a role out of the platform tier must not
      // remove the company-tier access it legitimately had. Reset still
      // requires admin rights, now *within* the company rather than instead of
      // it — scope answers "whose data", the role answers "may they destroy
      // it". Conflating those is what produced the bug.
      const res = makeRes();
      await settingsController.resetCompanySettings(req('admin', OWN, null, { id: OWN }), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('a non-admin of the company still cannot reset its settings', async () => {
      const res = makeRes();
      await settingsController.resetCompanySettings(req('manager', OWN, null, { id: OWN }), res);

      expect(res.status).toHaveBeenCalledWith(403);
    });
  });
});

describe('checkDocumentAccess requires company scope first (#1087)', () => {
  // Exercised through the real exported gate rather than a copy, so the test
  // cannot drift from the implementation the handlers actually call.
  let checkDocumentAccess;

  beforeAll(() => {
    // The helper is module-private; reach it through a handler that uses it,
    // or re-evaluate the function from source. Re-evaluating keeps the test
    // focused on the decision rather than on four handlers' plumbing, and the
    // final describe block separately asserts the handlers still route
    // through it.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'documentController.js'),
      'utf8'
    );
    const start = src.indexOf('const checkDocumentAccess = (document, user) => {');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('\n};', start) + 3;
    const body = src.slice(start, end);

    const { isPlatformRole, resourceCompanyId } = require('../../middleware/companyScope');
    // eslint-disable-next-line no-new-func
    checkDocumentAccess = new Function(
      'isPlatformRole',
      'resourceCompanyId',
      `${body}; return checkDocumentAccess;`
    )(isPlatformRole, resourceCompanyId);
  });

  const doc = (o = {}) => ({
    documentId: 'DOC-VICTIM',
    companyId: VICTIM,
    accessLevel: 'company',
    uploadedBy: 'victim-user',
    sharedWith: [],
    ...o
  });

  const user = (role, companyId, userId = 'attacker') => ({ role, companyId, userId });

  it.each(['founder', 'admin'])(
    "denies a %s from another company — the headline bug",
    (role) => {
      // Previously returned true unconditionally, so a founder at ANY company
      // could download ANY document at any other company.
      expect(checkDocumentAccess(doc(), user(role, OWN))).toBe(false);
    }
  );

  it("denies a 'public' document to another company", () => {
    // "Public" means open within the company, not open to the internet.
    expect(checkDocumentAccess(doc({ accessLevel: 'public' }), user('manager', OWN))).toBe(false);
  });

  it('denies a cross-company document even to its uploader', () => {
    // The owner branch compared only user ids. A per-document grant must not
    // carry a document out of its tenant.
    expect(
      checkDocumentAccess(doc({ uploadedBy: 'attacker' }), user('manager', OWN, 'attacker'))
    ).toBe(false);
  });

  it('denies a cross-company document even to a sharedWith user', () => {
    expect(
      checkDocumentAccess(doc({ sharedWith: ['attacker'] }), user('manager', OWN, 'attacker'))
    ).toBe(false);
  });

  it('denies when the document carries no company at all', () => {
    // #970: tenancy that cannot be established is denied, not assumed.
    expect(checkDocumentAccess(doc({ companyId: undefined }), user('founder', OWN))).toBe(false);
  });

  it('denies when the caller carries no company', () => {
    expect(checkDocumentAccess(doc({ companyId: OWN }), user('founder', null))).toBe(false);
  });

  it('enforces exact equality, not a ZeroDB prefix match', () => {
    // 'ainative-studio' is a substring of 'ainative-studio-team', and both are
    // real neighbouring tenants in production (#875).
    expect(
      checkDocumentAccess(
        doc({ companyId: 'ainative-studio-team' }),
        user('founder', 'ainative-studio')
      )
    ).toBe(false);
  });

  it('allows super_admin across companies', () => {
    expect(checkDocumentAccess(doc(), user('super_admin', null))).toBe(true);
  });

  it('allows an upper-case SUPER_ADMIN too', () => {
    // Roles come from a DB record, not a validated enum; isPlatformRole
    // normalises case, so a stored 'SUPER_ADMIN' is not wrongly denied.
    expect(checkDocumentAccess(doc(), user('SUPER_ADMIN', null))).toBe(true);
  });

  describe('within the caller\'s own company the per-document rules still apply', () => {
    const own = (o = {}) => doc({ companyId: OWN, ...o });

    it('allows a company-level document to any member', () => {
      expect(checkDocumentAccess(own({ accessLevel: 'company' }), user('employee', OWN))).toBe(true);
    });

    it('allows a public document to any member', () => {
      expect(checkDocumentAccess(own({ accessLevel: 'public' }), user('client', OWN))).toBe(true);
    });

    it('allows the uploader of a private document', () => {
      expect(
        checkDocumentAccess(
          own({ accessLevel: 'private', uploadedBy: 'me' }),
          user('employee', OWN, 'me')
        )
      ).toBe(true);
    });

    it('allows a sharedWith user on a private document', () => {
      expect(
        checkDocumentAccess(
          own({ accessLevel: 'private', sharedWith: ['me'] }),
          user('employee', OWN, 'me')
        )
      ).toBe(true);
    });

    it('denies an unrelated member a private document', () => {
      expect(
        checkDocumentAccess(
          own({ accessLevel: 'private', uploadedBy: 'someone', sharedWith: [] }),
          user('employee', OWN, 'me')
        )
      ).toBe(false);
    });

    it.each(['founder', 'admin'])('still allows a %s of THIS company broad access', (role) => {
      // #1007's lesson: narrowing a role out of the platform tier must not
      // remove the company-tier access it legitimately had — the
      // taxDocumentController and SPV.js regressions. The company comparison
      // above is what now gates it.
      expect(
        checkDocumentAccess(
          own({ accessLevel: 'private', uploadedBy: 'someone' }),
          user(role, OWN)
        )
      ).toBe(true);
    });
  });
});

describe('the two document gates must agree on TENANCY (#1087)', () => {
  it('both gates are still wired to their handlers', () => {
    // The fix deliberately does NOT collapse the two gates:
    // checkDocumentAccess answers a richer question than
    // assertCompanyOwnership (access levels, ownership, share lists), so
    // merging them would lose real behaviour. The invariant is that both
    // establish the company before deciding — asserted structurally so a
    // future edit cannot quietly reintroduce a role bypass ahead of the
    // company comparison.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'documentController.js'),
      'utf8'
    );

    const start = src.indexOf('const checkDocumentAccess = (document, user) => {');
    const rawBody = src.slice(start, src.indexOf('\n};', start));

    // STRIP COMMENTS FIRST. My first version of this assertion matched
    // `role === 'founder'` inside the explanatory comment at the top of the
    // function — which describes the OLD behaviour — and so computed an offset
    // of 447 for a line that does not exist in the code. That is the third
    // time today a textual check has matched my own prose; the rule is that a
    // structural assertion must run on code, never on a file.
    const body = rawBody
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // The company comparison must come BEFORE any founder/admin allowance —
    // that ordering IS the fix. `search` returns a character offset, so the
    // company check must have the smaller one.
    const companyCheckAt = body.search(/String\(documentCompanyId\)\s*!==\s*String\(callerCompanyId\)/);
    const roleAllowAt = body.search(/role === 'founder'/);

    expect(companyCheckAt).toBeGreaterThan(-1);
    expect(roleAllowAt).toBeGreaterThan(-1);
    expect(companyCheckAt).toBeLessThan(roleAllowAt);

    // Anti-vacuity: the stripper must leave real code behind.
    expect(body).toContain('isPlatformRole');
    expect(body).toContain('resourceCompanyId');

    // And both gates remain in use, so neither handler group lost its check.
    expect(src).toContain('assertCompanyOwnership(req, res,');
    expect(src.match(/checkDocumentAccess\(document, req\.user\)/g).length).toBeGreaterThanOrEqual(3);
  });
});
