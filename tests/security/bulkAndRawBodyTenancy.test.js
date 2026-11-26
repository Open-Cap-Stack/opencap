/**
 * Regression tests for #1199, #1201, #1204, #1123 and the live half of #1206.
 *
 * FOUR LIVE GAPS, ONE LATENT, AND A SEVERITY CORRECTION.
 *
 * These were filed separately but share a single structural property worth
 * naming, because it is now the sixth time it has appeared in this sweep:
 *
 *   #1199 and #1201 each run a CORRECT, WORKING ownership check and then hand
 *   the caller's raw body to the write.
 *
 * The check is not broken. `isDeniedAccess` (#1199) and `canModifyReport`
 * (#1201) both delegate to `isCompanyScopeSatisfied` and both answer
 * correctly. They answer "may you write this record" — yes — and never the
 * question the write actually poses, which is "may you change which company
 * owns it". A reviewer scanning for a missing check finds one present, and
 * moves on.
 *
 * #1199 is the sharpest version. It carries an explicit strip list:
 *
 *   delete updateData.createdBy;
 *   delete updateData.createdAt;
 *   delete updateData.modelId;
 *
 * Someone thought about which fields a caller must not rewrite, enumerated
 * three, and omitted the tenancy field. A deliberate-looking list that omits
 * the one field that matters reads as considered — the same property that made
 * #1178 hard to see, where #970's reasoning sat directly above the sibling
 * helper that still had the bug.
 *
 * SEVERITY CORRECTED DOWNWARD on half of #1206, AND THAT HALF IS NOW MOOT.
 * The report names `controllers/v1/shareClassController.js::bulkCreateShareClasses`
 * as live. It was not: `routes/v1/shareClassRoutes.js` requires
 * `controllers/shareClassController.js` — the NON-v1 file — so the entire v1
 * controller was unmounted and `bulkCreateShareClasses` had no route anywhere
 * in the tree, making it latent rather than exploitable.
 *
 * #1276 has since deleted that file as one of seven dead-code controller
 * twins, which is a strictly better fix than the scoping patch this suite
 * originally carried for it — hardened dead code still drifts and still
 * invites a future `require`. That patch is therefore dropped, and what the
 * suite asserts instead is that the file stays deleted and unreferenced.
 *
 * SEVERITY CORRECTED UPWARD on the other half. `bulkIndexDocuments` IS live,
 * and its exposure is wider than reported: the report quotes the route as
 * gated on `admin`, but `routes/v1/documentRoutes.js:78` gates it on
 * `['super_admin', 'admin', 'founder', 'manager', 'service_provider']`. The
 * handler's own `req.user?.role !== 'admin'` then narrows that to `admin`
 * alone — which is why the bare-string comparison is load-bearing here rather
 * than merely untidy. Post-#1007/#1008 `admin` is COMPANY-scoped, so the gate
 * admits every tenant's own admin to a query with `filter: {}`.
 *
 * The documentController case is also the clearest instance of a pattern the
 * other agent and I have been cataloguing: the file ALREADY imports
 * `isPlatformRole` and `resolveTargetCompanyId` (lines 18-20) and uses them
 * correctly in three other handlers (151, 253, 779). The fix was present in
 * the same file, four lines from the top, and this handler used a string
 * literal instead. Availability of the right helper is not adoption of it.
 *
 * WHAT IS NOT CLAIMED: these are code-level proofs driven through the real
 * handlers with the adapter mocked. I have no live cross-tenant exploit
 * against production for any of the five, and did not attempt one — the
 * write-side ones would require writing into a real customer's tenant, which
 * is out of bounds. The reachability facts (route gates, mounting) are read
 * from the route files and asserted here so they cannot silently drift.
 */

process.env.SKIP_DB_SETUP = 'true';

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..', '..');

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

// A scopeless token, requestable through a helper that defaults companyId to
// OWN. Passing a literal `undefined` to such a helper does NOT work — a
// default parameter fires on `undefined`, so the caller silently gets OWN and
// the "refuses a scopeless token" test asserts against a fully-scoped request.
// That is exactly how a test that looks like it proves fail-closed behaviour
// ends up proving nothing, so the intent gets its own name and the helpers
// below translate it to an absent companyId.
const SCOPELESS = Symbol('scopeless');
const scopeOf = (companyId) => (companyId === SCOPELESS ? undefined : companyId);

// Every spelling the platform's models read for tenancy. An inline
// `delete body.companyId` passes a single-alias test and leaves five doors
// open, so each is enumerated independently rather than as one case.
const ALIASES = [
  'companyId',
  'company_id',
  'ownerCompany',
  'ownerCompanyId',
  'ParentCompanyID',
  'parentCompanyId'
];

/* ------------------------------------------------------------------ *
 * #1199 — fundraiseModelController.updateModel
 * ------------------------------------------------------------------ */

describe('#1199 updateModel does not let the caller reassign the model', () => {
  let FundraisingModel;
  let controller;

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../models/FundraisingModel', () => ({
      findOne: jest.fn(),
      updateOne: jest.fn()
    }));

    FundraisingModel = require('../../models/FundraisingModel');
    controller = require('../../controllers/fundraiseModelController');
  });

  const req = (body, role = 'founder') => ({
    params: { id: 'FM-1' },
    body,
    query: {},
    user: { userId: 'u-1', role, companyId: OWN }
  });

  const seedOwnModel = () => {
    FundraisingModel.findOne
      .mockResolvedValueOnce({ modelId: 'FM-1', companyId: OWN, status: 'draft' })
      .mockResolvedValue({ modelId: 'FM-1', companyId: OWN, status: 'draft' });
    FundraisingModel.updateOne.mockResolvedValue({ modifiedCount: 1 });
  };

  it.each(ALIASES)('refuses to persist a caller-supplied %s', async (alias) => {
    // The refusal assertion comes first, deliberately: a suite that only
    // proves the happy path still passes against the vulnerable code.
    seedOwnModel();

    await controller.updateModel(req({ name: 'Series A', [alias]: VICTIM }), makeRes());

    expect(FundraisingModel.updateOne).toHaveBeenCalled();
    const written = FundraisingModel.updateOne.mock.calls[0][1].$set;
    expect(written[alias]).toBeUndefined();
    // And the victim id must not have reached the write under ANY key.
    expect(JSON.stringify(written)).not.toContain(VICTIM);
  });

  it('still persists the legitimate fields — the handler must keep working', () => {
    // #1007 broke SPV lifecycle transitions by failing closed on everything.
    // The positive case is asserted for every fix in this file.
    seedOwnModel();

    return controller.updateModel(req({ name: 'Series A', notes: 'hello' }), makeRes())
      .then(() => {
        const written = FundraisingModel.updateOne.mock.calls[0][1].$set;
        expect(written.name).toBe('Series A');
        expect(written.notes).toBe('hello');
        expect(written.status).toBe('draft');
        expect(written.updatedBy).toBe('u-1');
      });
  });

  it('keeps the pre-existing strip list working (createdBy/createdAt/modelId)', async () => {
    // The three fields someone DID think to strip. A fix that replaced the
    // delete block with a helper call could silently drop them.
    seedOwnModel();

    await controller.updateModel(
      req({ createdBy: 'attacker', createdAt: '1999-01-01', modelId: 'FM-OTHER' }),
      makeRes()
    );

    const written = FundraisingModel.updateOne.mock.calls[0][1].$set;
    expect(written.createdBy).toBeUndefined();
    expect(written.createdAt).toBeUndefined();
    expect(written.modelId).toBeUndefined();
  });

  it('still refuses another company\'s model outright', async () => {
    // The ownership check was never the broken part; asserted so this fix
    // cannot be read as having replaced it.
    FundraisingModel.findOne.mockResolvedValue({
      modelId: 'FM-1',
      companyId: VICTIM,
      status: 'draft'
    });

    const res = makeRes();
    await controller.updateModel(req({ name: 'x' }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(FundraisingModel.updateOne).not.toHaveBeenCalled();
  });

  it('lets a platform role retarget deliberately', async () => {
    // stripTenancyFields exempts platform roles by design — super_admin
    // genuinely may move a record. Asserted so the strip is not mistaken for
    // an unconditional ban.
    seedOwnModel();

    await controller.updateModel(req({ companyId: VICTIM }, 'super_admin'), makeRes());

    const written = FundraisingModel.updateOne.mock.calls[0][1].$set;
    expect(written.companyId).toBe(VICTIM);
  });
});

/* ------------------------------------------------------------------ *
 * #1201 — customReportController.updateCustomReport
 * ------------------------------------------------------------------ */

describe('#1201 updateCustomReport does not let the caller reassign the report', () => {
  let CustomReport;
  let controller;

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../models/CustomReport', () => ({
      findOne: jest.fn(),
      updateOne: jest.fn()
    }));
    jest.doMock('../../services/queryBuilderService', () => ({
      validateReportConfig: jest.fn().mockResolvedValue({ isValid: true, errors: [] })
    }));
    jest.doMock('../../services/zeroDbService', () => ({
      updateRows: jest.fn().mockResolvedValue({})
    }));

    CustomReport = require('../../models/CustomReport');
    controller = require('../../controllers/customReportController');
  });

  const req = (body, role = 'founder') => ({
    params: { id: 'CR-1' },
    body,
    query: {},
    user: { userId: 'u-1', role, companyId: OWN }
  });

  const seedOwnReport = () => {
    const report = {
      reportId: 'CR-1',
      companyId: OWN,
      createdBy: 'u-1',
      name: 'Q1',
      dataSources: [],
      fields: [],
      status: 'active'
    };
    CustomReport.findOne.mockResolvedValue({ ...report });
    CustomReport.updateOne.mockResolvedValue({ modifiedCount: 1 });
    return report;
  };

  it.each(ALIASES)('refuses to persist a caller-supplied %s', async (alias) => {
    seedOwnReport();

    await controller.updateCustomReport(req({ name: 'Q2', [alias]: VICTIM }), makeRes(), jest.fn());

    expect(CustomReport.updateOne).toHaveBeenCalled();
    const written = CustomReport.updateOne.mock.calls[0][1];
    expect(written[alias]).toBeUndefined();
    expect(JSON.stringify(written)).not.toContain(VICTIM);
  });

  it('still persists the legitimate update', async () => {
    seedOwnReport();

    const res = makeRes();
    await controller.updateCustomReport(req({ name: 'Q2' }), res, jest.fn());

    expect(CustomReport.updateOne.mock.calls[0][1].name).toBe('Q2');
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('still refuses a report belonging to another company', async () => {
    CustomReport.findOne.mockResolvedValue({
      reportId: 'CR-1',
      companyId: VICTIM,
      createdBy: 'u-1'
    });

    const res = makeRes();
    await controller.updateCustomReport(req({ name: 'x' }), res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(CustomReport.updateOne).not.toHaveBeenCalled();
  });

  it('refuses a report in the same company created by someone else', async () => {
    // canModifyReport requires creator-or-platform; the strip must not have
    // loosened that second condition.
    CustomReport.findOne.mockResolvedValue({
      reportId: 'CR-1',
      companyId: OWN,
      createdBy: 'someone-else'
    });

    const res = makeRes();
    await controller.updateCustomReport(req({ name: 'x' }), res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('runs config validation before writing anything', async () => {
    // An invalid config must still 400 ahead of the write, so the strip did
    // not get inserted above the validation gate.
    jest.resetModules();
    jest.doMock('../../models/CustomReport', () => ({
      findOne: jest.fn().mockResolvedValue({ reportId: 'CR-1', companyId: OWN, createdBy: 'u-1' }),
      updateOne: jest.fn()
    }));
    jest.doMock('../../services/queryBuilderService', () => ({
      validateReportConfig: jest.fn().mockResolvedValue({ isValid: false, errors: ['bad'] })
    }));
    jest.doMock('../../services/zeroDbService', () => ({ updateRows: jest.fn() }));

    const CR = require('../../models/CustomReport');
    const c = require('../../controllers/customReportController');

    const res = makeRes();
    await c.updateCustomReport(req({ name: 'x' }), res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(CR.updateOne).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ *
 * #1204 — securityIssuanceController state-filing handlers
 * ------------------------------------------------------------------ */

describe('#1204 state-filing handlers authorize before writing', () => {
  let zerodbService;
  let controller;

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../services/zerodbService', () => ({
      queryTable: jest.fn(),
      updateRows: jest.fn().mockResolvedValue({ modified_count: 1, rows: [{}] }),
      insertRows: jest.fn().mockResolvedValue({ rows: [{}] }),
      deleteRows: jest.fn().mockResolvedValue({ deleted_count: 1 })
    }));

    zerodbService = require('../../services/zerodbService');
    controller = require('../../controllers/securityIssuanceController');
  });

  // resolveIssuanceRowId tries row_id, then id, then issuanceId. Returning the
  // record on the first probe is enough.
  const seedIssuance = (companyId, stateFilings = []) => {
    zerodbService.queryTable.mockResolvedValue({
      rows: [{ row_id: 'ROW-1', issuanceId: 'SI-1', companyId, stateFilings }]
    });
  };

  const req = (role = 'founder', companyId = OWN, extra = {}) => ({
    params: { id: 'SI-1', ...(extra.params || {}) },
    body: extra.body || { stateCode: 'CA' },
    query: {},
    user: { userId: 'u-1', role, companyId: scopeOf(companyId) }
  });

  describe('addStateFiling', () => {
    it("refuses to append a filing to another company's issuance", async () => {
      seedIssuance(VICTIM);

      const res = makeRes();
      await controller.addStateFiling(req(), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('still appends to an issuance in the caller\'s own company', async () => {
      seedIssuance(OWN, [{ stateCode: 'NY' }]);

      const res = makeRes();
      await controller.addStateFiling(req(), res);

      expect(res.status).toHaveBeenCalledWith(200);
      const written = zerodbService.updateRows.mock.calls[0][1].update;
      expect(written.stateFilings).toHaveLength(2);
      expect(written.stateFilings[1].stateCode).toBe('CA');
    });

    it('refuses a scopeless token rather than letting it through', async () => {
      // #970: tenancy that cannot be established is DENIED, not assumed.
      seedIssuance(OWN);

      const res = makeRes();
      await controller.addStateFiling(req('founder', SCOPELESS), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('still validates the state code ahead of the write', async () => {
      seedIssuance(OWN);

      const res = makeRes();
      await controller.addStateFiling(req('founder', OWN, { body: { stateCode: 'ZZ' } }), res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('still 404s a nonexistent issuance', async () => {
      zerodbService.queryTable.mockResolvedValue({ rows: [] });

      const res = makeRes();
      await controller.addStateFiling(req(), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('updateStateFiling', () => {
    it("refuses to modify a filing on another company's issuance", async () => {
      seedIssuance(VICTIM, [{ stateCode: 'CA', status: 'pending' }]);

      const res = makeRes();
      await controller.updateStateFiling(
        req('founder', OWN, { params: { stateCode: 'CA' }, body: { status: 'filed' } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('still updates a filing in the caller\'s own company', async () => {
      seedIssuance(OWN, [{ stateCode: 'CA', status: 'pending' }]);

      const res = makeRes();
      await controller.updateStateFiling(
        req('founder', OWN, { params: { stateCode: 'CA' }, body: { status: 'filed' } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      const written = zerodbService.updateRows.mock.calls[0][1].update;
      expect(written.stateFilings[0].status).toBe('filed');
    });

    it('authorizes BEFORE reporting whether the filing exists', async () => {
      // Anti-enumeration: a cross-tenant caller must not learn which state
      // filings another company has by distinguishing 404 from 403.
      seedIssuance(VICTIM, [{ stateCode: 'CA' }]);

      const res = makeRes();
      await controller.updateStateFiling(
        req('founder', OWN, { params: { stateCode: 'WY' }, body: {} }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.status).not.toHaveBeenCalledWith(404);
    });
  });

  it('every resolveIssuanceRowId call site is followed by an ownership check', () => {
    // #876 fixed update/delete; these two were the remaining call sites of
    // resolveIssuanceRowId. Counted from source so a fifth call site added
    // later without a check breaks this test.
    //
    // The invariant is "every resolve is covered", NOT "the counts are equal".
    // My first version asserted equality and was wrong: getSecurityIssuanceById
    // authorizes a record it obtained a different way (results[0]), so there
    // are legitimately MORE checks than resolver calls. An assertion that is
    // merely tighter than the truth fails on correct code — the same mistake
    // as the structural test that flagged a role-gated params fallback.
    const src = fs.readFileSync(
      path.join(ROOT, 'controllers', 'securityIssuanceController.js'),
      'utf8'
    );
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    // Anti-vacuity: the stripper must not have blanked the file.
    expect(stripped).toContain('resolveIssuanceRowId');

    const resolveCalls = (stripped.match(/await resolveIssuanceRowId\(/g) || []).length;
    const assertCalls = (stripped.match(/assertIssuanceOwnership\(req, res,/g) || []).length;

    expect(resolveCalls).toBe(4);
    expect(assertCalls).toBeGreaterThanOrEqual(resolveCalls);
  });
});

/* ------------------------------------------------------------------ *
 * #1123 — Notification.markNotificationsRead
 * ------------------------------------------------------------------ */

describe('#1123 markNotificationsRead is tenant-scoped', () => {
  let databaseAdapter;
  let controller;

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn().mockResolvedValue([]),
      findById: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ modifiedCount: 3 }),
      findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
      findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
      create: jest.fn((m, d) => Promise.resolve(d)),
      count: jest.fn().mockResolvedValue(0)
    }));

    databaseAdapter = require('../../services/databaseAdapter');
    controller = require('../../controllers/Notification');
  });

  const req = (body, role = 'manager', companyId = OWN) => ({
    params: {},
    body,
    query: {},
    user: { userId: 'u-1', _id: 'u-1', role, companyId: scopeOf(companyId) }
  });

  describe('the markAll branch', () => {
    it('does NOT mark the whole platform read when companyId is omitted', async () => {
      // The original filter was `{ isRead: false }` with nothing else — one
      // call marked every unread notification at every tenant. #1033's lesson
      // in a different disguise: an absent filter key matches everybody.
      const res = makeRes();
      await controller.markNotificationsRead(req({ markAll: true }), res);

      expect(databaseAdapter.update).toHaveBeenCalled();
      const filter = databaseAdapter.update.mock.calls[0][1];
      expect(filter.companyId).toBe(OWN);
    });

    it("ignores a caller-supplied companyId naming another tenant", async () => {
      const res = makeRes();
      await controller.markNotificationsRead(req({ markAll: true, companyId: VICTIM }), res);

      if (databaseAdapter.update.mock.calls.length) {
        const filter = databaseAdapter.update.mock.calls[0][1];
        expect(filter.companyId).not.toBe(VICTIM);
      } else {
        // Refusing outright is also correct.
        expect(res.status).toHaveBeenCalledWith(403);
      }
    });

    it('refuses a scopeless token rather than writing unscoped', async () => {
      const res = makeRes();
      await controller.markNotificationsRead(req({ markAll: true }, 'manager', SCOPELESS), res);

      expect(databaseAdapter.update).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('still marks the caller\'s own company read', async () => {
      const res = makeRes();
      await controller.markNotificationsRead(req({ markAll: true }), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(databaseAdapter.update).toHaveBeenCalled();
    });

    it('lets a platform role target a named company deliberately', async () => {
      const res = makeRes();
      await controller.markNotificationsRead(
        req({ markAll: true, companyId: VICTIM }, 'super_admin', 'COMP-PLATFORM'),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      const filter = databaseAdapter.update.mock.calls[0][1];
      expect(filter.companyId).toBe(VICTIM);
    });
  });

  describe('the notificationIds branch', () => {
    it("refuses another company's notification id", async () => {
      databaseAdapter.findById.mockResolvedValue({
        _id: 'N-1',
        companyId: VICTIM,
        isRead: false
      });

      const res = makeRes();
      await controller.markNotificationsRead(req({ notificationIds: ['N-1'] }), res);

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('still marks the caller\'s own notification read', async () => {
      databaseAdapter.findById.mockResolvedValue({ _id: 'N-1', companyId: OWN, isRead: false });

      const res = makeRes();
      await controller.markNotificationsRead(req({ notificationIds: ['N-1'] }), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Notification',
        'N-1',
        expect.objectContaining({ isRead: true }),
        expect.anything()
      );
    });

    it('updates only the owned ids in a mixed batch', async () => {
      // The realistic attack: bury one foreign id among legitimate ones and
      // rely on the handler processing the array wholesale.
      databaseAdapter.findById.mockImplementation((_m, id) =>
        Promise.resolve({
          _id: id,
          companyId: id === 'N-FOREIGN' ? VICTIM : OWN,
          isRead: false
        })
      );

      const res = makeRes();
      await controller.markNotificationsRead(
        req({ notificationIds: ['N-1', 'N-FOREIGN', 'N-2'] }),
        res
      );

      const touched = databaseAdapter.findByIdAndUpdate.mock.calls.map((c) => c[1]);
      expect(touched).toEqual(expect.arrayContaining(['N-1', 'N-2']));
      expect(touched).not.toContain('N-FOREIGN');
    });

    it('does not count unowned ids toward updatedCount', async () => {
      // The reported count is the only signal the caller gets back, so it
      // must not reveal that a foreign id existed.
      databaseAdapter.findById.mockImplementation((_m, id) =>
        Promise.resolve({ _id: id, companyId: id === 'N-FOREIGN' ? VICTIM : OWN })
      );

      const res = makeRes();
      await controller.markNotificationsRead(
        req({ notificationIds: ['N-1', 'N-FOREIGN'] }),
        res
      );

      expect(res.json.mock.calls[0][0].updatedCount).toBe(1);
    });

    it('skips an id that does not resolve at all', async () => {
      databaseAdapter.findById.mockResolvedValue(null);

      const res = makeRes();
      await controller.markNotificationsRead(req({ notificationIds: ['N-GONE'] }), res);

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(res.json.mock.calls[0][0].updatedCount).toBe(0);
    });

    it('still 400s when neither markAll nor notificationIds is given', async () => {
      const res = makeRes();
      await controller.markNotificationsRead(req({}), res);

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });
});

/* ------------------------------------------------------------------ *
 * #1206 — bulk handlers
 * ------------------------------------------------------------------ */

describe('#1206 bulkIndexDocuments is gated on a platform role and scoped', () => {
  let zerodbService;
  let vectorService;
  let controller;

  beforeEach(() => {
    jest.resetModules();

    jest.doMock('../../services/zerodbService', () => ({
      queryTable: jest.fn().mockResolvedValue({ rows: [] }),
      updateRows: jest.fn().mockResolvedValue({ modified_count: 1 }),
      insertRows: jest.fn().mockResolvedValue({ rows: [{}] }),
      deleteRows: jest.fn().mockResolvedValue({ deleted_count: 1 })
    }));
    jest.doMock('../../services/vectorService', () => ({
      indexDocument: jest.fn().mockResolvedValue({}),
      searchDocuments: jest.fn().mockResolvedValue([])
    }));

    zerodbService = require('../../services/zerodbService');
    vectorService = require('../../services/vectorService');
    controller = require('../../controllers/documentController');
  });

  // No default for companyId in this block: every call site states the
  // company, so an omitted argument reads as scopeless with nothing to
  // misinterpret. See the SCOPELESS note at the top of the file for why the
  // `= OWN` default the other blocks keep needs a sentinel to work around.
  const req = (role, companyId) => ({
    params: {},
    body: {},
    query: {},
    user: { userId: 'u-1', role, companyId }
  });

  const seedDocs = () => {
    zerodbService.queryTable.mockResolvedValue({
      rows: [
        { id: 'D-1', companyId: OWN, title: 'ours', content: 'x', status: 'active' },
        { id: 'D-2', companyId: VICTIM, title: 'theirs', content: 'y', status: 'active' }
      ]
    });
  };

  it("does not index another tenant's documents for a company-scoped admin", async () => {
    // The core failure: `filter: {}` fetched up to 1000 documents
    // platform-wide and handed each one's CONTENT to the embedding service.
    seedDocs();

    const res = makeRes();
    await controller.bulkIndexDocuments(req('admin', OWN), res);

    const indexedTitles = vectorService.indexDocument.mock.calls.map((c) => c[0].title);
    expect(indexedTitles).not.toContain('theirs');
  });

  it('scopes the query itself rather than filtering after the fetch', async () => {
    // Post-fetch filtering would still have pulled other tenants' content
    // into this process. The constraint has to be in the query.
    seedDocs();

    await controller.bulkIndexDocuments(req('admin', OWN), makeRes());

    expect(zerodbService.queryTable).toHaveBeenCalled();
    const opts = zerodbService.queryTable.mock.calls[0][1];
    expect(opts.filter).toBeDefined();
    expect(Object.keys(opts.filter).length).toBeGreaterThan(0);
  });

  it('still indexes the caller\'s own documents', async () => {
    seedDocs();

    const res = makeRes();
    await controller.bulkIndexDocuments(req('admin', OWN), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const titles = vectorService.indexDocument.mock.calls.map((c) => c[0].title);
    expect(titles).toContain('ours');
  });

  it('refuses a scopeless non-platform token', async () => {
    seedDocs();

    const res = makeRes();
    await controller.bulkIndexDocuments(req('admin'), res);

    expect(vectorService.indexDocument).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('lets a platform role index its own company without being confined to it', async () => {
    // The legitimate platform-maintenance job keeps working, for super_admin
    // only. Note what is and is not asserted: a super_admin carrying a
    // companyId gets resolveTargetCompanyId's answer, which is that company —
    // so this call is SCOPED, and indexes 'ours' and not 'theirs'.
    //
    // That is deliberate, not a gap. #1007/#1008 established that a platform
    // role may *name* a target company; it does not mean every platform call
    // silently becomes platform-wide. A super_admin who wants the whole
    // platform reindexed does it with no company on the token (asserted in
    // the next test), which is the one caller for whom a scopeless token is
    // an instruction rather than a failure.
    seedDocs();

    const res = makeRes();
    await controller.bulkIndexDocuments(req('super_admin', OWN), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const titles = vectorService.indexDocument.mock.calls.map((c) => c[0].title);
    expect(titles).toContain('ours');
    expect(titles).not.toContain('theirs');
  });

  it('lets a scopeless platform role index across tenants deliberately', async () => {
    // The platform-wide reindex: super_admin with no company scope. This is
    // the single case where an absent companyId must NOT 403, and it is the
    // reason the guard tests isPlatformRole before refusing.
    seedDocs();

    const res = makeRes();
    await controller.bulkIndexDocuments(req('super_admin'), res);

    expect(res.status).toHaveBeenCalledWith(200);
    const titles = vectorService.indexDocument.mock.calls.map((c) => c[0].title);
    expect(titles).toEqual(expect.arrayContaining(['ours', 'theirs']));
  });

  it('no longer decides bulkIndexDocuments on a bare role string', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'controllers', 'documentController.js'), 'utf8');

    // Scoped to THIS handler's body, not the whole file. Two other bare
    // `role === 'admin'` comparisons remain in documentController and are out
    // of #1206's scope: one at the company-tier access helper is correct and
    // deliberate (#1007's lesson — narrowing a role out of the platform tier
    // must not strip the company-tier access it legitimately had), and the
    // other is in a permissions-display block. A whole-file assertion here
    // would either fail on unrelated correct code or pressure a future author
    // into "fixing" a line this PR never examined.
    // Bound the slice at the next TOP-LEVEL declaration of any kind, not just
    // the next `exports.`. documentController declares plain
    // `async function authenticateDownloadToken` between this handler and the
    // next export, so an `\nexports.` search overshoots by ~280 lines and
    // drags in unrelated handlers — which is how this assertion first failed
    // on correct code it was never meant to read.
    const start = src.indexOf('exports.bulkIndexDocuments');
    expect(start).toBeGreaterThan(-1);
    const rest = src.slice(start + 1);
    const nextDecl = rest.search(/\n(?:exports\.|async function |function |const |class )/);
    const body = rest.slice(0, nextDecl === -1 ? rest.length : nextDecl);

    const stripped = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    // Anti-vacuity: the slice and the comment stripper must leave real code.
    expect(stripped).toContain('bulkIndexDocuments');
    expect(stripped).toContain('resolveTargetCompanyId');

    expect(stripped).not.toMatch(/role\s*!==\s*['"]admin['"]/);
    expect(stripped).not.toMatch(/role\s*===\s*['"]admin['"]/);
  });
});

describe('#1206 bulkCreateShareClasses — resolved by deletion, not by patching', () => {
  // SUPERSEDED, AND BY A BETTER FIX THAN THE ONE THIS SUITE ORIGINALLY HELD.
  //
  // This block used to drive `controllers/v1/shareClassController.js` through
  // a per-item strip-then-force scoping fix. That was the right diagnosis and
  // the wrong remedy. The analysis at the top of this file established the
  // file was UNMOUNTED — routes/v1/shareClassRoutes.js requires the non-v1
  // controller — so the vulnerability was latent, reachable by nobody.
  //
  // #1276 then deleted the file outright as one of seven dead-code controller
  // twins. Deleting dead code beats hardening dead code: a hardened twin
  // still drifts out of sync with the live controller, and still invites a
  // future `require` that mounts a stale copy. So main's fix is kept and this
  // PR's patch to that file is dropped rather than forced through — a
  // hardened-but-dead file would have been a regression against a strictly
  // better fix.
  //
  // What remains worth asserting is that the file STAYS gone. Deletion only
  // works if nobody restores it, and a restored copy would carry the original
  // unscoped `insertMany(req.body)` back with it.
  it('stays deleted — a restored twin would bring the unscoped write back', () => {
    expect(fs.existsSync(path.join(ROOT, 'controllers', 'v1', 'shareClassController.js'))).toBe(
      false
    );
  });

  it('is referenced by no route anywhere in the tree', () => {
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) {
          if (fs.readFileSync(full, 'utf8').includes('v1/shareClassController')) {
            offenders.push(path.relative(ROOT, full));
          }
        }
      }
    };
    walk(path.join(ROOT, 'routes'));

    expect(offenders).toEqual([]);
  });

  it('the live share-class controller is the one the v1 route mounts', () => {
    // Anti-vacuity for the two assertions above: both would also pass if the
    // route file itself had vanished. It has not, and it mounts the live
    // controller — so "the twin is gone" means the twin specifically, not the
    // whole feature.
    const routeSrc = fs.readFileSync(
      path.join(ROOT, 'routes', 'v1', 'shareClassRoutes.js'),
      'utf8'
    );
    expect(routeSrc).toContain("require('../../controllers/shareClassController')");
    expect(fs.existsSync(path.join(ROOT, 'controllers', 'shareClassController.js'))).toBe(true);
  });
});

/* ------------------------------------------------------------------ *
 * Hygiene
 * ------------------------------------------------------------------ */

describe('edited files stay greppable', () => {
  // A NUL byte in kycController.js made git classify it as binary and hid it
  // from every grep in the repo, including another agent's role-literal
  // sweep. Cheap to assert, so it is asserted on every file this PR touches.
  // controllers/v1/shareClassController.js is deliberately absent from both
  // lists: #1276 deleted it, and its continued absence is asserted above.
  const TOUCHED = [
    ['controllers/fundraiseModelController.js'],
    ['controllers/customReportController.js'],
    ['controllers/securityIssuanceController.js'],
    ['controllers/Notification.js'],
    ['controllers/documentController.js']
  ];

  it.each(TOUCHED)('%s contains no NUL byte', (rel) => {
    expect(fs.readFileSync(path.join(ROOT, rel)).includes(0)).toBe(false);
  });

  it.each(TOUCHED)('%s still loads', (rel) => {
    expect(() => require(path.join(ROOT, rel))).not.toThrow();
  });
});
