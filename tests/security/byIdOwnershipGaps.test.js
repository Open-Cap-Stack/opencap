'use strict';

/**
 * Issues #913, #939, #915, #1257 — by-ID handlers that acted on a record
 * without first establishing whose record it was.
 *
 * #914 (the document folder handlers) was the fourth member of this set and is
 * fixed separately in PR #1297, which goes further than this change did: it
 * also authorizes the DESTINATION parent on a re-parent (owning the folder you
 * move says nothing about owning where you move it) and strips tenancy from the
 * update payload. Its coverage lives in
 * tests/security/documentFolderOwnership.test.js, so the folder cases are not
 * duplicated here.
 *
 * WHAT THESE FIVE ISSUES SHARE
 *
 * Every one of them is a handler reached by `/:id`, where the id names a row in
 * a shared multi-tenant table, and the handler either
 *
 *   (a) fetched the row and then used it with no company comparison, or
 *   (b) did not fetch the row AT ALL and wrote straight to the route param, or
 *   (c) compared the company only for callers whose role was not 'admin'.
 *
 * (b) is the sharpest of the three and the easiest to miss in review, because
 * the handler body contains no ownership code to critique — there is nothing on
 * the page to be wrong. `databaseAdapter.findByIdAndUpdate('X', req.params.id,
 * req.body)` reads as complete. Three handlers in this change are of that
 * shape: updateFundraisingRound, deleteFundraisingRound, and equityGrant's
 * updateGrantStatus.
 *
 * (c) is #915/#1257's shape and is covered in detail in
 * middleware/spvAccessMiddleware.js and in the #1081 ledger. In short: `admin`
 * is company-scoped since #1007/#1008, so gating the company comparison on
 * `role !== 'admin'` means any company's own admin crossed every boundary.
 *
 * WHY THESE ASSERTIONS ARE WRITTEN THE WAY THEY ARE
 *
 * Each cross-tenant case asserts BOTH that the response is 403/404 AND that the
 * mutating adapter call never happened. The status code alone is not enough for
 * the (b) handlers: a handler that writes and then returns 403 has still
 * written. `expect(...).not.toHaveBeenCalled()` is the assertion that actually
 * distinguishes the fix from a cosmetic one, and it is the assertion that fails
 * against the pre-fix code.
 *
 * Every test here was confirmed to FAIL against the pre-fix controllers (the
 * mutation assertions fail because the write went through; the read assertions
 * fail with 200 and another company's body) and to pass after.
 */

const httpMocks = require('node-mocks-http');

jest.mock('../../services/databaseAdapter');
jest.mock('../../models/SPV', () => ({
  findBySPVID: jest.fn(),
  findById: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
}));
jest.mock('../../models/SPVDocument', () => ({
  findBySPV: jest.fn().mockResolvedValue([]),
  create: jest.fn(),
  findById: jest.fn(),
  delete: jest.fn(),
}));
jest.mock('../../models/SPVTimeline', () => ({
  findBySPV: jest.fn().mockResolvedValue([]),
  create: jest.fn().mockResolvedValue({}),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const SPV = require('../../models/SPV');

const equityGrantController = require('../../controllers/equityGrantController');
const fundraisingRoundController = require('../../controllers/fundraisingRoundController');
const spvDocumentController = require('../../controllers/SPVDocument');
const spvTimelineController = require('../../controllers/SPVTimeline');

/** The caller in every test below: a founder at MINE, never a platform role. */
const CALLER = { userId: 'user_mine', companyId: 'company-mine', role: 'founder' };

/**
 * The attacker in the #915/#1257 cases: an `admin`, which is the whole point.
 * `admin` is company-scoped since #1007/#1008, so this user is an ordinary
 * tenant with no right to cross a boundary — the pre-fix code treated the role
 * string as a platform grant and skipped the company comparison for it.
 */
const COMPANY_SCOPED_ADMIN = { userId: 'user_admin', companyId: 'company-mine', role: 'admin' };

const mkReq = (user, over = {}) => {
  const req = httpMocks.createRequest(over);
  req.user = user;
  return req;
};
const body = (res) => JSON.parse(res._getData() || '{}');

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Issue #913 — equityGrantController
// ---------------------------------------------------------------------------
describe('Issue #913 — equity grant by-ID handlers', () => {
  const THEIRS = {
    _id: 'grant_theirs',
    row_id: 'grant_theirs',
    grantId: 'GRANT-THEIRS',
    companyId: 'company-theirs',
    status: 'active',
    numberOfShares: 10000,
    exercisedShares: 0,
    vestingSchedule: { startDate: '2020-01-01', cliffMonths: 12, durationMonths: 48 },
  };

  it('updateGrantStatus refuses another company\'s grant AND does not write', async () => {
    // The worst of the five: pre-fix this went straight to findByIdAndUpdate
    // with no read, so it could approve, activate or CANCEL a live equity
    // instrument belonging to another company. `cancelled` additionally writes
    // a cancellationDate and reason onto it.
    databaseAdapter.findById.mockResolvedValue(THEIRS);
    const req = mkReq(CALLER, { params: { id: 'grant_theirs' }, body: { status: 'cancelled', cancellationReason: 'x' } });
    const res = httpMocks.createResponse();

    await equityGrantController.updateGrantStatus(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('exerciseGrant refuses another company\'s grant AND does not mutate the cap table', async () => {
    // Exercising writes exercisedShares and an exercise record, so this is a
    // cap-table mutation rather than a status flag.
    databaseAdapter.findById.mockResolvedValue(THEIRS);
    const req = mkReq(CALLER, { params: { id: 'grant_theirs' }, body: { sharesToExercise: 2500, exercisePrice: 5 } });
    const res = httpMocks.createResponse();

    await equityGrantController.exerciseGrant(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('getVestingSchedule does not disclose another company\'s grant', async () => {
    databaseAdapter.findById.mockResolvedValue(THEIRS);
    const req = mkReq(CALLER, { params: { id: 'grant_theirs' }, query: {} });
    const res = httpMocks.createResponse();

    await equityGrantController.getVestingSchedule(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('calculateEquityValue does not disclose another company\'s grant', async () => {
    databaseAdapter.findById.mockResolvedValue(THEIRS);
    // currentPrice is read from the query string, and the handler validates it
    // BEFORE resolving the grant — so it has to be present here, or the 400
    // short-circuit would mask whether the ownership check runs at all.
    const req = mkReq(CALLER, { params: { id: 'grant_theirs' }, query: { currentPrice: '12' } });
    const res = httpMocks.createResponse();

    await equityGrantController.calculateEquityValue(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('getGrantsByEmployee puts the company in the query, not just the employee id', async () => {
    // A list, not a record, so the company belongs in the query. Pre-fix the
    // filter was `{ employeeId }` alone, so any caller the route admits could
    // list another company's grants for an employee id they guessed.
    databaseAdapter.find.mockResolvedValue([]);
    const req = mkReq(CALLER, { params: { employeeId: 'EMP-001' } });
    const res = httpMocks.createResponse();

    await equityGrantController.getGrantsByEmployee(req, res);

    expect(databaseAdapter.find).toHaveBeenCalledWith('EquityGrant', {
      employeeId: 'EMP-001',
      companyId: 'company-mine',
    });
  });

  it('getGrantsByEmployee re-filters the rows ZeroDB returns (#979 substring match)', async () => {
    // ZeroDB substring-matches string fields, so a query term is a filter
    // hint and not a guarantee. #979's lesson: assert after the read too.
    databaseAdapter.find.mockResolvedValue([
      { grantId: 'G1', employeeId: 'EMP-001', companyId: 'company-mine' },
      { grantId: 'G2', employeeId: 'EMP-001', companyId: 'company-mine-extended' },
    ]);
    const req = mkReq(CALLER, { params: { employeeId: 'EMP-001' } });
    const res = httpMocks.createResponse();

    await equityGrantController.getGrantsByEmployee(req, res);

    expect(body(res).map((g) => g.grantId)).toEqual(['G1']);
  });

  it('a scopeless caller gets nothing rather than every company (#834)', async () => {
    const req = mkReq({ userId: 'u', role: 'founder' }, { params: { employeeId: 'EMP-001' } });
    const res = httpMocks.createResponse();

    await equityGrantController.getGrantsByEmployee(req, res);

    expect(body(res)).toEqual([]);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('still serves the caller\'s OWN grant, so the fix is not a blanket deny', async () => {
    // Anti-vacuity. A check that refuses everything passes every negative test
    // above while breaking the feature.
    databaseAdapter.findById.mockResolvedValue({ ...THEIRS, companyId: 'company-mine' });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...THEIRS, companyId: 'company-mine', status: 'approved' });
    const req = mkReq(CALLER, { params: { id: 'grant_mine' }, body: { status: 'approved' } });
    const res = httpMocks.createResponse();

    await equityGrantController.updateGrantStatus(req, res);

    expect(res.statusCode).toBe(200);
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Issue #939 — fundraisingRoundController
// ---------------------------------------------------------------------------
describe('Issue #939 — fundraising round by-ID handlers', () => {
  const THEIRS = {
    _id: 'round_theirs',
    row_id: 'round_theirs',
    companyId: 'company-theirs',
    RoundID: 'FR-THEIRS',
    RoundName: 'Series B',
    TargetAmount: 25000000,
  };

  it('getFundraisingRoundById does not disclose another company\'s round', async () => {
    databaseAdapter.findById.mockResolvedValue(THEIRS);
    const req = mkReq(CALLER, { params: { id: 'round_theirs' } });
    const res = httpMocks.createResponse();

    await fundraisingRoundController.getFundraisingRoundById(req, res);

    expect(res.statusCode).toBe(403);
    expect(res._getData()).not.toContain('25000000');
  });

  it('updateFundraisingRound refuses AND does not rewrite another company\'s terms', async () => {
    // A round carries the raise amount, valuation and close date, so a
    // cross-tenant write here rewrites the terms of someone else's raise.
    databaseAdapter.findById.mockResolvedValue(THEIRS);
    const req = mkReq(CALLER, { params: { id: 'round_theirs' }, body: { TargetAmount: 1 } });
    const res = httpMocks.createResponse();

    await fundraisingRoundController.updateFundraisingRound(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('deleteFundraisingRound refuses AND does not delete', async () => {
    databaseAdapter.findById.mockResolvedValue(THEIRS);
    const req = mkReq(CALLER, { params: { id: 'round_theirs' } });
    const res = httpMocks.createResponse();

    await fundraisingRoundController.deleteFundraisingRound(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('updateFundraisingRound strips tenancy from the body (#1170 shape)', async () => {
    // The ownership check answers "may this caller edit this round?", not "may
    // they change which company owns it?". Those are different questions and
    // the second needs stripTenancyFields.
    const mine = { ...THEIRS, companyId: 'company-mine' };
    databaseAdapter.findById.mockResolvedValue(mine);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(mine);
    const req = mkReq(CALLER, {
      params: { id: 'round_mine' },
      body: { RoundName: 'Series A-1', companyId: 'company-theirs', ParentCompanyID: 'company-theirs' },
    });
    const res = httpMocks.createResponse();

    await fundraisingRoundController.updateFundraisingRound(req, res);

    expect(res.statusCode).toBe(200);
    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload.companyId).toBeUndefined();
    expect(payload.ParentCompanyID).toBeUndefined();
    expect(payload.RoundName).toBe('Series A-1');
  });

  it('createFundraisingRound refuses a scopeless caller naming a company (#1203)', async () => {
    // `req.user?.companyId || req.body.companyId` let a caller with no company
    // scope NAME one, planting a round on another company's books.
    const req = mkReq({ userId: 'u', role: 'founder' }, { body: { companyId: 'company-theirs', RoundName: 'X' } });
    const res = httpMocks.createResponse();

    await fundraisingRoundController.createFundraisingRound(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('createFundraisingRound pins the caller\'s own company over a supplied one', async () => {
    databaseAdapter.create.mockResolvedValue({ row_id: 'r1' });
    const req = mkReq(CALLER, { body: { companyId: 'company-theirs', RoundName: 'X' } });
    const res = httpMocks.createResponse();

    await fundraisingRoundController.createFundraisingRound(req, res);

    expect(res.statusCode).toBe(201);
    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe('company-mine');
  });
});

// ---------------------------------------------------------------------------
// Issues #915 / #1257 — the verifySPVOwnership admin bypass, in all 3 copies
// ---------------------------------------------------------------------------
describe('Issues #915/#1257 — verifySPVOwnership admin bypass', () => {
  const THEIR_SPV = { SPVID: 'spv_theirs', ParentCompanyID: 'company-theirs', Name: 'Project Condor' };

  beforeEach(() => {
    SPV.findBySPVID.mockResolvedValue(THEIR_SPV);
    SPV.findById.mockResolvedValue(null);
  });

  it('SPVDocument.listDocuments denies a company-scoped admin from another company (#1257)', async () => {
    const req = mkReq(COMPANY_SCOPED_ADMIN, { params: { id: 'spv_theirs' } });
    const res = httpMocks.createResponse();

    await spvDocumentController.listDocuments(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('SPVTimeline.listEvents denies a company-scoped admin from another company (#1257)', async () => {
    const req = mkReq(COMPANY_SCOPED_ADMIN, { params: { id: 'spv_theirs' } });
    const res = httpMocks.createResponse();

    await spvTimelineController.listEvents(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('is case-insensitive about the role string, which a DB-read role does not guarantee (#1007)', async () => {
    const req = mkReq({ ...COMPANY_SCOPED_ADMIN, role: 'Admin' }, { params: { id: 'spv_theirs' } });
    const res = httpMocks.createResponse();

    await spvDocumentController.listDocuments(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('reads SPV tenancy from ParentCompanyID, the SPV spelling (#970)', async () => {
    // Positive direction: the alias must be RECOGNISED, not merely rejected.
    // A check that failed to read ParentCompanyID would deny the owner too,
    // which would pass every negative test above.
    SPV.findBySPVID.mockResolvedValue({ SPVID: 'spv_mine', ParentCompanyID: 'company-mine' });
    const req = mkReq(COMPANY_SCOPED_ADMIN, { params: { id: 'spv_mine' } });
    const res = httpMocks.createResponse();

    await spvDocumentController.listDocuments(req, res);

    expect(res.statusCode).toBe(200);
  });

  it('super_admin, the only platform role, still crosses companies', async () => {
    const req = mkReq({ userId: 'u', companyId: 'company-mine', role: 'super_admin' }, { params: { id: 'spv_theirs' } });
    const res = httpMocks.createResponse();

    await spvDocumentController.listDocuments(req, res);

    expect(res.statusCode).toBe(200);
  });

  it('an SPV with no resolvable tenancy is denied rather than ownerless (#970)', async () => {
    SPV.findBySPVID.mockResolvedValue({ SPVID: 'spv_orphan' });
    const req = mkReq(COMPANY_SCOPED_ADMIN, { params: { id: 'spv_orphan' } });
    const res = httpMocks.createResponse();

    await spvDocumentController.listDocuments(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('a missing SPV is 404, not 403, so absence and denial stay distinguishable', async () => {
    SPV.findBySPVID.mockResolvedValue(null);
    SPV.findById.mockResolvedValue(null);
    const req = mkReq(CALLER, { params: { id: 'spv_nope' } });
    const res = httpMocks.createResponse();

    await spvDocumentController.listDocuments(req, res);

    expect(res.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Structural: the three copies are gone, so the next correction reaches all.
// ---------------------------------------------------------------------------
describe('Issues #915/#1257/#984 — one definition of verifySPVOwnership', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.resolve(__dirname, '../..');
  const COPIES = ['controllers/SPVDocument.js', 'controllers/SPVTimeline.js', 'controllers/SPVInvestor.js'];

  it('no controller defines its own verifySPVOwnership', () => {
    // #984's shape: three copies, two byte-identical, so a correction to one
    // silently did not reach the others — which is exactly how #915 was fixed
    // in SPVInvestor.js while SPVDocument.js and SPVTimeline.js kept the bug,
    // becoming #1257. The guard is structural because the next person to fix a
    // tenancy rule here will grep for the function name, not read three files.
    const definers = COPIES.filter((f) =>
      /(async\s+function|function)\s+verifySPVOwnership|verifySPVOwnership\s*=\s*(async\s*)?\(/.test(
        fs.readFileSync(path.join(root, f), 'utf8')
      )
    );
    expect(definers).toEqual([]);
  });

  it('all three import it from the shared middleware', () => {
    const importers = COPIES.filter((f) =>
      /require\(['"]\.\.\/middleware\/spvAccessMiddleware['"]\)/.test(
        fs.readFileSync(path.join(root, f), 'utf8')
      )
    );
    expect(importers.sort()).toEqual([...COPIES].sort());
  });

  it('the shared definition gates on isPlatformRole, not a bare admin string', () => {
    const src = fs.readFileSync(path.join(root, 'middleware/spvAccessMiddleware.js'), 'utf8');
    const live = src
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    expect(live).toContain('isPlatformRole');
    expect(live).toContain('resourceCompanyId');
    expect(live).not.toMatch(/role\s*(!==|===)\s*'admin'/);
  });
});
