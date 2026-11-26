/**
 * Issue #897 — 409A valuation IDOR across the whole module
 *
 * controllers/valuation409AController.js had no company-ownership check in any
 * handler except getAllValuations (fixed earlier by #846). Every route gate is
 * hasRole(['super_admin','admin','founder','accountant']), so a founder or
 * accountant at Company A reached all of them with nothing but a known or
 * guessed valuationId.
 *
 * 409A data is unusually sensitive: the fair market value options are priced
 * against, the valuation firm's contact details, and — via downloadPDF, which
 * sources ShareClass and EquityGrant rows from the VALUATION's companyId rather
 * than the caller's — the company's full option-pool cap table.
 *
 * The valuationId handlers were the genuinely unmitigated hole: a global
 * verifyCompanyAccess middleware inspects body/params/query `companyId`, but a
 * valuationId is none of those, so nothing looked at it. That middleware also
 * skips its comparison entirely when the CALLER's own companyId is null
 * (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`), which
 * is why the in-controller check must reject a null company rather than treat
 * it as a wildcard.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Valuation409A', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(),
  countDocuments: jest.fn(),
  findOneAndDelete: jest.fn(),
  findByIdAndDelete: jest.fn(),
  findCurrentValuation: jest.fn(),
  findExpiringValuations: jest.fn(),
  getCompanyValuationHistory: jest.fn(),
  findExpiredValuations: jest.fn(),
  assignValuationFirm: jest.fn(),
  receiveDraft: jest.fn(),
  startReview: jest.fn(),
  approve: jest.fn(),
  transitionTo: jest.fn(),
  canTransitionTo: jest.fn(),
  addDocument: jest.fn()
}));

jest.mock('../../services/valuationAuditService', () => ({
  getValuationAuditTrail: jest.fn(),
  generateIRSComplianceReport: jest.fn(),
  generateGAAPComplianceReport: jest.fn(),
  generateAuditReport: jest.fn(),
  exportAuditData: jest.fn()
}));

const Valuation409A = require('../../models/Valuation409A');
const auditService = require('../../services/valuationAuditService');
const controller = require('../../controllers/valuation409AController');

const VICTIM_CO = 'victim-company';
const ATTACKER_CO = 'attacker-company';
const VAL_ID = 'val_victim_409a';

// The victim's record, carrying the data that must not cross tenants.
const victimValuation = {
  valuationId: VAL_ID,
  row_id: 'row-victim',
  _id: 'id-victim',
  companyId: VICTIM_CO,
  status: 'approved',
  fairMarketValue: 4.17,
  valuationMethod: 'income',
  valuationFirm: { name: 'Acme Valuations', contactEmail: 'partner@acme.example' },
  aiReport: { summary: 'confidential' }
};

const mkRes = () => {
  const res = { statusCode: null, body: null, headers: {} };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
  return res;
};

const mkReq = (user, extra = {}) => ({ body: {}, params: {}, query: {}, user, ...extra });

const ATTACKER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const ACCOUNTANT = { _id: 'acc', userId: 'acc', role: 'accountant', companyId: ATTACKER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SUPERADMIN = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

describe('Issue #897 — 409A company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Valuation409A.findOne.mockResolvedValue(victimValuation);
    Valuation409A.find.mockResolvedValue([victimValuation]);
    Valuation409A.countDocuments.mockResolvedValue(1);
    Valuation409A.updateOne.mockResolvedValue({});
  });

  // ── read handlers keyed by valuationId ────────────────────────────────────
  describe('read handlers keyed by valuationId', () => {
    it.each([
      ['getValuation', 'getValuation'],
      ['getAIStatus', 'getAIStatus'],
      ['getAIReport', 'getAIReport']
    ])('%s denies a founder at another company', async (_label, fn) => {
      const res = mkRes();
      await controller[fn](mkReq(ATTACKER, { params: { valuationId: VAL_ID } }), res);

      // 404 not 403, so valuationIds at other companies cannot be probed.
      expect(res.statusCode).toBe(404);
      expect(res.body?.data).toBeUndefined();
    });

    it('getValuation denies an accountant at another company', async () => {
      const res = mkRes();
      await controller.getValuation(mkReq(ACCOUNTANT, { params: { valuationId: VAL_ID } }), res);
      expect(res.statusCode).toBe(404);
    });

    it('getValuation denies a caller with no company scope', async () => {
      const res = mkRes();
      await controller.getValuation(mkReq(SCOPELESS, { params: { valuationId: VAL_ID } }), res);
      expect(res.statusCode).toBe(403);
    });

    it('getValuation never leaks the FMV or firm contact cross-tenant', async () => {
      const res = mkRes();
      await controller.getValuation(mkReq(ATTACKER, { params: { valuationId: VAL_ID } }), res);

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('4.17');
      expect(serialized).not.toContain('partner@acme.example');
    });

    it('getValuation allows the owning company', async () => {
      const res = mkRes();
      await controller.getValuation(mkReq(OWNER, { params: { valuationId: VAL_ID } }), res);

      expect(res.statusCode).toBeNull(); // res.json without an explicit status
      expect(res.body.data.fairMarketValue).toBe(4.17);
    });

    it('getValuation allows super_admin platform-wide', async () => {
      const res = mkRes();
      await controller.getValuation(mkReq(SUPERADMIN, { params: { valuationId: VAL_ID } }), res);
      expect(res.body.data.valuationId).toBe(VAL_ID);
    });

    it('still 404s a genuinely missing valuation', async () => {
      Valuation409A.findOne.mockResolvedValue(null);
      const res = mkRes();
      await controller.getValuation(mkReq(OWNER, { params: { valuationId: 'nope' } }), res);
      expect(res.statusCode).toBe(404);
    });
  });

  // ── downloadPDF: the worst instance ───────────────────────────────────────
  describe('downloadPDF', () => {
    it('denies a founder at another company before any PDF work', async () => {
      const res = mkRes();
      await controller.downloadPDF(mkReq(ATTACKER, { params: { valuationId: VAL_ID } }), res);

      expect(res.statusCode).toBe(404);
      // Must not have set download headers or streamed anything.
      expect(res.headers['Content-Type']).toBeUndefined();
    });

    it('denies an accountant at another company — the release-status gate alone did not', async () => {
      // status 'approved' (not 'released') previously still passed for an
      // accountant, because accountant is in the allowedRoles bypass.
      const res = mkRes();
      await controller.downloadPDF(mkReq(ACCOUNTANT, { params: { valuationId: VAL_ID } }), res);
      expect(res.statusCode).toBe(404);
    });

    it('denies a scopeless caller', async () => {
      const res = mkRes();
      await controller.downloadPDF(mkReq(SCOPELESS, { params: { valuationId: VAL_ID } }), res);
      expect(res.statusCode).toBe(403);
    });
  });

  // ── write handlers keyed by valuationId ───────────────────────────────────
  describe('write handlers keyed by valuationId', () => {
    it('updateValuation denies cross-company and performs NO write', async () => {
      const res = mkRes();
      await controller.updateValuation(
        mkReq(ATTACKER, { params: { valuationId: VAL_ID }, body: { notes: 'tampered' } }),
        res
      );

      expect(res.statusCode).toBe(404);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('deleteValuation denies cross-company and deletes NOTHING', async () => {
      const res = mkRes();
      await controller.deleteValuation(mkReq(ATTACKER, { params: { valuationId: VAL_ID } }), res);

      expect(res.statusCode).toBe(404);
      // The original code deleted FIRST and checked nothing, so a check placed
      // after the delete would have been worthless.
      expect(Valuation409A.findOneAndDelete).not.toHaveBeenCalled();
      expect(Valuation409A.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('deleteValuation allows the owning company', async () => {
      Valuation409A.findOneAndDelete.mockResolvedValue(victimValuation);
      const res = mkRes();
      await controller.deleteValuation(mkReq(OWNER, { params: { valuationId: VAL_ID } }), res);

      expect(res.body.success).toBe(true);
      expect(Valuation409A.findOneAndDelete).toHaveBeenCalledWith({ valuationId: VAL_ID });
    });

    it.each([
      ['assignValuationFirm', 'assignValuationFirm'],
      ['receiveDraft', 'receiveDraft'],
      ['startReview', 'startReview'],
      ['addDocument', 'addDocument']
    ])('%s denies cross-company and performs NO mutation', async (_l, fn) => {
      const res = mkRes();
      await controller[fn](mkReq(ATTACKER, { params: { valuationId: VAL_ID }, body: {} }), res);

      expect(res.statusCode).toBe(404);
      expect(Valuation409A[fn]).not.toHaveBeenCalled();
    });

    it('markPaid denies cross-company and performs NO write', async () => {
      const res = mkRes();
      await controller.markPaid(mkReq(ATTACKER, { params: { valuationId: VAL_ID } }), res);

      expect(res.statusCode).toBe(404);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });

    it('cancelValuation denies cross-company and performs NO transition', async () => {
      const res = mkRes();
      await controller.cancelValuation(mkReq(ATTACKER, { params: { valuationId: VAL_ID }, body: {} }), res);

      expect(res.statusCode).toBe(404);
      expect(Valuation409A.transitionTo).not.toHaveBeenCalled();
    });

    it('submitInputs denies cross-company and performs NO write', async () => {
      const res = mkRes();
      // A valid body, so the request reaches the ownership check rather than
      // stopping at the required-fields 400 (which reveals nothing either way).
      await controller.submitInputs(
        mkReq(ATTACKER, {
          params: { valuationId: VAL_ID },
          body: { financialInputs: { revenue: 1 }, businessContext: { stage: 'seed' } }
        }),
        res
      );

      expect(res.statusCode).toBe(404);
      expect(Valuation409A.updateOne).not.toHaveBeenCalled();
    });
  });

  // ── audit trail: had no local record fetch at all ─────────────────────────
  describe('getValuationAuditTrail', () => {
    it('denies cross-company and never calls the audit service', async () => {
      const res = mkRes();
      await controller.getValuationAuditTrail(mkReq(ATTACKER, { params: { valuationId: VAL_ID } }), res);

      expect(res.statusCode).toBe(404);
      expect(auditService.getValuationAuditTrail).not.toHaveBeenCalled();
    });

    it('allows the owning company', async () => {
      auditService.getValuationAuditTrail.mockResolvedValue([{ action: 'approved' }]);
      const res = mkRes();
      await controller.getValuationAuditTrail(mkReq(OWNER, { params: { valuationId: VAL_ID } }), res);

      expect(res.body.success).toBe(true);
      expect(auditService.getValuationAuditTrail).toHaveBeenCalledWith(VAL_ID);
    });
  });

  // ── companyId path/query handlers ─────────────────────────────────────────
  describe('companyId path and query handlers', () => {
    it('getCompanyValuations pins a non-admin to their own company', async () => {
      const res = mkRes();
      await controller.getCompanyValuations(
        mkReq(ATTACKER, { params: { companyId: VICTIM_CO }, query: {} }),
        res
      );

      // The requested company is ignored; the caller's own is used.
      expect(Valuation409A.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_CO }),
        expect.anything()
      );
    });

    it('getCompanyValuations lets an admin target another company', async () => {
      const res = mkRes();
      await controller.getCompanyValuations(
        mkReq(SUPERADMIN, { params: { companyId: VICTIM_CO }, query: {} }),
        res
      );

      expect(Valuation409A.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: VICTIM_CO }),
        expect.anything()
      );
    });

    it('getCompanyValuations denies a scopeless caller', async () => {
      const res = mkRes();
      await controller.getCompanyValuations(
        mkReq(SCOPELESS, { params: { companyId: VICTIM_CO }, query: {} }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(Valuation409A.find).not.toHaveBeenCalled();
    });

    it('getCompanySummary pins a non-admin to their own company', async () => {
      Valuation409A.findCurrentValuation.mockResolvedValue(null);
      const res = mkRes();
      await controller.getCompanySummary(mkReq(ATTACKER, { params: { companyId: VICTIM_CO } }), res);

      expect(Valuation409A.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_CO })
      );
    });

    it('getValuationHistory pins a non-admin to their own company', async () => {
      Valuation409A.getCompanyValuationHistory.mockResolvedValue([]);
      const res = mkRes();
      await controller.getValuationHistory(mkReq(ATTACKER, { params: { companyId: VICTIM_CO } }), res);

      expect(Valuation409A.getCompanyValuationHistory).toHaveBeenCalledWith(ATTACKER_CO);
    });

    it.each([
      ['generateIRSComplianceReport', 'generateIRSComplianceReport'],
      ['generateGAAPComplianceReport', 'generateGAAPComplianceReport'],
      ['generateAuditReport', 'generateAuditReport'],
      ['exportAuditData', 'exportAuditData']
    ])('%s pins a non-admin to their own company', async (_l, fn) => {
      auditService[fn].mockResolvedValue({});
      const res = mkRes();
      await controller[fn](mkReq(ATTACKER, { params: { companyId: VICTIM_CO }, query: {} }), res);

      // Signatures differ (some take a fiscalYear that may be null, others an
      // options object); the security property is the companyId argument.
      expect(auditService[fn].mock.calls[0][0]).toBe(ATTACKER_CO);
    });
  });

  // ── previously platform-wide reads ────────────────────────────────────────
  describe('previously unscoped reads', () => {
    it('getValuationAnalytics no longer reads every tenant', async () => {
      const res = mkRes();
      await controller.getValuationAnalytics(mkReq(ATTACKER), res);

      expect(Valuation409A.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_CO }),
        expect.anything()
      );
      // The victim's row came back from the (substring-matching) query and must
      // be post-filtered out, so no other company's FMV reaches the response.
      expect(JSON.stringify(res.body)).not.toContain('4.17');
    });

    it('getValuationAnalytics denies a scopeless caller', async () => {
      const res = mkRes();
      await controller.getValuationAnalytics(mkReq(SCOPELESS), res);

      expect(res.statusCode).toBe(403);
      expect(Valuation409A.find).not.toHaveBeenCalled();
    });

    it('getExpiringValuations filters to the caller company', async () => {
      Valuation409A.findExpiringValuations.mockResolvedValue([
        { valuationId: 'mine', companyId: ATTACKER_CO },
        { valuationId: 'theirs', companyId: VICTIM_CO }
      ]);
      const res = mkRes();
      await controller.getExpiringValuations(mkReq(ATTACKER, { query: { days: 30 } }), res);

      expect(res.body.count).toBe(1);
      expect(res.body.data[0].valuationId).toBe('mine');
    });
  });

  // ── create ────────────────────────────────────────────────────────────────
  describe('createValuationRequest', () => {
    it('ignores a body companyId from a non-admin', async () => {
      Valuation409A.create.mockResolvedValue({ valuationId: 'new' });
      const res = mkRes();
      await controller.createValuationRequest(
        mkReq(ATTACKER, { body: { companyId: VICTIM_CO, reason: 'other' } }),
        res
      );

      expect(Valuation409A.create).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_CO })
      );
    });

    it('honours a body companyId for an admin', async () => {
      Valuation409A.create.mockResolvedValue({ valuationId: 'new' });
      const res = mkRes();
      await controller.createValuationRequest(
        mkReq(SUPERADMIN, { body: { companyId: VICTIM_CO, reason: 'other' } }),
        res
      );

      expect(Valuation409A.create).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: VICTIM_CO })
      );
    });

    it('refuses to create a company-less valuation', async () => {
      const res = mkRes();
      await controller.createValuationRequest(
        mkReq(SCOPELESS, { body: { reason: 'other' } }),
        res
      );

      // The old 'default' fallback is how unscoped legacy rows were created.
      expect(res.statusCode).toBe(403);
      expect(Valuation409A.create).not.toHaveBeenCalled();
    });
  });
});

/**
 * Issue #1208 — the second question #897 did not ask.
 *
 * #897 (asserted above) answered "may this caller TOUCH this valuation?" on
 * every single-record handler in this file. updateValuation never answered
 * "may this caller change which company OWNS it?" — `const updates = req.body`
 * was a raw alias, so nothing stood between a client-supplied companyId and
 * the `$set`.
 *
 * THE PRECONDITION IS A CALLER WHO PASSES #897's CHECK
 *
 * Which is why #897's own suite could not have caught this, and why the tests
 * below use OWNER rather than ATTACKER. The attacker here is not reaching
 * someone else's record — they are moving THEIR OWN record out from under the
 * company that owns it. Every ownership assertion in the file agrees with them
 * both before and after.
 *
 * That also makes it self-legitimising: once companyId is rewritten, every
 * subsequent assertValuationOwnership call agrees the new owner is correct, so
 * there is no later refusal for anyone to notice. And the record does not
 * merely leak, it LEAVES — the rightful owner loses the 409A their option
 * strike prices are justified by, which for a 409A is an audit-trail problem
 * as much as a confidentiality one.
 *
 * A separate describe block rather than additions to #897's, because the two
 * fixes are independent and #1208 asked explicitly not to be credited to
 * #897's closure.
 *
 * Every case below was confirmed to FAIL against the pre-fix controller.
 */
describe('Issue #1208 — updateValuation cannot retenant a valuation', () => {
  // #897's fixture is status:'approved', which updateValuation rejects outright
  // before reaching the write. A mutable one is required to exercise the write
  // path at all — worth noting, because an 'approved' fixture would make every
  // assertion below pass against the vulnerable code for the wrong reason.
  const mutableValuation = {
    ...victimValuation,
    status: 'requested',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Valuation409A.findOne.mockResolvedValue(mutableValuation);
    Valuation409A.updateOne.mockResolvedValue({});
  });

  const setOf = () => Valuation409A.updateOne.mock.calls[0][1].$set;

  it('strips a body companyId from a caller who legitimately owns the record', async () => {
    const res = mkRes();
    await controller.updateValuation(
      mkReq(OWNER, {
        params: { valuationId: VAL_ID },
        body: { companyId: ATTACKER_CO, fairMarketValue: '9.99' },
      }),
      res
    );

    expect(Valuation409A.updateOne).toHaveBeenCalled();
    expect(setOf().companyId).toBeUndefined();
  });

  it('strips every tenancy ALIAS, not just companyId', async () => {
    // resourceCompanyId READS six spellings, so writing any one of them is
    // enough to retenant the row. A companyId-only strip leaves five open.
    await controller.updateValuation(
      mkReq(OWNER, {
        params: { valuationId: VAL_ID },
        body: {
          companyId: ATTACKER_CO,
          company_id: ATTACKER_CO,
          ownerCompany: ATTACKER_CO,
          ownerCompanyId: ATTACKER_CO,
          ParentCompanyID: ATTACKER_CO,
          parentCompanyId: ATTACKER_CO,
          valuationMethod: 'market',
        },
      }),
      mkRes()
    );

    const $set = setOf();
    for (const alias of [
      'companyId',
      'company_id',
      'ownerCompany',
      'ownerCompanyId',
      'ParentCompanyID',
      'parentCompanyId',
    ]) {
      expect($set[alias]).toBeUndefined();
    }
  });

  it('STILL applies the legitimate parts of the update', async () => {
    // A strip that drops the whole payload is an outage, not a fix — and it
    // would pass every assertion above.
    await controller.updateValuation(
      mkReq(OWNER, {
        params: { valuationId: VAL_ID },
        body: {
          companyId: ATTACKER_CO,
          valuationMethod: 'market',
          fairMarketValue: '12.50',
          notes: 'Updated after the Series A close',
        },
      }),
      mkRes()
    );

    const $set = setOf();
    expect($set.valuationMethod).toBe('market');
    expect($set.notes).toBe('Updated after the Series A close');
    // The handler's own coercion must survive the strip.
    expect($set.fairMarketValue).toBe(12.5);
    expect($set.updatedBy).toBe('own');
    expect($set.updatedAt).toBeDefined();
  });

  it('still honours the frontend name -> reasonDetails alias mapping', async () => {
    await controller.updateValuation(
      mkReq(OWNER, {
        params: { valuationId: VAL_ID },
        body: { companyId: ATTACKER_CO, name: 'FY26 annual refresh' },
      }),
      mkRes()
    );

    expect(setOf().reasonDetails).toBe('FY26 annual refresh');
  });

  it('still drops a status outside the allowed set, and statusHistory', async () => {
    await controller.updateValuation(
      mkReq(OWNER, {
        params: { valuationId: VAL_ID },
        body: {
          companyId: ATTACKER_CO,
          status: 'definitely_not_a_status',
          statusHistory: [{ forged: true }],
        },
      }),
      mkRes()
    );

    const $set = setOf();
    expect($set.status).toBeUndefined();
    expect($set.statusHistory).toBeUndefined();
  });

  it('does not MUTATE req.body while sanitising it', async () => {
    // Second, quieter defect the alias caused: `delete updates.statusHistory`
    // and the alias mapping were rewriting req.body itself, so any later
    // middleware or logger saw a request the client never sent.
    const req = mkReq(OWNER, {
      params: { valuationId: VAL_ID },
      body: { companyId: ATTACKER_CO, statusHistory: [{ forged: true }], name: 'x' },
    });

    await controller.updateValuation(req, mkRes());

    expect(req.body.companyId).toBe(ATTACKER_CO);
    expect(req.body.statusHistory).toEqual([{ forged: true }]);
    expect(req.body.reasonDetails).toBeUndefined();
  });

  it('lets a platform role move a valuation between tenants deliberately', async () => {
    // Retenanting is a legitimate operator action; only company-scoped callers
    // lose it. After #1007/#1008 that tier is super_admin only, so the plain
    // `founder` cases above are the ones that matter.
    await controller.updateValuation(
      mkReq(SUPERADMIN, {
        params: { valuationId: VAL_ID },
        body: { companyId: ATTACKER_CO },
      }),
      mkRes()
    );

    expect(setOf().companyId).toBe(ATTACKER_CO);
  });

  it('#897 is not displaced: a cross-company caller is still refused', async () => {
    // The two fixes sit on adjacent lines, so the ownership gate must still be
    // doing its job after the strip was added.
    const res = mkRes();
    await controller.updateValuation(
      mkReq(ATTACKER, {
        params: { valuationId: VAL_ID },
        body: { companyId: ATTACKER_CO, notes: 'tampered' },
      }),
      res
    );

    expect(res.statusCode).toBe(404);
    expect(Valuation409A.updateOne).not.toHaveBeenCalled();
  });

  it('an approved valuation is still immutable', async () => {
    Valuation409A.findOne.mockResolvedValue(victimValuation); // status: 'approved'

    const res = mkRes();
    await controller.updateValuation(
      mkReq(OWNER, { params: { valuationId: VAL_ID }, body: { fairMarketValue: '1' } }),
      res
    );

    expect(res.statusCode).toBe(400);
    expect(Valuation409A.updateOne).not.toHaveBeenCalled();
  });
});
