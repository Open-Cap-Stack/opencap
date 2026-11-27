'use strict';

/**
 * Issue #2119 — the AI 409A divided its weighted equity value by a HARDCODED
 * 10,000,000 shares, read from a field no schema declares and no code writes.
 *
 * `services/valuation409AAgentService.js`:
 *
 *   :253  const totalFDShares = capTableSnapshot.totalFullyDilutedShares || 10000000;
 *   :302  const totalFDShares = inputs.capTableSnapshot?.totalFullyDilutedShares || 10000000;
 *   :413  totalFullyDilutedShares: valuation.capTableSnapshot?.totalFullyDilutedShares || 10000000
 *
 * `models/Valuation409A.js` declares no `capTableSnapshot`, and repo-wide the
 * name appears only inside this one service — read 3 times, written never. So
 * the `|| 10000000` fired on every real valuation, always. #1906's fourth
 * defect class: a field name no schema declares, which `||` turns into a
 * confident value.
 *
 * MEASURED. `finalFmvPerShare = weightedEquityValue / totalFDShares`, so a $42M
 * weighted equity value reported $4.2000/share whatever the real cap table:
 *
 *     real FD shares    true FMV    reported    error
 *      2,000,000        $21.0000    $4.2000     0.20x  (understated 5x)
 *     10,000,000         $4.2000    $4.2000     1.00x  (right by coincidence)
 *     23,500,000         $1.7872    $4.2000     2.35x  (overstated)
 *     57,000,000         $0.7368    $4.2000     5.70x  (overstated)
 *
 * `opmEquityValue = opmFmvPerShare * totalFDShares` (:307) feeds back into
 * `weightedEquityValue`, so the fabricated count enters the numerator too and
 * the error does not cancel.
 *
 * WHY THIS ONE IS NOT AN ORDINARY WRONG NUMBER. `fairMarketValue` from a 409A
 * is the strike-price floor for employee option grants. Understated FMV means
 * options granted below fair market value and IRC 409A penalties for the
 * EMPLOYEE; overstated means employees overpay to exercise. And `:461` sets
 * `status: 'accountant_review'` while `:484` emails the figure to every
 * accountant, so a fabricated number was presented as a reviewed deliverable.
 *
 * THE FIX: source the count the way `valuation409APdfService` already does, and
 * REFUSE rather than default when it cannot be determined. A different guessed
 * constant would preserve the defect — a 409A that cannot determine the share
 * count must not produce a number at all. That mirrors #1026's existing
 * treatment in the PDF path, whose own comment says "a strike price rests on
 * this section."
 */

const path = require('path');
const fs = require('fs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVICE = path.join(REPO_ROOT, 'services', 'valuation409AAgentService.js');

describe('#2119 the AI 409A never fabricates a fully-diluted share count', () => {
  describe('the fabricated constant is gone from the source', () => {
    const src = fs.readFileSync(SERVICE, 'utf8');

    it('contains no `|| 10000000` fallback', () => {
      // Pinned against the source because the constant is the defect itself.
      // Every occurrence was a divisor or a multiplier for the FMV, so there is
      // no benign use of it in this file to allow for.
      const code = src
        .split('\n')
        .filter((l) => !/^\s*(\*|\/\/)/.test(l))
        .join('\n');

      expect(code).not.toMatch(/\|\|\s*10000000/);
      expect(code).not.toMatch(/\|\|\s*10_000_000/);
    });

    it('does not read a capTableSnapshot field off the valuation row', () => {
      // `models/Valuation409A.js` declares no such field and nothing writes it,
      // so reading it could only ever yield undefined and fall to the constant.
      const code = src
        .split('\n')
        .filter((l) => !/^\s*(\*|\/\/)/.test(l))
        .join('\n');

      expect(code).not.toMatch(/valuation\.capTableSnapshot/);
    });
  });

  describe('runValuationAgent refuses rather than guessing', () => {
    let Valuation409A;
    let ShareClass;
    let EquityGrant;
    let runValuationAgent;

    const VALUATION = {
      valuationId: 'VAL-1',
      companyId: 'COMP-1',
      financialInputs: { revenue: 5000000 },
      businessContext: { industry: 'Technology', companyName: 'Acme' }
    };

    beforeEach(() => {
      jest.resetModules();

      jest.doMock('../../models/Valuation409A', () => ({
        findOne: jest.fn().mockResolvedValue({ ...VALUATION }),
        updateOne: jest.fn().mockResolvedValue({}),
        find: jest.fn().mockResolvedValue([])
      }));
      jest.doMock('../../models/ShareClass', () => ({ find: jest.fn() }));
      jest.doMock('../../models/EquityGrant', () => ({ find: jest.fn() }));
      jest.doMock('../../models/AccountantQueue', () => ({ create: jest.fn().mockResolvedValue({}) }));
      jest.doMock('../../models/User', () => ({ find: jest.fn().mockResolvedValue([]) }));
      jest.doMock('../../services/emailService', () => ({ sendEmail: jest.fn().mockResolvedValue({}) }));
      // Any outbound LLM/HTTP call is a test failure: the refusal must happen
      // BEFORE the agent spends a single model call on a valuation it cannot
      // price. Each step costs money and writes status, so refusing late would
      // be a much weaker fix than refusing early.
      jest.doMock('axios', () => ({
        post: jest.fn(() => { throw new Error('no network in this test'); }),
        get: jest.fn(() => { throw new Error('no network in this test'); })
      }));

      Valuation409A = require('../../models/Valuation409A');
      ShareClass = require('../../models/ShareClass');
      EquityGrant = require('../../models/EquityGrant');
      ({ runValuationAgent } = require('../../services/valuation409AAgentService'));
    });

    afterEach(() => {
      jest.resetModules();
    });

    const failureWrite = () =>
      Valuation409A.updateOne.mock.calls
        .map((c) => c[1] && c[1].$set)
        .filter(Boolean)
        .find((s) => s.aiStatus === 'failed');

    it('refuses when the share-class read fails, naming the reason', async () => {
      // #1026's `queryFailed` marker — a read that did not reach a table. The
      // single most likely production shape, because models/ShareClass reads
      // `securities` while the mounted write API writes `share_classes`.
      ShareClass.find.mockResolvedValue({ queryFailed: true, error: 'LOCAL_FALLBACK' });
      EquityGrant.find.mockResolvedValue([]);

      await expect(runValuationAgent('VAL-1')).rejects.toThrow();

      const failed = failureWrite();
      expect(failed).toBeDefined();
      expect(failed.aiErrorMessage).toMatch(/share|cap(ital)? (table|structure)/i);
      // Must NOT have silently produced an FMV.
      const wroteFmv = Valuation409A.updateOne.mock.calls
        .some((c) => c[1] && c[1].$set && c[1].$set.fairMarketValue !== undefined);
      expect(wroteFmv).toBe(false);
    });

    it('refuses when the equity-grant read fails', async () => {
      // The grants total feeds the fully-diluted figure, so a silent zero here
      // understates dilution — which overstates FMV per share. Flagged as
      // loudly as a missing share class, matching the PDF path's treatment.
      ShareClass.find.mockResolvedValue([{ issuedShares: '5000000' }]);
      EquityGrant.find.mockResolvedValue({ queryFailed: true, error: 'LOCAL_FALLBACK' });

      await expect(runValuationAgent('VAL-1')).rejects.toThrow();

      const failed = failureWrite();
      expect(failed).toBeDefined();
      expect(failed.aiErrorMessage).toMatch(/grant|cap(ital)? (table|structure)/i);
    });

    it('distinguishes a retrieval FAILURE from a genuinely empty cap table', async () => {
      // #1026's distinction, and the gap mutation testing found: collapsing
      // `readFailed` to `() => false` still refuses the run — but for the WRONG
      // REASON, reporting "no recorded share classes" when the truth is that
      // the read never reached a table.
      //
      // That matters operationally rather than cosmetically. The two need
      // opposite responses: a retrieval failure is an outage to investigate
      // (#1026's securities/share_classes table split being the likeliest
      // cause), while an empty cap table is a company that must record its
      // capital structure first. Telling a founder to "record your share
      // classes" during a database outage sends them to fix data that is
      // already correct.
      ShareClass.find.mockResolvedValue({ queryFailed: true, error: 'LOCAL_FALLBACK' });
      EquityGrant.find.mockResolvedValue([]);

      await expect(runValuationAgent('VAL-1')).rejects.toThrow();

      const failed = failureWrite();
      expect(failed).toBeDefined();
      // Named as a retrieval failure, and explicitly NOT as an absence of equity.
      expect(failed.aiErrorMessage).toMatch(/retrieval failure/i);
      expect(failed.aiErrorMessage).toMatch(/NOT a statement that the company has no equity/i);
      expect(failed.aiErrorMessage).not.toMatch(/^No recorded share classes/);
      // And it carries the cause through, so the operator has somewhere to start.
      expect(failed.aiErrorMessage).toMatch(/LOCAL_FALLBACK/);
    });

    it('refuses when the company genuinely has no shares, rather than assuming 10M', async () => {
      // A successful read returning nothing is NOT a retrieval failure (#1026's
      // distinction), but it is still not a cap table you can price per-share
      // against: dividing by 0 is no better than dividing by a guess.
      ShareClass.find.mockResolvedValue([]);
      EquityGrant.find.mockResolvedValue([]);

      await expect(runValuationAgent('VAL-1')).rejects.toThrow();

      const failed = failureWrite();
      expect(failed).toBeDefined();
      expect(failed.aiErrorMessage).toMatch(/no (recorded )?(share|equity)|zero|cannot/i);
      // The other half of the #1026 distinction: a successful read that found
      // nothing must NOT be reported as a retrieval failure either. Pinning
      // only one direction would let the two messages collapse into each other.
      expect(failed.aiErrorMessage).not.toMatch(/retrieval failure/i);
    });

    it('spends no LLM call before refusing', async () => {
      const axios = require('axios');
      ShareClass.find.mockResolvedValue({ queryFailed: true, error: 'LOCAL_FALLBACK' });
      EquityGrant.find.mockResolvedValue([]);

      await expect(runValuationAgent('VAL-1')).rejects.toThrow();

      expect(axios.post).not.toHaveBeenCalled();
      // And it must not have advertised progress it never made.
      const statuses = Valuation409A.updateOne.mock.calls
        .map((c) => c[1] && c[1].$set && c[1].$set.aiStatus)
        .filter(Boolean);
      expect(statuses).not.toContain('computing');
      expect(statuses).not.toContain('draft_ready');
    });

    it('never advances a refused valuation to accountant_review', async () => {
      ShareClass.find.mockResolvedValue([]);
      EquityGrant.find.mockResolvedValue([]);

      await expect(runValuationAgent('VAL-1')).rejects.toThrow();

      const statuses = Valuation409A.updateOne.mock.calls
        .map((c) => c[1] && c[1].$set && c[1].$set.status)
        .filter(Boolean);
      expect(statuses).not.toContain('accountant_review');

      const AccountantQueue = require('../../models/AccountantQueue');
      expect(AccountantQueue.create).not.toHaveBeenCalled();
    });
  });

  describe('the share count is derived the way the PDF derives it', () => {
    let resolveFullyDilutedShares;

    beforeEach(() => {
      jest.resetModules();
      ({ resolveFullyDilutedShares } = require('../../services/valuation409AAgentService'));
    });

    it('sums issued shares across classes plus granted options', () => {
      // Mirrors valuation409APdfService.js:504 exactly, so the FMV and the PDF
      // that renders it cannot disagree about the denominator.
      const result = resolveFullyDilutedShares({
        shareClasses: [{ issuedShares: '5000000' }, { issuedShares: '2000000' }],
        totalGrantedOptions: 1500000
      });

      expect(result).toBe(8500000);
    });

    it('coerces string share counts rather than concatenating them', () => {
      // ZeroDB returns numerics as STRINGS (#1220), and `+` concatenates.
      // '5000000' + '2000000' would be '50000002000000'.
      const result = resolveFullyDilutedShares({
        shareClasses: [{ issuedShares: '5000000' }, { issuedShares: '2000000' }],
        totalGrantedOptions: '0'
      });

      expect(result).toBe(7000000);
      expect(typeof result).toBe('number');
    });

    it('treats a class with no issuedShares as zero, not as the whole sum', () => {
      const result = resolveFullyDilutedShares({
        shareClasses: [{ issuedShares: '1000000' }, { name: 'Unissued' }],
        totalGrantedOptions: 0
      });

      expect(result).toBe(1000000);
    });

    it('returns 0 for an empty cap table so the caller can refuse', () => {
      // 0 rather than a guess: the decision to refuse belongs to the caller,
      // and a helper that invented a number would reintroduce the defect.
      expect(resolveFullyDilutedShares({ shareClasses: [], totalGrantedOptions: 0 })).toBe(0);
    });

    it('never returns 10000000 for an empty cap table', () => {
      // The specific regression this issue is about.
      expect(resolveFullyDilutedShares({ shareClasses: [], totalGrantedOptions: 0 }))
        .not.toBe(10000000);
    });
  });
});
