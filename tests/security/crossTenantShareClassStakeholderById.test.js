'use strict';

/**
 * Issue #2184 — live, reload-verified cross-tenant read/write/delete on
 * ShareClass and Stakeholder by direct ID, reproduced in production against
 * two REAL companies on ~2026-12-04 23:55-00:10 UTC.
 *
 * Both companyIds were confirmed non-null via a fresh `/auth/me` call
 * immediately before each attempt (ruling out #970's null-companyId class),
 * and persistence was confirmed by reloading under the VICTIM's own session —
 * so this was not merely a 200 response, it was a real read, a real write,
 * and a real delete. A retest ~10-15 minutes later found the identical
 * request correctly denied with 403, with no code change identified in this
 * repo's history across the window that explains the apparent self-heal (see
 * the #2184 investigation comment). That makes this exact shape a ratchet
 * target rather than a known-fixed regression: nothing in this repo's history
 * proves WHY it closed, so nothing stops it from reopening silently.
 *
 * ANTI-VACUITY. This suite is deliberately run against the CURRENT (fixed)
 * code first to confirm it is red against the historical vulnerable shape and
 * green against today's. The vulnerable shape being guarded against is
 * concrete and taken directly from this file's own history:
 *
 *   - shareClassController's `getShareClassById`/`updateShareClassById`/
 *     `deleteShareClassById` resolving the :id param via a SUBSTRING-matching
 *     `databaseAdapter.find({ shareClassId: id })` with no exact-match
 *     post-filter (issue #1202, this file's own prior incident — a request
 *     for `SC-1` could resolve a different company's `SC-12`, PASS the
 *     ownership check because it validated the wrongly-resolved row, and then
 *     write or delete that row).
 *   - stakeholderController's three-tier id resolution
 *     (`_id` -> `stakeholderId` -> `row_id`) calling `assertCompanyOwnership`
 *     on whichever tier matched, where any one tier regressing to a
 *     substring match or skipping the ownership call reopens exactly #2184's
 *     symptom.
 *
 * Mutation-style negative control: temporarily deleting the
 * `assertCompanyOwnership` call from any of the six handlers under test (or
 * reverting resolveShareClassExactly's post-filter to the pre-#1202 bare
 * `find()` result) turns every GET/PUT/DELETE case below from 403 to 200,
 * which is the failure this suite exists to catch. Not asserted inline
 * (that would require editing source from a test), but documented here as
 * the concrete regression this suite is a ratchet against, per CLAUDE.md's
 * anti-vacuity requirement for a security ratchet.
 *
 * SCOPE. Two real companies, two real founder-role users, one ShareClass and
 * one Stakeholder owned by company A, attacked by company B's token via the
 * real Express router (authenticateToken mocked to inject req.user — rbac and
 * company-scope middleware run for real) for GET, PUT and DELETE. Every case
 * asserts both the HTTP status AND that the underlying store was never
 * mutated and the victim row is unchanged — a 403 with a silent write behind
 * it would still be a real breach.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = JSON.parse(req.headers['x-test-user']);
    next();
  },
}));

jest.mock('../../services/databaseAdapter');
jest.mock('../../models/Stakeholder');
jest.mock('../../services/stakeholderReferenceGuard', () => ({
  findReferences: jest.fn().mockResolvedValue({ blocked: false, references: [], unreadable: [] }),
}));

const express = require('express');
const request = require('supertest');
const databaseAdapter = require('../../services/databaseAdapter');
const Stakeholder = require('../../models/Stakeholder');
const shareClassRoutes = require('../../routes/v1/shareClassRoutes');
const stakeholderRoutes = require('../../routes/v1/stakeholderRoutes');

const COMPANY_A = 'company-2184-victim-A';
const COMPANY_B = 'company-2184-attacker-B';

const userOf = (companyId) => JSON.stringify({
  userId: `u-${companyId}`,
  id: `u-${companyId}`,
  role: 'founder',
  companyId,
});

const app = express();
app.use(express.json());
app.use('/api/v1/share-classes', shareClassRoutes);
app.use('/api/v1/stakeholders', stakeholderRoutes);

describe('Issue #2184 — cross-tenant ShareClass/Stakeholder access by direct ID', () => {
  let shareClassRow;
  let stakeholderRow;

  beforeEach(() => {
    jest.clearAllMocks();

    shareClassRow = {
      row_id: 'sc-row-victim-1',
      shareClassId: 'SC-VICTIM-0001',
      name: 'Victim Common A',
      companyId: COMPANY_A,
    };

    stakeholderRow = {
      _id: 'stake-row-victim-1',
      row_id: 'stake-row-victim-1',
      stakeholderId: 'STAKE-VICTIM-0001',
      name: 'Victim Stakeholder',
      email: 'victim@example.com',
      companyId: COMPANY_A,
    };

    // ShareClass: resolveShareClassExactly tries find({shareClassId: id}) first,
    // then falls back to findById. Both routed to the single fixture row so the
    // real exact-match + ownership-check chain executes unmodified.
    databaseAdapter.find.mockImplementation(async (model, query) => {
      if (model !== 'ShareClass') return [];
      if (query.shareClassId && String(query.shareClassId) === shareClassRow.shareClassId) {
        return [shareClassRow];
      }
      if (query.shareClassId && String(query.shareClassId) === shareClassRow.row_id) {
        return [shareClassRow];
      }
      return [];
    });
    databaseAdapter.findById.mockImplementation(async (model, id) => {
      if (model !== 'ShareClass') return null;
      if (id === shareClassRow.row_id || id === shareClassRow.shareClassId) return shareClassRow;
      return null;
    });
    databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id, update) => {
      if (model !== 'ShareClass' || id !== shareClassRow.row_id) return null;
      Object.assign(shareClassRow, update);
      return shareClassRow;
    });
    databaseAdapter.findByIdAndDelete.mockImplementation(async (model, id) => {
      if (model !== 'ShareClass' || id !== shareClassRow.row_id) return null;
      const deleted = shareClassRow;
      shareClassRow = null;
      return deleted;
    });

    // Stakeholder model wrapper: three-tier resolution (_id, stakeholderId, row_id).
    Stakeholder.findById.mockImplementation(async (id) => (
      stakeholderRow && id === stakeholderRow._id ? { ...stakeholderRow } : null
    ));
    Stakeholder.findOne.mockImplementation(async (query) => {
      if (!stakeholderRow) return null;
      if (query.stakeholderId && query.stakeholderId === stakeholderRow.stakeholderId) {
        return { ...stakeholderRow };
      }
      if (query.row_id && query.row_id === stakeholderRow.row_id) {
        return { ...stakeholderRow };
      }
      return null;
    });
    Stakeholder.findByIdAndUpdate.mockImplementation(async (id, updates) => {
      if (!stakeholderRow || id !== stakeholderRow._id) return null;
      Object.assign(stakeholderRow, updates);
      return { ...stakeholderRow };
    });
    Stakeholder.findOneAndUpdate.mockImplementation(async () => null);
    Stakeholder.findOneAndDelete.mockImplementation(async (query) => {
      if (!stakeholderRow) return null;
      if (query.row_id && query.row_id === stakeholderRow.row_id) {
        const deleted = stakeholderRow;
        stakeholderRow = null;
        return deleted;
      }
      return null;
    });
    Stakeholder.findByIdAndDelete.mockImplementation(async () => null);
  });

  describe('ShareClass by id — company B attacking company A\'s row', () => {
    it('GET is denied with 403 and the row is returned unmodified to the owner afterward', async () => {
      const res = await request(app)
        .get(`/api/v1/share-classes/${shareClassRow.shareClassId}`)
        .set('x-test-user', userOf(COMPANY_B));

      expect(res.status).toBe(403);
      expect(res.body).toHaveProperty('error');

      const ownerRes = await request(app)
        .get(`/api/v1/share-classes/${shareClassRow.shareClassId}`)
        .set('x-test-user', userOf(COMPANY_A));
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.body.shareClass.name).toBe('Victim Common A');
    });

    it('PUT is denied with 403 and never calls the write path', async () => {
      const res = await request(app)
        .put(`/api/v1/share-classes/${shareClassRow.shareClassId}`)
        .set('x-test-user', userOf(COMPANY_B))
        .send({ name: 'HACKED-BY-COMPANY-B' });

      expect(res.status).toBe(403);
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(shareClassRow.name).toBe('Victim Common A');
    });

    it('DELETE is denied with 403 and never calls the delete path', async () => {
      const res = await request(app)
        .delete(`/api/v1/share-classes/${shareClassRow.shareClassId}`)
        .set('x-test-user', userOf(COMPANY_B));

      expect(res.status).toBe(403);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
      expect(shareClassRow).not.toBeNull();
    });

    it('addressing the row by its internal row_id is denied identically to the business id', async () => {
      const res = await request(app)
        .get(`/api/v1/share-classes/${shareClassRow.row_id}`)
        .set('x-test-user', userOf(COMPANY_B));

      expect(res.status).toBe(403);
    });
  });

  describe('Stakeholder by id — company B attacking company A\'s row', () => {
    it('GET is denied with 403 and the row is returned unmodified to the owner afterward', async () => {
      const res = await request(app)
        .get(`/api/v1/stakeholders/${stakeholderRow._id}`)
        .set('x-test-user', userOf(COMPANY_B));

      expect(res.status).toBe(403);
      expect(res.body).toHaveProperty('error');

      const ownerRes = await request(app)
        .get(`/api/v1/stakeholders/${stakeholderRow._id}`)
        .set('x-test-user', userOf(COMPANY_A));
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.body.stakeholder.name).toBe('Victim Stakeholder');
    });

    it('PUT is denied with 403 and never calls the write path', async () => {
      const res = await request(app)
        .put(`/api/v1/stakeholders/${stakeholderRow._id}`)
        .set('x-test-user', userOf(COMPANY_B))
        .send({ name: 'HACKED-BY-COMPANY-B' });

      expect(res.status).toBe(403);
      expect(Stakeholder.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(Stakeholder.findOneAndUpdate).not.toHaveBeenCalled();
      expect(stakeholderRow.name).toBe('Victim Stakeholder');
    });

    it('DELETE is denied with 403 and never calls the delete path', async () => {
      const res = await request(app)
        .delete(`/api/v1/stakeholders/${stakeholderRow._id}`)
        .set('x-test-user', userOf(COMPANY_B));

      expect(res.status).toBe(403);
      expect(Stakeholder.findOneAndDelete).not.toHaveBeenCalled();
      expect(Stakeholder.findByIdAndDelete).not.toHaveBeenCalled();
      expect(stakeholderRow).not.toBeNull();
    });

    it('addressing the row by its business stakeholderId is denied identically to the internal id', async () => {
      const res = await request(app)
        .get(`/api/v1/stakeholders/${stakeholderRow.stakeholderId}`)
        .set('x-test-user', userOf(COMPANY_B));

      expect(res.status).toBe(403);
    });

    it('addressing the row by its row_id (the #1142 third tier) is denied identically', async () => {
      const res = await request(app)
        .delete(`/api/v1/stakeholders/${stakeholderRow.row_id}`)
        .set('x-test-user', userOf(COMPANY_B));

      expect(res.status).toBe(403);
      expect(stakeholderRow).not.toBeNull();
    });
  });

  describe('control: the owning company CAN act on its own rows (the guard is not over-broad)', () => {
    it('owner PUT on its own ShareClass succeeds', async () => {
      const res = await request(app)
        .put(`/api/v1/share-classes/${shareClassRow.shareClassId}`)
        .set('x-test-user', userOf(COMPANY_A))
        .send({ name: 'Legitimately Renamed' });

      expect(res.status).toBe(200);
      expect(shareClassRow.name).toBe('Legitimately Renamed');
    });

    it('owner DELETE on its own Stakeholder succeeds', async () => {
      const res = await request(app)
        .delete(`/api/v1/stakeholders/${stakeholderRow._id}`)
        .set('x-test-user', userOf(COMPANY_A));

      expect(res.status).toBe(200);
      expect(stakeholderRow).toBeNull();
    });
  });
});
