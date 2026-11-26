'use strict';

/**
 * Issue #900 — 83(b) election endpoints trusted caller-supplied ids
 *
 * All three endpoints took an id from the caller with no ownership check:
 *   GET  /83b-status  took companyId straight from the query
 *   POST /83b-filed   took grantId straight from the body
 *   POST /83b-remind  took grantId straight from the body
 *
 * The service then looked the grant up by id alone, with no companyId
 * constraint anywhere in the chain. The role gate admits founder, manager and
 * service_provider, so any of them at Company A could:
 *
 *   - read Company B's entire 83(b) deadline status (every grant, every
 *     stakeholder, filing state and deadline)
 *   - mark another company's election as FILED — a compliance-record write
 *     with real tax consequences for the grantee
 *   - trigger a reminder EMAIL to another company's stakeholder, which is an
 *     externally visible side effect, not merely a data read
 *
 * The email case is why the write-path assertions below matter most: a
 * regression that returns the wrong status after the mail has gone out cannot
 * be undone.
 */

const express = require('express');
const request = require('supertest');

// The authenticated user is swapped per-test via this mutable holder. Jest
// only allows a mock factory to reference out-of-scope variables whose names
// are prefixed with `mock`, hence the name.
let mockCurrentUser;

jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = mockCurrentUser;
    next();
  },
}));

jest.mock('../../middleware/rbacMiddleware', () => ({
  hasRole: () => (req, res, next) => next(),
}));

jest.mock('../../services/eightythreeBService', () => ({
  get83bStatus: jest.fn(),
  mark83bFiled: jest.fn(),
  sendManualReminder: jest.fn(),
}));

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  update: jest.fn(),
}));

const eightythreeBService = require('../../services/eightythreeBService');
const databaseAdapter = require('../../services/databaseAdapter');
const eightythreeBRoutes = require('../../routes/v1/eightythreeBRoutes');

const OWNER_CO = 'owner-company';
const ATTACKER_CO = 'attacker-company';
const GRANT_ID = 'grant-victim-1';

const victimGrant = {
  _id: GRANT_ID,
  companyId: OWNER_CO,
  stakeholderId: 'stake-victim',
  numberOfShares: 50000,
  eightythreeBFiled: false
};

const ATTACKER = { id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const MANAGER = { id: 'mgr', userId: 'mgr', role: 'manager', companyId: ATTACKER_CO };
const SCOPELESS = { id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const OWNER = { id: 'own', userId: 'own', role: 'founder', companyId: OWNER_CO };
const SUPERADMIN = { id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/compliance', eightythreeBRoutes);
  return app;
}

describe('Issue #900 — 83(b) company ownership', () => {
  let app;

  beforeAll(() => { app = createApp(); });

  beforeEach(() => {
    jest.clearAllMocks();
    mockCurrentUser = OWNER;
    databaseAdapter.findOne.mockResolvedValue(victimGrant);
    eightythreeBService.get83bStatus.mockResolvedValue([
      { grantId: GRANT_ID, stakeholderName: 'Victim Grantee', deadline: '2026-02-01' }
    ]);
    eightythreeBService.mark83bFiled.mockResolvedValue({ ...victimGrant, eightythreeBFiled: true });
    eightythreeBService.sendManualReminder.mockResolvedValue({
      email: 'victim@example.com', daysRemaining: 10
    });
  });

  describe('GET /83b-status', () => {
    it('pins a non-admin to their own company, ignoring the query param', async () => {
      mockCurrentUser = ATTACKER;

      const res = await request(app).get(`/api/v1/compliance/83b-status?companyId=${OWNER_CO}`);

      expect(res.status).toBe(200);
      // The requested company must be ignored entirely.
      expect(eightythreeBService.get83bStatus).toHaveBeenCalledWith(ATTACKER_CO);
    });

    it('does not leak the victim grantee name to a cross-company caller', async () => {
      mockCurrentUser = ATTACKER;
      eightythreeBService.get83bStatus.mockResolvedValue([]);

      const res = await request(app).get(`/api/v1/compliance/83b-status?companyId=${OWNER_CO}`);

      expect(JSON.stringify(res.body)).not.toContain('Victim Grantee');
    });

    it('lets an admin target another company deliberately', async () => {
      mockCurrentUser = SUPERADMIN;

      await request(app).get(`/api/v1/compliance/83b-status?companyId=${OWNER_CO}`);

      expect(eightythreeBService.get83bStatus).toHaveBeenCalledWith(OWNER_CO);
    });

    it('400s a caller with no company scope', async () => {
      mockCurrentUser = SCOPELESS;

      const res = await request(app).get('/api/v1/compliance/83b-status');

      expect(res.status).toBe(400);
      expect(eightythreeBService.get83bStatus).not.toHaveBeenCalled();
    });
  });

  describe('POST /83b-filed — a compliance-record write', () => {
    it.each([
      ['founder', () => ATTACKER],
      ['manager', () => MANAGER]
    ])('denies a cross-company %s and writes NOTHING', async (_label, getUser) => {
      mockCurrentUser = getUser();

      const res = await request(app)
        .post('/api/v1/compliance/83b-filed')
        .send({ grantId: GRANT_ID });

      // 404 so grant ids cannot be probed.
      expect(res.status).toBe(404);
      expect(eightythreeBService.mark83bFiled).not.toHaveBeenCalled();
    });

    it('denies a scopeless caller and writes NOTHING', async () => {
      mockCurrentUser = SCOPELESS;

      const res = await request(app)
        .post('/api/v1/compliance/83b-filed')
        .send({ grantId: GRANT_ID });

      expect(res.status).toBe(403);
      expect(eightythreeBService.mark83bFiled).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      mockCurrentUser = OWNER;

      const res = await request(app)
        .post('/api/v1/compliance/83b-filed')
        .send({ grantId: GRANT_ID });

      expect(res.status).toBe(200);
      expect(eightythreeBService.mark83bFiled).toHaveBeenCalledWith(GRANT_ID);
    });

    it('allows super_admin platform-wide', async () => {
      mockCurrentUser = SUPERADMIN;

      const res = await request(app)
        .post('/api/v1/compliance/83b-filed')
        .send({ grantId: GRANT_ID });

      expect(res.status).toBe(200);
    });

    it('404s an unknown grantId without writing', async () => {
      mockCurrentUser = OWNER;
      databaseAdapter.findOne.mockResolvedValue(null);

      const res = await request(app)
        .post('/api/v1/compliance/83b-filed')
        .send({ grantId: 'nope' });

      expect(res.status).toBe(404);
      expect(eightythreeBService.mark83bFiled).not.toHaveBeenCalled();
    });

    it('still requires a grantId', async () => {
      mockCurrentUser = OWNER;

      const res = await request(app).post('/api/v1/compliance/83b-filed').send({});

      expect(res.status).toBe(400);
    });
  });

  describe('POST /83b-remind — sends an email', () => {
    it.each([
      ['founder', () => ATTACKER],
      ['manager', () => MANAGER]
    ])('denies a cross-company %s and SENDS NO EMAIL', async (_label, getUser) => {
      mockCurrentUser = getUser();

      const res = await request(app)
        .post('/api/v1/compliance/83b-remind')
        .send({ stakeholderId: 'stake-victim', grantId: GRANT_ID });

      expect(res.status).toBe(404);
      // The decisive assertion: an email to another company's stakeholder is an
      // externally visible side effect that cannot be undone.
      expect(eightythreeBService.sendManualReminder).not.toHaveBeenCalled();
    });

    it('denies a scopeless caller and SENDS NO EMAIL', async () => {
      mockCurrentUser = SCOPELESS;

      const res = await request(app)
        .post('/api/v1/compliance/83b-remind')
        .send({ stakeholderId: 'stake-victim', grantId: GRANT_ID });

      expect(res.status).toBe(403);
      expect(eightythreeBService.sendManualReminder).not.toHaveBeenCalled();
    });

    it('does not leak the stakeholder email address when denied', async () => {
      mockCurrentUser = ATTACKER;

      const res = await request(app)
        .post('/api/v1/compliance/83b-remind')
        .send({ stakeholderId: 'stake-victim', grantId: GRANT_ID });

      expect(JSON.stringify(res.body)).not.toContain('victim@example.com');
    });

    it('allows the owning company', async () => {
      mockCurrentUser = OWNER;

      const res = await request(app)
        .post('/api/v1/compliance/83b-remind')
        .send({ stakeholderId: 'stake-victim', grantId: GRANT_ID });

      expect(res.status).toBe(200);
      expect(eightythreeBService.sendManualReminder).toHaveBeenCalled();
    });

    it('resolves a grant addressable only by row_id', async () => {
      mockCurrentUser = OWNER;
      databaseAdapter.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ row_id: 'row-1', companyId: OWNER_CO });

      const res = await request(app)
        .post('/api/v1/compliance/83b-remind')
        .send({ stakeholderId: 'stake-victim', grantId: 'row-1' });

      expect(res.status).toBe(200);
    });

    // Issue #984: previously asserted that a grant with no companyId was
    // accepted from any caller. That WAS the #970 bug, and it matters more here
    // than on a read path because /83b-remind SENDS EMAIL against the resolved
    // grant — an untenanted grant meant mailing another company's stakeholder.
    it('REFUSES a grant whose tenancy cannot be determined', async () => {
      mockCurrentUser = OWNER;
      databaseAdapter.findOne.mockResolvedValue({ _id: GRANT_ID });

      const res = await request(app)
        .post('/api/v1/compliance/83b-remind')
        .send({ stakeholderId: 'stake-victim', grantId: GRANT_ID });

      expect(res.status).toBe(404);
    });
  });
});
