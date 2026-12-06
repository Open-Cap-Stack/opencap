/**
 * SAFE Controller Tests
 * Feature: Issue #39 - Controller Test Coverage
 */

jest.mock('../../../models/SAFE', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
  updateOne: jest.fn(),
  findOneAndDelete: jest.fn(),
  canTransitionTo: jest.fn(),
  transitionTo: jest.fn(),
  addInvestorSignature: jest.fn(),
  addCompanySignature: jest.fn(),
  getTotalFundedAmount: jest.fn(),
  getPendingConversion: jest.fn()
}));
jest.mock('../../../models/SignatureRequest', () => ({
  create: jest.fn()
}));
jest.mock('../../../models/SAFEConversion');
jest.mock('../../../services/safeConversionService');
// Issue #2224: /safes now unions SAFE-type rows from the security_issuances
// table. Mock it so existing suites — which do not set it up — see an empty
// second store by default and are unaffected.
jest.mock('../../../models/SecurityIssuance', () => ({
  find: jest.fn(),
  findOne: jest.fn()
}));

const SAFE = require('../../../models/SAFE');
const SignatureRequest = require('../../../models/SignatureRequest');
const SAFEConversionService = require('../../../services/safeConversionService');
const SecurityIssuance = require('../../../models/SecurityIssuance');
const ctrl = require('../../../controllers/safeController');

describe('SAFE Controller', () => {
  let req, res;
  beforeEach(() => {
    req = { body: {}, params: {}, query: {}, user: { _id: 'uid', companyId: 'c1', role: 'founder', displayName: 'Test User', firstName: 'Test', lastName: 'User', email: 'test@example.com' }, ip: '127.0.0.1', get: jest.fn().mockReturnValue('Mozilla/5.0') };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    jest.clearAllMocks();
    // Issue #2224: default the security_issuances store to empty so suites that
    // only exercise the native SAFE table are unaffected by the union.
    SecurityIssuance.find.mockResolvedValue([]);
    SecurityIssuance.findOne.mockResolvedValue(null);
  });

  describe('createSAFE', () => {
    it('should create successfully with issueDate', async () => {
      req.body = { companyId: 'c1', investorId: 'i1', investorName: 'J', investorEmail: 'j@i.com', investmentAmount: 100000, safeType: 'post-money', valuationCap: 5000000, issueDate: '2026-03-15' };
      const createdSafe = { ...req.body, safeId: 'safe_123', status: 'draft' };
      SAFE.create.mockResolvedValue(createdSafe);
      await ctrl.createSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(201);
      expect(SAFE.create).toHaveBeenCalledWith(expect.objectContaining({ issueDate: '2026-03-15' }));
    });
    it('should default issueDate to current date if not provided', async () => {
      req.body = { companyId: 'c1', investorId: 'i1', investorName: 'J', investorEmail: 'j@i.com', investmentAmount: 100000, safeType: 'post-money', valuationCap: 5000000 };
      const createdSafe = { ...req.body, safeId: 'safe_123', status: 'draft' };
      SAFE.create.mockResolvedValue(createdSafe);
      await ctrl.createSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(201);
      const createArg = SAFE.create.mock.calls[0][0];
      expect(createArg.issueDate).toBeDefined();
    });
    it('should return 400 for invalid data', async () => {
      req.body = {};
      SAFE.create.mockRejectedValue(new Error('Validation failed'));
      await ctrl.createSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('getCompanySAFEs', () => {
    it('should return paginated SAFEs with issueDate normalized', async () => {
      req.params.companyId = 'c1'; req.query = { page: '1', limit: '20' };
      const safes = [{ safeId: 's1', createdAt: '2026-01-01' }, { safeId: 's2', issueDate: '2026-02-01' }];
      SAFE.find.mockResolvedValue(safes);
      SAFE.countDocuments.mockResolvedValue(2);
      await ctrl.getCompanySAFEs(req, res);
      const call = res.json.mock.calls[0][0];
      expect(call.success).toBe(true);
      expect(call.data).toHaveLength(2);
      // First SAFE should have issueDate filled from createdAt
      expect(call.data[0].issueDate).toBe('2026-01-01');
      // Second SAFE already had issueDate
      expect(call.data[1].issueDate).toBe('2026-02-01');
      expect(call.pagination).toEqual({ page: 1, limit: 20, total: 2, pages: 1 });
    });
    it('should filter by status', async () => {
      req.params.companyId = 'c1'; req.query = { status: 'funded' };
      SAFE.find.mockResolvedValue([]);
      SAFE.countDocuments.mockResolvedValue(0);
      await ctrl.getCompanySAFEs(req, res);
      expect(SAFE.find).toHaveBeenCalledWith({ companyId: 'c1', status: 'funded' }, expect.objectContaining({ sort: { createdAt: -1 } }));
    });
  });

  describe('getSAFE', () => {
    it('should return a SAFE', async () => {
      req.params.safeId = 'safe_123';
      // Issue #970: tenancy must be determinable; the caller's company is 'c1'.
      const safe = { safeId: 'safe_123', companyId: 'c1' };
      SAFE.findOne.mockResolvedValue(safe);
      await ctrl.getSAFE(req, res);
      expect(res.json).toHaveBeenCalledWith({ success: true, data: safe });
    });
    it('should return 404', async () => {
      req.params.safeId = 'x';
      SAFE.findOne.mockResolvedValue(null);
      await ctrl.getSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('updateSAFE', () => {
    it('should update draft SAFE', async () => {
      req.params.safeId = 's1'; req.body = { investmentAmount: 75000, notes: 'Updated' };
      const safe = { safeId: 's1', status: 'draft', investmentAmount: 50000, companyId: 'c1' };
      const updatedSafe = { safeId: 's1', status: 'draft', investmentAmount: 75000, notes: 'Updated', updatedBy: 'uid', companyId: 'c1' };
      SAFE.findOne.mockResolvedValueOnce(safe).mockResolvedValueOnce(updatedSafe);
      SAFE.updateOne.mockResolvedValue({ modifiedCount: 1 });
      await ctrl.updateSAFE(req, res);
      expect(SAFE.updateOne).toHaveBeenCalledWith({ safeId: 's1' }, { $set: expect.objectContaining({ investmentAmount: 75000, notes: 'Updated', updatedBy: 'uid' }) });
      expect(res.json).toHaveBeenCalledWith({ success: true, data: updatedSafe });
    });
    it('should prevent updates to non-draft', async () => {
      req.params.safeId = 's1'; req.body = { investmentAmount: 75000 };
      SAFE.findOne.mockResolvedValue({ safeId: 's1', status: 'sent', companyId: 'c1' });
      await ctrl.updateSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('sendSAFE', () => {
    it('should send for signatures', async () => {
      req.params.safeId = 's1'; req.body = { message: 'Sign' };
      const safe = { _id: 'oid', safeId: 's1', status: 'draft', investorName: 'Inv', investorEmail: 'i@t.com', companyId: 'c1' };
      SAFE.findOne.mockResolvedValue(safe);
      SAFE.canTransitionTo.mockReturnValue(true);
      const updatedSafe = { ...safe, status: 'sent' };
      SAFE.transitionTo.mockResolvedValue(updatedSafe);
      const sr = { _id: 'sr1', requestId: 'sr1' };
      SignatureRequest.create.mockResolvedValue(sr);
      SignatureRequest.send = jest.fn().mockResolvedValue(true);
      await ctrl.sendSAFE(req, res);
      expect(SignatureRequest.create).toHaveBeenCalled();
      expect(SignatureRequest.send).toHaveBeenCalledWith('sr1', expect.anything());
      expect(SAFE.transitionTo).toHaveBeenCalledWith('s1', 'sent', expect.anything(), 'Sent for signatures');
    });
  });

  describe('recordInvestorSignature', () => {
    it('should record investor signature', async () => {
      req.params.safeId = 's1';
      req.body = { signatureData: 'sig', signerName: 'Inv', signerEmail: 'i@t.com', signerTitle: 'CEO' };
      const safe = { safeId: 's1', status: 'sent', companyId: 'c1' };
      const updatedSafe = { ...safe, investorSignature: { signerName: 'Inv' } };
      SAFE.findOne.mockResolvedValue(safe);
      SAFE.addInvestorSignature.mockResolvedValue(updatedSafe);
      await ctrl.recordInvestorSignature(req, res);
      expect(SAFE.addInvestorSignature).toHaveBeenCalledWith('s1', expect.objectContaining({ signerName: 'Inv' }), 'uid');
      expect(res.json).toHaveBeenCalledWith({ success: true, data: updatedSafe });
    });
  });

  describe('recordCompanySignature', () => {
    it('should record company signature', async () => {
      req.params.safeId = 's1';
      req.body = { signatureData: 'sig', signerName: 'Rep', signerEmail: 'r@t.com', signerTitle: 'CFO' };
      const safe = { safeId: 's1', status: 'sent', companyId: 'c1' };
      const updatedSafe = { ...safe, companySignature: { signerName: 'Rep' } };
      SAFE.findOne.mockResolvedValue(safe);
      SAFE.addCompanySignature.mockResolvedValue(updatedSafe);
      await ctrl.recordCompanySignature(req, res);
      expect(SAFE.addCompanySignature).toHaveBeenCalledWith('s1', expect.objectContaining({ signerName: 'Rep' }), 'uid');
      expect(res.json).toHaveBeenCalledWith({ success: true, data: updatedSafe });
    });
  });

  describe('markFunded', () => {
    it('should mark as funded', async () => {
      req.params.safeId = 's1'; req.body = { notes: 'Wire received' };
      const safe = { safeId: 's1', status: 'fully_signed', investmentAmount: 100000, companyId: 'c1' };
      SAFE.findOne.mockResolvedValue(safe);
      SAFE.canTransitionTo.mockReturnValue(true);
      const updatedSafe = { ...safe, status: 'funded' };
      SAFE.transitionTo.mockResolvedValue(updatedSafe);
      await ctrl.markFunded(req, res);
      // Issue #2091: this used to assert
      //   ('s1', 'funded', userId, 'Wire received', expect.any(Object))
      // which passed whether the payload sat in slot 5, slot 6, or was absent
      // entirely — and never named `fundedAmount` at all. That is why the
      // suite stayed 29/29 green against a route that discarded both fields.
      //
      // Both trailing slots are now pinned explicitly, because the defect WAS
      // the slot: `metadata` (arg 5) is embedded only in the statusHistory
      // entry, while `extraFields` (arg 6) is what becomes row fields.
      expect(SAFE.transitionTo).toHaveBeenCalledWith(
        's1',
        'funded',
        req.user._id,
        'Wire received',
        {},
        { fundedAmount: 100000 }
      );
    });
    it('should reject wrong status', async () => {
      req.params.safeId = 's1';
      SAFE.findOne.mockResolvedValue({ status: 'draft', companyId: 'c1' });
      SAFE.canTransitionTo.mockReturnValue(false);
      await ctrl.markFunded(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('cancelSAFE', () => {
    it('should cancel', async () => {
      req.params.safeId = 's1'; req.body = { reason: 'Deal fell through' };
      const safe = { safeId: 's1', status: 'draft', companyId: 'c1' };
      SAFE.findOne.mockResolvedValue(safe);
      SAFE.canTransitionTo.mockReturnValue(true);
      const updatedSafe = { ...safe, status: 'cancelled' };
      SAFE.transitionTo.mockResolvedValue(updatedSafe);
      await ctrl.cancelSAFE(req, res);
      expect(SAFE.transitionTo).toHaveBeenCalledWith('s1', 'cancelled', req.user._id, 'Deal fell through');
    });
  });

  describe('previewConversion', () => {
    it('should return preview', async () => {
      req.params.companyId = 'c1'; req.body = { roundTerms: { pricePerShare: 1.00, fullyDilutedShares: 10000000 } };
      SAFEConversionService.previewRoundConversions = jest.fn().mockResolvedValue({ eligibleSAFEsCount: 3 });
      await ctrl.previewConversion(req, res);
      expect(res.json).toHaveBeenCalledWith({ success: true, data: { eligibleSAFEsCount: 3 } });
    });
    it('should validate round terms', async () => {
      req.params.companyId = 'c1'; req.body = { roundTerms: {} };
      await ctrl.previewConversion(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('getCompanySummary', () => {
    it('should return summary counting only records with safeId', async () => {
      req.params.companyId = 'c1';
      // Mix of SAFE records (have safeId) and non-SAFE securities (no safeId)
      SAFE.find.mockResolvedValue([
        { safeId: 'safe_1', status: 'draft', investmentAmount: 50000 },
        { safeId: 'safe_2', status: 'funded', investmentAmount: 100000 },
        { safeId: 'safe_3', status: 'funded', investmentAmount: 150000 },
        { status: 'active', investmentAmount: 200000 }  // stock issuance, no safeId
      ]);
      SAFE.getTotalFundedAmount.mockResolvedValue(250000);
      SAFE.getPendingConversion.mockResolvedValue([{ investmentAmount: 100000 }, { investmentAmount: 150000 }]);
      await ctrl.getCompanySummary(req, res);
      const data = res.json.mock.calls[0][0].data;
      // Should only count the 3 records with safeId, not the stock issuance
      expect(data.total).toBe(3);
      expect(data.totalInvestment).toBe(300000);
      expect(data.totalFunded).toBe(250000);
      expect(data.pendingConversionCount).toBe(2);
    });

    /**
     * Issue #1950: ZeroDB returns declared numeric fields as STRINGS for real
     * rows (#1220). The test above uses real JS numbers, which passes against
     * the broken `+=`/`+` code regardless of whether it's fixed — this one
     * uses the real round-trip shape so a regression here actually fails.
     */
    it('sums string-numeric investmentAmount fields without concatenating (#1950)', async () => {
      req.params.companyId = 'c1';
      SAFE.find.mockResolvedValue([
        { safeId: 'safe_1', status: 'funded', investmentAmount: '500000' },
        { safeId: 'safe_2', status: 'funded', investmentAmount: '250000' }
      ]);
      SAFE.getTotalFundedAmount.mockResolvedValue(750000);
      SAFE.getPendingConversion.mockResolvedValue([
        { investmentAmount: '100000' },
        { investmentAmount: '50000' }
      ]);
      await ctrl.getCompanySummary(req, res);
      const data = res.json.mock.calls[0][0].data;
      expect(data.totalInvestment).toBe(750000);
      expect(data.pendingConversionAmount).toBe(150000);
    });
  });

  describe('cross-tenant company scoping (#794)', () => {
    it('getCompanySAFEs: no companyId param resolves to the caller\'s own company, not all companies', async () => {
      req.params = {}; // no companyId in the route — root "/" handler case
      SAFE.find.mockResolvedValue([]);
      SAFE.countDocuments.mockResolvedValue(0);
      await ctrl.getCompanySAFEs(req, res);
      expect(SAFE.find).toHaveBeenCalledWith({ companyId: 'c1' }, expect.objectContaining({ sort: { createdAt: -1 } }));
    });

    it('getCompanySAFEs: "default" companyId param resolves to the caller\'s own company, not all companies', async () => {
      req.params.companyId = 'default';
      SAFE.find.mockResolvedValue([]);
      SAFE.countDocuments.mockResolvedValue(0);
      await ctrl.getCompanySAFEs(req, res);
      expect(SAFE.find).toHaveBeenCalledWith({ companyId: 'c1' }, expect.objectContaining({ sort: { createdAt: -1 } }));
    });

    it('getCompanySAFEs: non-admin requesting another company\'s id is rejected with 403', async () => {
      req.params.companyId = 'c2'; // caller's own company is 'c1'
      await ctrl.getCompanySAFEs(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(SAFE.find).not.toHaveBeenCalled();
    });

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to super_admin rather than deleted, so the legitimate
    // platform-override path stays covered.
    it('getCompanySAFEs: super_admin requesting another company\'s id is allowed', async () => {
      req.user.role = 'super_admin';
      req.params.companyId = 'c2';
      SAFE.find.mockResolvedValue([]);
      SAFE.countDocuments.mockResolvedValue(0);
      await ctrl.getCompanySAFEs(req, res);
      expect(SAFE.find).toHaveBeenCalledWith({ companyId: 'c2' }, expect.objectContaining({ sort: { createdAt: -1 } }));
    });

    // Issue #1007/#1008: the inverted half — a plain `admin` is confined to its
    // own company, so naming 'c2' is a 403 exactly as it is for a non-admin.
    it('getCompanySAFEs: plain admin requesting another company\'s id is rejected with 403', async () => {
      req.user.role = 'admin';
      req.params.companyId = 'c2';
      await ctrl.getCompanySAFEs(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(SAFE.find).not.toHaveBeenCalled();
    });

    it('getSAFE: fetching another company\'s SAFE by id is rejected with 403', async () => {
      req.params.safeId = 'safe_other';
      SAFE.findOne.mockResolvedValue({ safeId: 'safe_other', companyId: 'c2' });
      await ctrl.getSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
    // Re-pointed to super_admin rather than deleted, so the legitimate
    // platform-override path stays covered.
    it('getSAFE: super_admin can fetch another company\'s SAFE by id', async () => {
      req.user.role = 'super_admin';
      req.params.safeId = 'safe_other';
      const safe = { safeId: 'safe_other', companyId: 'c2' };
      SAFE.findOne.mockResolvedValue(safe);
      await ctrl.getSAFE(req, res);
      expect(res.json).toHaveBeenCalledWith({ success: true, data: safe });
    });

    // Issue #1007/#1008: the inverted half — a plain `admin` fetching another
    // company's SAFE by id is refused, same as any other company-scoped role.
    it('getSAFE: plain admin cannot fetch another company\'s SAFE by id', async () => {
      req.user.role = 'admin';
      req.params.safeId = 'safe_other';
      SAFE.findOne.mockResolvedValue({ safeId: 'safe_other', companyId: 'c2' });
      await ctrl.getSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('deleteSAFE: deleting another company\'s SAFE by id is rejected with 403', async () => {
      req.params.safeId = 'safe_other';
      SAFE.findOne.mockResolvedValue({ safeId: 'safe_other', companyId: 'c2' });
      await ctrl.deleteSAFE(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(SAFE.findOneAndDelete).not.toHaveBeenCalled();
    });

    it('getCompanySummary: non-admin requesting another company\'s id is rejected with 403', async () => {
      req.params.companyId = 'c2';
      await ctrl.getCompanySummary(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(SAFE.find).not.toHaveBeenCalled();
    });
  });

  /**
   * Issue #2224: SAFEs created via POST /securities (securityType:safe) land in
   * the security_issuances table, which the native SAFE store (the `securities`
   * table read by SAFE model) never sees. Before this fix, /safes returned 0 for
   * such a SAFE while /securities returned 1 — two disconnected stores for one
   * product concept. These tests assert /safes now UNIONS the security_issuances
   * SAFE rows, so a SAFE is visible regardless of which endpoint created it.
   */
  describe('Issue #2224: /safes unions security_issuances SAFE rows', () => {
    it('getCompanySAFEs: includes a SAFE created via POST /securities', async () => {
      req.params.companyId = 'c1';
      req.query = { page: '1', limit: '20' };
      // Native SAFE store empty; the SAFE lives only in security_issuances.
      SAFE.find.mockResolvedValue([]);
      SecurityIssuance.find.mockResolvedValue([
        {
          issuanceId: 'iss_abc',
          companyId: 'c1',
          securityType: 'safe',
          stakeholderId: 'sh1',
          stakeholderName: 'Acme Ventures',
          numberOfShares: 0,
          pricePerShare: 0,
          totalConsideration: 250000,
          issuanceDate: '2026-03-15',
          status: 'issued'
        }
      ]);
      await ctrl.getCompanySAFEs(req, res);
      const call = res.json.mock.calls[0][0];
      expect(call.success).toBe(true);
      // THE BUG: this was 0 before the fix.
      expect(call.data).toHaveLength(1);
      const unioned = call.data[0];
      // Projected into the SAFE shape so the SAFE Notes UI can render it.
      expect(unioned.safeId).toBeDefined();
      expect(unioned.investorName).toBe('Acme Ventures');
      expect(Number(unioned.investmentAmount)).toBe(250000);
      expect(unioned.companyId).toBe('c1');
    });

    it('getCompanySAFEs: only SAFE-type issuances are unioned, not other securities', async () => {
      req.params.companyId = 'c1';
      req.query = { page: '1', limit: '20' };
      SAFE.find.mockResolvedValue([]);
      // The controller must ask security_issuances for securityType:safe only.
      SecurityIssuance.find.mockResolvedValue([]);
      await ctrl.getCompanySAFEs(req, res);
      expect(SecurityIssuance.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'c1', securityType: 'safe' })
      );
    });

    it('getCompanySAFEs: unions both stores together without dropping native SAFEs', async () => {
      req.params.companyId = 'c1';
      req.query = { page: '1', limit: '20' };
      SAFE.find.mockResolvedValue([{ safeId: 'safe_native', companyId: 'c1', investmentAmount: 100000, status: 'draft', createdAt: '2026-01-01' }]);
      SecurityIssuance.find.mockResolvedValue([
        { issuanceId: 'iss_1', companyId: 'c1', securityType: 'safe', stakeholderName: 'VC', totalConsideration: 50000, status: 'pending', issuanceDate: '2026-02-01' }
      ]);
      await ctrl.getCompanySAFEs(req, res);
      const call = res.json.mock.calls[0][0];
      expect(call.data).toHaveLength(2);
      const ids = call.data.map(s => s.safeId);
      expect(ids).toContain('safe_native');
    });

    it('getCompanySummary: counts security_issuances SAFEs in the total', async () => {
      req.params.companyId = 'c1';
      SAFE.find.mockResolvedValue([]);
      SAFE.getTotalFundedAmount.mockResolvedValue(0);
      SAFE.getPendingConversion.mockResolvedValue([]);
      SecurityIssuance.find.mockResolvedValue([
        { issuanceId: 'iss_1', companyId: 'c1', securityType: 'safe', totalConsideration: 250000, status: 'issued' }
      ]);
      await ctrl.getCompanySummary(req, res);
      const call = res.json.mock.calls[0][0];
      expect(call.success).toBe(true);
      // THE BUG: this was 0 before the fix.
      expect(call.data.total).toBe(1);
      expect(call.data.totalInvestment).toBe(250000);
    });

    it('getCompanySummary: an issued security_issuances SAFE maps to an open/draft status for openSafes', async () => {
      req.params.companyId = 'c1';
      SAFE.find.mockResolvedValue([]);
      SAFE.getTotalFundedAmount.mockResolvedValue(0);
      SAFE.getPendingConversion.mockResolvedValue([]);
      SecurityIssuance.find.mockResolvedValue([
        { issuanceId: 'iss_1', companyId: 'c1', securityType: 'safe', totalConsideration: 250000, status: 'pending' }
      ]);
      await ctrl.getCompanySummary(req, res);
      const call = res.json.mock.calls[0][0];
      // cap_table_summary (MCP) counts status 'open' || 'draft' as openSafes.
      // A pending issuance must land on one of those so it is not silently dropped.
      const openCount = Object.entries(call.data.byStatus)
        .filter(([status]) => status === 'open' || status === 'draft')
        .reduce((sum, [, n]) => sum + n, 0);
      expect(openCount).toBe(1);
    });

    it('getSAFE: resolves a SAFE that exists only in security_issuances', async () => {
      req.params.safeId = 'iss_abc';
      SAFE.findOne.mockResolvedValue(null);
      SecurityIssuance.findOne.mockResolvedValue({
        issuanceId: 'iss_abc',
        companyId: 'c1',
        securityType: 'safe',
        stakeholderName: 'Acme Ventures',
        totalConsideration: 250000,
        status: 'issued',
        issuanceDate: '2026-03-15'
      });
      await ctrl.getSAFE(req, res);
      // THE BUG: this was 404 before the fix.
      const call = res.json.mock.calls[0][0];
      expect(call.success).toBe(true);
      expect(call.data.safeId).toBeDefined();
      expect(call.data.investorName).toBe('Acme Ventures');
    });
  });
});
