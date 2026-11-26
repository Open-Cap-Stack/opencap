'use strict';

/**
 * Issue #984 / #985 — local reimplementations of the shared company check
 *
 * WHAT WENT WRONG
 *
 * #970 corrected the tenancy rule in middleware/companyScope.js: a resource
 * whose company cannot be determined under any known field name is DENIED to
 * non-admins, because production proved "no companyId" does not mean "no
 * tenant" (data_rooms carry ownerCompany, spvs carry ParentCompanyID).
 *
 * Eight files had copied the comparison inline instead of calling the shared
 * helper, so none of them inherited that fix:
 *
 *     if (resource.companyId && resource.companyId !== callerCompanyId) { deny }
 *     return true;   // <- allows every caller when companyId is falsy
 *
 * Worse, the #970 pass pasted the CORRECTED explanatory comment above several
 * of those stale conditionals. The files then read as fixed while behaving as
 * broken — the most expensive possible failure mode, because it defeats the
 * next reader's suspicion. tenderOfferController was the severe case: its
 * settle path moves money for a share buyback.
 *
 * WHY THIS GUARD IS BEHAVIOURAL AND NOT A GREP
 *
 * A grep for "calls the shared helper" would be wrong in both directions.
 * Four of these controllers legitimately answer 404 instead of the shared
 * helper's 403, to stop id enumeration, so they must NOT call
 * assertCompanyOwnership — they call isCompanyScopeSatisfied and send their own
 * response. "Imports companyScope" is therefore satisfiable without the
 * decision actually being shared, and "doesn't import it" would flag correct
 * code. So this asserts the PROPERTY: for every one of these helpers, a
 * resource with no determinable tenancy is refused to a non-admin.
 *
 * That property is exactly what was false in production, and it holds no matter
 * how the delegation is spelled.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const OWNER_CO = 'owner-company';
const ATTACKER_CO = 'attacker-company';

// A row whose tenancy is genuinely indeterminable — no companyId under ANY
// alias. Before #984 every helper below allowed this through to all callers.
const ghostRow = { _id: 'GHOST-1', row_id: 'GHOST-1', name: 'GHOST_ROW', amount: 999999 };
// A row carrying tenancy under an ALIAS rather than companyId, which is the
// real production shape #970 found (19 live spacetime-industries data rooms).
const aliasRow = { _id: 'ALIAS-1', row_id: 'ALIAS-1', ownerCompany: OWNER_CO, name: 'ALIAS_ROW' };

const ATTACKER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const ADMIN = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  return res;
};

describe('Issue #984 — the shared decision cannot be bypassed by a local copy', () => {
  const { isCompanyScopeSatisfied, resourceCompanyId } = require('../../middleware/companyScope');

  describe('the shared predicate', () => {
    it('DENIES a row with no determinable tenancy to a non-admin', () => {
      // This single assertion is the one every local copy got wrong.
      expect(isCompanyScopeSatisfied(ghostRow, ATTACKER)).toBe(false);
    });

    it('denies a scopeless caller even when the row has a company', () => {
      // fundraiseModelController's copy had `req.user?.companyId &&` in the
      // condition, so a scopeless token skipped the comparison entirely.
      expect(isCompanyScopeSatisfied({ companyId: OWNER_CO }, SCOPELESS)).toBe(false);
    });

    it('resolves tenancy through aliases, not just companyId', () => {
      expect(isCompanyScopeSatisfied(aliasRow, { role: 'founder', companyId: OWNER_CO })).toBe(true);
      expect(isCompanyScopeSatisfied(aliasRow, ATTACKER)).toBe(false);
    });

    it('keeps admins platform-wide, including on untenanted rows', () => {
      expect(isCompanyScopeSatisfied(ghostRow, ADMIN)).toBe(true);
    });

    it('refuses a null resource rather than treating it as public', () => {
      expect(isCompanyScopeSatisfied(null, ADMIN)).toBe(false);
    });

    it('does not treat an empty-string company as tenancy', () => {
      // '' is falsy but is a value a backfill could plausibly write.
      expect(resourceCompanyId({ companyId: '' })).toBeNull();
      expect(isCompanyScopeSatisfied({ companyId: '' }, ATTACKER)).toBe(false);
    });
  });

  /**
   * The anti-vacuity check. If a future refactor made the predicate return
   * false for everything, every assertion above would still pass while the app
   * was entirely broken. Pin the positive case too.
   */
  describe('the predicate is not vacuously false', () => {
    it('allows the legitimate owner', () => {
      expect(isCompanyScopeSatisfied({ companyId: OWNER_CO }, { role: 'founder', companyId: OWNER_CO }))
        .toBe(true);
    });
  });

  /**
   * Per-controller behavioural checks. Each of these helpers is reached through
   * a handler, so the assertion is on the HTTP outcome: the ghost row must not
   * be served to a cross-company caller.
   */
  describe('tenderOfferController — the money path (#934 regression)', () => {
    let controller;
    let service;

    beforeEach(() => {
      jest.resetModules();
      jest.doMock('../../services/tenderOfferService', () => ({
        getTenderOffer: jest.fn(),
        getSubmission: jest.fn(),
        getTenderOffers: jest.fn(),
        settleOffer: jest.fn(),
        cancelTenderOffer: jest.fn(),
        closeTenderOffer: jest.fn(),
        publishTenderOffer: jest.fn(),
        updateTenderOffer: jest.fn(),
        deleteTenderOffer: jest.fn(),
        createTenderOffer: jest.fn(),
        submitTender: jest.fn(),
        withdrawSubmission: jest.fn(),
        getSubmissionsForOffer: jest.fn(),
        getOfferSummary: jest.fn(),
      }));
      service = require('../../services/tenderOfferService');
      controller = require('../../controllers/tenderOfferController');
      // The offer has no determinable company — the pre-#984 allow case.
      service.getTenderOffer.mockResolvedValue({ ...ghostRow, offerId: 'GHOST-1', status: 'open' });
    });

    it.each([
      ['settleOffer', 'settleOffer'],
      ['cancelTenderOffer', 'cancelTenderOffer'],
      ['closeTenderOffer', 'closeTenderOffer'],
    ])('%s refuses an untenanted offer and MOVES NO MONEY', async (_label, fn) => {
      const res = mkRes();
      await controller[fn]({ params: { id: 'GHOST-1' }, body: {}, query: {}, user: ATTACKER }, res);

      expect(res.statusCode).toBe(404);
      // The decisive assertion: the payout/lifecycle write must not execute.
      expect(service[fn]).not.toHaveBeenCalled();
    });

    it('getTenderOffer does not disclose the untenanted offer', async () => {
      const res = mkRes();
      await controller.getTenderOffer(
        { params: { id: 'GHOST-1' }, body: {}, query: {}, user: ATTACKER }, res
      );

      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('GHOST_ROW');
    });

    it('still lets an admin settle, so the fix is not a blanket denial', async () => {
      const res = mkRes();
      await controller.settleOffer(
        { params: { id: 'GHOST-1' }, body: {}, query: {}, user: ADMIN }, res
      );

      expect(service.settleOffer).toHaveBeenCalled();
    });
  });

  describe('Notification.js — #985, handlers with no check at all', () => {
    let controller;
    let adapter;

    beforeEach(() => {
      jest.resetModules();
      jest.doMock('../../services/databaseAdapter', () => ({
        findById: jest.fn(),
        findByIdAndDelete: jest.fn(),
        find: jest.fn(),
        count: jest.fn(),
      }));
      adapter = require('../../services/databaseAdapter');
      controller = require('../../controllers/Notification');
      adapter.findById.mockResolvedValue({ ...ghostRow, message: 'GHOST_ROW' });
      adapter.findByIdAndDelete.mockResolvedValue({ ...ghostRow });
    });

    it('getNotificationById refuses a row the caller cannot be shown', async () => {
      const res = mkRes();
      await controller.getNotificationById({ params: { id: 'GHOST-1' }, user: ATTACKER }, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('GHOST_ROW');
    });

    it('deleteNotification DESTROYS NOTHING when refused', async () => {
      const res = mkRes();
      await controller.deleteNotification({ params: { id: 'GHOST-1' }, user: ATTACKER }, res);

      expect(res.statusCode).toBe(404);
      // The original bug: the delete ran before anything could refuse it, so
      // the row was already gone regardless of the status code returned.
      expect(adapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('denies a cross-company caller on a properly tenanted row', async () => {
      adapter.findById.mockResolvedValue({ _id: 'N1', companyId: OWNER_CO, message: 'VICTIM_NOTE' });
      const res = mkRes();
      await controller.deleteNotification({ params: { id: 'N1' }, user: ATTACKER }, res);

      expect(res.statusCode).toBe(404);
      expect(adapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('still deletes the caller OWN notification', async () => {
      adapter.findById.mockResolvedValue({ _id: 'N2', companyId: ATTACKER_CO, message: 'mine' });
      const res = mkRes();
      await controller.deleteNotification({ params: { id: 'N2' }, user: ATTACKER }, res);

      expect(adapter.findByIdAndDelete).toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
    });
  });

  describe('fundraiseModelController — the scopeless-caller bypass', () => {
    let controller;
    let Model;

    beforeEach(() => {
      jest.resetModules();
      jest.doMock('../../models/FundraisingModel', () => ({ findOne: jest.fn(), find: jest.fn() }));
      jest.doMock('../../models/ModelScenario', () => ({ findOne: jest.fn(), find: jest.fn() }));
      Model = require('../../models/FundraisingModel');
      controller = require('../../controllers/fundraiseModelController');
    });

    it('refuses a scopeless caller instead of skipping the comparison', async () => {
      // The old condition required req.user?.companyId to be truthy before it
      // would compare, so a scopeless token bypassed the check outright.
      Model.findOne.mockResolvedValue({ modelId: 'M1', companyId: OWNER_CO, name: 'VICTIM_MODEL' });
      const res = mkRes();

      await controller.getModel({ params: { modelId: 'M1' }, query: {}, user: SCOPELESS }, res);

      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_MODEL');
    });

    /**
     * Issue #1014: the OTHER half of the same local reimplementation.
     *
     * The old isDeniedAccess condition was
     *
     *     model.companyId && req.user?.companyId && model.companyId !== ...
     *
     * which failed open on BOTH operands. #984 deleted the local copy, and the
     * case above locks in the `req.user?.companyId` half — but nothing
     * asserted the `model.companyId` half, i.e. #970's bug: a model with no
     * tenancy was readable, writable and deletable by any authenticated
     * caller.
     *
     * That half is already correct today, via isCompanyScopeSatisfied. These
     * cases exist so that a future local reimplementation — the drift #984
     * exists to prevent, and which already recurred once in this very file —
     * cannot reintroduce it silently. Every caller below HAS a company, so the
     * scopeless-caller case cannot account for the denial.
     *
     * Deliberately covers the MUTATING handlers, not just the read: a refused
     * read is a disclosure, a refused write/delete is an integrity loss, and
     * this codebase has repeatedly fixed the two halves under separate issues.
     */
    it('refuses an UNTENANTED model rather than treating it as public (#1014/#970)', async () => {
      Model.findOne.mockResolvedValue({ modelId: 'M1', name: 'GHOST_MODEL' });
      const res = mkRes();

      await controller.getModel({ params: { id: 'M1' }, query: {}, user: ATTACKER }, res);

      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('GHOST_MODEL');
    });

    it('WRITES NOTHING when an untenanted model is refused (#1014)', async () => {
      Model.findOne.mockResolvedValue({ modelId: 'M1', name: 'GHOST_MODEL', status: 'draft' });
      Model.updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      const res = mkRes();

      await controller.updateModel(
        { params: { id: 'M1' }, query: {}, body: { name: 'hijacked' }, user: ATTACKER },
        res
      );

      expect(res.statusCode).toBe(403);
      expect(Model.updateOne).not.toHaveBeenCalled();
    });

    it('DESTROYS NOTHING when an untenanted model is refused (#1014)', async () => {
      const Scenario = require('../../models/ModelScenario');
      Model.findOne.mockResolvedValue({ modelId: 'M1', name: 'GHOST_MODEL', status: 'draft' });
      Model.deleteOne = jest.fn().mockResolvedValue({ deletedCount: 1 });
      Scenario.deleteMany = jest.fn().mockResolvedValue({ deletedCount: 0 });
      const res = mkRes();

      await controller.deleteModel({ params: { id: 'M1' }, query: {}, user: ATTACKER }, res);

      expect(res.statusCode).toBe(403);
      expect(Model.deleteOne).not.toHaveBeenCalled();
      // The cascade runs BEFORE the model delete in this handler, so a guard
      // that only protected deleteOne would still have destroyed the
      // scenarios. Assert the cascade is behind the check too.
      expect(Scenario.deleteMany).not.toHaveBeenCalled();
    });

    it('refuses an UNTENANTED scenario on the second, inline copy of the check (#1014)', async () => {
      // getScenario carried its own inline duplicate of the same condition
      // rather than calling isDeniedAccess, and it resolves the scenario
      // directly without loading the parent model — so it is a genuinely
      // separate decision point, not a path through the one above.
      const Scenario = require('../../models/ModelScenario');
      Scenario.findOne.mockResolvedValue({ scenarioId: 'S1', name: 'GHOST_SCENARIO' });
      const res = mkRes();

      await controller.getScenario(
        { params: { id: 'M1', scenarioId: 'S1' }, query: {}, user: ATTACKER },
        res
      );

      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('GHOST_SCENARIO');
    });

    it('still serves the legitimate owner, so none of the above is a blanket denial', async () => {
      Model.findOne.mockResolvedValue({ modelId: 'M1', companyId: ATTACKER_CO, name: 'OWN_MODEL' });
      const res = mkRes();

      await controller.getModel({ params: { id: 'M1' }, query: {}, user: ATTACKER }, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.body)).toContain('OWN_MODEL');
    });
  });
});
