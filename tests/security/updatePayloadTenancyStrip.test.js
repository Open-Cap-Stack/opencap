'use strict';

/**
 * Issues #1161 + #1162 — ownership checked, update payload unchecked
 *
 * Both handlers were fixed earlier (#934 tender offers, #898 SAFEs) and both
 * fixes answered only half the question:
 *
 *     if (!await assertOfferAccess(req, res, req.params.id)) return undefined;
 *     await tenderOfferService.updateTenderOffer(req.params.id, req.body);
 *     //                                                       ^^^^^^^^ raw
 *
 * "May this caller touch this record?" was answered. "May this caller change
 * which company owns it?" was not. The ownership check immediately above is
 * what made the handler read as complete, so the payload never got a second
 * look — the same shape as the resolve-then-spread bug in #1128.
 *
 * WHY THIS IS WORSE THAN A READ LEAK, AND SELF-LEGITIMISING
 *
 * Reassigning companyId MOVES the record into another tenant. A tender offer is
 * a share-buyback instrument; a SAFE is a convertible on the cap table. And
 * after the move, every subsequent ownership comparison agrees the attacker
 * owns it — so the check above becomes true rather than false, and there is no
 * later refusal to notice. The leak legitimises itself.
 *
 * WHAT THESE TESTS ASSERT, AND WHY IT IS NOT THE STATUS CODE
 *
 * They assert the PAYLOAD actually handed to the service. A 200 with companyId
 * still present has already moved the record, so a status-code assertion would
 * pass against the vulnerable code. That is precisely what my original #934
 * and #898 suites lacked.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/tenderOfferService', () => ({
  getTenderOffer: jest.fn(),
  updateTenderOffer: jest.fn(),
  submitTender: jest.fn(),
  getSubmission: jest.fn(),
}));
jest.mock('../../models/SAFE', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
  transitionTo: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../../models/SignatureRequest', () => ({ create: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/SAFEConversion', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../services/safeConversionService', () => ({ convertSafe: jest.fn() }));

const tenderOfferService = require('../../services/tenderOfferService');
const SAFE = require('../../models/SAFE');
const tenderController = require('../../controllers/tenderOfferController');
const safeController = require('../../controllers/safeController');

const OWNER_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: OWNER_CO };
const PLATFORM = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: OWNER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, body = {}, query = {} } = {}) => {
  const res = mkRes();
  await handler({ params, body, query, user, ip: '127.0.0.1', get: () => 'UA' }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  // The offer/SAFE belongs to the CALLER, so ownership passes and the only
  // question left is what the payload is allowed to change.
  tenderOfferService.getTenderOffer.mockResolvedValue({
    offerId: 'TO-1', companyId: OWNER_CO, status: 'draft',
  });
  tenderOfferService.updateTenderOffer.mockResolvedValue({ offerId: 'TO-1' });
  tenderOfferService.submitTender.mockResolvedValue({ submissionId: 'SUB-1' });
  SAFE.findOne.mockResolvedValue({
    safeId: 'SAFE-1', companyId: OWNER_CO, status: 'draft', investmentAmount: 100000,
  });
  SAFE.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('Issue #1161 — tender offer update payload', () => {
  it('strips companyId so the offer cannot be moved to another tenant', async () => {
    await call(tenderController.updateTenderOffer, OWNER, {
      params: { id: 'TO-1' },
      body: { name: 'Renamed', companyId: VICTIM_CO },
    });

    expect(tenderOfferService.updateTenderOffer).toHaveBeenCalled();
    const [, payload] = tenderOfferService.updateTenderOffer.mock.calls[0];
    // The decisive assertion. A 200 with companyId present has already moved
    // the record, so checking the status code would pass against the bug.
    expect(payload).not.toHaveProperty('companyId');
    expect(payload.name).toBe('Renamed');
  });

  it.each(['ownerCompany', 'ParentCompanyID', 'company_id', 'parentCompanyId', 'ownerCompanyId'])(
    'strips the #970 alias %s too',
    async (alias) => {
      await call(tenderController.updateTenderOffer, OWNER, {
        params: { id: 'TO-1' }, body: { name: 'x', [alias]: VICTIM_CO },
      });

      const [, payload] = tenderOfferService.updateTenderOffer.mock.calls[0];
      expect(payload).not.toHaveProperty(alias);
    }
  );

  it('submitTender also strips tenancy (not in the original report)', async () => {
    await call(tenderController.submitTender, OWNER, {
      body: { offerId: 'TO-1', shares: 100, companyId: VICTIM_CO },
    });

    expect(tenderOfferService.submitTender).toHaveBeenCalled();
    const [payload] = tenderOfferService.submitTender.mock.calls[0];
    expect(payload).not.toHaveProperty('companyId');
    expect(payload.shares).toBe(100);
  });

  it('a platform operator MAY still reassign tenancy', async () => {
    // Moving a record between tenants is a legitimate operator action, so the
    // strip must not be unconditional — otherwise the fix removes a real
    // capability (the #1007 taxDocumentController/SPV.js trap).
    await call(tenderController.updateTenderOffer, PLATFORM, {
      params: { id: 'TO-1' }, body: { name: 'x', companyId: VICTIM_CO },
    });

    const [, payload] = tenderOfferService.updateTenderOffer.mock.calls[0];
    expect(payload.companyId).toBe(VICTIM_CO);
  });
});

describe('Issue #1162 — SAFE update payload', () => {
  it('strips companyId so the SAFE cannot be moved to another cap table', async () => {
    await call(safeController.updateSAFE, OWNER, {
      params: { safeId: 'SAFE-1' },
      body: { investmentAmount: 150000, companyId: VICTIM_CO },
    });

    expect(SAFE.updateOne).toHaveBeenCalled();
    const calls = SAFE.updateOne.mock.calls[0];
    const payload = JSON.stringify(calls);
    expect(payload).not.toContain(VICTIM_CO);
  });

  it('still applies the legitimate parts of the update', async () => {
    // Anti-vacuity: the strip must not silently discard the whole payload.
    await call(safeController.updateSAFE, OWNER, {
      params: { safeId: 'SAFE-1' },
      body: { investmentAmount: 150000, companyId: VICTIM_CO },
    });

    expect(JSON.stringify(SAFE.updateOne.mock.calls[0])).toContain('150000');
  });
});

describe('innocent payloads are untouched', () => {
  it('a payload with no tenancy fields passes through unchanged', async () => {
    // Guards against the strip reshaping or dropping legitimate fields — the
    // failure mode where a security fix quietly becomes a data-loss bug.
    await call(tenderController.updateTenderOffer, OWNER, {
      params: { id: 'TO-1' },
      body: { name: 'Renamed', pricePerShare: 12.5, status: 'draft' },
    });

    const [, payload] = tenderOfferService.updateTenderOffer.mock.calls[0];
    expect(payload).toEqual({ name: 'Renamed', pricePerShare: 12.5, status: 'draft' });
  });
});
