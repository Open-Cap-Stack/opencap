'use strict';

/**
 * Issue #934 — tender offers had no company-ownership check anywhere
 *
 * All 14 handlers in controllers/tenderOfferController.js lacked any ownership
 * check, despite being mounted and role-gated for
 * super_admin/admin/founder/manager. So any of those roles at Company A could
 * read, update, delete, publish, close, cancel or SETTLE Company B's tender
 * offer by substituting an id.
 *
 * `settleOffer` is the severe one: it executes the payout for a share buyback.
 * That is money movement against another company's cap table — not a read leak,
 * and not something the affected company could easily undo. The decisive
 * assertions below are therefore the "performs NO write" ones: a regression
 * that returns the wrong status after the payout has executed is the failure
 * that matters.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/tenderOfferService', () => ({
  createTenderOffer: jest.fn(),
  getTenderOffer: jest.fn(),
  getTenderOffers: jest.fn(),
  updateTenderOffer: jest.fn(),
  deleteTenderOffer: jest.fn(),
  publishTenderOffer: jest.fn(),
  submitTender: jest.fn(),
  withdrawSubmission: jest.fn(),
  closeTenderOffer: jest.fn(),
  settleOffer: jest.fn(),
  cancelTenderOffer: jest.fn(),
  getSubmissionsForOffer: jest.fn(),
  getSubmission: jest.fn(),
  getOfferSummary: jest.fn(),
}));

const service = require('../../services/tenderOfferService');
const controller = require('../../controllers/tenderOfferController');

const OWNER_CO = 'owner-company';
const ATTACKER_CO = 'attacker-company';
const OFFER_ID = 'OFFER-victim-001';
const SUB_ID = 'SUB-victim-001';

const victimOffer = {
  _id: OFFER_ID,
  offerId: OFFER_ID,
  companyId: OWNER_CO,
  status: 'open',
  pricePerShare: 12.5,
  totalBudget: 5000000,
  name: 'VICTIM_BUYBACK_2026',
};

const victimSubmission = {
  _id: SUB_ID,
  offerId: OFFER_ID,
  stakeholderId: 'STK-victim',
  shares: 10000,
};

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const mkReq = (user, extra = {}) => ({ body: {}, params: {}, query: {}, user, ...extra });

const ATTACKER_FOUNDER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const ATTACKER_MANAGER = { _id: 'mgr', userId: 'mgr', role: 'manager', companyId: ATTACKER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: OWNER_CO };
const SUPERADMIN = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

describe('Issue #934 — tender offer company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.getTenderOffer.mockResolvedValue(victimOffer);
    service.getSubmission.mockResolvedValue(victimSubmission);
    service.getTenderOffers.mockResolvedValue([victimOffer]);
    service.settleOffer.mockResolvedValue({ ...victimOffer, status: 'settled' });
    service.publishTenderOffer.mockResolvedValue(victimOffer);
    service.closeTenderOffer.mockResolvedValue(victimOffer);
    service.cancelTenderOffer.mockResolvedValue(victimOffer);
    service.updateTenderOffer.mockResolvedValue(victimOffer);
    service.deleteTenderOffer.mockResolvedValue(true);
    service.submitTender.mockResolvedValue(victimSubmission);
    service.withdrawSubmission.mockResolvedValue(victimSubmission);
    service.getSubmissionsForOffer.mockResolvedValue([victimSubmission]);
    service.getOfferSummary.mockResolvedValue({ offerId: OFFER_ID });
    service.createTenderOffer.mockResolvedValue(victimOffer);
  });

  describe('settleOffer — executes a payout', () => {
    it.each([
      ['founder', ATTACKER_FOUNDER],
      ['manager', ATTACKER_MANAGER],
    ])('denies a cross-company %s and PAYS OUT NOTHING', async (_l, user) => {
      const res = mkRes();
      await controller.settleOffer(mkReq(user, { params: { id: OFFER_ID } }), res);

      expect(res.statusCode).toBe(404);
      // The decisive assertion: the payout must never execute.
      expect(service.settleOffer).not.toHaveBeenCalled();
    });

    it('denies a scopeless caller and PAYS OUT NOTHING', async () => {
      const res = mkRes();
      await controller.settleOffer(mkReq(SCOPELESS, { params: { id: OFFER_ID } }), res);

      expect(res.statusCode).toBe(403);
      expect(service.settleOffer).not.toHaveBeenCalled();
    });

    it('allows the owning company to settle', async () => {
      const res = mkRes();
      await controller.settleOffer(mkReq(OWNER, { params: { id: OFFER_ID } }), res);

      expect(service.settleOffer).toHaveBeenCalledWith(OFFER_ID);
    });

    it('allows super_admin platform-wide', async () => {
      const res = mkRes();
      await controller.settleOffer(mkReq(SUPERADMIN, { params: { id: OFFER_ID } }), res);
      expect(service.settleOffer).toHaveBeenCalled();
    });
  });

  describe('other lifecycle writes', () => {
    it.each([
      ['publishTenderOffer', 'publishTenderOffer'],
      ['closeTenderOffer', 'closeTenderOffer'],
      ['cancelTenderOffer', 'cancelTenderOffer'],
      ['updateTenderOffer', 'updateTenderOffer'],
      ['deleteTenderOffer', 'deleteTenderOffer'],
    ])('%s denies cross-company and performs NO write', async (_l, fn) => {
      const res = mkRes();
      await controller[fn](mkReq(ATTACKER_FOUNDER, { params: { id: OFFER_ID }, body: {} }), res);

      expect(res.statusCode).toBe(404);
      expect(service[fn]).not.toHaveBeenCalled();
    });
  });

  describe('reads', () => {
    it.each([
      ['getTenderOffer', 'getTenderOffer'],
      ['getSubmissionsForOffer', 'getSubmissionsForOffer'],
      ['getOfferSummary', 'getOfferSummary'],
    ])('%s denies cross-company', async (_l, fn) => {
      const res = mkRes();
      await controller[fn](mkReq(ATTACKER_FOUNDER, { params: { id: OFFER_ID } }), res);
      expect(res.statusCode).toBe(404);
    });

    it('leaks no offer detail in a denied response', async () => {
      const res = mkRes();
      await controller.getTenderOffer(mkReq(ATTACKER_FOUNDER, { params: { id: OFFER_ID } }), res);

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('VICTIM_BUYBACK_2026');
      expect(serialized).not.toContain('5000000');
    });

    it('allows the owning company to read', async () => {
      const res = mkRes();
      await controller.getTenderOffer(mkReq(OWNER, { params: { id: OFFER_ID } }), res);
      expect(res.statusCode).toBe(200);
    });
  });

  describe('submissions', () => {
    it('getSubmission denies cross-company via the parent offer', async () => {
      const res = mkRes();
      await controller.getSubmission(mkReq(ATTACKER_FOUNDER, { params: { id: SUB_ID } }), res);
      expect(res.statusCode).toBe(404);
    });

    it('withdrawSubmission denies cross-company and performs NO write', async () => {
      const res = mkRes();
      await controller.withdrawSubmission(mkReq(ATTACKER_FOUNDER, { params: { id: SUB_ID } }), res);

      expect(res.statusCode).toBe(404);
      expect(service.withdrawSubmission).not.toHaveBeenCalled();
    });

    // submitTender takes offerId from the BODY, not the params.
    it('submitTender denies tendering into another company offer', async () => {
      const res = mkRes();
      await controller.submitTender(
        mkReq(ATTACKER_FOUNDER, { body: { offerId: OFFER_ID, stakeholderId: 'x', shares: 1 } }),
        res
      );

      expect(res.statusCode).toBe(404);
      expect(service.submitTender).not.toHaveBeenCalled();
    });

    it('submitTender allows the owning company', async () => {
      const res = mkRes();
      await controller.submitTender(
        mkReq(OWNER, { body: { offerId: OFFER_ID, stakeholderId: 'x', shares: 1 } }),
        res
      );

      expect(service.submitTender).toHaveBeenCalled();
    });
  });

  describe('list and create', () => {
    it('ignores a companyId query override from a non-admin', async () => {
      const res = mkRes();
      await controller.getTenderOffers(
        mkReq(ATTACKER_FOUNDER, { query: { companyId: OWNER_CO } }),
        res
      );

      expect(service.getTenderOffers).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_CO })
      );
      // The victim's row came back from the (substring-matching) query and must
      // be post-filtered out.
      expect(res.body).toEqual([]);
    });

    it('returns nothing to a scopeless caller rather than every company', async () => {
      const res = mkRes();
      await controller.getTenderOffers(mkReq(SCOPELESS, {}), res);

      expect(res.body).toEqual([]);
      expect(service.getTenderOffers).not.toHaveBeenCalled();
    });

    it('lets an admin target another company', async () => {
      const res = mkRes();
      await controller.getTenderOffers(
        mkReq(SUPERADMIN, { query: { companyId: OWNER_CO } }),
        res
      );

      expect(service.getTenderOffers).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: OWNER_CO })
      );
    });

    it('pins createTenderOffer to the caller company, ignoring a body companyId', async () => {
      const res = mkRes();
      await controller.createTenderOffer(
        mkReq(ATTACKER_FOUNDER, { body: { companyId: OWNER_CO, name: 'mine' } }),
        res
      );

      expect(service.createTenderOffer).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_CO })
      );
    });

    it('refuses to create without a company scope', async () => {
      const res = mkRes();
      await controller.createTenderOffer(mkReq(SCOPELESS, { body: { name: 'x' } }), res);

      expect(res.statusCode).toBe(403);
      expect(service.createTenderOffer).not.toHaveBeenCalled();
    });
  });

  describe('unchanged behaviour', () => {
    // Issue #984: this test previously asserted that an offer with no
    // companyId was served to any caller, described as "legacy row" tolerance.
    // That WAS the vulnerability. #970 disproved the premise in production:
    // rows without companyId are not tenant-less, they carry tenancy under a
    // different field name, so allowing them exposed real tenants' records.
    // The expectation is inverted rather than deleted, so the file states the
    // corrected rule instead of silently dropping the case.
    it('REFUSES an offer whose tenancy cannot be determined', async () => {
      service.getTenderOffer.mockResolvedValue({ _id: OFFER_ID, status: 'open' });
      const res = mkRes();
      await controller.getTenderOffer(mkReq(OWNER, { params: { id: OFFER_ID } }), res);

      expect(res.statusCode).toBe(404);
    });

    it('serves an offer tenanted under an alias field to its owner', async () => {
      // The flip side: alias resolution is what makes denying safe, so pin it.
      service.getTenderOffer.mockResolvedValue({
        _id: OFFER_ID, status: 'open', ownerCompany: OWNER_CO,
      });
      const res = mkRes();
      await controller.getTenderOffer(mkReq(OWNER, { params: { id: OFFER_ID } }), res);

      expect(res.statusCode).toBe(200);
    });

    it('404s a genuinely missing offer', async () => {
      service.getTenderOffer.mockResolvedValue(null);
      const res = mkRes();
      await controller.getTenderOffer(mkReq(OWNER, { params: { id: 'nope' } }), res);

      expect(res.statusCode).toBe(404);
    });
  });
});
