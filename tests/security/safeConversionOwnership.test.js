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

// Issue #1771: createConversions now validates the OTHER two caller-supplied
// ids against the company it was authorized for. Mocked here so this suite
// keeps testing ownership rather than incidentally exercising the real models.
jest.mock('../../models/ShareClass', () => ({ findByShareClassId: jest.fn() }));
jest.mock('../../models/FundraisingRoundModel', () => ({ findByRoundId: jest.fn() }));

const controller = require('../../controllers/safeController');
const SAFEConversion = require('../../models/SAFEConversion');
const SAFEConversionService = require('../../services/safeConversionService');
const ShareClass = require('../../models/ShareClass');
const FundraisingRound = require('../../models/FundraisingRoundModel');

const VICTIM_CO = 'victim-company';
const ATTACKER_CO = 'attacker-company';
const CONVERSION_ID = 'conv_victim_001';
const SHARE_CLASS_ID = 'SC-victim-preferred';
const ROUND_ID = 'ROUND-victim-seriesA';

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

// Issue #1771: `shareClassId` and `fundingRoundId` are `required: true` on the
// SAFEConversion schema (models/SAFEConversion.js:18, :65), so a createConversions
// body omitting them never described a request that could succeed. The cases
// below send a complete body; the ownership assertions are unchanged.
const CREATE_BODY = {
  roundTerms: ROUND_TERMS,
  shareClassId: SHARE_CLASS_ID,
  fundingRoundId: ROUND_ID
};

describe('Issue #898 — SAFE conversion company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SAFEConversion.findOne.mockResolvedValue(victimConversion);
    SAFEConversionService.previewRoundConversions.mockResolvedValue({ previews: [] });
    SAFEConversionService.createRoundConversions.mockResolvedValue({ created: 0 });
    SAFEConversionService.executeConversion.mockResolvedValue(victimConversion);
    // #1771: both ids resolve, in the company under test, so these cases keep
    // measuring OWNERSHIP rather than tripping the new payload validation.
    ShareClass.findByShareClassId.mockResolvedValue({
      shareClassId: SHARE_CLASS_ID, companyId: VICTIM_CO, name: 'Series A Preferred'
    });
    FundraisingRound.findByRoundId.mockResolvedValue({
      roundId: ROUND_ID, companyId: VICTIM_CO, _type: 'fundraising_round'
    });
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
        mkReq(user, { params: { companyId: VICTIM_CO }, body: CREATE_BODY }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
    });

    it('denies a scopeless caller and creates NOTHING', async () => {
      const res = mkRes();
      await controller.createConversions(
        mkReq(SCOPELESS, { params: { companyId: VICTIM_CO }, body: CREATE_BODY }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      const res = mkRes();
      await controller.createConversions(
        mkReq(OWNER, { params: { companyId: VICTIM_CO }, body: CREATE_BODY }),
        res
      );

      expect(res.statusCode).toBe(201);
      expect(SAFEConversionService.createRoundConversions).toHaveBeenCalled();
    });

    /**
     * Issue #1771: #898 proved `companyId` and left the other two
     * caller-supplied ids in the same body unvalidated. Both are stored
     * verbatim on every SAFEConversion row and copied onto the SAFE's
     * permanent conversion record at execution, so a wrong value becomes the
     * durable statement of WHAT EQUITY a SAFE converted into.
     *
     * Every refusal asserts `createRoundConversions` was NOT called, not merely
     * a status code — a 400 that still created the conversions would be the
     * #1550/#1603 shape, and on a cap-table write that is the whole point.
     */
    describe('shareClassId / fundingRoundId validation (#1771)', () => {
      const createAs = (user, body, companyId = VICTIM_CO) => {
        const res = mkRes();
        return controller
          .createConversions(mkReq(user, { params: { companyId }, body }), res)
          .then(() => res);
      };

      it("refuses a shareClassId belonging to ANOTHER company, and creates NOTHING", async () => {
        ShareClass.findByShareClassId.mockResolvedValue({
          shareClassId: 'SC-foreign', companyId: ATTACKER_CO, name: 'Their Preferred'
        });

        const res = await createAs(OWNER, { ...CREATE_BODY, shareClassId: 'SC-foreign' });

        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it('refuses a shareClassId that does not exist at all', async () => {
        ShareClass.findByShareClassId.mockResolvedValue(null);

        const res = await createAs(OWNER, { ...CREATE_BODY, shareClassId: 'SC-nope' });

        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it('reports a foreign shareClassId identically to a nonexistent one', async () => {
        ShareClass.findByShareClassId.mockResolvedValue({
          shareClassId: 'SC-foreign', companyId: ATTACKER_CO
        });
        const foreign = await createAs(OWNER, { ...CREATE_BODY, shareClassId: 'SC-foreign' });

        ShareClass.findByShareClassId.mockResolvedValue(null);
        const absent = await createAs(OWNER, { ...CREATE_BODY, shareClassId: 'SC-nope' });

        // Otherwise the refusal itself answers "does this id exist at another
        // tenant?" — a weaker oracle than a leak, but a real one.
        expect(foreign.statusCode).toBe(absent.statusCode);
        expect(foreign.body.error).toBe(absent.body.error);
      });

      it('refuses a row that is NOT a share class, even in the right company', async () => {
        // models/ShareClass.js shares the `securities` table with SAFE,
        // SAFEConversion and equity-plan rows, and `findByShareClassId` is a
        // bare findOne with no shape guard (unlike its sibling findByCompany,
        // which wraps results in onlyShareClasses for exactly this reason).
        // A truthy result is therefore NOT proof a share class was found.
        ShareClass.findByShareClassId.mockResolvedValue({
          safeId: 'SAFE-001', companyId: VICTIM_CO // a SAFE, not a share class
        });

        const res = await createAs(OWNER, CREATE_BODY);

        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it('refuses a share class whose tenancy cannot be determined', async () => {
        // #970: deny, do not allow. The consequence of the wrong direction here
        // is a cap-table entry naming an unknown class.
        ShareClass.findByShareClassId.mockResolvedValue({ shareClassId: SHARE_CLASS_ID });

        const res = await createAs(OWNER, CREATE_BODY);

        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it("refuses a fundingRoundId belonging to ANOTHER company, and creates NOTHING", async () => {
        FundraisingRound.findByRoundId.mockResolvedValue({
          roundId: 'ROUND-foreign', companyId: ATTACKER_CO
        });

        const res = await createAs(OWNER, { ...CREATE_BODY, fundingRoundId: 'ROUND-foreign' });

        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it('refuses a fundingRoundId that does not exist at all', async () => {
        FundraisingRound.findByRoundId.mockResolvedValue(null);

        const res = await createAs(OWNER, { ...CREATE_BODY, fundingRoundId: 'ROUND-nope' });

        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it.each(['shareClassId', 'fundingRoundId'])('requires %s to be present', async (field) => {
        const body = { ...CREATE_BODY };
        delete body[field];

        const res = await createAs(OWNER, body);

        // Both are `required: true` on the schema, so an omitted one never
        // described a request that could succeed.
        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it('applies to super_admin too — this is a CONSISTENCY check, not an authorization one', async () => {
        // isCompanyScopeSatisfied short-circuits to true for a platform role,
        // which is correct for "may this caller act?" and wrong for "does this
        // id name a share class in the company being written to?". The helpers
        // therefore pass `{ companyId }` with NO role. Without this case the
        // omission looks like an oversight and a future reader restores the
        // role, silently re-opening the corruption for the most privileged
        // caller.
        ShareClass.findByShareClassId.mockResolvedValue({
          shareClassId: 'SC-foreign', companyId: 'some-third-company'
        });

        const res = await createAs(SUPERADMIN, { ...CREATE_BODY, shareClassId: 'SC-foreign' });

        expect(res.statusCode).toBe(400);
        expect(SAFEConversionService.createRoundConversions).not.toHaveBeenCalled();
      });

      it('validates against the TARGET company, not the caller own', async () => {
        // A super_admin may legitimately file conversions for another company
        // (#898). The ids must then be validated against THAT company — the one
        // in the URL — not the admin's own.
        ShareClass.findByShareClassId.mockResolvedValue({
          shareClassId: SHARE_CLASS_ID, companyId: VICTIM_CO
        });
        FundraisingRound.findByRoundId.mockResolvedValue({
          roundId: ROUND_ID, companyId: VICTIM_CO
        });

        // SUPERADMIN.companyId is ATTACKER_CO; the target is VICTIM_CO.
        const res = await createAs(SUPERADMIN, CREATE_BODY, VICTIM_CO);

        expect(res.statusCode).toBe(201);
        expect(SAFEConversionService.createRoundConversions).toHaveBeenCalled();
      });

      it('anti-vacuity (#1635): the happy path really does reach the service', async () => {
        // If this ever fails, every not.toHaveBeenCalled() above is vacuous.
        const res = await createAs(OWNER, CREATE_BODY);

        expect(res.statusCode).toBe(201);
        expect(SAFEConversionService.createRoundConversions).toHaveBeenCalledTimes(1);
        // And the validated ids are the ones handed to the service.
        const args = SAFEConversionService.createRoundConversions.mock.calls[0];
        expect(args[1]).toBe(ROUND_ID);
        expect(args[3]).toBe(SHARE_CLASS_ID);
      });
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
