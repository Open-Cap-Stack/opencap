/**
 * SPV Controller Founder-Led Fields Tests
 * Issue #787: Add spvType and dealLeadUserId to SPV schema (additive-only,
 * gates founder-led SPV work)
 *
 * Tests that the controller's create and update handlers accept, validate,
 * and pass through spvType/dealLeadUserId via the same whitelist pattern
 * used for every other extended field, and that omitting them entirely
 * leaves existing create/update behavior unchanged.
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
  VALID_SPV_TYPES: ['fund_lead', 'founder_self_raise', 'syndicate_lead'],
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
  normalizeSpvType: jest.fn((spvType) => {
    if (!spvType) return 'fund_lead';
    const lower = String(spvType).toLowerCase();
    const valid = ['fund_lead', 'founder_self_raise', 'syndicate_lead'];
    return valid.includes(lower) ? lower : 'fund_lead';
  }),
  validateTransition: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const spvController = require('../../../controllers/SPV');
const SPV = require('../../../models/SPV');

describe('SPV Controller - Founder-Led Fields (Issue #787)', () => {
  let req, res;

  const baseData = {
    SPVID: 'SPV001',
    Name: 'Test SPV',
    Purpose: 'Investment vehicle',
    CreationDate: '2024-01-15',
    Status: 'draft',
    ParentCompanyID: 'COMPANY001',
    ComplianceStatus: 'Compliant'
  };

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
    // Issues #911/#919: updateSPV now fetches the SPV and checks it belongs to
    // the caller's company before writing. The update cases below never mocked
    // the lookup at all, so it resolved undefined and the ownership gate
    // correctly answered 404. A default row owned by COMPANY001 — the same
    // company req.user is in — lets each case keep testing what it is about
    // (which fields the update writes) rather than restating tenancy.
    // createSPV's own cases override findOne to null for the duplicate check,
    // so this default does not disturb them.
    SPV.findOne.mockResolvedValue({ ...baseData });
  });

  describe('createSPV with founder-led fields', () => {
    it('should pass through spvType and dealLeadUserId', async () => {
      req.body = { ...baseData, spvType: 'founder_self_raise', dealLeadUserId: 'user_42' };
      SPV.findOne.mockResolvedValue(null);
      SPV.create.mockResolvedValue({ ...req.body });

      await spvController.createSPV(req, res);

      expect(res.statusCode).toBe(201);
      const createCall = SPV.create.mock.calls[0][0];
      expect(createCall.spvType).toBe('founder_self_raise');
      expect(createCall.dealLeadUserId).toBe('user_42');
    });

    it('should create successfully with neither field present — pure backward compatibility', async () => {
      req.body = { ...baseData };
      SPV.findOne.mockResolvedValue(null);
      SPV.create.mockResolvedValue({ ...req.body });

      await spvController.createSPV(req, res);

      expect(res.statusCode).toBe(201);
      const createCall = SPV.create.mock.calls[0][0];
      expect(createCall.spvType).toBeUndefined();
      expect(createCall.dealLeadUserId).toBeUndefined();
    });

    it('should reject invalid spvType enum value', async () => {
      req.body = { ...baseData, spvType: 'not-a-real-type' };
      SPV.findOne.mockResolvedValue(null);

      await spvController.createSPV(req, res);

      expect(res.statusCode).toBe(400);
      const data = JSON.parse(res._getData());
      expect(data.message).toContain('SPV type');
      expect(SPV.create).not.toHaveBeenCalled();
    });

    it('should accept syndicate_lead as a valid spvType', async () => {
      req.body = { ...baseData, spvType: 'syndicate_lead' };
      SPV.findOne.mockResolvedValue(null);
      SPV.create.mockResolvedValue({ ...req.body });

      await spvController.createSPV(req, res);

      expect(res.statusCode).toBe(201);
      const createCall = SPV.create.mock.calls[0][0];
      expect(createCall.spvType).toBe('syndicate_lead');
    });
  });

  describe('updateSPV with founder-led fields', () => {
    it('should allow updating spvType and dealLeadUserId', async () => {
      req.params = { id: 'SPV001' };
      req.body = { spvType: 'syndicate_lead', dealLeadUserId: 'user_99' };
      SPV.findOneAndUpdate.mockResolvedValue({ ...req.body, SPVID: 'SPV001' });

      await spvController.updateSPV(req, res);

      expect(res.statusCode).toBe(200);
      expect(SPV.findOneAndUpdate).toHaveBeenCalledWith(
        { SPVID: 'SPV001' },
        {
          $set: expect.objectContaining({
            spvType: 'syndicate_lead',
            dealLeadUserId: 'user_99'
          })
        },
        { new: true }
      );
    });

    it('should reject invalid spvType on update', async () => {
      req.params = { id: 'SPV001' };
      req.body = { spvType: 'bogus' };

      await spvController.updateSPV(req, res);

      expect(res.statusCode).toBe(400);
      expect(SPV.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('should allow updating unrelated fields without requiring spvType/dealLeadUserId', async () => {
      req.params = { id: 'SPV001' };
      req.body = { Name: 'Renamed SPV' };
      SPV.findOneAndUpdate.mockResolvedValue({ Name: 'Renamed SPV', SPVID: 'SPV001' });

      await spvController.updateSPV(req, res);

      expect(res.statusCode).toBe(200);
      const updateCall = SPV.findOneAndUpdate.mock.calls[0][1].$set;
      expect(updateCall.spvType).toBeUndefined();
      expect(updateCall.dealLeadUserId).toBeUndefined();
    });
  });
});
