/**
 * Regression tests for #1012 — compliance-check cross-tenant CRUD.
 *
 * routes/v1/complianceCheckRoutes.js defines its handlers inline and every one
 * was gated only by hasRole(['super_admin','admin','founder','manager',
 * 'service_provider']) with NO company-ownership check of any kind — not even
 * a flawed one. `manager` and `service_provider` are ordinary company-scoped
 * roles, and since #1007/#1008 so is `admin`, so any regular tenant user had
 * full cross-tenant read, write and DELETE over every company's regulatory
 * compliance records.
 *
 * THE ISSUE'S SUGGESTED FIX WOULD NOT HAVE WORKED, and that is the main thing
 * these tests pin down. #1012 proposes filtering on `req.user.companyId` — but
 * models/ComplianceCheck.js has no companyId field at all. Its schema is
 * CheckID / SPVID / RegulationType / Status / Details / Timestamp /
 * LastCheckedBy. Tenancy reaches a compliance check ONLY through its SPV
 * (`spvs.ParentCompanyID`, with `companyId` also present). Filtering on a
 * field that does not exist would have produced `{companyId: undefined}`,
 * which #1033 documents as matching every tenant — a fix that reads correctly
 * and leaks exactly as much as before.
 *
 * So the join is the fix, and the tests below drive it through the real SPV
 * lookup rather than mocking the ownership helper, which is what makes them
 * non-vacuous: a handler that checks a nonexistent companyId field still fails.
 *
 * TWO GAPS #1012 DOES NOT MENTION, found by reading the file (#1187):
 *
 *   POST /          unscoped — a caller could file a compliance record against
 *                   ANOTHER company's SPV. Worse than a read leak: a forged
 *                   regulatory finding becomes part of the victim's compliance
 *                   posture, and (now that reads are scoped via the SPV) is
 *                   invisible to its own author.
 *   PUT /:id        SPVID is the ONLY field carrying tenancy, so an unstripped
 *                   body let a caller MOVE their check onto another company's
 *                   SPV — the reassignment hole (#1161/#1162/#1168/#1170/#1174),
 *                   self-legitimising because every later check then agrees.
 *
 * AND #1114 IS LIVE HERE. All three by-id routes guarded with isValidObjectId,
 * which accepts only a UUID v4, a 24-hex ObjectId, or `prefix_uuid` — and
 * therefore REJECTS every CheckID the model itself generates (`/^[A-Z0-9-]+$/`,
 * e.g. CHECK-001). So those endpoints answered 400 for legitimate ids and the
 * guard protected nothing it was meant to. Asserted below by executing the
 * predicate, not by reading it.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn().mockResolvedValue({ rows: [] }),
  insertRow: jest.fn().mockResolvedValue({ rows: [{}] }),
  createTable: jest.fn().mockResolvedValue({})
}));

jest.mock('../../models/ComplianceCheck', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn((id, body) => Promise.resolve({ CheckID: id, ...body })),
  findByIdAndDelete: jest.fn().mockResolvedValue({ CheckID: 'deleted' }),
  findNonCompliant: jest.fn(),
  create: jest.fn((d) => Promise.resolve(d))
}));

jest.mock('../../models/SPV', () => ({
  findOne: jest.fn(),
  findById: jest.fn().mockResolvedValue(null)
}));

// The route file calls authenticateToken and hasRole; stub both so the probes
// reach the handlers. The suite injects req.user itself, which is the point —
// the bug was that handlers never consulted it.
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => next()
}));
jest.mock('../../middleware/rbacMiddleware', () => ({
  hasRole: () => (req, res, next) => next()
}));

const express = require('express');
const request = require('supertest');

const ComplianceCheck = require('../../models/ComplianceCheck');
const SPV = require('../../models/SPV');
const { isValidObjectId } = require('../../utils/inputSanitizer');

const OWN = 'COMP-OWN-1012';
const VICTIM = 'COMP-VICTIM-1012';

const OWN_SPV = 'SPV-OWN-1';
const VICTIM_SPV = 'SPV-VICTIM-1';

// Roles the route gate admits that are NOT platform roles. `admin` belongs
// here: #1007/#1008 confined it to its own company.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const ownCheck = (o = {}) => ({ CheckID: 'CHECK-OWN', SPVID: OWN_SPV, Status: 'Compliant', ...o });
const victimCheck = (o = {}) => ({ CheckID: 'CHECK-VICTIM', SPVID: VICTIM_SPV, Status: 'Non-Compliant', ...o });

/**
 * Build an app whose requests carry the given user.
 *
 * The router is required ONCE, at module load, so it keeps the jest.mock'd
 * models above. A first draft called jest.resetModules() per app to get a
 * fresh router; that re-required the route module outside the mock registry,
 * so it loaded the REAL ComplianceCheck/SPV models, hit an unreachable store
 * and returned 500 — and a 500 is not a refusal. Worth recording: every probe
 * "failing" would have looked like the handler denying access, which is
 * exactly the vacuous-pass trap the companyScopingRouteGuard header warns
 * about ("556 refused" actually meaning "556 never executed").
 */
const routes = require('../../routes/v1/complianceCheckRoutes');

const appAs = (user) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use('/', routes);
  return app;
};

const user = (role, companyId = OWN) => (
  companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
);

beforeEach(() => {
  jest.clearAllMocks();
  // The SPV lookup is the real join under test: OWN_SPV belongs to the
  // caller's company, VICTIM_SPV to someone else's. ParentCompanyID is the
  // SPV's required tenancy spelling.
  SPV.findOne.mockImplementation(({ SPVID }) => {
    if (SPVID === OWN_SPV) return Promise.resolve({ SPVID: OWN_SPV, ParentCompanyID: OWN });
    if (SPVID === VICTIM_SPV) return Promise.resolve({ SPVID: VICTIM_SPV, ParentCompanyID: VICTIM });
    return Promise.resolve(null);
  });
  SPV.findById.mockResolvedValue(null);
});

describe('#1012 list endpoints no longer return every tenant\'s checks', () => {
  const LISTS = [
    { name: 'GET /', path: '/', seed: (rows) => ComplianceCheck.find.mockResolvedValue(rows) },
    { name: 'GET /non-compliant', path: '/non-compliant', seed: (rows) => ComplianceCheck.findNonCompliant.mockResolvedValue(rows) }
  ];

  it.each(LISTS)('$name filters to the caller\'s own company', async ({ path, seed }) => {
    seed([ownCheck(), victimCheck()]);

    const res = await request(appAs(user('manager'))).get(path);

    expect(res.status).toBe(200);
    const ids = res.body.complianceChecks.map((c) => c.CheckID);
    expect(ids).toEqual(['CHECK-OWN']);
  });

  it.each(LISTS)('$name hides rows whose SPV cannot be resolved (#970)', async ({ path, seed }) => {
    // Tenancy that cannot be established is DENIED, not shown — "no owner" is
    // not a synonym for "public".
    seed([ownCheck(), { CheckID: 'CHECK-ORPHAN', SPVID: 'SPV-GONE' }, { CheckID: 'CHECK-NOSPV' }]);

    const res = await request(appAs(user('founder'))).get(path);

    expect(res.body.complianceChecks.map((c) => c.CheckID)).toEqual(['CHECK-OWN']);
  });

  it.each(LISTS)('$name returns nothing for a scopeless caller, not everything', async ({ path, seed }) => {
    seed([ownCheck(), victimCheck()]);

    const res = await request(appAs(user('manager', null))).get(path);

    expect(res.status).toBe(200);
    expect(res.body.complianceChecks).toEqual([]);
  });

  it.each(LISTS)('$name still shows everything to a super_admin', async ({ path, seed }) => {
    seed([ownCheck(), victimCheck()]);

    const res = await request(appAs(user('super_admin'))).get(path);

    expect(res.body.complianceChecks).toHaveLength(2);
  });
});

describe('#1012 GET /:id conceals another company\'s check', () => {
  it.each(SCOPED_ROLES)('404s for a %s on a cross-company check', async (role) => {
    ComplianceCheck.findById.mockResolvedValue(victimCheck());

    const res = await request(appAs(user(role))).get('/CHECK-VICTIM');

    // 404 not 403: a compliance check's EXISTENCE for a named SPV is itself a
    // disclosure (#1037's reasoning).
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('Non-Compliant');
  });

  it('is indistinguishable from a genuinely missing check', async () => {
    ComplianceCheck.findById.mockResolvedValue(null);

    const res = await request(appAs(user('manager'))).get('/CHECK-NOPE');

    expect(res.status).toBe(404);
  });

  it('returns the caller\'s own check', async () => {
    ComplianceCheck.findById.mockResolvedValue(ownCheck());

    const res = await request(appAs(user('manager'))).get('/CHECK-OWN');

    expect(res.status).toBe(200);
    expect(res.body.CheckID).toBe('CHECK-OWN');
  });

  it('lets a super_admin read across companies', async () => {
    ComplianceCheck.findById.mockResolvedValue(victimCheck());

    const res = await request(appAs(user('super_admin'))).get('/CHECK-VICTIM');

    expect(res.status).toBe(200);
  });
});

describe('#1012 PUT /:id cannot write to another company', () => {
  it.each(SCOPED_ROLES)('refuses a %s and performs no write', async (role) => {
    ComplianceCheck.findById.mockResolvedValue(victimCheck());

    const res = await request(appAs(user(role)))
      .put('/CHECK-VICTIM')
      .send({ Status: 'Compliant' });

    expect(res.status).toBe(404);
    // Asserting on the WRITE, not only the status — a handler that 4xx's after
    // already writing is the failure that matters.
    expect(ComplianceCheck.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('updates the caller\'s own check', async () => {
    ComplianceCheck.findById.mockResolvedValue(ownCheck());

    const res = await request(appAs(user('manager')))
      .put('/CHECK-OWN')
      .send({ Status: 'Non-Compliant' });

    expect(res.status).toBe(200);
    expect(ComplianceCheck.findByIdAndUpdate).toHaveBeenCalled();
  });

  it('strips SPVID so a check cannot be moved to another company', async () => {
    ComplianceCheck.findById.mockResolvedValue(ownCheck());

    await request(appAs(user('manager')))
      .put('/CHECK-OWN')
      .send({ Status: 'Compliant', SPVID: VICTIM_SPV });

    // SPVID is this record's ONLY tenancy field, so an unstripped body is a
    // full reassignment: after the move every later ownership check agrees.
    const body = ComplianceCheck.findByIdAndUpdate.mock.calls[0][1];
    expect(body.SPVID).toBeUndefined();
  });

  it('lets a super_admin re-parent a check deliberately', async () => {
    ComplianceCheck.findById.mockResolvedValue(ownCheck());

    const res = await request(appAs(user('super_admin')))
      .put('/CHECK-OWN')
      .send({ SPVID: VICTIM_SPV });

    expect(res.status).toBe(200);
    expect(ComplianceCheck.findByIdAndUpdate.mock.calls[0][1].SPVID).toBe(VICTIM_SPV);
  });
});

describe('#1012 DELETE /:id checks BEFORE destroying', () => {
  it.each(SCOPED_ROLES)('refuses a %s without deleting', async (role) => {
    ComplianceCheck.findById.mockResolvedValue(victimCheck());

    const res = await request(appAs(user(role))).delete('/CHECK-VICTIM');

    expect(res.status).toBe(404);
    // The original deleted first and asked nothing, so a guard placed after
    // the delete would have reported 403 on a row it had already destroyed.
    expect(ComplianceCheck.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('deletes the caller\'s own check', async () => {
    ComplianceCheck.findById.mockResolvedValue(ownCheck());

    const res = await request(appAs(user('manager'))).delete('/CHECK-OWN');

    expect(res.status).toBe(200);
    expect(ComplianceCheck.findByIdAndDelete).toHaveBeenCalled();
  });

  it('lets a super_admin delete across companies', async () => {
    ComplianceCheck.findById.mockResolvedValue(victimCheck());

    const res = await request(appAs(user('super_admin'))).delete('/CHECK-VICTIM');

    expect(res.status).toBe(200);
  });
});

describe('#1012 POST / cannot file a finding against another company (not in the issue)', () => {
  it.each(SCOPED_ROLES)('refuses a %s targeting another company\'s SPV', async (role) => {
    ComplianceCheck.findOne.mockResolvedValue(null);

    const res = await request(appAs(user(role)))
      .post('/')
      .send({ CheckID: 'CHECK-NEW', SPVID: VICTIM_SPV, Status: 'Non-Compliant' });

    expect(res.status).toBe(403);
    expect(ComplianceCheck.create).not.toHaveBeenCalled();
  });

  it('allows a check against the caller\'s own SPV', async () => {
    ComplianceCheck.findOne.mockResolvedValue(null);

    const res = await request(appAs(user('manager')))
      .post('/')
      .send({ CheckID: 'CHECK-NEW', SPVID: OWN_SPV, Status: 'Compliant' });

    expect(res.status).toBe(201);
    expect(ComplianceCheck.create).toHaveBeenCalled();
  });

  it('rejects a create with no SPVID rather than storing an unattributable row', async () => {
    ComplianceCheck.findOne.mockResolvedValue(null);

    const res = await request(appAs(user('manager')))
      .post('/')
      .send({ CheckID: 'CHECK-NEW', Status: 'Compliant' });

    expect(res.status).toBe(400);
    expect(ComplianceCheck.create).not.toHaveBeenCalled();
  });

  it('refuses a scopeless caller', async () => {
    ComplianceCheck.findOne.mockResolvedValue(null);

    const res = await request(appAs(user('manager', null)))
      .post('/')
      .send({ CheckID: 'CHECK-NEW', SPVID: OWN_SPV });

    expect(res.status).toBe(403);
    expect(ComplianceCheck.create).not.toHaveBeenCalled();
  });
});

describe('#1012 the companyId field the issue proposed filtering on does not exist', () => {
  // This is the assertion that keeps the fix honest. If someone later
  // "simplifies" the SPV join into a direct companyId filter — the obvious
  // move, and what #1012 suggested — it would compare undefined to undefined
  // and match everything (#1033). Pinning the schema makes that a test failure
  // rather than a silent regression.
  const fs = require('fs');
  const path = require('path');
  const modelSrc = fs.readFileSync(
    path.join(__dirname, '../../models/ComplianceCheck.js'),
    'utf8'
  );

  it('ComplianceCheck has no companyId field', () => {
    expect(modelSrc).toContain("createModel('compliance_checks'");
    expect(modelSrc).not.toMatch(/\bcompanyId\s*:\s*\{/);
  });

  it('tenancy is carried by SPVID, which is required', () => {
    expect(modelSrc).toMatch(/SPVID:\s*\{\s*type:\s*'string',\s*required:\s*true/);
  });

  it('the route file resolves tenancy through the SPV, not a direct field', () => {
    const routeSrc = fs.readFileSync(
      path.join(__dirname, '../../routes/v1/complianceCheckRoutes.js'),
      'utf8'
    );
    expect(routeSrc).toContain("require('../../models/SPV')");
    expect(routeSrc).toContain('isCompanyScopeSatisfied');
  });
});

describe('#1114 is live in this file — the id guard rejected every real CheckID', () => {
  it('isValidObjectId refuses the CheckID format the model generates', () => {
    // Executed rather than read. The model's validator is /^[A-Z0-9-]+$/.
    expect(isValidObjectId('CHECK-001')).toBe(false);
    expect(isValidObjectId('SOX-2026-Q1')).toBe(false);
    expect(isValidObjectId('CHK-ABC-123')).toBe(false);
  });

  it('a real CheckID now reaches the handler instead of 400ing', async () => {
    ComplianceCheck.findById.mockResolvedValue(ownCheck({ CheckID: 'SOX-2026-Q1' }));

    const res = await request(appAs(user('manager'))).get('/SOX-2026-Q1');

    expect(res.status).toBe(200);
  });

  it('a row_id (UUID) still works, since findById resolves either', async () => {
    const rowId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    ComplianceCheck.findById.mockResolvedValue(ownCheck());

    const res = await request(appAs(user('manager'))).get(`/${rowId}`);

    expect(res.status).toBe(200);
  });

  // #1114 DID NOT PROTECT THE BY-ID ROUTES, and it is worth asserting why
  // rather than assuming the broken guard happened to mitigate the IDOR.
  //
  // On unfixed main, probing `GET /CHECK-VICTIM` returns 400 — the id guard
  // rejecting a real CheckID — which makes the ownership hole LOOK unreachable.
  // It is not: a row_id is a UUID, which the old guard accepted, and
  // databaseAdapter.findById resolves either form. Reproduced against unfixed
  // main through that path before writing this fix:
  //
  //   GET    /<uuid>  -> 200, returning another company's Non-Compliant check
  //                     including its Details
  //   DELETE /<uuid>  -> 200, and findByIdAndDelete actually ran on that row
  //   GET    /        -> both tenants' checks
  //
  // So a 400 from the broken guard was never a refusal, and treating it as one
  // would have understated this issue to "not exploitable".
  it.each([
    ['GET', (app, id) => request(app).get(`/${id}`)],
    ['DELETE', (app, id) => request(app).delete(`/${id}`)]
  ])('%s via a row_id is still refused — the old guard\'s 400 was not protection', async (_verb, call) => {
    const rowId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    ComplianceCheck.findById.mockResolvedValue(victimCheck());

    const res = await call(appAs(user('manager')), rowId);

    expect(res.status).toBe(404);
    expect(ComplianceCheck.findByIdAndDelete).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain('Non-Compliant');
  });

  it.each(['../../etc/passwd', 'a b', "x'; DROP TABLE--", 'x.y', '*'])(
    'still rejects %p',
    async (bad) => {
      const res = await request(appAs(user('manager'))).get(`/${encodeURIComponent(bad)}`);

      expect(res.status).toBe(400);
      expect(ComplianceCheck.findById).not.toHaveBeenCalled();
    }
  );
});
