'use strict';

/**
 * Issue #1821 — `createExerciseRequest` never checked the grant's company.
 *
 * `POST /api/v1/exercise-requests` takes THREE caller-supplied identifiers.
 * #909 guarded one:
 *
 *     const { companyId, stakeholderId, equityGrantId, ... } = req.body;
 *     ...
 *     // Issue #909: companyId arrived from the body and was never checked
 *     if (!assertCompanyParam(req, res, companyId)) return;
 *
 * That proves `companyId` matches the CALLER. It says nothing about the other
 * two, and `equityGrantId` is the id the completion path later mutates real
 * shares against.
 *
 * ## The asymmetry, which is the thing to check first
 *
 * #909 built exactly the right helper and applied it to three endpoints:
 *
 *     exerciseController.js:57   assertGrantOwnership
 *     :507  getExerciseSummaryByGrant   guarded      (read)
 *     :528  getExercisesByGrant         guarded      (read)
 *     :554  validatePartialExercise     guarded      (read)
 *     :81   createExerciseRequest       NOT guarded  (WRITE)
 *
 * Its docblock said "Three endpoints are keyed purely off a grant id". There
 * are four. The undercount is the bug, and the comment then documented the gap
 * as if it were the complete set — so the file read as finished.
 *
 * ## Why this was live, not latent
 *
 * `completeExerciseRequest` mutates the grant NAMED ON THE REQUEST:
 *
 *     // services/exerciseService.js:609
 *     await EquityGrant.recordExercise(exerciseRequest.equityGrantId, {...});
 *
 * and the completion endpoint's guard is `resolveOwnedRequest`, which asserts
 * ownership of the REQUEST — a row the attacker created under their own
 * companyId, so it passes. Nothing between creation and completion re-resolves
 * the grant's company. Net effect: the victim's `exercisedShares` is advanced
 * by shares they never exercised, and per #936 a fully-consumed grant flips to
 * 'exercised', locking the real holder out of their remaining options.
 *
 * So the decisive assertions here are the "performs NO write" ones — a check
 * placed after `ExerciseService.createExerciseRequest` would be worthless,
 * which is the same reasoning #898 recorded for the single-conversion path.
 *
 * ## The over-denial risk is weighted at least as heavily
 *
 * `assertGrantOwnership` resolves through `resolveGrantExercisableShares`,
 * whose only throw is 'Equity grant not found' — caught as `.catch(() => null)`
 * and turned into a 404. A guard that 404s legitimate callers would be worse
 * than the leak (#1007, and the availability regression #1688's own first
 * revision introduced), so the allow cases below are as load-bearing as the
 * refusals.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/exerciseService', () => ({
  resolveGrantExercisableShares: jest.fn(),
  createExerciseRequest: jest.fn(),
  getExerciseRequestById: jest.fn(),
}));
jest.mock('../../services/taxWithholdingService', () => ({}));
jest.mock('../../models/Form3921', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/Stakeholder', () => ({ findByStakeholderId: jest.fn() }));

const ExerciseService = require('../../services/exerciseService');
const Stakeholder = require('../../models/Stakeholder');
const controller = require('../../controllers/exerciseController');

const OWNER_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const FOUNDER = { userId: 'f1', role: 'founder', companyId: OWNER_CO };
const MANAGER = { userId: 'm1', role: 'manager', companyId: OWNER_CO };
// `admin` is COMPANY-scoped in this product; only super_admin is platform-wide.
const PLAIN_ADMIN = { userId: 'a1', role: 'admin', companyId: OWNER_CO };
const PLATFORM = { userId: 'sa1', role: 'super_admin', companyId: OWNER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const BODY = (over = {}) => ({
  companyId: OWNER_CO,
  stakeholderId: 'sh-mine',
  equityGrantId: 'GRANT-MINE',
  optionType: 'ISO',
  sharesRequested: 100,
  exercisePrice: 1,
  currentFMV: 5,
  ...over,
});

const create = async (user, body) => {
  const res = mkRes();
  await controller.createExerciseRequest({
    body, params: {}, query: {}, user,
    resolvedCompanyId: user ? user.companyId : null,
  }, res);
  return res;
};

/** Grants, keyed by the grantId a caller would supply. */
const GRANTS = {
  'GRANT-MINE': { grantId: 'GRANT-MINE', companyId: OWNER_CO, numberOfShares: 1000, strikePrice: 1 },
  'GRANT-VICTIM': { grantId: 'GRANT-VICTIM', companyId: VICTIM_CO, numberOfShares: 10000, strikePrice: 1 },
  // Tenancy under a #970 alias rather than the literal `companyId`.
  'GRANT-MINE-ALIAS': { grantId: 'GRANT-MINE-ALIAS', company_id: OWNER_CO, numberOfShares: 500, strikePrice: 2 },
  'GRANT-VICTIM-ALIAS': { grantId: 'GRANT-VICTIM-ALIAS', company_id: VICTIM_CO, numberOfShares: 500, strikePrice: 2 },
  // A grant with no tenancy under ANY known spelling.
  'GRANT-UNTENANTED': { grantId: 'GRANT-UNTENANTED', numberOfShares: 100, strikePrice: 1 },
};

const STAKEHOLDERS = {
  'sh-mine': { stakeholderId: 'sh-mine', companyId: OWNER_CO },
  'sh-victim': { stakeholderId: 'sh-victim', companyId: VICTIM_CO },
  'sh-mine-alias': { stakeholderId: 'sh-mine-alias', company_id: OWNER_CO },
  'sh-untenanted': { stakeholderId: 'sh-untenanted' },
};

beforeEach(() => {
  jest.clearAllMocks();
  ExerciseService.resolveGrantExercisableShares.mockImplementation(async (id) => {
    const grant = GRANTS[id];
    // The real resolver THROWS on a missing grant; the helper catches it.
    if (!grant) throw new Error('Equity grant not found');
    return { grant, totalShares: grant.numberOfShares, vestedShares: grant.numberOfShares,
      previouslyExercised: 0, availableShares: grant.numberOfShares };
  });
  Stakeholder.findByStakeholderId.mockImplementation(async (id) => STAKEHOLDERS[id] || null);
  ExerciseService.createExerciseRequest.mockResolvedValue({ requestId: 'ER-1' });
});

describe('#1821 — createExerciseRequest refuses a grant at another company', () => {
  describe('the write never happens', () => {
    it.each([
      ['founder', FOUNDER],
      ['manager', MANAGER],
      ['admin (company-scoped, NOT platform)', PLAIN_ADMIN],
    ])('%s cannot exercise another company\'s grant', async (_name, user) => {
      const res = await create(user, BODY({ equityGrantId: 'GRANT-VICTIM' }));

      // THE DECISIVE ASSERTION. completeExerciseRequest later mutates the grant
      // named on the request, so the request must never be created at all.
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      // 403, not 404 — see the "status codes" block below, which pins the
      // reason. My own issue filing predicted 404 here and was wrong.
      expect(res.statusCode).toBe(403);
    });

    it('refuses a victim grant tenanted under a #970 alias', async () => {
      // `resourceCompanyId` (via assertCompanyOwnership) reads six spellings. A
      // comparison written against the literal `companyId` only would read
      // undefined here and could allow it.
      const res = await create(FOUNDER, BODY({ equityGrantId: 'GRANT-VICTIM-ALIAS' }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });

    it('refuses a grant with NO tenancy', async () => {
      // #970: tenancy that cannot be established under any known field is
      // denied, never assumed to be the caller's. assertCompanyOwnership has a
      // distinct 403 for this case ('resource has no company scope').
      const res = await create(FOUNDER, BODY({ equityGrantId: 'GRANT-UNTENANTED' }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });

    it('refuses a nonexistent grant', async () => {
      const res = await create(FOUNDER, BODY({ equityGrantId: 'GRANT-NOPE' }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });
  });

  describe('status codes: 403 vs 404, pinned as-is rather than changed here', () => {
    /**
     * MEASURED, AND IT CONTRADICTS WHAT I FILED. I wrote that the fix should
     * answer "404, not 403, matching assertGrantOwnership's existing choice".
     * `assertGrantOwnership` does not make that choice — it delegates to the
     * shared `assertCompanyOwnership`, whose own docblock calls it "only the
     * 403 wrapper" (middleware/companyScope.js). So:
     *
     *     cross-tenant grant -> 403 'resource belongs to another company'
     *     nonexistent grant  -> 404 'Equity grant not found'
     *
     * That IS distinguishable, so this endpoint can be used to confirm which
     * grantIds exist at other companies — an enumeration oracle.
     *
     * NOT FIXED HERE, deliberately. The 403 comes from a shared helper used
     * across 53+ call sites (#1148), and collapsing it to 404 is a repo-wide
     * response-contract change, not part of a cross-tenant write fix. Doing it
     * inside this PR would also mean this security fix could not be reviewed
     * independently of a behaviour change affecting every scoped endpoint.
     *
     * Pinned rather than left unasserted so the distinction is recorded as
     * KNOWN and currently-present: if someone later collapses them, these two
     * tests fail and point at the decision instead of the change landing
     * silently. Filed separately.
     *
     * What this fix DOES close is the valuable half: the grant's share count
     * and strike price are no longer reachable, and no write occurs.
     */
    it('a cross-tenant grant answers 403 and a nonexistent one 404 (known oracle)', async () => {
      const victim = await create(FOUNDER, BODY({ equityGrantId: 'GRANT-VICTIM' }));
      const absent = await create(FOUNDER, BODY({ equityGrantId: 'GRANT-NOPE' }));

      expect(victim.statusCode).toBe(403);
      expect(absent.statusCode).toBe(404);
      // Neither reveals anything ABOUT the grant beyond its existence, and
      // neither performs a write — which is what this issue was filed for.
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
    });

    it('the stakeholder check answers 404 for BOTH cases', async () => {
      // assertStakeholderInCompany is new in this fix, so it was free to make
      // the anti-enumeration choice the grant path cannot make without
      // changing a shared helper. Same status AND same body for
      // "another company's" and "does not exist".
      const victim = await create(FOUNDER, BODY({ stakeholderId: 'sh-victim' }));
      const absent = await create(FOUNDER, BODY({ stakeholderId: 'sh-nope' }));

      expect(victim.statusCode).toBe(404);
      expect(absent.statusCode).toBe(404);
      expect(victim.body).toEqual(absent.body);
    });

    it('does not leak the victim grant\'s share count in the error', async () => {
      // exerciseService.js:232 answers "Only N shares available" — real data
      // about another tenant's grant. Guarding BEFORE the service call is what
      // keeps that unreachable, so this pins the ordering rather than trusting it.
      const res = await create(FOUNDER, BODY({
        equityGrantId: 'GRANT-VICTIM', sharesRequested: 999999,
      }));
      expect(JSON.stringify(res.body)).not.toMatch(/10000|available/i);
    });
  });

  describe('stakeholderId is scoped too', () => {
    it('refuses a stakeholder at another company', async () => {
      const res = await create(FOUNDER, BODY({ stakeholderId: 'sh-victim' }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('refuses a stakeholder with no tenancy', async () => {
      const res = await create(FOUNDER, BODY({ stakeholderId: 'sh-untenanted' }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('refuses an unresolvable stakeholder', async () => {
      // #1064 is a live equity grant referencing a nonexistent stakeholder;
      // this was a mechanism for creating more of them.
      const res = await create(FOUNDER, BODY({ stakeholderId: 'sh-nope' }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('ACCEPTS a stakeholder tenanted under a #970 alias', async () => {
      const res = await create(FOUNDER, BODY({ stakeholderId: 'sh-mine-alias' }));
      expect(ExerciseService.createExerciseRequest).toHaveBeenCalled();
      expect(res.statusCode).toBe(201);
    });

    it('a throwing Stakeholder lookup fails CLOSED', async () => {
      // The dangerous direction: "could not disprove ownership, so allow" would
      // turn an outage in the stakeholder table into a cross-tenant equity write.
      Stakeholder.findByStakeholderId.mockImplementation(async () => {
        throw new Error('zerodb down');
      });
      const res = await create(FOUNDER, BODY());
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });
  });

  describe('legitimate exercises still work', () => {
    /**
     * Weighted at least as heavily as the refusals. This guard sits in front of
     * the only way to create an exercise request, so over-denial here breaks
     * the whole feature for everyone — worse than the leak it replaces, and
     * #1688's own first revision shipped exactly that.
     */
    it('a founder exercising their OWN grant is allowed through', async () => {
      const res = await create(FOUNDER, BODY());
      expect(ExerciseService.createExerciseRequest).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(201);
    });

    it('accepts an own grant tenanted under a #970 alias', async () => {
      const res = await create(FOUNDER, BODY({ equityGrantId: 'GRANT-MINE-ALIAS' }));
      expect(ExerciseService.createExerciseRequest).toHaveBeenCalled();
      expect(res.statusCode).toBe(201);
    });

    it('the service receives the ids unchanged', async () => {
      // The guard authorizes; it must not rewrite what gets stored. A fix that
      // silently substituted ids would pass every assertion above.
      await create(FOUNDER, BODY());
      const sent = ExerciseService.createExerciseRequest.mock.calls[0][0];
      expect(sent.companyId).toBe(OWNER_CO);
      expect(sent.equityGrantId).toBe('GRANT-MINE');
      expect(sent.stakeholderId).toBe('sh-mine');
    });

    it('super_admin may exercise across companies', async () => {
      // Platform roles keep platform-wide reach via assertCompanyOwnership's
      // own isPlatformRole short-circuit — #1007's rule, not reimplemented here.
      const res = await create(PLATFORM, BODY({
        companyId: VICTIM_CO, equityGrantId: 'GRANT-VICTIM', stakeholderId: 'sh-victim',
      }));
      expect(ExerciseService.createExerciseRequest).toHaveBeenCalled();
      expect(res.statusCode).toBe(201);
    });

    it('super_admin is still refused a stakeholder in the WRONG company', async () => {
      // assertStakeholderInCompany is a CONSISTENCY check, so it passes no role
      // to isCompanyScopeSatisfied — that helper short-circuits to true for a
      // platform role, which is right for authorization and wrong here. A
      // request filed under VICTIM_CO naming an OWNER_CO stakeholder is simply
      // an inconsistent row, whoever creates it.
      //
      // This is the single-word change most likely to be made by a future
      // reviewer "for consistency", so it gets its own test.
      const res = await create(PLATFORM, BODY({
        companyId: VICTIM_CO, equityGrantId: 'GRANT-VICTIM', stakeholderId: 'sh-mine',
      }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });
  });

  describe('existing validation still runs first', () => {
    it('a missing equityGrantId is still a 400, not a 404', async () => {
      // The required-fields check precedes the ownership guards, so a malformed
      // request keeps its clear 400 rather than becoming a confusing "not found".
      const body = BODY();
      delete body.equityGrantId;
      const res = await create(FOUNDER, body);
      expect(res.statusCode).toBe(400);
      expect(ExerciseService.resolveGrantExercisableShares).not.toHaveBeenCalled();
    });

    it('a non-positive sharesRequested is still a 400', async () => {
      const res = await create(FOUNDER, BODY({ sharesRequested: 0 }));
      expect(res.statusCode).toBe(400);
    });

    it('a caller at another company is still refused on companyId alone', async () => {
      // #909's guard must keep working — it is a different check from the two
      // this issue adds, and nothing else here would catch its removal.
      const res = await create(FOUNDER, BODY({ companyId: VICTIM_CO }));
      expect(ExerciseService.createExerciseRequest).not.toHaveBeenCalled();
      expect([403, 404]).toContain(res.statusCode);
    });
  });
});
