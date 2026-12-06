'use strict';

/**
 * Issue #2242 — route-level wiring for the terms endpoints, via supertest
 * against a minimal express app that mounts the real routers.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.OCS_TERMS_VERSION = '2026-12-05';
process.env.OCS_PRIVACY_VERSION = '2026-12-05';

jest.mock('../../models/TermsAcceptance');

const express = require('express');
const request = require('supertest');
const TermsAcceptance = require('../../models/TermsAcceptance');
const termsRoutes = require('../../routes/v1/termsRoutes');
const termsController = require('../../controllers/termsController');

function buildApp() {
  const app = express();
  app.use(express.json());
  // Public terms router.
  app.use('/api/v1/terms', termsRoutes);
  // Minimal authed accept route, mirroring authRoutes mounting but with a stub
  // auth that injects req.user.
  app.post('/api/v1/auth/me/terms/accept', (req, res, next) => {
    req.user = { userId: 'route-user' };
    next();
  }, termsController.acceptTerms);
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  const rows = [];
  TermsAcceptance.create.mockImplementation(async (d) => { rows.push(d); return d; });
  TermsAcceptance.findByUser.mockImplementation(async (u) => rows.filter((r) => r.user_id === u));
  TermsAcceptance.hasAccepted.mockImplementation(async (u, doc, v) =>
    rows.some((r) => r.user_id === u && r.document === doc && r.version === v)
  );
});

describe('#2242 GET /api/v1/terms/current', () => {
  it('is reachable without auth and returns the current terms_version', async () => {
    const res = await request(buildApp()).get('/api/v1/terms/current');
    expect(res.status).toBe(200);
    expect(res.body.terms_version).toBe('2026-12-05');
    expect(res.body.terms.version).toBe('2026-12-05');
    expect(res.body.privacy.version).toBe('2026-12-05');
  });
});

describe('#2242 POST /api/v1/auth/me/terms/accept', () => {
  it('records acceptance and is idempotent across two calls', async () => {
    const app = buildApp();
    const first = await request(app).post('/api/v1/auth/me/terms/accept').send({ terms_version: '2026-12-05' });
    expect(first.status).toBe(200);
    expect(first.body.recorded).toHaveLength(2);
    expect(first.body.terms_acceptance_required).toBe(false);

    const second = await request(app).post('/api/v1/auth/me/terms/accept').send({});
    expect(second.status).toBe(200);
    expect(second.body.recorded).toHaveLength(0);
    expect(second.body.already_accepted).toHaveLength(2);
  });

  it('409s on a stale terms_version', async () => {
    const res = await request(buildApp())
      .post('/api/v1/auth/me/terms/accept')
      .send({ terms_version: '1999-01-01' });
    expect(res.status).toBe(409);
  });
});
