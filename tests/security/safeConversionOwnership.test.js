/**
 * Issue #898 — SAFE conversion endpoints had no company-ownership check
 *
 * previewConversion, createConversions and executeConversion were the only
 * handlers in controllers/safeController.js with no ownership check at all —
 * every other handler in the same file either calls assertCompanyOwnership on
 * the resolved record or compares the requested company to the caller's.
 *
 * executeConversion is the severe one, and it is a WRITE, not a read leak.
 * services/safeConversionService.js did a bare
 * `SAFEConversion.findOne({ conversionId })` with no company constraint
 * anywhere in the call chain, then executed: issuing shares, recording the
 * conversion on the SAFE and mutating cap table state. So any founder, manager
 * or admin at ANY company could finalize another company's pending SAFE
 * conversion into real equity by guessing or enumerating a conversionId —
 * data corruption the affected company could not easily undo.
 *
 * The decisive assertions below are therefore the "performs NO write" ones: a
 * check placed after the service call would be worthless, because the equity
 * would already have been issued.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SAFE', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn()
}));

jest.mock('../../models/SignatureRequest', () => ({ find: jest.fn(), findOne: jest.fn(), create: jest.fn() }));

jest.mock('../../models/SAFEConversion', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn()
}));

jest.mock('../../services/safeConversionService', () => ({
  previewRoundConversions: jest.fn(),
  createRoundConversions: jest.fn(),
  executeConversion: jest.fn(),
  executeRoundConversions: jest.fn(),
  getCompanyConversionSummary: jest.fn()
}));

const controller = require('../../controllers/safeController');
const SAFEConversion = require('../../models/SAFEConversion');
const SAFEConversionService = require('../../services/safeConversionService');

const VICTIM_CO = 'victim-company';
const ATTACKER_CO = 'attacker-company';
const CONVERSION_ID = 'conv_victim_001';

// A pending conversion belonging to the victim: executing it issues real equity.
const victimConversion = {
  conversionId: CONVERSION_ID,
  row_id: 'row-conv-victim',
  companyId: VICTIM_CO,
  safeId: 'safe_victim',
  investorName: 'Victim Lead Investor',
  sharesIssued: 250000,
  pricePerShare: 4.17,
  status: 'approved'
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
const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SUPERADMIN = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const ROUND_TERMS = { pricePerShare: 4.17, fullyDilutedShares: 10000000 };

describe('Issue #898 — SAFE conversion company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SAFEConversion.findOne.mockResolvedValue(victimConversion);
    SAFEConversionService.previewRoundConversions.mockResolvedValue({ previews: [] });
    SAFEConversionService.createRoundConversions.mockResolvedValue({ created: 0 });
    SAFEConversionService.executeConversion.mockResolvedValue(victimConversion);
  });

  describe('executeConversion — the cap-table write', () => {
    it.each([
      ['founder', ATTACKER_FOUNDER],
      ['manager', ATTACKER_MANAGER]
    ])('denies a cross-company %s and ISSUES NO EQUITY', async (_label, user) => {
      const res = mkRes();
      await controller.executeConversion(mkReq(user, { params: { conversionId: CONVERSION_ID } }), res);

      expect(res.statusCode).toBe(403);
      // The decisive assertion: the conversion must never be executed.
      expect(SAFEConversionService.executeConversion).not.toHaveBeenCalled();
    });

    it('denies a caller with no company scope and ISSUES NO EQUITY', async () => {
      const res = mkRes();
      await controller.executeConversion(mkReq(SCOPELESS, { params: { conversionId: CONVERSION_ID } }), res);

      expect(res.statusCode).toBe(403);
      expect(SAFEConversionService.executeConversion).not.toHaveBeenCalled();
    });

    it('does not leak the victim investor name or share count when denied', async () => {
      const res = mkRes();
      await controller.executeConversion(mkReq(ATTACKER_FOUNDER, { params: { conversionId: CONVERSION_ID } }), res);

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('Victim Lead Investor');
      expect(serialized).not.toContain('250000');
    });

    it('allows the owning company to execute', async () => {
      const res = mkRes();
      await controller.executeConversion(mkReq(OWNER, { params: { conversionId: CONVERSION_ID } }), res);

      expect(res.body.success).toBe(true);
      expect(SAFEConversionService.executeConversion).toHaveBeenCalled();
      // The caller's company is handed to the service as a second guard.
      expect(SAFEConversionService.executeConversion.mock.calls[0][3]).toBe(VICTIM_CO);
    });

    it('allows super_admin platform-wide, passing no company constraint', async () => {
      const res = mkRes();
      await controller.executeConversion(mkReq(SUPERADMIN, { params: { conversionId: CONVERSION_ID } }), res);

      expect(res.body.success).toBe(true);
      expect(SAFEConversionService.executeConversion.mock.calls[0][3]).toBeNull();
    });

    it('404s an unknown conversionId without executing', async () => {
      SAFEConversion.findOne.mockResolvedValue(null);
      const res = mkRes();
      await controller.executeConversion(mkReq(OWNER, { params: { conversionId: 'nope' } }), res);

      expect(res.statusCode).toBe(404);
      expect(SAFEConversionService.executeConversion).not.toHaveBeenCalled();
    });

    it('resolves a conversion addressable only by row_id', async () => {
      SAFEConversion.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(victimConversion);
      const res = mkRes();
      await controller.executeConversion(mkReq(OWNER, { params: { conversionId: 'row-conv-victim' } }), res);

      expect(res.body.success).toBe(true);
    });
  });

  describe('previewConversion', () => {
    it.each([
      ['founder', ATTACKER_FOUNDER],
      ['manager', ATTACKER_MANAGER]
    ])('denies a cross-company %s', async (_label, user) => {
      const res = mkRes();
      await controller.previewConversion(
        mkReq(user, { params: { companyId: VICTIM_CO }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(SAFEConversionService.previewRoundConversions).not.toHaveBeenCalled();
    });

    it('denies a scopeless caller', async () => {
      const res = mkRes();
      await controller.previewConversion(
        mkReq(SCOPELESS, { params: { companyId: VICTIM_CO }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(SAFEConversionService.previewRoundConversions).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      const res = mkRes();
      await controller.previewConversion(
        mkReq(OWNER, { params: { companyId: VICTIM_CO }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.body.success).toBe(true);
      expect(SAFEConversionService.previewRoundConversions).toHaveBeenCalledWith(VICTIM_CO, ROUND_TERMS);
    });

    it('allows an admin to preview another company', async () => {
      const res = mkRes();
      await controller.previewConversion(
        mkReq(SUPERADMIN, { params: { companyId: VICTIM_CO }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.body.success).toBe(true);
    });

    it('still validates round terms for an authorized caller', async () => {
      const res = mkRes();
      await controller.previewConversion(
        mkReq(OWNER, { params: { companyId: VICTIM_CO }, body: {} }),
        res
      );

      expect(res.statusCode).toBe(400);
    });
  });

  describe('createConversions — a write against the named company', () => {
    it.each([
      ['founder', ATTACKER_FOUNDER],
      ['manager', ATTACKER_MANAGER]
    ])('denies a cross-company %s and creates NOTHING', async (_label, user) => {
      const res = mkRes();
      await controller.createConversions(
        mkReq(user, { params: { companyId: VICTIM_CO }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
    });

    it('denies a scopeless caller and creates NOTHING', async () => {
      const res = mkRes();
      await controller.createConversions(
        mkReq(SCOPELESS, { params: { companyId: VICTIM_CO }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      const res = mkRes();
      await controller.createConversions(
        mkReq(OWNER, { params: { companyId: VICTIM_CO }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.statusCode).toBe(201);
      expect(SAFEConversionService.createRoundConversions).toHaveBeenCalled();
    });
  });

  // 'default' means "my own company" elsewhere in this controller, so the new
  // guard must not break that convention.
  describe('the "default" companyId convention still works', () => {
    it('treats default as the caller own company', async () => {
      const res = mkRes();
      await controller.previewConversion(
        mkReq(OWNER, { params: { companyId: 'default' }, body: { roundTerms: ROUND_TERMS } }),
        res
      );

      expect(res.statusCode).not.toBe(403);
    });
  });
});
