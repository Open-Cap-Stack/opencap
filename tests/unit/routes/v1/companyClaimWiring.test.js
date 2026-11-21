/**
 * Claimable-company route wiring test.
 *
 * The behavioural tests in agentProvisionCompanyRoutes.test.js mount the
 * routers directly onto a bare express app, which proves the handlers work but
 * says nothing about whether app.js mounts them correctly. This file loads the
 * REAL app.js and checks the two things that mounting can get wrong:
 *
 *   - /api/v1/companies/claim must not be swallowed by companyRoutes' blanket
 *     authenticateToken (which would 401 an unauthenticated human)
 *   - GET /api/v1/companies/claim/:token must not be shadowed by
 *     companyRoutes' GET /:id (which would route the token as a company id)
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.DISABLE_RATE_LIMIT = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-claim-wiring';

const request = require('supertest');

describe('claimable-company routes are wired into the real app', () => {
  let app;

  beforeAll(() => {
    app = require('../../../../app');
  });

  it('POST /api/v1/agents/provision-company is reachable without authentication', async () => {
    const res = await request(app)
      .post('/api/v1/agents/provision-company')
      .send({ company_name: 'Wiring Co', contact_email: 'wiring@example.test' });

    // Must reach the handler: not 404 (unmounted) and not 401 (wrongly guarded).
    expect(res.status).not.toBe(404);
    expect(res.status).not.toBe(401);
  });

  it('rejects a malformed contact_email through the real app', async () => {
    const res = await request(app)
      .post('/api/v1/agents/provision-company')
      .send({ company_name: 'Wiring Co', contact_email: 'not-an-email' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_CONTACT_EMAIL');
  });

  it('POST /api/v1/companies/claim reaches the claim handler, not an auth wall', async () => {
    const res = await request(app).post('/api/v1/companies/claim').send({});

    // The claim token is the credential, so an empty body must fail validation
    // (400 MISSING_CLAIM_TOKEN) rather than authentication (401).
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MISSING_CLAIM_TOKEN');
  });

  it('GET /api/v1/companies/claim/:token is not shadowed by GET /api/v1/companies/:id', async () => {
    // A well-formed-but-nonexistent token reaches Company.findOne, and this
    // suite deliberately loads the REAL, unmocked app.js (see file docblock)
    // with no database behind it (SKIP_DB_SETUP=true) — so findOne must be
    // stubbed here, for this one assertion only, to resolve null instead of
    // throwing, the same way a real DB would answer "no such row".
    const Company = require('../../../../models/Company');
    const findOneSpy = jest.spyOn(Company, 'findOne').mockResolvedValue(null);

    try {
      const res = await request(app).get(`/api/v1/companies/claim/${'a'.repeat(64)}`);

      // Our handler's own 404 shape proves it, not companyRoutes' { message: ... }.
      expect(res.status).toBe(404);
      expect(res.body.error).toBeDefined();
      expect(res.body.error.code).toBe('CLAIM_TOKEN_NOT_FOUND');
    } finally {
      findOneSpy.mockRestore();
    }
  });

  it('GET /api/v1/companies/claim/:token rejects a malformed token without auth', async () => {
    const res = await request(app).get('/api/v1/companies/claim/short');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('CLAIM_TOKEN_NOT_FOUND');
  });
});
