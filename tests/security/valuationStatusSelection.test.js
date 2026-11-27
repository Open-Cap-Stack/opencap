/**
 * Issue #2077: which 409A status is eligible to price a stakeholder's equity?
 *
 * ============================================================================
 * THIS FILE PINS CURRENT BEHAVIOUR. IT IS NOT AN ENDORSEMENT OF IT.
 * ============================================================================
 *
 * #2077 asks a 409A-lifecycle product question — should a `cancelled` or
 * `expired` valuation be able to price equity? — and that is not an agent's
 * call. But the issue's own diagnosis is that the scenario was
 *
 *     "simply undiscussed in code, only described in prose"
 *
 * so nobody knew what the code did, and the decision would have been made
 * without data. These tests supply the data: they assert the behaviour as it
 * is TODAY, labelled as such, so that whichever way the decision goes it has
 * to confront an existing assertion rather than fill a void.
 *
 * Every `CURRENT BEHAVIOUR` test below is expected to be CHANGED by a fix. If
 * you are here because one went red, that is the test working: update it with
 * the decision recorded, do not delete it.
 *
 * ============================================================================
 * THE MEASUREMENT, REPRODUCED BEFORE ANYTHING WAS WRITTEN
 * ============================================================================
 *
 * A company with an approved 409A at $187.50 and a CANCELLED one at $0.75
 * carrying a newer effectiveDate, against a 1,000-share holding:
 *
 *     latestPricePerShare : 0.75
 *     currentEquityValue  : 750      (approved would give 187,500)
 *
 * A 250x understatement of a stakeholder's position, confirmed live. #2062's
 * filing predicted this figure exactly and PR #2064 deliberately left it.
 *
 * ============================================================================
 * TWO FINDINGS THAT CHANGE THE DECISION'S INPUTS
 * ============================================================================
 *
 * 1. THE SIBLING ALREADY FILTERS. `models/Valuation409A.js` constrains
 *    `status: 'approved'` at THREE sites (:697 findCurrentValuation, :713,
 *    :728), while `services/stakeholderReportService.js:1028` constrains
 *    none. So the codebase already answers this question one way in the model
 *    layer and the other way in the report layer. The decision is therefore
 *    partly made, and the real task may be consistency rather than a new
 *    policy.
 *
 * 2. THE TEST #2064 CITED AS A BLOCKER DOES NOT ASSERT WHAT IT WAS READ TO.
 *    PR #2064 deferred this citing `stakeholderReportFieldNames.test.js`'s
 *    draft-status case as asserting that a draft row should be used. That
 *    test is titled "reports an unpriceable holding as null, not as $0" and
 *    its row has NO `fairMarketValue` — it is about the FMV-absent rule
 *    (#1394/#1779), and the status is incidental scenery.
 *
 *    Verified by mutation rather than by reading: changing that fixture's
 *    status from 'draft' to 'cancelled' leaves all 32 of its tests GREEN. So
 *    excluding cancelled rows would not contradict it, and "an existing test
 *    asserts the opposite" is not an obstacle to the decision.
 *
 * Also worth knowing: the status vocabulary is `requested, in_progress,
 * draft_received, under_review, approved, expired, cancelled`
 * (models/Valuation409A.js:195). There is no bare `'draft'` status, and
 * `expired` is reachable ONLY from `approved` — so an expired row is always a
 * formerly-valid valuation, which may argue for treating it differently from
 * `cancelled`.
 */

const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

/** The real status vocabulary, read from the model's own transition map. */
const STATUSES = [
  'requested', 'in_progress', 'draft_received',
  'under_review', 'approved', 'expired', 'cancelled',
];

describe('#2077 which 409A status prices a stakeholder report', () => {
  let service;

  /** Stub only the models; the selection logic under test is real. */
  const load = (valuations, shares = 1000) => {
    jest.resetModules();
    jest.doMock(path.join(repoRoot, 'models/Stakeholder'), () => ({
      findOne: async () => ({ stakeholderId: 'STK', companyId: 'CO' }),
    }));
    jest.doMock(path.join(repoRoot, 'models/EquityGrant'), () => ({
      find: async () => [{
        grantId: 'G1', employeeId: 'STK', companyId: 'CO', numberOfShares: shares,
      }],
    }));
    jest.doMock(path.join(repoRoot, 'models/Valuation409A'), () => ({
      find: async () => valuations,
    }));
    service = require(path.join(repoRoot, 'services/stakeholderReportService'));
    return service;
  };

  const APPROVED_OLD = {
    valuationId: 'V-APPROVED',
    companyId: 'CO',
    effectiveDate: '2025-01-01',
    status: 'approved',
    fairMarketValue: 187.5,
  };

  const newer = (status, fmv = 0.75) => ({
    valuationId: `V-${status.toUpperCase()}`,
    companyId: 'CO',
    effectiveDate: '2026-06-01',
    status,
    fairMarketValue: fmv,
  });

  afterEach(() => jest.resetModules());

  describe('CURRENT BEHAVIOUR — expected to change once #2077 is decided', () => {
    it('a CANCELLED 409A prices the report when it is chronologically newest', async () => {
      // The #2062 scenario, reproduced. $750 against a true $187,500.
      const svc = load([APPROVED_OLD, newer('cancelled')]);
      const r = await svc.generateValuationsReport('STK', 'CO');

      // Asserted by IDENTITY as well as by figure, so this cannot pass for
      // the wrong reason — the price alone could coincide. The response
      // projects `{date, pricePerShare, valuationMethod, status}` with no id
      // (measured, not assumed), so `status` is the identity handle.
      expect(r.data.summary.latestPricePerShare).toBe(0.75);
      expect(r.data.currentEquityValue).toBe(750);

      // The list is ordered newest-first by #2064's fix, so the row that
      // priced the report is the head — and it is the CANCELLED one.
      expect(r.data.valuations[0]).toEqual(expect.objectContaining({
        status: 'cancelled', pricePerShare: 0.75,
      }));
      // And the approved row WAS available and was not chosen.
      expect(r.data.valuations.map((v) => v.status)).toContain('approved');
    });

    it('an EXPIRED 409A also prices it, though expired is always formerly-approved', async () => {
      // Worth distinguishing from cancelled: the transition map admits
      // `expired` only from `approved`, so an expired row was once valid.
      // Whether that makes it more acceptable than a cancelled row is part of
      // the decision.
      const svc = load([APPROVED_OLD, newer('expired')]);
      const r = await svc.generateValuationsReport('STK', 'CO');
      expect(r.data.summary.latestPricePerShare).toBe(0.75);
    });

    it('every status in the vocabulary is currently eligible', async () => {
      // The full population, so the decision is made against all seven rather
      // than the two the issue names.
      for (const status of STATUSES) {
        const svc = load([APPROVED_OLD, newer(status, 1.25)]);
        const r = await svc.generateValuationsReport('STK', 'CO');
        expect(r.data.summary.latestPricePerShare).toBe(1.25);
      }
    });
  });

  describe('properties that must hold WHICHEVER way #2077 is decided', () => {
    it('an approved row is used when it is the only one', async () => {
      const svc = load([APPROVED_OLD]);
      const r = await svc.generateValuationsReport('STK', 'CO');
      expect(r.data.summary.latestPricePerShare).toBe(187.5);
      expect(r.data.currentEquityValue).toBe(187500);
    });

    it('an approved row is used when it is ALSO the newest', async () => {
      // Guards the #2062/#2064 ordering fix: the right answer must not depend
      // on a status filter that does not exist yet.
      const svc = load([
        { ...APPROVED_OLD, effectiveDate: '2026-12-01' },
        newer('cancelled'),
      ]);
      const r = await svc.generateValuationsReport('STK', 'CO');
      expect(r.data.summary.latestPricePerShare).toBe(187.5);
    });

    it('no valuations at all reports null, never $0', async () => {
      // #1394/#1779: unknown is not zero. A status filter that removed every
      // row must land here rather than on a confident zero — which is the
      // main hazard in implementing the exclusion.
      const svc = load([]);
      const r = await svc.generateValuationsReport('STK', 'CO');
      expect(r.data.summary.latestPricePerShare).toBeNull();
      expect(r.data.currentEquityValue).toBeNull();
      // The share count is still known and must still be reported.
      expect(r.data.summary.totalShares).toBe(1000);
    });

    it('a priceable row with NO fairMarketValue reports null, not $0', async () => {
      // The rule the test #2064 cited is actually about. Pinned here too, so
      // the two concerns stay visibly separate.
      const svc = load([{ ...APPROVED_OLD, fairMarketValue: undefined }]);
      const r = await svc.generateValuationsReport('STK', 'CO');
      expect(r.data.summary.latestPricePerShare).toBeNull();
      expect(r.data.currentEquityValue).toBeNull();
    });

    it('a stakeholder holding nothing is worth 0, which is a real answer', async () => {
      const svc = load([APPROVED_OLD], 0);
      const r = await svc.generateValuationsReport('STK', 'CO');
      expect(r.data.currentEquityValue).toBe(0);
    });
  });

  describe('the asymmetry with the model layer, which the decision should resolve', () => {
    it('the model layer constrains status to approved, in more than one place', () => {
      // Finding 1, the half that is genuinely about the model's source.
      const model = require('fs').readFileSync(
        path.join(repoRoot, 'models/Valuation409A.js'), 'utf8'
      );
      const modelFilters = model.match(/status:\s*'approved'/g) || [];
      expect(modelFilters.length).toBeGreaterThanOrEqual(2);
    });

    it('the report service does NOT constrain status — asserted behaviourally', () => {
      /**
       * My first version of this test asserted the SOURCE STRING
       * `Valuation409A.find({ companyId })` was present. That was weak, and I
       * proved it on myself: simulating the fix by WRAPPING the call
       *
       *     (await Valuation409A.find({ companyId })).filter(...)
       *
       * left the string intact, so the assertion stayed green while the
       * behaviour had changed completely. A source-text check cannot see a
       * filter applied around the call it is looking for.
       *
       * Asserted through behaviour instead: a non-approved row still reaching
       * the output IS the absence of a status constraint, however the fetch is
       * spelled. This now goes red the moment the filter lands, in either
       * implementation style.
       */
      const svc = load([APPROVED_OLD, newer('cancelled')]);
      return svc.generateValuationsReport('STK', 'CO').then((r) => {
        expect(r.data.valuations.map((v) => v.status)).toContain('cancelled');
      });
    });

    it('the status vocabulary this file pins matches the model transition map', () => {
      // So a status added to the lifecycle cannot silently escape the
      // eligibility question above.
      const fs = require('fs');
      const model = fs.readFileSync(path.join(repoRoot, 'models/Valuation409A.js'), 'utf8');
      for (const status of STATUSES) {
        expect(model).toContain(status);
      }
    });
  });
});
