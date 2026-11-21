/**
 * Agent-Provisioned, Human-Claimable Company Account Tests
 *
 * TDD Red Phase: tests written before implementation.
 *
 * Covers the two halves of the claimable-resources flow:
 *
 *   POST /api/v1/agents/provision-company  — unauthenticated. An AI agent acting
 *     for a human with no prior relationship to OpenCap Stack creates a real but
 *     UNCLAIMED company (status pending_claim), gets back a claim_url, and is
 *     expected to surface that link to the human (by email and/or in its own chat).
 *
 *   POST /api/v1/companies/claim — unauthenticated (the claim token IS the
 *     credential, same as /employees/accept-invite). The human redeems the token,
 *     sets a password, and becomes the company's real founder/owner.
 *
 * Security properties under test:
 *   - claim token is 32 random bytes of hex (matches the existing invite pattern)
 *   - claim token is single-use, enforced atomically against a concurrent double
 *     redemption (not merely "the second call sees changed state")
 *   - claim token expiry is enforced at redemption even though the row still exists
 *   - contact_email and the claim token never leak through company read endpoints
 *   - provisioning is rate limited per IP, more strictly than /self-provision
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-claimable-flow';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'https://app.opencapstack.com';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// The real authenticateToken must never guard either of these routes. Mock it so
// that if it is ever wired in front of them the tests fail loudly with a 401
// rather than silently passing.
jest.mock('../../../../middleware/authMiddleware', () => ({
  authenticateToken: jest.fn((req, res) =>
    res.status(401).json({ message: 'authenticateToken should not guard this route' })
  ),
  verifyToken: jest.fn((req, res) =>
    res.status(401).json({ message: 'verifyToken should not guard this route' })
  ),
}));

// Email delivery is asserted, never actually sent.
jest.mock('../../../../services/emailService', () => ({
  sendCompanyClaimInvite: jest.fn().mockResolvedValue(undefined),
  sendOnboardingComplete: jest.fn().mockResolvedValue(undefined),
  sendWelcome: jest.fn().mockResolvedValue(undefined),
}));

const { globalStore } = require('../../../../middleware/rateLimiter');

const CLAIM_TTL_DAYS = 7;
const CLAIM_TTL_MS = CLAIM_TTL_DAYS * 24 * 60 * 60 * 1000;

/**
 * Minimal in-memory stand-in for the two ZeroDB-backed models the flow touches.
 *
 * It models the one property that matters for the race test: Company.updateOne
 * with an expectedVersion performs a compare-and-set against the row's current
 * __v and throws VERSION_CONFLICT when another writer got there first. That is
 * the real contract of models/base/ZeroDBModel.js updateOne (T0-6 optimistic
 * locking), so a controller that passes the CAS here is using the primitive the
 * codebase actually provides.
 */
function createFakeStore() {
  const companies = [];
  const users = [];
  let seq = 0;

  const nextId = (prefix) => `${prefix}_${++seq}`;
  const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : o);
  const matches = (row, query) =>
    Object.entries(query).every(([k, v]) => row[k] === v);

  /**
   * Yield to the event loop, the way a real network round trip to ZeroDB does.
   *
   * This is what makes the concurrency tests meaningful. A purely synchronous
   * fake would resolve each read-modify-write in one uninterrupted microtask
   * run, so two "concurrent" requests would in fact execute strictly one after
   * the other and a racy implementation would pass. Awaiting a macrotask here
   * lets request B's read land between request A's read and A's write — the
   * exact interleaving a compare-and-set exists to defeat.
   */
  const io = () => new Promise((resolve) => setTimeout(resolve, 0));

  const Company = {
    __rows: companies,
    async create(data) {
      const row = {
        _id: nextId('cmp'),
        __v: 0,
        status: 'active',
        ...data,
        createdAt: new Date().toISOString(),
      };
      companies.push(row);
      return clone(row);
    },
    async find(query = {}) {
      await io();
      return companies.filter((r) => matches(r, query)).map(clone);
    },
    async findOne(query = {}) {
      // Reads cost a round trip, so a concurrent request can interleave here.
      await io();
      const row = companies.find((r) => matches(r, query));
      return clone(row) || null;
    },
    async findByCompanyId(companyId) {
      return this.findOne({ companyId });
    },
    // Compare-and-set, mirroring ZeroDBModel.updateOne's T0-6 optimistic lock.
    async updateOne(query, update, options = {}) {
      // The round trip BEFORE the version check is the crucial part: it widens
      // the window so another request's write can land first, and the version
      // assertion below is what must then reject this one.
      await io();

      const row = companies.find((r) => matches(r, query));
      if (!row) return { acknowledged: true, modifiedCount: 0, matchedCount: 0 };

      if (options.expectedVersion !== undefined && options.expectedVersion !== row.__v) {
        const err = new Error('Version conflict: document was modified by another request');
        err.code = 'VERSION_CONFLICT';
        throw err;
      }

      Object.assign(row, update.$set || update);
      row.__v = (row.__v || 0) + 1;
      row.updatedAt = new Date().toISOString();
      return { acknowledged: true, modifiedCount: 1, matchedCount: 1 };
    },
  };

  const User = {
    __rows: users,
    async create(data) {
      await io();
      const row = {
        _id: nextId('usr'),
        userId: data.userId || nextId('user'),
        __v: 0,
        ...data,
        // Stand in for the real bcrypt hash so tests can assert it is not plaintext.
        password: data.password ? `$2b$10$${crypto
          .createHash('sha256')
          .update(data.password)
          .digest('hex')
          .slice(0, 53)}` : data.password,
        createdAt: new Date().toISOString(),
      };
      users.push(row);
      return clone(row);
    },
    async findOne(query = {}) {
      await io();
      const row = users.find((r) => matches(r, query));
      return clone(row) || null;
    },
    async findByEmail(email) {
      return this.findOne({ email });
    },
    async updateOne(query, update) {
      await io();
      const row = users.find((r) => matches(r, query));
      if (!row) return { acknowledged: true, modifiedCount: 0, matchedCount: 0 };
      Object.assign(row, update.$set || update);
      return { acknowledged: true, modifiedCount: 1, matchedCount: 1 };
    },
    async hashPassword(pw) {
      return `$2b$10$${crypto.createHash('sha256').update(pw).digest('hex').slice(0, 53)}`;
    },
    getPermissionsForRole: jest.fn(() => ['read:companies', 'write:companies']),
    toJSON(u) {
      if (!u) return null;
      const safe = { ...u };
      delete safe.password;
      return safe;
    },
  };

  return { Company, User };
}

let store;

/**
 * Build a fresh app with both routers mounted. Re-requires modules so
 * module-level rate limiter state and model mocks are fresh per test.
 */
function buildApp() {
  jest.resetModules();
  store = createFakeStore();

  jest.doMock('../../../../models/Company', () => store.Company);
  jest.doMock('../../../../models/User', () => store.User);
  jest.doMock('../../../../middleware/authMiddleware', () => ({
    authenticateToken: jest.fn((req, res) =>
      res.status(401).json({ message: 'authenticateToken should not guard this route' })
    ),
    verifyToken: jest.fn((req, res) =>
      res.status(401).json({ message: 'verifyToken should not guard this route' })
    ),
  }));

  const agentRouter = require('../../../../routes/v1/agentOnboardingRoutes');
  const claimRouter = require('../../../../routes/v1/companyClaimRoutes');
  const emailService = require('../../../../services/emailService');

  const app = express();
  app.use(express.json());
  app.use('/api/v1/agents', agentRouter);
  app.use('/api/v1/companies', claimRouter);

  return { app, emailService };
}

/** Provision a company and return the parsed response body. */
async function provision(app, body = {}) {
  const res = await request(app)
    .post('/api/v1/agents/provision-company')
    .send({
      company_name: 'Acme Robotics Inc',
      contact_email: 'founder@acmerobotics.test',
      ...body,
    });
  return res;
}

describe('Agent-provisioned, human-claimable company accounts', () => {
  let app;
  let emailService;
  let originalDisableRateLimit;

  beforeAll(() => {
    originalDisableRateLimit = process.env.DISABLE_RATE_LIMIT;
  });

  afterAll(() => {
    if (originalDisableRateLimit === undefined) {
      delete process.env.DISABLE_RATE_LIMIT;
    } else {
      process.env.DISABLE_RATE_LIMIT = originalDisableRateLimit;
    }
    globalStore.destroy();
  });

  beforeEach(() => {
    // Rate limiting is exercised in its own describe block.
    process.env.DISABLE_RATE_LIMIT = 'true';
    globalStore.clear();
    ({ app, emailService } = buildApp());
  });

  // =========================================================================
  // 1. Provisioning — public, creates a real but unclaimed company
  // =========================================================================
  describe('POST /api/v1/agents/provision-company', () => {
    it('succeeds for a completely unauthenticated caller', async () => {
      const res = await provision(app);

      expect(res.status).toBe(201);
      expect(res.body.company_id).toBeDefined();
    });

    it('is not guarded by authenticateToken', async () => {
      const res = await provision(app);

      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it('returns the full response shape the calling agent needs', async () => {
      const res = await provision(app);

      expect(Object.keys(res.body).sort()).toEqual(
        [
          'claim_expires_at',
          'claim_url',
          'company_id',
          'company_name',
          'docs',
          'email_sent',
          'note',
          'status',
        ].sort()
      );
    });

    it('reports status pending_claim', async () => {
      const res = await provision(app);

      expect(res.body.status).toBe('pending_claim');
    });

    it('persists a real company row with status pending_claim', async () => {
      const res = await provision(app);

      const company = await store.Company.findOne({ companyId: res.body.company_id });
      expect(company).not.toBeNull();
      expect(company.status).toBe('pending_claim');
      expect(company.CompanyName).toBe('Acme Robotics Inc');
    });

    it('returns a claim_url containing the claim token so the agent can surface it in chat', async () => {
      const res = await provision(app);

      expect(typeof res.body.claim_url).toBe('string');
      expect(res.body.claim_url).toContain('/claim-company?token=');

      const token = new URL(res.body.claim_url).searchParams.get('token');
      // Same entropy and encoding as the existing invite token pattern.
      expect(token).toMatch(/^[0-9a-f]{64}$/);
    });

    it('sets claim_expires_at 7 days out', async () => {
      const before = Date.now();
      const res = await provision(app);

      const expiresAt = new Date(res.body.claim_expires_at).getTime();
      expect(expiresAt - before).toBeGreaterThan(CLAIM_TTL_MS - 60_000);
      expect(expiresAt - before).toBeLessThan(CLAIM_TTL_MS + 60_000);
    });

    it('gives the claim link a longer window than a 72h employee invite', async () => {
      const res = await provision(app);

      const ttl = new Date(res.body.claim_expires_at).getTime() - Date.now();
      expect(ttl).toBeGreaterThan(72 * 60 * 60 * 1000);
    });

    it('issues a distinct claim token per provisioned company', async () => {
      const a = await provision(app, { contact_email: 'a@example.test' });
      const b = await provision(app, { contact_email: 'b@example.test' });

      const tokenA = new URL(a.body.claim_url).searchParams.get('token');
      const tokenB = new URL(b.body.claim_url).searchParams.get('token');
      expect(tokenA).not.toBe(tokenB);
      expect(a.body.company_id).not.toBe(b.body.company_id);
    });

    it('never returns a JWT or API key — the claim link is the only credential', async () => {
      const res = await provision(app);

      expect(res.body.token).toBeUndefined();
      expect(res.body.api_key).toBeUndefined();
    });

    it('explains in the note that an agent set the account up on the human\'s behalf', async () => {
      const res = await provision(app);

      expect(typeof res.body.note).toBe('string');
      expect(res.body.note.toLowerCase()).toContain('claim');
    });
  });

  // =========================================================================
  // 2. Input validation
  // =========================================================================
  describe('provision-company input validation', () => {
    it('requires company_name', async () => {
      const res = await request(app)
        .post('/api/v1/agents/provision-company')
        .send({ contact_email: 'founder@example.test' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_COMPANY_NAME');
    });

    it('rejects a blank company_name', async () => {
      const res = await provision(app, { company_name: '   ' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_COMPANY_NAME');
    });

    it('requires contact_email', async () => {
      const res = await request(app)
        .post('/api/v1/agents/provision-company')
        .send({ company_name: 'Acme Robotics Inc' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_CONTACT_EMAIL');
    });

    it.each([
      ['no at sign', 'founder.example.test'],
      ['no domain', 'founder@'],
      ['no local part', '@example.test'],
      ['no TLD', 'founder@example'],
      ['embedded space', 'foun der@example.test'],
      ['double at', 'founder@@example.test'],
      ['trailing dot', 'founder@example.test.'],
      ['not a string', 12345],
    ])('rejects a malformed contact_email (%s) with a clear error', async (_label, email) => {
      const res = await provision(app, { contact_email: email });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_CONTACT_EMAIL');
      expect(res.body.error.message).toMatch(/valid email/i);
    });

    it('does not create a company row when validation fails', async () => {
      await provision(app, { contact_email: 'nope' });

      const rows = await store.Company.find({});
      expect(rows).toHaveLength(0);
    });

    it('accepts a plausible email and normalises it to lowercase', async () => {
      const res = await provision(app, { contact_email: 'Founder@Example.TEST' });

      expect(res.status).toBe(201);
      const company = await store.Company.findOne({ companyId: res.body.company_id });
      expect(company.claimContactEmail).toBe('founder@example.test');
    });
  });

  // =========================================================================
  // 3. Email delivery
  // =========================================================================
  describe('claim link email delivery', () => {
    it('sends the claim link to contact_email via the existing email service', async () => {
      const res = await provision(app, { contact_email: 'ceo@newco.test' });

      expect(emailService.sendCompanyClaimInvite).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'ceo@newco.test',
          companyName: 'Acme Robotics Inc',
          claimUrl: res.body.claim_url,
        })
      );
    });

    it('reports email_sent true when delivery succeeds', async () => {
      const res = await provision(app);

      expect(res.body.email_sent).toBe(true);
    });

    it('still returns 201 with the claim_url when email delivery fails', async () => {
      emailService.sendCompanyClaimInvite.mockRejectedValueOnce(new Error('SMTP down'));

      const res = await provision(app);

      // The agent can still surface the link in its own chat UI.
      expect(res.status).toBe(201);
      expect(res.body.claim_url).toContain('token=');
      expect(res.body.email_sent).toBe(false);
    });

    it('keeps the company row even when the email fails', async () => {
      emailService.sendCompanyClaimInvite.mockRejectedValueOnce(new Error('SMTP down'));

      const res = await provision(app);
      const company = await store.Company.findOne({ companyId: res.body.company_id });
      expect(company.status).toBe('pending_claim');
    });
  });

  // =========================================================================
  // 4. Successful provision -> claim round trip
  // =========================================================================
  describe('POST /api/v1/companies/claim — round trip', () => {
    async function claim(overrides = {}) {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');
      const res = await request(app)
        .post('/api/v1/companies/claim')
        .send({
          claim_token: token,
          firstName: 'Dana',
          lastName: 'Okafor',
          password: 'Str0ng-Passphrase-42',
          ...overrides,
        });
      return { provisioned, token, res };
    }

    it('is not guarded by authenticateToken — the claim token is the credential', async () => {
      const { res } = await claim();

      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });

    it('redeems a valid token and returns 200', async () => {
      const { res } = await claim();

      expect(res.status).toBe(200);
    });

    it('flips the company from pending_claim to active', async () => {
      const { provisioned, res } = await claim();

      expect(res.body.status).toBe('active');
      const company = await store.Company.findOne({
        companyId: provisioned.body.company_id,
      });
      expect(company.status).toBe('active');
    });

    it('creates a real user account for the claiming human as company founder', async () => {
      const { provisioned } = await claim();

      const user = await store.User.findByEmail('founder@acmerobotics.test');
      expect(user).not.toBeNull();
      expect(user.role).toBe('founder');
      expect(user.status).toBe('active');
      expect(user.companyId).toBe(provisioned.body.company_id);
      expect(user.firstName).toBe('Dana');
      expect(user.lastName).toBe('Okafor');
    });

    it('stores the password hashed, never in plaintext', async () => {
      await claim();

      const user = await store.User.findByEmail('founder@acmerobotics.test');
      expect(user.password).not.toBe('Str0ng-Passphrase-42');
      expect(user.password.startsWith('$2')).toBe(true);
    });

    it('returns a usable JWT scoped to the claimed company', async () => {
      const { provisioned, res } = await claim();

      expect(res.body.token).toBeDefined();
      const decoded = jwt.verify(res.body.token, process.env.JWT_SECRET);
      expect(decoded.companyId).toBe(provisioned.body.company_id);
      expect(decoded.role).toBe('founder');
      expect(decoded.email).toBe('founder@acmerobotics.test');
    });

    it('never returns the password or the claim token in the response', async () => {
      const { res } = await claim();

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('Str0ng-Passphrase-42');
      expect(res.body.user?.password).toBeUndefined();
      expect(serialized).not.toMatch(/claim_?[Tt]oken/);
    });

    it('clears the claim token from the row after redemption', async () => {
      const { provisioned } = await claim();

      const company = await store.Company.findOne({
        companyId: provisioned.body.company_id,
      });
      expect(company.claimTokenHash).toBeFalsy();
      expect(company.claimTokenExpires).toBeFalsy();
    });

    it('requires a password', async () => {
      const { res } = await claim({ password: undefined });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_PASSWORD');
    });

    it('requires firstName and lastName, matching the human signup flow', async () => {
      const a = await claim({ firstName: undefined });
      expect(a.res.status).toBe(400);

      const b = await claim({ lastName: undefined });
      expect(b.res.status).toBe(400);
    });

    it('rejects a missing claim_token', async () => {
      const res = await request(app)
        .post('/api/v1/companies/claim')
        .send({ firstName: 'Dana', lastName: 'Okafor', password: 'Str0ng-Passphrase-42' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MISSING_CLAIM_TOKEN');
    });

    it('rejects an unknown claim_token with 404 and no detail leak', async () => {
      await provision(app);
      const res = await request(app).post('/api/v1/companies/claim').send({
        claim_token: crypto.randomBytes(32).toString('hex'),
        firstName: 'Mallory',
        lastName: 'Attacker',
        password: 'Str0ng-Passphrase-42',
      });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CLAIM_TOKEN_NOT_FOUND');
      // Must not disclose the real contact email of the pending company.
      expect(JSON.stringify(res.body)).not.toContain('acmerobotics.test');
    });

    it('rejects a malformed claim_token without a DB lookup', async () => {
      const res = await request(app).post('/api/v1/companies/claim').send({
        claim_token: 'not-a-real-token',
        firstName: 'Dana',
        lastName: 'Okafor',
        password: 'Str0ng-Passphrase-42',
      });

      expect([400, 404]).toContain(res.status);
    });
  });

  // =========================================================================
  // 4b. A claim must not hijack a pre-existing account
  //
  // Holding the claim link proves control of the LINK, not of an account that
  // already exists at contact_email. Without this guard, anyone who knows a
  // victim's email could provision a company to it, claim it, and be issued a
  // JWT as that victim.
  // =========================================================================
  describe('claiming against an email that already has an account', () => {
    async function seedExistingUserAndClaim() {
      const provisioned = await provision(app, { contact_email: 'victim@existing.test' });
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      // A real, pre-existing account the claimant does not control.
      await store.User.create({
        email: 'victim@existing.test',
        firstName: 'Real',
        lastName: 'Victim',
        password: 'the-victims-own-password',
        role: 'founder',
        status: 'active',
        companyId: 'COMP-VICTIM-EXISTING',
      });

      const res = await request(app).post('/api/v1/companies/claim').send({
        claim_token: token,
        firstName: 'Mallory',
        lastName: 'Attacker',
        password: 'attacker-chosen-password',
      });

      return { provisioned, res };
    }

    it('refuses the claim rather than adopting the existing account', async () => {
      const { res } = await seedExistingUserAndClaim();

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ACCOUNT_ALREADY_EXISTS');
    });

    it('does not issue a JWT for the pre-existing user', async () => {
      const { res } = await seedExistingUserAndClaim();

      expect(res.body.token).toBeUndefined();
    });

    it('does not move the existing user onto the newly provisioned company', async () => {
      const { provisioned } = await seedExistingUserAndClaim();

      const victim = await store.User.findByEmail('victim@existing.test');
      expect(victim.companyId).toBe('COMP-VICTIM-EXISTING');
      expect(victim.companyId).not.toBe(provisioned.body.company_id);
    });

    it("does not overwrite the existing user's password", async () => {
      await seedExistingUserAndClaim();

      const victim = await store.User.findByEmail('victim@existing.test');
      const attackerHash = await store.User.hashPassword('attacker-chosen-password');
      expect(victim.password).not.toBe(attackerHash);
    });

    it('creates no second user account', async () => {
      await seedExistingUserAndClaim();

      expect(store.User.__rows).toHaveLength(1);
    });
  });

  // =========================================================================
  // 5. Expiry is real
  // =========================================================================
  describe('claim token expiry', () => {
    it('rejects an expired token even though the company row still exists', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      // Backdate the expiry in place — the row survives, the token must not work.
      const row = store.Company.__rows.find(
        (r) => r.companyId === provisioned.body.company_id
      );
      row.claimTokenExpires = new Date(Date.now() - 1000).toISOString();

      const res = await request(app).post('/api/v1/companies/claim').send({
        claim_token: token,
        firstName: 'Dana',
        lastName: 'Okafor',
        password: 'Str0ng-Passphrase-42',
      });

      expect(res.status).toBe(410);
      expect(res.body.error.code).toBe('CLAIM_TOKEN_EXPIRED');

      // The row is still there — only the token stopped working.
      const stillThere = await store.Company.findOne({
        companyId: provisioned.body.company_id,
      });
      expect(stillThere).not.toBeNull();
      expect(stillThere.status).toBe('pending_claim');
    });

    it('does not create a user account when the token is expired', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');
      const row = store.Company.__rows.find(
        (r) => r.companyId === provisioned.body.company_id
      );
      row.claimTokenExpires = new Date(Date.now() - 1000).toISOString();

      await request(app).post('/api/v1/companies/claim').send({
        claim_token: token,
        firstName: 'Dana',
        lastName: 'Okafor',
        password: 'Str0ng-Passphrase-42',
      });

      expect(store.User.__rows).toHaveLength(0);
    });

    it('accepts a token that is still inside its window', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');
      const row = store.Company.__rows.find(
        (r) => r.companyId === provisioned.body.company_id
      );
      row.claimTokenExpires = new Date(Date.now() + 5000).toISOString();

      const res = await request(app).post('/api/v1/companies/claim').send({
        claim_token: token,
        firstName: 'Dana',
        lastName: 'Okafor',
        password: 'Str0ng-Passphrase-42',
      });

      expect(res.status).toBe(200);
    });
  });

  // =========================================================================
  // 6. Single-use enforcement, including the concurrent race
  // =========================================================================
  describe('claim token single-use enforcement', () => {
    it('rejects a second sequential redemption of the same token', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      const body = {
        claim_token: token,
        firstName: 'Dana',
        lastName: 'Okafor',
        password: 'Str0ng-Passphrase-42',
      };

      const first = await request(app).post('/api/v1/companies/claim').send(body);
      expect(first.status).toBe(200);

      const second = await request(app).post('/api/v1/companies/claim').send({
        ...body,
        firstName: 'Mallory',
        lastName: 'Attacker',
      });

      expect(second.status).not.toBe(200);
      expect([404, 409, 410]).toContain(second.status);
    });

    it('creates exactly one user even after a repeated redemption attempt', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');
      const body = {
        claim_token: token,
        firstName: 'Dana',
        lastName: 'Okafor',
        password: 'Str0ng-Passphrase-42',
      };

      await request(app).post('/api/v1/companies/claim').send(body);
      await request(app).post('/api/v1/companies/claim').send(body);

      expect(store.User.__rows).toHaveLength(1);
    });

    // --- the actual race -------------------------------------------------
    it('survives a genuinely concurrent double redemption: exactly one winner', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      const attempt = (firstName) =>
        request(app).post('/api/v1/companies/claim').send({
          claim_token: token,
          firstName,
          lastName: 'Claimant',
          password: 'Str0ng-Passphrase-42',
        });

      // Fire both before either has had a chance to finish its read-modify-write.
      const [a, b] = await Promise.all([attempt('Dana'), attempt('Mallory')]);

      const statuses = [a.status, b.status].sort();
      const winners = [a, b].filter((r) => r.status === 200);
      const losers = [a, b].filter((r) => r.status !== 200);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      // The loser must fail for a token reason, not a 500 crash.
      expect(losers[0].status).not.toBe(500);
      expect([404, 409, 410]).toContain(losers[0].status);
      expect(statuses).not.toEqual([200, 200]);
    });

    it('creates exactly one user account under a concurrent double redemption', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      const attempt = (firstName) =>
        request(app).post('/api/v1/companies/claim').send({
          claim_token: token,
          firstName,
          lastName: 'Claimant',
          password: 'Str0ng-Passphrase-42',
        });

      await Promise.all([attempt('Dana'), attempt('Mallory')]);

      // Not two owners on one company — the whole point of atomic consumption.
      expect(store.User.__rows).toHaveLength(1);
    });

    it('leaves the company with exactly one owner after 5 concurrent attempts', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          request(app).post('/api/v1/companies/claim').send({
            claim_token: token,
            firstName: `Claimant${i}`,
            lastName: 'Race',
            password: 'Str0ng-Passphrase-42',
          })
        )
      );

      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(store.User.__rows).toHaveLength(1);
      expect(results.every((r) => r.status !== 500)).toBe(true);
    });

    it('consumes the token with a compare-and-set against the row version', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      const spy = jest.spyOn(store.Company, 'updateOne');

      await request(app).post('/api/v1/companies/claim').send({
        claim_token: token,
        firstName: 'Dana',
        lastName: 'Okafor',
        password: 'Str0ng-Passphrase-42',
      });

      // The consuming write must assert the version it read, so a concurrent
      // writer cannot slip in between the read and the write.
      const casCall = spy.mock.calls.find(
        ([, , options]) => options && options.expectedVersion !== undefined
      );
      expect(casCall).toBeDefined();
    });
  });

  // =========================================================================
  // 7. No leakage of pending_claim companies
  // =========================================================================
  describe('pending_claim companies do not leak', () => {
    it('stores the claim token hashed, never in plaintext', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      const row = store.Company.__rows.find(
        (r) => r.companyId === provisioned.body.company_id
      );

      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(token);
      expect(row.claimTokenHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('excludes pending_claim companies from the public claim-status lookup response fields', async () => {
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      const res = await request(app).get(
        `/api/v1/companies/claim/${encodeURIComponent(token)}`
      );

      // A valid token may confirm the company name so the human sees what they
      // are claiming — but never the contact email or the stored hash.
      if (res.status === 200) {
        expect(res.body.company_name).toBe('Acme Robotics Inc');
        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toContain('acmerobotics.test');
        expect(serialized).not.toContain(token);
        expect(res.body.claimTokenHash).toBeUndefined();
        expect(res.body.claimContactEmail).toBeUndefined();
      }
    });

    it('does not expose the contact email or token hash for an unknown token', async () => {
      await provision(app);

      const res = await request(app).get(
        `/api/v1/companies/claim/${crypto.randomBytes(32).toString('hex')}`
      );

      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('acmerobotics.test');
    });
  });

  // =========================================================================
  // 8. Rate limiting — stricter than /self-provision, since this persists data
  // =========================================================================
  describe('rate limiting', () => {
    beforeEach(() => {
      process.env.DISABLE_RATE_LIMIT = 'false';
      globalStore.clear();
      ({ app, emailService } = buildApp());
    });

    it('allows 5 provisions then returns 429 on the 6th from the same IP', async () => {
      for (let i = 0; i < 5; i += 1) {
        const ok = await provision(app, { contact_email: `founder${i}@example.test` });
        expect(ok.status).toBe(201);
      }

      const limited = await provision(app, { contact_email: 'over@example.test' });

      expect(limited.status).toBe(429);
      expect(limited.body.error).toContain('/api/v1/agents/provision-company');
    });

    it('advertises a limit of 5 in the rate limit headers', async () => {
      const res = await provision(app);

      expect(res.headers['x-ratelimit-limit']).toBe('5');
      expect(res.headers['x-ratelimit-remaining']).toBe('4');
    });

    it('is stricter than /self-provision, which allows 20/hour', async () => {
      const res = await provision(app);

      expect(Number(res.headers['x-ratelimit-limit'])).toBeLessThan(20);
    });

    it('uses a bucket distinct from /api/v1/agents/self-provision', async () => {
      for (let i = 0; i < 5; i += 1) {
        await provision(app, { contact_email: `iso${i}@example.test` });
      }
      const exhausted = await provision(app, { contact_email: 'iso-over@example.test' });
      expect(exhausted.status).toBe(429);

      // self-provision's own bucket is untouched.
      const selfProv = await request(app)
        .post('/api/v1/agents/self-provision')
        .send({ agent_id: 'iso-agent' });
      expect(selfProv.status).not.toBe(429);
    });

    it('sets a one-hour reset window', async () => {
      const res = await provision(app);

      const resetSeconds = Number(res.headers['x-ratelimit-reset']);
      const deltaSeconds = resetSeconds - Math.floor(Date.now() / 1000);
      expect(deltaSeconds).toBeGreaterThan(3500);
      expect(deltaSeconds).toBeLessThanOrEqual(3601);
    });

    it('does not rate limit the claim redemption as aggressively as provisioning', async () => {
      // A human may legitimately retry a claim (typo'd password, etc.).
      const provisioned = await provision(app);
      const token = new URL(provisioned.body.claim_url).searchParams.get('token');

      // A few bad-password attempts must not be swallowed by the provision bucket.
      for (let i = 0; i < 6; i += 1) {
        const res = await request(app)
          .post('/api/v1/companies/claim')
          .send({ claim_token: token, firstName: 'Dana', lastName: 'Okafor' });
        expect(res.status).not.toBe(429);
      }
    });
  });
});

// ===========================================================================
// 9. Existing company read endpoints must not surface pending_claim rows
// ===========================================================================
describe('company listing does not leak pending_claim companies', () => {
  // Auto-mock, matching the convention already used elsewhere (e.g.
  // tests/unit/controllers/accessGroupController.test.js) — without this,
  // require() below resolves the REAL zerodbService module, whose queryTable
  // is a real async function, not a jest.fn(), so .mockResolvedValue is not
  // a function.
  jest.mock('../../../../services/zerodbService');

  function wrap(rows) {
    return { data: rows.map((r) => ({ row_id: r._id, row_data: r })) };
  }

  /**
   * Resolve the controller and the mocked zerodbService from the SAME module
   * registry. The provisioning suite above calls jest.resetModules(), so a
   * service captured in this describe's closure would be a different instance
   * than the one the controller holds, and the mock would not apply.
   */
  function loadController() {
    jest.resetModules();
    const controller = require('../../../../controllers/Company');
    const zerodbService = require('../../../../services/zerodbService');
    return { controller, zerodbService };
  }

  function mockRes() {
    return {
      statusCode: null,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
  }

  it('getAllCompanies never returns a pending_claim company to a user of another company', async () => {
    const { controller, zerodbService } = loadController();

    // Simulate a backend that ignores the filter and hands back everything.
    zerodbService.queryTable.mockResolvedValue(
      wrap([
        {
          _id: 'cmp_pending',
          companyId: 'COMP-PENDING',
          CompanyName: 'Unclaimed NewCo',
          status: 'pending_claim',
          claimContactEmail: 'victim@newco.test',
          claimTokenHash: 'a'.repeat(64),
        },
      ])
    );

    const req = { user: { companyId: 'COMP-OTHER', role: 'founder' }, query: {} };
    const res = mockRes();

    await controller.getAllCompanies(req, res);

    const serialized = JSON.stringify(res.body || []);
    expect(serialized).not.toContain('victim@newco.test');
    expect(serialized).not.toContain('a'.repeat(64));
    expect(serialized).not.toContain('COMP-PENDING');
  });

  it('getCompanyById does not expose a pending_claim company at all', async () => {
    const { controller, zerodbService } = loadController();

    zerodbService.queryTable.mockResolvedValue(
      wrap([
        {
          _id: 'cmp_pending',
          companyId: 'COMP-PENDING',
          CompanyName: 'Unclaimed NewCo',
          status: 'pending_claim',
          claimContactEmail: 'victim@newco.test',
          claimTokenHash: 'b'.repeat(64),
          claimTokenExpires: new Date(Date.now() + 1000).toISOString(),
        },
      ])
    );

    const req = {
      params: { id: 'cmp_pending' },
      user: { companyId: 'COMP-OTHER', role: 'founder' },
      query: {},
    };
    const res = mockRes();

    await controller.getCompanyById(req, res);

    expect(res.statusCode).toBe(404);
    const serialized = JSON.stringify(res.body || {});
    expect(serialized).not.toContain('victim@newco.test');
    expect(serialized).not.toContain('b'.repeat(64));
  });

  it('getCompanyByCompanyId does not expose a pending_claim company', async () => {
    const { controller, zerodbService } = loadController();

    // This path reads the whole table unfiltered, so it is the sharpest leak risk.
    zerodbService.queryTable.mockResolvedValue(
      wrap([
        {
          _id: 'cmp_pending',
          companyId: 'COMP-PENDING',
          CompanyName: 'Unclaimed NewCo',
          status: 'pending_claim',
          claimContactEmail: 'victim@newco.test',
          claimTokenHash: 'd'.repeat(64),
        },
      ])
    );

    const req = {
      params: { companyId: 'COMP-PENDING' },
      user: { companyId: 'COMP-OTHER', role: 'founder' },
      query: {},
    };
    const res = mockRes();

    await controller.getCompanyByCompanyId(req, res);

    expect(res.statusCode).toBe(404);
    expect(JSON.stringify(res.body || {})).not.toContain('victim@newco.test');
  });

  it('strips claim residue from an active company the caller legitimately owns', async () => {
    const { controller, zerodbService } = loadController();

    zerodbService.queryTable.mockResolvedValue(
      wrap([
        {
          _id: 'cmp_mine',
          companyId: 'COMP-MINE',
          CompanyName: 'My Claimed Co',
          status: 'active',
          // Residue from a prior claim must never be served.
          claimContactEmail: 'founder@mine.test',
          claimTokenHash: 'c'.repeat(64),
        },
      ])
    );

    const req = { user: { companyId: 'COMP-MINE', role: 'founder' }, query: {} };
    const res = mockRes();

    await controller.getAllCompanies(req, res);

    const serialized = JSON.stringify(res.body || []);
    // The company itself is still served — only the claim secrets are gone.
    expect(serialized).toContain('My Claimed Co');
    expect(serialized).not.toContain('c'.repeat(64));
    expect(serialized).not.toContain('founder@mine.test');
  });
});
