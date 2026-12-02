/**
 * Issue #2162: authMiddleware's 60-second user cache must not outlive a write
 * to the user row it caches.
 *
 * Measured live on production: after POST /api/v1/companies linked a new
 * founder (#2148/#2150) and the client logged in again with a role=founder
 * token, DELETE /documents/folders/:id kept answering 403 "Access denied:
 * Insufficient role permissions" for about 60s. The middleware builds
 * `req.user.role` from the CACHED row (`user.role || decoded.role`), so the
 * fresh token's claim never got a say until the entry expired.
 *
 * The same window runs the other way for deactivation and role downgrades,
 * which is a privilege problem: a deactivated user, or a demoted one, kept
 * their old access for up to a minute.
 *
 * These tests use the REAL zerodbService (in its local in-memory store), the
 * REAL User model, the REAL authMiddleware, rbacMiddleware.hasRole, and the
 * REAL controllers that do the writes. Nothing between the write and the next
 * request is stubbed, so a test only passes if the write really reaches the
 * cache.
 */

jest.unmock('../../../services/zerodbService');
jest.mock('../../../services/emailService', () => ({
  sendOnboardingComplete: jest.fn().mockResolvedValue(undefined),
}));

const jwt = require('jsonwebtoken');

const JWT_SECRET = 'test-secret-2162';
process.env.JWT_SECRET = JWT_SECRET;
delete process.env.AINATIVE_API_TOKEN;

const zerodb = require('../../../services/zerodbService');
const User = require('../../../models/User');
const authMiddleware = require('../../../middleware/authMiddleware');
const { hasRole } = require('../../../middleware/rbacMiddleware');
const companyController = require('../../../controllers/Company');
const userController = require('../../../controllers/userController');

// The gate on DELETE /api/v1/documents/folders/:id (routes/v1/documentRoutes.js),
// the route the live measurement hit.
const folderDeleteGate = hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']);

const row = (overrides) => ({
  _id: `id-${overrides.userId}`,
  status: 'active',
  permissions: [],
  ...overrides,
});

function seed(rows) {
  zerodb.useLocalFallback = true;
  zerodb._localStore = {
    users: rows.map((r, i) => ({ row_id: `row-${i}`, row_data: { ...r } })),
  };
}

const tokenFor = (claims) => jwt.sign(claims, JWT_SECRET, { expiresIn: '1h' });

/** Run authenticateToken then the folder-delete gate, the way Express would. */
async function call(token) {
  const req = { headers: { authorization: `Bearer ${token}` }, query: {}, path: '/folders/f1' };
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let reached = false;
  await authMiddleware.authenticateToken(req, res, () => {
    folderDeleteGate(req, res, () => { reached = true; });
  });
  return { status: reached ? 200 : res.statusCode, body: res.body, user: req.user };
}

function mockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

beforeEach(() => {
  authMiddleware.__clearCacheForTesting();
});

describe('#2162 — linking a company is visible on the very next request', () => {
  it('a new founder is let through immediately after POST /companies, not 60s later', async () => {
    seed([row({ userId: 'newfounder_1', email: 'nf@newco.example', role: 'investor', companyId: null })]);

    // First request: the investor is (correctly) refused — and is now cached.
    const before = await call(tokenFor({ userId: 'newfounder_1', email: 'nf@newco.example', role: 'investor' }));
    expect(before.status).toBe(403);
    expect(before.user.role).toBe('investor');

    // POST /companies, with req.user exactly as the middleware built it.
    const res = mockRes();
    await companyController.createCompany(
      { params: {}, query: {}, body: { CompanyName: 'NewCo 2162', CompanyType: 'corporation' }, user: before.user },
      res
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.companyLinked).toBe(true);

    // The client logs in again and gets a founder token; it is used at once.
    const after = await call(tokenFor({ userId: 'newfounder_1', email: 'nf@newco.example', role: 'founder' }));
    expect(after.user.role).toBe('founder');
    expect(res.body.companyId).toBeTruthy();
    expect(after.user.companyId).toBe(res.body.companyId);
    expect(after.status).toBe(200);
  });
});

describe('#2162 — privilege removal is not served stale', () => {
  const admin = row({ userId: 'admin_1', email: 'admin@co.example', role: 'founder', companyId: 'COMP-1' });

  it('a soft-deleted (deactivated) user is refused on the very next request', async () => {
    const target = row({ userId: 'mgr_1', email: 'mgr@co.example', role: 'manager', companyId: 'COMP-1' });
    seed([admin, target]);
    const token = tokenFor({ userId: 'mgr_1', email: 'mgr@co.example', role: 'manager' });

    expect((await call(token)).status).toBe(200); // cached as active

    const res = mockRes();
    await userController.deleteUserById(
      { params: { id: target._id }, query: {}, body: {}, user: { userId: 'admin_1', role: 'founder', companyId: 'COMP-1' } },
      res
    );
    expect(res.statusCode).toBe(200);

    const after = await call(token);
    expect(after.status).toBe(403);
    expect(after.body).toEqual({ message: 'Account is not active' });
  });

  it('a role downgrade by an admin is applied on the very next request', async () => {
    const target = row({ userId: 'mgr_2', email: 'mgr2@co.example', role: 'manager', companyId: 'COMP-1' });
    seed([admin, target]);
    const token = tokenFor({ userId: 'mgr_2', email: 'mgr2@co.example', role: 'manager' });

    expect((await call(token)).status).toBe(200); // cached as manager

    const res = mockRes();
    await userController.updateUserById(
      { params: { id: target._id }, query: {}, body: { role: 'employee' }, user: { userId: 'admin_1', role: 'founder', companyId: 'COMP-1' } },
      res
    );
    expect(res.statusCode).toBe(200);

    const after = await call(token);
    expect(after.user.role).toBe('employee');
    expect(after.status).toBe(403);
    expect(after.body).toEqual({ message: 'Access denied: Insufficient role permissions' });
  });

  it('a status change written by email (password-reset activation path) is picked up', async () => {
    const target = row({ userId: 'emp_1', email: 'emp@co.example', role: 'manager', companyId: 'COMP-1' });
    seed([admin, target]);
    const token = tokenFor({ userId: 'emp_1', email: 'emp@co.example', role: 'manager' });
    expect((await call(token)).status).toBe(200);

    await User.updateOne({ email: 'emp@co.example' }, { status: 'suspended' });

    expect((await call(token)).status).toBe(403);
  });

  it('a bulk write with no single-user key clears the cache rather than guessing', async () => {
    const target = row({ userId: 'emp_2', email: 'emp2@co.example', role: 'manager', companyId: 'COMP-1' });
    seed([admin, target]);
    const token = tokenFor({ userId: 'emp_2', email: 'emp2@co.example', role: 'manager' });
    expect((await call(token)).status).toBe(200);

    await User.updateMany({ companyId: 'COMP-1' }, { status: 'inactive' });

    expect((await call(token)).status).toBe(403);
  });

  it('a hard delete is picked up on the very next request', async () => {
    const target = row({ userId: 'emp_3', email: 'emp3@co.example', role: 'manager', companyId: 'COMP-1' });
    seed([admin, target]);
    // No email claim, so the middleware cannot re-provision the row from the token.
    const token = tokenFor({ userId: 'emp_3', role: 'manager' });
    expect((await call(token)).status).toBe(200);

    await User.findByIdAndDelete(target._id);

    // Outside production, authMiddleware deliberately admits a token whose
    // user row is missing on the token's own claims. Production refuses it
    // (401 'User not found'), and that refusal is what a stale cache entry
    // used to bypass, so evaluate the request under production's branch.
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    let after;
    try {
      after = await call(token);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
    expect(after.status).toBe(401);
    expect(after.body).toEqual({ message: 'User not found' });
  });
});

describe('#2162 — the invalidation API itself', () => {
  it('drops an entry by userId, _id, email (case-insensitive) and clerkId', async () => {
    const { invalidateCachedUser } = authMiddleware;
    expect(typeof invalidateCachedUser).toBe('function');

    // clerkId is how controllers/clerkWebhookController.js addresses the row.
    for (const key of [{ userId: 'k_1' }, { _id: 'id-k_1' }, { email: 'K1@co.example' }, { clerkId: 'clk_1' }, 'k_1']) {
      seed([row({ userId: 'k_1', email: 'k1@co.example', clerkId: 'clk_1', role: 'manager', companyId: 'COMP-1' })]);
      const token = tokenFor({ userId: 'k_1', email: 'k1@co.example', role: 'manager' });
      expect((await call(token)).status).toBe(200);

      // Change the row BEHIND the model's back, as a direct zerodbService
      // writer would, so only the explicit invalidation can explain a refresh.
      zerodb._localStore.users[0].row_data.status = 'inactive';
      expect((await call(token)).status).toBe(200); // still cached — proves the cache is live

      invalidateCachedUser(key);
      expect((await call(token)).status).toBe(403);
      authMiddleware.__clearCacheForTesting();
    }
  });

  it('reports a filter that names no single user, so the caller can clear instead', () => {
    expect(authMiddleware.invalidateCachedUser({ companyId: 'COMP-1' })).toBe(false);
    expect(authMiddleware.invalidateCachedUser({ userId: { $in: ['a', 'b'] } })).toBe(false);
    expect(authMiddleware.invalidateCachedUser(undefined)).toBe(false);
    expect(authMiddleware.invalidateCachedUser({ userId: 'a' })).toBe(true);
  });
});
