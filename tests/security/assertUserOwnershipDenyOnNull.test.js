/**
 * Regression tests for #1178.
 *
 * THE "NULL MATCHES EVERYTHING" BUG CLASS, FIFTEEN LINES AWAY FROM ITS OWN FIX.
 *
 * #970 fixed exactly this for `assertCompanyOwnership` and
 * `isCompanyScopeSatisfied` — and left `assertUserOwnership`, their sibling in
 * the same file, allowing access whenever the ownership field is falsy. The
 * extensive #970 comments explaining why allow-on-null is wrong sit directly
 * above the function that still did it.
 *
 *   A fix applied to two of three helpers in one file, with the reasoning
 *   written down next to the third.
 *
 * That is worth stating because it is not a missed file or a missed grep — the
 * explanation was adjacent. It is the same shape as #1166, where I over-applied
 * an exception I had documented myself: the presence of nearby reasoning makes
 * code read as considered.
 *
 * REPRODUCED BEFORE CHANGING SHARED MIDDLEWARE, against the one production call
 * site (equityGrantController.getEquityGrantById), which selects the field as
 * `grant.userId ? 'userId' : 'employeeId'`:
 *
 *   grant owned by employee-A                  -> ALLOWED   (correct)
 *   grant owned by employee-B                  -> denied    (correct)
 *   grant with NEITHER field (-> employeeId)   -> ALLOWED   (the bug)
 *   grant with empty-string userId             -> ALLOWED   (the bug)
 *
 * So an `employee` could read any grant in their own company that carried no
 * assignee — and an unassigned or partially-migrated grant is exactly the row
 * most likely to exist in a real table.
 *
 * SCOPE OF THE IMPACT, stated precisely rather than inflated: the company check
 * runs BEFORE this one in the only caller, so this is an intra-company
 * confidentiality failure, not cross-tenant. One employee reading a colleague's
 * equity terms — which is precisely what the employee self-service branch
 * exists to prevent, so it defeats the control's whole purpose while leaving
 * the tenant boundary intact.
 *
 * WHY DENYING IS SAFE HERE, checked before changing a shared helper used by
 * anything: the branch runs ONLY for role 'employee', and an employee has no
 * legitimate claim to a grant naming no owner. Every other role skips the
 * check entirely, so this cannot remove access any non-employee had — the
 * taxDocumentController/SPV.js trap, where narrowing a rule removed the path a
 * role was relying on.
 *
 * 403 rather than 404 is kept from the original: the grant's existence is
 * already established by the company check that ran first, so there is nothing
 * left to conceal.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0)
}));

const { assertUserOwnership } = require('../../middleware/companyScope');
const equityGrantController = require('../../controllers/equityGrantController');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN';

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe('assertUserOwnership denies unestablished ownership (#1178)', () => {
  const req = (userId = 'employee-A') => ({ user: { userId, id: userId, role: 'employee' } });

  it('DENIES a resource whose ownership field is absent', () => {
    const res = makeRes();

    expect(assertUserOwnership(req(), res, { grantId: 'g-1' })).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it.each([
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['zero', 0],
    ['false', false]
  ])('DENIES the whole falsy family: %s', (_label, value) => {
    // The old guard was `if (field && field !== caller)`, so every falsy value
    // took the allow path — not just absence. Enumerated because a fix that
    // only handled `undefined` would leave the others.
    const res = makeRes();

    expect(assertUserOwnership(req(), res, { userId: value })).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still ALLOWS the owner — the control must keep working', () => {
    // Failing closed on everything is how #1007 broke SPV lifecycle
    // transitions. The legitimate case is the first thing to assert.
    const res = makeRes();

    expect(assertUserOwnership(req(), res, { userId: 'employee-A' })).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('still DENIES a different owner', () => {
    const res = makeRes();

    expect(assertUserOwnership(req(), res, { userId: 'employee-B' })).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('honours a custom ownership field name', () => {
    // The caller passes 'employeeId' when 'userId' is absent, so the custom
    // field path is the one that mattered in production.
    const res = makeRes();

    expect(assertUserOwnership(req(), res, { employeeId: 'employee-A' }, 'employeeId')).toBe(true);
  });

  it('denies a custom field that is itself unset', () => {
    const res = makeRes();

    expect(assertUserOwnership(req(), res, { grantId: 'g' }, 'employeeId')).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still answers 404 for a missing resource, not 403', () => {
    // Absence of the RESOURCE and absence of its OWNER are different
    // conditions and keep different codes: one is "no such thing", the other
    // is "cannot verify your claim to this thing".
    const res = makeRes();

    expect(assertUserOwnership(req(), res, null)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('denies a caller with no userId of their own', () => {
    // The mirror case: an unidentifiable caller must not match an
    // unidentifiable owner. Both-falsy was the worst version of the old bug.
    const res = makeRes();

    expect(assertUserOwnership({ user: {} }, res, { userId: 'employee-A' })).toBe(false);
  });
});

describe('the production call site behaves correctly (#1178)', () => {
  // Exercised through the real handler, because the helper's contract only
  // matters as the call site uses it — and that call site chooses the field
  // name dynamically, which is what made the bug reachable.
  beforeEach(() => jest.clearAllMocks());

  const grantReq = (role, userId = 'employee-A') => ({
    params: { id: 'EG-1' },
    body: {},
    query: {},
    user: { _id: userId, userId, id: userId, role, companyId: OWN }
  });

  it("refuses an employee a grant in their company that names no owner", async () => {
    // The exploit: company check passes (same tenant), then the old helper
    // allowed because neither userId nor employeeId was set.
    databaseAdapter.findById.mockResolvedValue({
      grantId: 'EG-1',
      companyId: OWN,
      shares: 50000,
      exercisePrice: 0.01
    });

    const res = makeRes();
    await equityGrantController.getEquityGrantById(grantReq('employee'), res);

    expect(res.status).toHaveBeenCalledWith(403);
    // The terms must not come back in the response.
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('50000');
  });

  it("refuses an employee a colleague's grant", async () => {
    databaseAdapter.findById.mockResolvedValue({
      grantId: 'EG-1',
      companyId: OWN,
      userId: 'employee-B',
      shares: 50000
    });

    const res = makeRes();
    await equityGrantController.getEquityGrantById(grantReq('employee'), res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("serves an employee THEIR OWN grant", async () => {
    databaseAdapter.findById.mockResolvedValue({
      grantId: 'EG-1',
      companyId: OWN,
      userId: 'employee-A',
      shares: 1000
    });

    const res = makeRes();
    await equityGrantController.getEquityGrantById(grantReq('employee'), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("serves an employee their own grant via the employeeId field", async () => {
    // The dynamic field selection: `grant.userId ? 'userId' : 'employeeId'`.
    databaseAdapter.findById.mockResolvedValue({
      grantId: 'EG-1',
      companyId: OWN,
      employeeId: 'employee-A',
      shares: 1000
    });

    const res = makeRes();
    await equityGrantController.getEquityGrantById(grantReq('employee'), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it.each(['founder', 'manager', 'admin', 'accountant'])(
    'does NOT restrict a %s, who skips this branch entirely',
    async (role) => {
      // Proof that denying-on-null removed no access any other role had. The
      // branch is gated on role === 'employee', so every other role reaches
      // the grant through the company check alone — unchanged by this fix.
      databaseAdapter.findById.mockResolvedValue({
        grantId: 'EG-1',
        companyId: OWN,
        shares: 50000
      });

      const res = makeRes();
      await equityGrantController.getEquityGrantById(grantReq(role, 'someone-else'), res);

      expect(res.status).toHaveBeenCalledWith(200);
    }
  );

  it("still refuses any role a grant from ANOTHER company", async () => {
    // The company check runs first and is untouched; asserted so the narrower
    // fix cannot be read as having replaced it.
    databaseAdapter.findById.mockResolvedValue({
      grantId: 'EG-1',
      companyId: 'COMP-VICTIM',
      userId: 'employee-A',
      shares: 50000
    });

    const res = makeRes();
    await equityGrantController.getEquityGrantById(grantReq('employee'), res);

    expect(res.status).not.toHaveBeenCalledWith(200);
  });
});

describe('all three helpers in the file now agree (#1178)', () => {
  it('none of them allows on unestablished ownership', () => {
    const {
      assertCompanyOwnership,
      isCompanyScopeSatisfied,
      assertUserOwnership: auo
    } = require('../../middleware/companyScope');

    const user = { userId: 'u', role: 'employee', companyId: OWN };

    // #970 fixed these two...
    expect(isCompanyScopeSatisfied({ grantId: 'g' }, user)).toBe(false);
    expect(assertCompanyOwnership({ user }, makeRes(), { grantId: 'g' })).toBe(false);
    // ...and this is the third, fifteen lines away, now consistent.
    expect(auo({ user }, makeRes(), { grantId: 'g' })).toBe(false);
  });

  it('stays greppable — no NUL bytes', () => {
    const fs = require('fs');
    const path = require('path');
    expect(
      fs.readFileSync(path.join(__dirname, '..', '..', 'middleware', 'companyScope.js')).includes(0)
    ).toBe(false);
  });
});
