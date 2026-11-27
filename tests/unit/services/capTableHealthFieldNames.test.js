'use strict';

/**
 * Issue #1922 — the health scorecard scored five field names that no model
 * declares, so a FLAWLESS cap table could never exceed 86/grade B.
 *
 * The three scored lists were checked by presence, which makes an unreadable
 * name indistinguishable from a genuinely blank value:
 *
 *   OCTA_STAKEHOLDER_FIELDS   sharesOwned, shareClass   <- not on Stakeholder
 *   STAKEHOLDER_PROFILE_FIELDS  taxId                   <- not on Stakeholder
 *   SAFE_REQUIRED             investor, amount          <- not on SAFE
 *
 * models/Stakeholder.js stores `shares` / `totalGrantedShares` and declares no
 * share-class link and no tax id in any spelling. models/SAFE.js stores
 * `investorName` / `investorId` and `investmentAmount`.
 *
 * WHY THESE FIXTURES AND NOT THE EXISTING ONES
 *
 * tests/unit/services/capTableHealthService.test.js passes completely and its
 * fixtures use EVERY ONE of the five invented names:
 *
 *   line  46  { ..., sharesOwned: 1000000, shareClass: 'Common' }
 *   line  92  { ..., address: '123 Main St', taxId: '123-45-6789' }
 *   line 126  { investor: 'Alice', amount: 500000, ... }
 *
 * They were written to match the code rather than the database, so they encode
 * the bug as the expected input shape and a passing assertion of `score: 100`
 * is positive evidence OF the bug. Measured both ways on the same company with
 * the same completeness: idealized shapes 100/A, real schema shapes 86/B.
 *
 * So every fixture below uses the REAL declared field names, and the
 * assertions are on exact measured scores rather than on "greater than" — a
 * `toBeGreaterThan(80)` would have passed against the 86 this was built to
 * catch.
 *
 * The legacy spellings are also tested, because the fix accepts aliases rather
 * than renaming: a caller-supplied payload and the pre-existing fixtures still
 * use them, and `shares` vs `totalGrantedShares` is a real either/or on live
 * rows.
 */

const svc = require('../../../services/capTableHealthService');

// A stakeholder exactly as models/Stakeholder.js declares one.
const realStakeholder = {
  stakeholderId: 'sh-1',
  companyId: 'COMP-1922',
  name: 'Alice Founder',
  email: 'alice@example.com',
  role: 'founder',
  shares: '1000000',
  totalGrantedShares: 1000000,
  address: {
    street: '1 Main St', city: 'San Francisco',
    state: 'CA', zipCode: '94105', country: 'USA',
  },
};

// A SAFE exactly as models/SAFE.js declares one.
const realSafe = {
  safeId: 'SAFE-1',
  companyId: 'COMP-1922',
  investorId: 'inv-1',
  investorName: 'Acme Ventures',
  investmentAmount: 500000,
  valuationCap: 5000000,
  discountRate: 0.2,
  status: 'funded',
  safeType: 'post-money',
};

const realShareClass = {
  shareClassId: 'sc-1',
  companyId: 'COMP-1922',
  name: 'Common',
  // ZeroDB returns these as strings on real rows (#1220).
  authorizedShares: '2000000',
  issuedShares: '500000',
};

const allRequiredDocuments = [
  { type: 'articles_of_incorporation' },
  { type: 'bylaws' },
  { type: 'stock_plan' },
  { type: 'shareholder_agreement' },
  { type: 'board_consents' },
];

describe('Issue #1922 — the scorecard reads the field names the models declare', () => {
  describe('a flawless cap table in real schema shapes', () => {
    const flawless = {
      companyId: 'COMP-1922',
      documents: allRequiredDocuments,
      stakeholders: [realStakeholder],
      shareClasses: [realShareClass],
      equityGrants: [{ grantId: 'g1', companyId: 'COMP-1922', numberOfShares: 1000, exercisedShares: 0 }],
      safes: [realSafe],
      lastValuationDate: new Date().toISOString(),
    };

    it('scores 100 / grade A, not the old structural ceiling of 86 / B', () => {
      const result = svc.computeHealthScore(flawless);

      expect(result.overallScore).toBe(100);
      expect(result.grade).toBe('A');
    });

    it('scores every dimension at 100, with no issues reported', () => {
      const { dimensions } = svc.computeHealthScore(flawless);

      // Was: octa 77, stakeholderCompleteness 80, safeNoteStatus 60.
      expect(dimensions.octaCompliance.score).toBe(100);
      expect(dimensions.stakeholderCompleteness.score).toBe(100);
      expect(dimensions.safeNoteStatus.score).toBe(100);
      expect(dimensions.safeNoteStatus.issues).toEqual([]);
    });
  });

  describe('scoreOctaCompliance', () => {
    it('credits shares recorded as `shares`', () => {
      const result = svc.scoreOctaCompliance({
        stakeholders: [realStakeholder],
        shareClasses: [realShareClass],
      });

      expect(result.score).toBe(100);
    });

    it('credits shares recorded only as `totalGrantedShares`', () => {
      // A stakeholder whose equity lives in grant totals rather than the
      // free-form `shares` string must not score as missing its shares.
      const { shares, ...noSharesField } = realStakeholder;

      expect(svc.scoreOctaCompliance({
        stakeholders: [noSharesField], shareClasses: [realShareClass],
      }).score).toBe(100);
    });

    it('credits the legacy `sharesOwned` spelling', () => {
      expect(svc.scoreOctaCompliance({
        stakeholders: [{
          stakeholderId: 's', name: 'A', email: 'a@x.com',
          role: 'founder', sharesOwned: 5000,
        }],
        shareClasses: [realShareClass],
      }).score).toBe(100);
    });

    it('still docks a stakeholder that is genuinely missing its share count', () => {
      // The scorer must remain capable of reporting below 100, or the fix has
      // simply replaced a floor-less ceiling with a ceiling-less floor.
      const { shares, totalGrantedShares, ...noShares } = realStakeholder;

      const result = svc.scoreOctaCompliance({
        stakeholders: [noShares], shareClasses: [realShareClass],
      });

      // 4 of 5 fields present, plus the 0.1 share-class bonus -> 90.
      expect(result.score).toBe(90);
    });

    it('does not score the unmodellable share-class link', () => {
      // Stakeholder declares no stakeholder-to-share-class field, so adding
      // one must change nothing (same non-existent link as #1920's
      // grant.shareClassId). If this starts failing, someone re-added it.
      const withLink = { ...realStakeholder, shareClass: 'Common' };

      expect(svc.scoreOctaCompliance({
        stakeholders: [withLink], shareClasses: [realShareClass],
      }).score).toBe(
        svc.scoreOctaCompliance({
          stakeholders: [realStakeholder], shareClasses: [realShareClass],
        }).score
      );
    });
  });

  describe('scoreStakeholderCompleteness', () => {
    it('scores 100 for a complete stakeholder with a nested address', () => {
      // Was 80, because `taxId` is not a Stakeholder field in any spelling.
      expect(svc.scoreStakeholderCompleteness([realStakeholder]).score).toBe(100);
    });

    it('does not score the non-existent taxId', () => {
      const withTaxId = { ...realStakeholder, taxId: '123-45-6789' };

      expect(svc.scoreStakeholderCompleteness([withTaxId]).score)
        .toBe(svc.scoreStakeholderCompleteness([realStakeholder]).score);
    });

    it('still docks a stakeholder missing a real declared field', () => {
      const { address, ...noAddress } = realStakeholder;

      // 3 of 4 present.
      expect(svc.scoreStakeholderCompleteness([noAddress]).score).toBe(75);
    });
  });

  describe('scoreSafeNoteStatus', () => {
    it('scores a fully-specified SAFE at 100 with no issues', () => {
      const result = svc.scoreSafeNoteStatus([realSafe]);

      // Was 60, with a false issue string.
      expect(result.score).toBe(100);
      expect(result.issues).toEqual([]);
    });

    it('credits a SAFE identified only by investorId', () => {
      const { investorName, ...idOnly } = realSafe;

      expect(svc.scoreSafeNoteStatus([idOnly]).score).toBe(100);
    });

    it('credits the legacy investor/amount spellings', () => {
      expect(svc.scoreSafeNoteStatus([{
        investor: 'Old Shape', amount: 500000,
        valuationCap: 5000000, discountRate: 0.2, status: 'active',
      }]).score).toBe(100);
    });

    it('names the real investor instead of reporting it as unknown', () => {
      // The headline false claim: a SAFE for "Acme Ventures" with a 500000
      // investmentAmount was reported as
      //   "SAFE for unknown: missing investor, amount"
      // — naming a present investor as unknown and telling the founder to fill
      // in two fields that were already filled in.
      const partial = {
        safeId: 'SAFE-2',
        investorName: 'Beta Fund',
        investmentAmount: 100000,
        // genuinely missing: valuationCap, discountRate, status
      };

      const result = svc.scoreSafeNoteStatus([partial]);

      expect(result.issues).toEqual([
        'SAFE for Beta Fund: missing valuationCap, discountRate, status',
      ]);
      expect(result.score).toBe(40);
    });

    it('never reports a present field as missing', () => {
      const partial = { safeId: 'S', investorName: 'Gamma', investmentAmount: 1 };

      const [issue] = svc.scoreSafeNoteStatus([partial]).issues;

      expect(issue).not.toMatch(/investor/);
      expect(issue).not.toMatch(/amount/);
    });

    it('falls back to unknown only when no investor identifier is present', () => {
      const anonymous = { safeId: 'S', investmentAmount: 1 };

      expect(svc.scoreSafeNoteStatus([anonymous]).issues[0])
        .toMatch(/^SAFE for unknown: missing investorName,/);
    });

    it('treats no SAFEs as healthy', () => {
      expect(svc.scoreSafeNoteStatus([]).score).toBe(100);
    });
  });
});
