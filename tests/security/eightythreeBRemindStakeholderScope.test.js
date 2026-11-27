'use strict';

/**
 * Issue #1729 — POST /83b-remind ownership-checks the GRANT but not the
 * STAKEHOLDER.
 *
 * THE GAP
 *
 * The handler takes TWO caller-supplied ids and guards one:
 *
 *   const { stakeholderId, grantId } = req.body;
 *   if (!await assertGrantCompany(req, res, grantId)) return undefined;   // grantId ONLY
 *   const result = await eightythreeBService.sendManualReminder(stakeholderId, grantId);
 *
 * `sendManualReminder` then resolves the stakeholder by id alone, with no
 * company constraint and no check that the person has any relationship to the
 * grant. So a founder/manager/service_provider at Company A pairs THEIR OWN
 * grant with Company B's stakeholder id and:
 *
 *   1. sends a platform tax-deadline email to B's employee, whose body is built
 *      from A's grant (companyName, shares, grantDate, deadline), and
 *   2. reads that employee's address back out of the 200 response, which
 *      returns `email: result.email`.
 *
 * WHY #900's SUITE PASSED OVER IT — worth reading before adding cases here
 *
 * tests/security/eightythreeBOwnership.test.js covers this endpoint with six
 * cases and all six send the SAME `stakeholderId: 'stake-victim'`, varying only
 * the grantId. It never expresses the attack, so it cannot see it. It also
 * mocks `eightythreeBService.sendManualReminder` wholesale, which means the
 * unscoped `findOne('Stakeholder', …)` inside it never executes under test at
 * all.
 *
 * This file therefore drives the REAL route with supertest AND lets the REAL
 * service run against a stubbed adapter/mailer, because the defect lives in the
 * composition of the two — a service-level test cannot see a missing route
 * guard, and a route-level test with the service mocked cannot see an unscoped
 * lookup. Only the pair reproduces it.
 *
 * NO MAIL IS SENT ANYWHERE. emailService is stubbed throughout.
 */

const express = require('express');
const request = require('supertest');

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

jest.mock('../../services/emailService', () => ({
  send83bDeadlineReminder: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  update: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const emailService = require('../../services/emailService');
const eightythreeBRoutes = require('../../routes/v1/eightythreeBRoutes');

const ATTACKER_CO = 'attacker-company';
const VICTIM_CO = 'victim-company';

/** The ATTACKER's own grant — legitimately theirs, passes assertGrantCompany. */
const attackerGrant = {
  row_id: 'grant-attacker-1',
  companyId: ATTACKER_CO,
  stakeholderId: 'stake-attacker',
  numberOfShares: 1000,
  companyName: 'Attacker Co',
  grantDate: new Date(Date.now() - 20 * 86400000).toISOString(),
  eightythreeBFiled: false,
};

/** A colleague at the ATTACKER's own company — in scope, wrong grant. */
const attackerColleague = {
  row_id: 'stake-attacker-colleague',
  companyId: ATTACKER_CO,
  email: 'colleague@attacker.example',
  firstName: 'Colleague',
};

/** The intended recipient of the attacker's own grant. */
const attackerOwnStakeholder = {
  row_id: 'stake-attacker',
  companyId: ATTACKER_CO,
  email: 'self@attacker.example',
  firstName: 'Self',
};

/** A stakeholder at ANOTHER tenant — must never be reachable. */
const victimStakeholder = {
  row_id: 'stake-victim-foreign',
  companyId: VICTIM_CO,
  email: 'victim@other-tenant.example',
  firstName: 'Victim',
};

const ATTACKER = { id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const SUPERADMIN = { id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const STAKEHOLDERS = [attackerColleague, attackerOwnStakeholder, victimStakeholder];

/**
 * Route adapter lookups to the right fixture by id, the way the real adapter
 * would. Grants and stakeholders share one `findOne` mock, so dispatch on the
 * model name — the detail that makes this reproduce rather than approximate.
 */
const installAdapter = () => {
  databaseAdapter.findOne.mockImplementation(async (model, filter) => {
    const wanted = filter._id ?? filter.row_id ?? filter.id;
    if (model === 'EquityGrant') {
      return attackerGrant.row_id === wanted ? attackerGrant : null;
    }
    if (model === 'Stakeholder') {
      return STAKEHOLDERS.find((s) => s.row_id === wanted) || null;
    }
    return null;
  });
};

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/compliance', eightythreeBRoutes);
  return app;
}

const remind = (app, body) => request(app).post('/api/v1/compliance/83b-remind').send(body);

describe('#1729 /83b-remind must scope the stakeholder, not just the grant', () => {
  let app;

  beforeAll(() => { app = createApp(); });

  beforeEach(() => {
    jest.clearAllMocks();
    emailService.send83bDeadlineReminder.mockResolvedValue(undefined);
    mockCurrentUser = ATTACKER;
    installAdapter();
  });

  describe('cross-tenant: the attacker pairs their OWN grant with a FOREIGN stakeholder', () => {
    it('SENDS NO EMAIL to the other tenant\'s employee', async () => {
      await remind(app, {
        stakeholderId: victimStakeholder.row_id,
        grantId: attackerGrant.row_id,
      });

      // The assertion that matters most: the side effect is externally visible
      // and cannot be undone by a later status code.
      expect(emailService.send83bDeadlineReminder).not.toHaveBeenCalled();
    });

    it('refuses with 404, not 403 — a foreign id must look nonexistent', async () => {
      const res = await remind(app, {
        stakeholderId: victimStakeholder.row_id,
        grantId: attackerGrant.row_id,
      });

      // Matches assertGrantCompany's existing anti-enumeration choice.
      expect(res.status).toBe(404);
    });

    it('does not leak the victim\'s email address in the response body', async () => {
      const res = await remind(app, {
        stakeholderId: victimStakeholder.row_id,
        grantId: attackerGrant.row_id,
      });

      // The 200 path returns `email: result.email`, which turns this endpoint
      // into an enumeration oracle over Stakeholder ids.
      expect(JSON.stringify(res.body)).not.toContain(victimStakeholder.email);
      expect(JSON.stringify(res.body)).not.toContain('other-tenant');
    });

    it('is indistinguishable from an id that does not exist at all', async () => {
      const foreign = await remind(app, {
        stakeholderId: victimStakeholder.row_id,
        grantId: attackerGrant.row_id,
      });
      const absent = await remind(app, {
        stakeholderId: 'no-such-stakeholder-anywhere',
        grantId: attackerGrant.row_id,
      });

      // If these differ, the endpoint still answers "does this id exist at
      // another tenant?" — a weaker oracle than the email leak, but a real one.
      expect(foreign.status).toBe(absent.status);
      expect(foreign.body.message).toBe(absent.body.message);
    });
  });

  describe('tenancy, isolated from the relationship rule', () => {
    /**
     * These two cases exist because of a measurement, not a hunch.
     *
     * Reverting the TENANCY check alone left all ten original cases green: in
     * every one of them the foreign stakeholder was also not the grant's
     * grantee, so the RELATIONSHIP check blocked them first and the tenancy
     * half was carrying no weight the suite could see. A guard no test
     * exercises is a guard that can be deleted by a future refactor with a
     * green run — the #1235 shape.
     *
     * So: a grant that genuinely NAMES a stakeholder belonging to another
     * tenant. Reachable in production whenever a stakeholder row's companyId
     * is corrected, a record is re-parented, or a grant is seeded with an id
     * from another tenant (cf. #1064, where a live grant references a
     * stakeholder that does not exist at all). The relationship rule is
     * satisfied; only tenancy stands between the caller and the mail.
     */
    const crossTenantGrant = {
      row_id: 'grant-cross',
      companyId: ATTACKER_CO,
      stakeholderId: victimStakeholder.row_id, // names the FOREIGN stakeholder
      numberOfShares: 1000,
      companyName: 'Attacker Co',
      grantDate: new Date(Date.now() - 20 * 86400000).toISOString(),
    };

    const installCrossTenantGrant = () => {
      databaseAdapter.findOne.mockImplementation(async (model, filter) => {
        const wanted = filter._id ?? filter.row_id ?? filter.id;
        if (model === 'EquityGrant') {
          return wanted === crossTenantGrant.row_id ? crossTenantGrant : null;
        }
        if (model === 'Stakeholder') return STAKEHOLDERS.find((s) => s.row_id === wanted) || null;
        return null;
      });
    };

    it('refuses even when the grant NAMES the foreign stakeholder as its grantee', async () => {
      installCrossTenantGrant();

      const res = await remind(app, {
        stakeholderId: victimStakeholder.row_id,
        grantId: crossTenantGrant.row_id,
      });

      expect(emailService.send83bDeadlineReminder).not.toHaveBeenCalled();
      expect(res.status).toBe(404);
    });

    it('anti-vacuity: that same request DOES send once the stakeholder is in-tenant', async () => {
      // Proves the case above is blocked by the tenancy rule specifically, and
      // not by the fixture being unreachable for some other reason.
      databaseAdapter.findOne.mockImplementation(async (model, filter) => {
        const wanted = filter._id ?? filter.row_id ?? filter.id;
        if (model === 'EquityGrant') {
          return wanted === crossTenantGrant.row_id ? crossTenantGrant : null;
        }
        if (model === 'Stakeholder') {
          return wanted === victimStakeholder.row_id
            ? { ...victimStakeholder, companyId: ATTACKER_CO } // same row, now in-tenant
            : null;
        }
        return null;
      });

      const res = await remind(app, {
        stakeholderId: victimStakeholder.row_id,
        grantId: crossTenantGrant.row_id,
      });

      expect(res.status).toBe(200);
      expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);
    });
  });

  describe('in-tenant: a colleague who is not this grant\'s grantee', () => {
    it('refuses to mail colleague X about colleague Y\'s grant', async () => {
      // Company scoping ALONE would let this through: the stakeholder and the
      // grant are both the caller's. The grant/stakeholder relationship is a
      // second, independent requirement.
      const res = await remind(app, {
        stakeholderId: attackerColleague.row_id,
        grantId: attackerGrant.row_id,
      });

      expect(emailService.send83bDeadlineReminder).not.toHaveBeenCalled();
      expect(res.status).toBe(404);
    });
  });

  describe('the legitimate path still works', () => {
    it('mails the grant\'s own grantee', async () => {
      const res = await remind(app, {
        stakeholderId: attackerOwnStakeholder.row_id,
        grantId: attackerGrant.row_id,
      });

      expect(res.status).toBe(200);
      expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);
      expect(emailService.send83bDeadlineReminder.mock.calls[0][0])
        .toBe(attackerOwnStakeholder.email);
    });

    it('accepts a grant that names its grantee via the employeeId alias', async () => {
      // get83bStatus:151 already treats `stakeholderId || employeeId` as
      // interchangeable. Matching only the first field would reject legitimate
      // requests on alias-shaped grants -- a security fix becoming an
      // availability bug, which is the failure mode this case exists to block.
      databaseAdapter.findOne.mockImplementation(async (model, filter) => {
        const wanted = filter._id ?? filter.row_id ?? filter.id;
        if (model === 'EquityGrant') {
          return wanted === 'grant-alias'
            ? { ...attackerGrant, row_id: 'grant-alias', stakeholderId: undefined, employeeId: attackerOwnStakeholder.row_id }
            : null;
        }
        if (model === 'Stakeholder') return STAKEHOLDERS.find((s) => s.row_id === wanted) || null;
        return null;
      });

      const res = await remind(app, {
        stakeholderId: attackerOwnStakeholder.row_id,
        grantId: 'grant-alias',
      });

      expect(res.status).toBe(200);
      expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);
    });

    it('still refuses a foreign stakeholder for a super_admin\'s own-company grant', async () => {
      // A platform role may cross tenants deliberately (#900), so the COMPANY
      // check is rightly skipped for them. The grant/stakeholder relationship
      // is not a tenancy rule, so it must hold regardless of role -- otherwise
      // super_admin can still mail an unrelated person about someone's grant.
      mockCurrentUser = SUPERADMIN;

      const res = await remind(app, {
        stakeholderId: victimStakeholder.row_id,
        grantId: attackerGrant.row_id,
      });

      expect(emailService.send83bDeadlineReminder).not.toHaveBeenCalled();
      expect(res.status).toBe(404);
    });
  });

  describe('anti-vacuity (#1635): the harness can observe a send', () => {
    it('the stubbed mailer does record a call when one legitimately happens', async () => {
      // Without this, every `not.toHaveBeenCalled()` above could be passing
      // because the harness never sends under any circumstances.
      await remind(app, {
        stakeholderId: attackerOwnStakeholder.row_id,
        grantId: attackerGrant.row_id,
      });

      expect(emailService.send83bDeadlineReminder).toHaveBeenCalled();
    });

    it('the adapter stub really does return the foreign stakeholder when asked', async () => {
      // Proves the cross-tenant cases are blocked by the fix, not by a fixture
      // that was never reachable in the first place.
      const row = await databaseAdapter.findOne('Stakeholder', { row_id: victimStakeholder.row_id });
      expect(row).toEqual(victimStakeholder);
      expect(row.companyId).toBe(VICTIM_CO);
    });
  });
});
