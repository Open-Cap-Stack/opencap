/**
 * SPV Controller Unit Tests
 * Rewritten to mock SPV model directly instead of databaseAdapter
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  findByIdAndDelete: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  VALID_COMPANY_STAGES: ['pre-seed', 'seed', 'series-a', 'series-b', 'post-revenue', 'other'],
  VALID_INCORPORATION_TYPES: ['c-corp', 'llc', 's-corp', 'other'],
  VALID_MONTHS_OF_RUNWAY: ['less-than-12', '12-or-more'],
  VALID_TRANSACTION_TYPES: ['primary', 'secondary'],
  VALID_INSTRUMENTS: ['safe', 'convertible-note', 'preferred-equity', 'common-equity', 'other'],
  VALID_VALUATIONS: ['capped', 'uncapped'],
  VALID_ADVISER_TYPES: ['platform-advisor', 'self-advised'],
  LEGACY_STATUS_MAP: { active: 'raising', inactive: 'draft', dissolved: 'canceled', pending: 'in_review', closed: 'wired', liquidated: 'canceled' },
  TRANSITION_RULES: { draft: ['in_review', 'canceled'], in_review: ['raising', 'draft', 'canceled'], raising: ['closing', 'canceled'], closing: ['wired', 'canceled'], wired: ['canceled'], canceled: [] },
  REQUIRED_STEPS_FOR_REVIEW: ['terms', 'adviser', 'memo', 'carry'],
  normalizeStatus: jest.fn((status) => {
    if (!status) return 'draft';
    const lower = status.toLowerCase();
    const valid = ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'];
    if (valid.includes(lower)) return lower;
    const map = { active: 'raising', inactive: 'draft', dissolved: 'canceled', pending: 'in_review', closed: 'wired', liquidated: 'canceled' };
    return map[lower] || lower;
  }),
  // Issue #881: updateSPV now validates a status change against
  // TRANSITION_RULES, so this must return the real { valid, reason } shape
  // rather than undefined — a bare jest.fn() made the handler throw.
  validateTransition: jest.fn((from, to) => {
    const rules = { draft: ['in_review', 'canceled'], in_review: ['raising', 'draft', 'canceled'], raising: ['closing', 'canceled'], closing: ['wired', 'canceled'], wired: ['canceled'], canceled: [] };
    if (to === 'canceled') return { valid: true };
    const allowed = rules[from];
    if (!allowed || !allowed.includes(to)) {
      return { valid: false, reason: `Transition from '${from}' to '${to}' is not allowed` };
    }
    return { valid: true };
  })
}));

const httpMocks = require('node-mocks-http');
const spvController = require('../../../controllers/SPV');
const SPV = require('../../../models/SPV');

describe('SPV Controller', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();
    // Issues #988/#996: createSPV no longer takes ParentCompanyID from the body
    // for non-admin callers — client values were consulted FIRST with no role
    // check, and an unscoped caller fell through to a shared 'default' tenant.
    // createRequest() has no `user`, a shape that cannot occur behind
    // authenticateToken; these fixtures use 'COMPANY001', so the caller owns it.
    req.user = { _id: 'u1', userId: 'u1', role: 'founder', companyId: 'COMPANY001' };
    res = httpMocks.createResponse();
    jest.clearAllMocks();
  });

  /**
   * Issues #911/#919: the by-ID handlers (getSPVById, updateSPV, deleteSPV,
   * transitionStatus) now fetch the SPV and refuse it when it belongs to
   * another company — or carries no resolvable tenancy at all, which #970
   * denies rather than allows.
   *
   * Fixtures below therefore carry ParentCompanyID: 'COMPANY001', matching the
   * req.user set above. Where a case is about a MISSING SPV, findOne is mocked
   * to null explicitly so the 404 is the gate's not-found answer rather than a
   * leftover undefined — the two were indistinguishable before and that is
   * exactly what let the untenanted case pass unnoticed.
   */
  const OWNED = (extra = {}) => ({ _id: 'spv123', SPVID: 'SPV001', ParentCompanyID: 'COMPANY001', ...extra });

  describe('createSPV', () => {
    const validSPVData = { SPVID: 'SPV001', Name: 'Test SPV', Purpose: 'Investment vehicle', CreationDate: '2024-01-15', Status: 'draft', ParentCompanyID: 'COMPANY001', ComplianceStatus: 'Compliant' };

    it('should create an SPV successfully', async () => {
      req.body = validSPVData;
      SPV.findOne.mockResolvedValue(null);
      const mockSaved = { _id: 'spv123', ...validSPVData, Status: 'draft' };
      SPV.create.mockResolvedValue(mockSaved);
      await spvController.createSPV(req, res);
      expect(res.statusCode).toBe(201);
      // Issue #2279: the create response is shaped through withFounderLedShape,
      // so it carries every saved field plus the lowercase `name` alias clients
      // read (the row stores PascalCase `Name`). Assert the saved fields survive
      // and the alias is present, rather than byte-equality against the raw row.
      const payload = JSON.parse(res._getData());
      expect(payload).toMatchObject(mockSaved);
      expect(payload.name).toBe('Test SPV');
    });

    it('should return 400 when required fields are missing', async () => {
      req.body = { SPVID: 'SPV001' }; // Missing Name
      await spvController.createSPV(req, res);
      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.message).toContain('required');
    });

    it('should return 400 for invalid status', async () => {
      req.body = { ...validSPVData, Status: 'Invalid' };
      await spvController.createSPV(req, res);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData()).message).toContain('Invalid status');
    });

    it('should return 400 for invalid compliance status', async () => {
      req.body = { ...validSPVData, ComplianceStatus: 'Invalid' };
      SPV.findOne.mockResolvedValue(null);
      await spvController.createSPV(req, res);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData()).message).toContain('Invalid compliance status');
    });

    it('should return 409 when SPV with same SPVID exists', async () => {
      req.body = validSPVData;
      SPV.findOne.mockResolvedValue({ _id: 'existing', ...validSPVData });
      await spvController.createSPV(req, res);
      expect(res.statusCode).toBe(409);
    });

    it('should return 500 on database error', async () => {
      req.body = validSPVData;
      SPV.findOne.mockResolvedValue(null);
      SPV.create.mockRejectedValue(new Error('Database error'));
      await spvController.createSPV(req, res);
      expect(res.statusCode).toBe(500);
    });
  });

  describe('getSPVs', () => {
    it('should return all SPVs scoped to user companyId', async () => {
      req.user = { companyId: 'COMPANY001' };
      const mockSPVs = [{ _id: 'spv1', SPVID: 'SPV001' }, { _id: 'spv2', SPVID: 'SPV002' }];
      SPV.find.mockResolvedValue(mockSPVs);
      await spvController.getSPVs(req, res);
      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.spvs).toHaveLength(2);
      expect(data.spvs[0]).toMatchObject({ _id: 'spv1', SPVID: 'SPV001', spvId: 'SPV001' });
      expect(data.spvs[1]).toMatchObject({ _id: 'spv2', SPVID: 'SPV002', spvId: 'SPV002' });
      expect(SPV.find).toHaveBeenCalledWith({ ParentCompanyID: 'COMPANY001' });
    });

    it('should return empty when user has no companyId', async () => {
      req.user = {};
      await spvController.getSPVs(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual({ message: 'No SPVs found', spvs: [] });
    });

    it('should return message when no SPVs found', async () => {
      req.user = { companyId: 'COMPANY001' };
      SPV.find.mockResolvedValue([]);
      await spvController.getSPVs(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual({ message: 'No SPVs found', spvs: [] });
    });

    it('should return 500 on database error', async () => {
      req.user = { companyId: 'COMPANY001' };
      SPV.find.mockRejectedValue(new Error('Database error'));
      await spvController.getSPVs(req, res);
      expect(res.statusCode).toBe(500);
    });
  });

  describe('getSPVById', () => {
    it('should return SPV by SPVID', async () => {
      const mockSPV = OWNED({ Name: 'Test SPV' });
      req.params = { id: 'SPV001' };
      SPV.findOne.mockResolvedValue(mockSPV);
      await spvController.getSPVById(req, res);
      expect(res.statusCode).toBe(200);
      // Issue #790: the detail read now resolves the founder-led shape
      // (spvType + hasSponsorCompany) so a view can show the deal lead's
      // identity where a sponsoring company name would otherwise go. This was
      // a strict toEqual against a three-field fixture, so it failed on any
      // additive field. The assertion's intent is "this read returns this
      // SPV", which toMatchObject states without also freezing the payload
      // shape against every future additive field.
      expect(JSON.parse(res._getData())).toMatchObject(mockSPV);
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'nonexistent' };
      SPV.findOne.mockResolvedValue(null);
      await spvController.getSPVById(req, res);
      expect(res.statusCode).toBe(404);
    });

    it('should return 400 for invalid ID format', async () => {
      req.params = { id: '123456789012345678901234' };
      await spvController.getSPVById(req, res);
      expect(res.statusCode).toBe(400);
    });
  });

  describe('updateSPV', () => {
    it('should update SPV successfully', async () => {
      req.params = { id: 'SPV001' };
      req.body = { Name: 'Updated SPV Name', Status: 'in_review' };
      // Issue #881: a status change is now validated against the SPV's CURRENT
      // status (TRANSITION_RULES) and recorded in statusHistory before being
      // written, so the handler reads the record first. draft -> in_review is a
      // legal transition.
      SPV.findOne.mockResolvedValue(OWNED({ Status: 'draft' }));
      const mockUpdated = { _id: 'spv123', SPVID: 'SPV001', Name: 'Updated SPV Name', Status: 'in_review' };
      SPV.findOneAndUpdate.mockResolvedValue(mockUpdated);
      await spvController.updateSPV(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockUpdated);
    });

    it('should return 400 when trying to modify SPVID', async () => {
      req.params = { id: 'SPV001' };
      req.body = { SPVID: 'NEW_SPV_ID' };
      await spvController.updateSPV(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 400 for invalid status', async () => {
      req.params = { id: 'SPV001' };
      req.body = { Status: 'InvalidStatus' };
      // #911/#919: the enum 400 is asserted to come BEFORE the tenancy gate
      // matters, so an owned row is supplied — otherwise this case would pass
      // for the wrong reason (refused, not rejected as malformed).
      SPV.findOne.mockResolvedValue(OWNED({ Status: 'draft' }));
      await spvController.updateSPV(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'SPV001' };
      req.body = { Name: 'Updated Name' };
      // #911/#919: the handler now looks the SPV up before writing, so "not
      // found" is decided by the lookup rather than by a null write result.
      // Mocked explicitly to null so the 404 is the gate's answer about a
      // missing row, not an unstubbed mock returning undefined.
      SPV.findOne.mockResolvedValue(null);
      SPV.findById.mockResolvedValue(null);
      SPV.findOneAndUpdate.mockResolvedValue(null);
      SPV.findByIdAndUpdate.mockResolvedValue(null);
      await spvController.updateSPV(req, res);
      expect(res.statusCode).toBe(404);
    });
  });

  describe('deleteSPV', () => {
    it('should delete SPV by SPVID', async () => {
      req.params = { id: 'SPV001' };
      SPV.findOne.mockResolvedValue(OWNED());
      SPV.findOneAndDelete.mockResolvedValue({ _id: 'spv123', SPVID: 'SPV001' });
      await spvController.deleteSPV(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'SPV deleted successfully');
    });

    it('should return 404 when SPV not found', async () => {
      req.params = { id: 'nonexistent' };
      // #911/#919: the ownership gate looks the row up first, so a missing SPV
      // is refused there rather than by a null delete result.
      SPV.findOne.mockResolvedValue(null);
      SPV.findById.mockResolvedValue(null);
      SPV.findOneAndDelete.mockResolvedValue(null);
      await spvController.deleteSPV(req, res);
      expect(res.statusCode).toBe(404);
    });
  });

  describe('getSPVsByStatus', () => {
    it('should return SPVs by status', async () => {
      req.params = { status: 'draft' };
      const mockSPVs = [{ _id: 'spv1', Status: 'draft' }];
      SPV.find.mockResolvedValue(mockSPVs);
      await spvController.getSPVsByStatus(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual({ spvs: mockSPVs });
    });

    it('should return 400 for invalid status', async () => {
      req.params = { status: 'InvalidStatus' };
      await spvController.getSPVsByStatus(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when no SPVs found with status', async () => {
      req.params = { status: 'wired' };
      SPV.find.mockResolvedValue([]);
      await spvController.getSPVsByStatus(req, res);
      expect(res.statusCode).toBe(404);
    });
  });

  describe('getSPVsByComplianceStatus', () => {
    it('should return SPVs by compliance status', async () => {
      req.params = { status: 'Compliant' };
      SPV.find.mockResolvedValue([{ _id: 'spv1', ComplianceStatus: 'Compliant' }]);
      await spvController.getSPVsByComplianceStatus(req, res);
      expect(res.statusCode).toBe(200);
    });

    it('should return 400 for invalid compliance status', async () => {
      req.params = { status: 'Invalid' };
      await spvController.getSPVsByComplianceStatus(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when no SPVs found', async () => {
      req.params = { status: 'NonCompliant' };
      SPV.find.mockResolvedValue([]);
      await spvController.getSPVsByComplianceStatus(req, res);
      expect(res.statusCode).toBe(404);
    });
  });

  describe('getSPVsByParentCompany', () => {
    it('should return SPVs by parent company', async () => {
      req.params = { id: 'COMPANY001' };
      SPV.find.mockResolvedValue([{ _id: 'spv1', SPVID: 'SPV001', ParentCompanyID: 'COMPANY001' }]);
      await spvController.getSPVsByParentCompany(req, res);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toHaveProperty('spvs');
    });

    it('should return 400 when parent company ID is missing', async () => {
      req.params = { id: '' };
      await spvController.getSPVsByParentCompany(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 when no SPVs found', async () => {
      // Issue #919: this named COMPANY999 while req.user is in COMPANY001, so
      // it now correctly answers 403 — the endpoint took its tenant straight
      // off the URL with no check that it matched the caller. The case is about
      // an EMPTY result, so it asks about the caller's own company; a caller
      // naming someone else's is covered in tests/security/spvByIdOwnership.
      req.params = { id: 'COMPANY001' };
      SPV.find.mockResolvedValue([]);
      await spvController.getSPVsByParentCompany(req, res);
      expect(res.statusCode).toBe(404);
    });

    it('refuses a caller naming another company (#919)', async () => {
      req.params = { id: 'COMPANY999' };
      SPV.find.mockResolvedValue([{ _id: 'spv1', SPVID: 'SPV001', ParentCompanyID: 'COMPANY999' }]);
      await spvController.getSPVsByParentCompany(req, res);
      expect(res.statusCode).toBe(403);
      expect(SPV.find).not.toHaveBeenCalled();
    });
  });
});
