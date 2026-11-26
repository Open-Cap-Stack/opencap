'use strict';

/**
 * Issue #1159 — adminController has zero tenancy scoping anywhere
 *
 * `routes/v1/adminRoutes.js` gates every handler behind
 * hasRole(['super_admin', 'admin']). Per this repo's resolved #1007/#1008
 * decision, plain `admin` is COMPANY-SCOPED, not platform-wide — only
 * super_admin is (middleware/companyScope.js:52, PLATFORM_ROLES).
 *
 * So any single company's own `admin` could list, read, modify and delete
 * every Admin record on the platform.
 *
 * WHY THE FIX IS A ROLE GATE AND NOT A companyId FILTER
 *
 * #1159 asked which of the two it should be. It has to be the role gate,
 * because there is no tenancy anywhere to filter on — not on the model, and
 * not on any table the controller actually touches.
 *
 * The controller never loads models/admin.js at all; it passes the literal
 * string 'Admin' to databaseAdapter. And databaseAdapter's tableNameMap
 * (services/databaseAdapter.js:559-621) has NO 'Admin' entry, so the name
 * falls through the conversion algorithm at :628-631. Verified by EXECUTING
 * the resolver rather than reading it:
 *
 *   _modelToTableName('Admin')           -> 'admin'      (singular!)
 *   _modelToTableName('User')            -> 'users'
 *   _modelToTableName('ComplianceCheck') -> 'compliance_checks'
 *
 * So the CRUD handlers read and write a table called `admin`, while the only
 * provisioned schema in the repo is `admins`
 * (scripts/createZeroDBTables.js:82-95, creation list at :920). Neither has a
 * companyId column. Adding a synthetic companyId filter would mean filtering
 * on a field no stored row has — precisely the #1033 trap, where
 * `{companyId: undefined}` matches every row while reading like a fix.
 *
 * These are platform-wide administrative records with no tenancy concept, so
 * super_admin only — the same shape as the already-merged #921/#1118 precedent
 * (routes/v1/subscriptionRoutes.js:54-57 gates plan writes to ['super_admin']).
 *
 * NOT DELETED HERE, THOUGH THE EVIDENCE POINTS THAT WAY
 *
 * #1159 floated deleting the controller instead, and the singular/plural
 * divergence above is strong evidence the `admins` CRUD has never functioned:
 * no client calls /api/v1/admin/admins (no reference anywhere outside its own
 * route file), `UserRoles` is read by no authorization code in the repo, and
 * loginAdmin/logoutAdmin/changePassword are stubs — changePassword returns
 * 200 "Password changed" having changed nothing.
 *
 * Deletion is deliberately left to the issue rather than bundled into a
 * security fix, for two reasons. First, databaseAdapter.js:67-77 auto-creates
 * a table on insert failure, so a real `admin` table may exist in production
 * holding rows from past createAdmin calls — the empty provisioned `admins`
 * table says nothing about it, and that needs checking against the live store
 * before anything is dropped. Second, removing a mounted route plus a model
 * plus two test files is a behaviour change of different shape and risk than
 * closing an IDOR, and #1159 asks for confirmation first.
 *
 * Hardening the gate is correct either way: it is the smaller, safer change,
 * and it does not become wasted work if the files are later removed.
 *
 * THE BIGGER BUG #1159 DOES NOT MENTION — activatePendingUsers
 *
 * #1159 enumerates five CRUD handlers. The file has eight, and the one it
 * misses is the most dangerous:
 *
 *   exports.activatePendingUsers  (controllers/adminController.js)
 *     const pendingUsers = await User.find({ status: 'pending' });
 *     ... for (const user of pendingUsers) User.updateOne(..., status 'active')
 *
 * That is the REAL `User` model, platform-wide, with no companyId filter — and
 * unlike the admins table, models/User.js:41 DOES carry companyId, so the
 * scoping is both possible and obviously intended. Reachable by any
 * company-scoped `admin`, it:
 *
 *   - bulk-activates every pending user across EVERY tenant, defeating the
 *     email-verification gate #851 added (authMiddleware refuses non-'active'
 *     users; this flips them all to 'active'); and
 *   - returns `users: [{ userId, email, createdAt }]` for all of them, a
 *     platform-wide account enumeration — worse than the admins-table leak
 *     #1159 is actually about, since it covers every real user.
 *
 * Its own in-handler check is `['admin','super_admin'].includes(req.user.role)`,
 * which is exactly the pre-#1007 spelling that treats a company-scoped admin as
 * platform-wide, and is also case-sensitive in the way #1252 just fixed
 * elsewhere.
 *
 * Fixed by scoping the query to the caller's company for a company-scoped
 * admin, and letting a platform role keep the cross-tenant sweep.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  create: jest.fn((m, d) => Promise.resolve({ row_id: 'r1', ...d })),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn((m, id, body) => Promise.resolve({ row_id: id, ...body })),
  findByIdAndDelete: jest.fn().mockResolvedValue({ row_id: 'r1' }),
}));

jest.mock('../../models/User', () => ({
  find: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ ok: 1 }),
}));

const fs = require('fs');
const path = require('path');

const databaseAdapter = require('../../services/databaseAdapter');
const User = require('../../models/User');
const adminController = require('../../controllers/adminController');

const OWN = 'ainative-studio';
const VICTIM = 'other-company';

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, req = {}) => {
  const res = mkRes();
  await adminController[handler](
    { body: {}, params: {}, query: {}, headers: {}, ...req },
    res
  );
  return res;
};

const user = (role, companyId = OWN) => ({ userId: 'u1', _id: 'u1', role, companyId });

/**
 * Seed the pending-user store and have the mock HONOUR the query it is given.
 *
 * This is the part that makes the scoping assertions non-vacuous. A
 * `User.find.mockResolvedValue([...])` that ignores its argument returns both
 * tenants' rows no matter what filter the handler passes, so a correctly
 * scoped handler and an unscoped one produce identical output and every
 * assertion below would pass against the unfixed code. Filtering here means
 * the test observes the filter the handler actually built.
 */
const seedPending = (rows) => {
  User.find.mockImplementation((query = {}) => Promise.resolve(
    rows.filter((r) => Object.entries(query).every(([k, v]) => r[k] === v))
  ));
};

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.find.mockResolvedValue([{ row_id: 'a1', Name: 'A', Email: 'a@x.z' }]);
  databaseAdapter.findById.mockResolvedValue({ row_id: 'a1', Name: 'A', Email: 'a@x.z' });
  seedPending([]);
});

/**
 * The route-level gate is where the Admin-CRUD fix lives, so assert on the
 * route table itself rather than on handler behaviour. A handler-level probe
 * would pass vacuously here: these handlers legitimately do no role check of
 * their own, by design, because hasRole owns that decision.
 */
describe('#1159 Admin CRUD is gated to super_admin at the route layer', () => {
  const routeSrc = fs.readFileSync(
    path.join(__dirname, '../../routes/v1/adminRoutes.js'),
    'utf8'
  );

  const CRUD = ['createAdmin', 'getAllAdmins', 'getAdminById', 'updateAdmin', 'deleteAdmin', 'changePassword'];

  it.each(CRUD)('%s is not reachable by a company-scoped admin', (handler) => {
    // Every line mounting this handler must gate on super_admin alone. Matched
    // per-line so a second, laxer mount of the same handler cannot hide behind
    // a correct first one — adminRoutes.js genuinely does mount createAdmin
    // twice (a copy-paste duplicate), which is exactly how that slips through.
    const lines = routeSrc.split('\n').filter((l) => l.includes(`adminController.${handler}`));

    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toContain("hasRole(['super_admin'])");
      expect(line).not.toContain("'admin'");
    }
  });

  it('no /admins route still admits a plain admin', () => {
    // Belt-and-braces over the whole file, so a NEW /admins handler added
    // later with the old gate fails here even if it is not in the CRUD list
    // above.
    //
    // Scoped to `/admins` paths on purpose, and comment lines excluded:
    // POST /users/activate-pending is DELIBERATELY still reachable by a plain
    // admin, because that handler is scoped by companyId filter rather than by
    // role (models/User.js carries companyId; the admins table carries no
    // tenancy at all). Asserting "no line in this file mentions 'admin'" would
    // flag that correct route and this very comment — a guard that fires on
    // the right answer is worse than no guard, because the next person
    // silences it.
    const offending = routeSrc
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//'))
      .filter((l) => l.includes("router.") && l.includes("'/admins"))
      .filter((l) => l.includes('hasRole(') && /'admin'/.test(l));

    expect(offending).toEqual([]);
  });

  it('activate-pending is intentionally left reachable by a plain admin', () => {
    // Pins the asymmetry so it reads as a decision rather than an oversight.
    // Its scoping lives in the handler and is asserted in the next describe.
    const line = routeSrc
      .split('\n')
      .find((l) => l.includes('activate-pending'));

    expect(line).toContain("hasRole(['super_admin', 'admin'])");
  });
});

describe('#1159 activatePendingUsers no longer sweeps every tenant (not in the issue)', () => {
  const PENDING = [
    { userId: 'own-1', _id: 'own-1', email: 'own1@x.z', companyId: OWN, status: 'pending' },
    { userId: 'vic-1', _id: 'vic-1', email: 'vic1@x.z', companyId: VICTIM, status: 'pending' },
  ];

  it('a company-scoped admin activates only its own company', async () => {
    seedPending(PENDING);

    const res = await call('activatePendingUsers', { user: user('admin') });

    expect(res.statusCode).toBe(200);
    expect(res.body.activated).toBe(1);
    // Asserting on the WRITE: the victim's row must never be touched.
    const written = User.updateOne.mock.calls.map((c) => c[0]._id);
    expect(written).toEqual(['own-1']);
  });

  it('does not leak the other tenant\'s emails in the response', async () => {
    seedPending(PENDING);

    const res = await call('activatePendingUsers', { user: user('admin') });

    // The handler echoes { userId, email, createdAt } for everything it found.
    // Unscoped, that was a platform-wide account enumeration.
    expect(JSON.stringify(res.body)).not.toContain('vic1@x.z');
    expect(JSON.stringify(res.body)).not.toContain('vic-1');
  });

  it('a dry run is scoped too, not just the write', async () => {
    // The leak is in the RESPONSE, so dry_run — the read-only mode — was the
    // cheapest way to harvest every tenant's pending accounts.
    seedPending(PENDING);

    const res = await call('activatePendingUsers', {
      user: user('admin'),
      query: { dry_run: 'true' },
    });

    expect(res.body.count).toBe(1);
    expect(JSON.stringify(res.body)).not.toContain('vic1@x.z');
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it('a super_admin still activates across every company', async () => {
    seedPending(PENDING);

    const res = await call('activatePendingUsers', { user: user('super_admin') });

    expect(res.body.activated).toBe(2);
  });

  it('refuses a scopeless company-scoped admin rather than sweeping all', async () => {
    // #970: tenancy that cannot be established is denied. Without this the
    // absent companyId would match nothing — or, with a loose comparison,
    // everything.
    seedPending(PENDING);

    const res = await call('activatePendingUsers', { user: user('admin', null) });

    expect(res.statusCode).toBe(403);
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it('is refused for a non-admin role', async () => {
    const res = await call('activatePendingUsers', { user: user('manager') });

    expect(res.statusCode).toBe(403);
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it('accepts a differently-cased platform role (#1252)', async () => {
    // The in-handler check was `['admin','super_admin'].includes(req.user.role)`
    // — case-sensitive, so a stored 'Super_Admin' was silently refused. #1252
    // fixed that shape in hasRole; this handler had its own copy.
    seedPending(PENDING);

    const res = await call('activatePendingUsers', { user: user('Super_Admin') });

    expect(res.statusCode).toBe(200);
    expect(res.body.activated).toBe(2);
  });

  it('reports no pending accounts without erroring', async () => {
    seedPending([]);

    const res = await call('activatePendingUsers', { user: user('admin') });

    expect(res.statusCode).toBe(200);
    expect(res.body.activated).toBe(0);
  });
});

describe('#1159 there is no tenancy anywhere to filter the Admin CRUD on', () => {
  // Pins the premise of the role-gate fix. If someone later "improves" this to
  // a companyId filter, they would be filtering on a column no table has —
  // #1033's match-everything trap — and these fail instead.
  it('resolves the Admin model to a table with no tenancy mapping at all', () => {
    // EXECUTED, not read — but loaded OUTSIDE this file's jest.mock registry,
    // since databaseAdapter is mocked above and the mock has no resolver. The
    // real one has no 'Admin' entry in its tableNameMap, so 'Admin' falls
    // through the conversion algorithm to the SINGULAR 'admin', while the only
    // provisioned schema is 'admins'. The CRUD has never touched the
    // provisioned table.
    const realAdapter = jest.requireActual('../../services/databaseAdapter');

    expect(realAdapter._modelToTableName('Admin')).toBe('admin');
    // Sanity anchors, so a change in the algorithm surfaces as a real failure
    // rather than this assertion quietly becoming meaningless.
    expect(realAdapter._modelToTableName('User')).toBe('users');
    expect(realAdapter._modelToTableName('ComplianceCheck')).toBe('compliance_checks');
  });

  it('the provisioned admins table has no companyId column either', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../scripts/createZeroDBTables.js'),
      'utf8'
    );
    const block = src.slice(src.indexOf('  admins: {'), src.indexOf('  companies: {'));

    expect(block).toContain('UserID');
    expect(block).not.toContain('companyId');
  });

  it('the User model, by contrast, does carry companyId', () => {
    // Which is why activatePendingUsers is scoped by filter while the Admin
    // CRUD is scoped by role. The two halves of this fix differ on purpose.
    const src = fs.readFileSync(
      path.join(__dirname, '../../models/User.js'),
      'utf8'
    );

    expect(src).toMatch(/companyId:\s*\{\s*type:\s*'string'/);
  });
});
