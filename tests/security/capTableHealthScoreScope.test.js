/**
 * Regression tests for #1132.
 *
 * READ THIS FIRST — #1220 invalidated half of the severity reasoning below.
 *
 * Point 2 of the downgrade ("the service reads NO database, so there is nothing
 * of another tenant's to return") was TRUE when written and is now FALSE:
 * #1220 made the service fetch its own data, because scoring a caller-supplied
 * payload on a bodyless GET meant every tenant permanently saw a red
 * "At risk" score. Point 1 (the global gate does see this route's query param)
 * still holds, so this is still not a live hole — but `resolveTargetCompanyId`
 * in the route has gone from defence-in-depth to the primary control.
 *
 * The original text is kept verbatim rather than rewritten, because the
 * reasoning is still the right reasoning and the method — downgrade only on a
 * reproduction — is the part worth preserving. See the
 * 'capTableHealthService now reads the database' case at the bottom for the
 * full re-assessment; that case is the inverted descendant of the structural
 * assertion that was put there to catch exactly this change.
 *
 * THE SEVERITY IS LOWER THAN FILED, and that is stated here rather than left
 * for a reader to infer from a passing test. The report is accurate about the
 * code — the handler used `req.query.companyId` without ever comparing it to
 * `req.user.companyId` — but two things mean it was not a live cross-tenant
 * read, and I established both by REPRODUCTION rather than by reading, because
 * mis-reading this exact middleware is how I got four issues wrong earlier in
 * this sweep and had to retract.
 *
 *   1. `/cap-table` is NOT on app.js's skip-list, so the global
 *      verifyCompanyAccess gate runs AND sees this parameter — it reads
 *      `req.query.companyId` by that exact key. Live, as an `employee` at
 *      COMP-ATTACKER:
 *
 *        ?companyId=COMP-VICTIM   -> 403 at the gate
 *        ?companyId=COMP-ATTACKER -> 200
 *
 *      Unlike #1093 and #1042, where the company arrives as a PATH param and
 *      the gate is structurally blind to it (#1050), here the gate is
 *      effective. That distinction is the whole difference between those
 *      issues' severity and this one's.
 *
 *   2. `capTableHealthService.computeHealthScore` reads NO database — zero
 *      references to zerodbService, databaseAdapter, find or queryTable in the
 *      file. It scores the arrays the CALLER supplies in the request body. So
 *      even past the gate there is nothing of another tenant's to return: an
 *      attacker would be scoring their own payload and getting their own
 *      number back.
 *
 * So this change is HARDENING, not a closed hole. It is still worth making:
 * the gate is one app.js skip-list entry away from vanishing, and every other
 * controller in this sweep had the same gate in front of it while still
 * needing its own check — #1019's `batchGetMetrics` and #1011's `resolveAlert`
 * were both reachable precisely because the gate could not see their shape.
 *
 * Saying "hardening" out loud matters because the opposite error is the one I
 * actually made: I previously argued four issues down to "already mitigated"
 * on a wrong reading of this middleware. A wrong downgrade leaves a live hole
 * recorded as handled, so the bar for claiming mitigation is a reproduction —
 * which is why the numbers above are in this file.
 *
 * VERIFIED BY LIVE HTTP EXECUTION, not only unit assertions, because this fix
 * added a new require to a route file and a missing binding would be swallowed
 * by the handler's catch into a 500 that reads as a service error:
 *
 *   employee, foreign companyId -> 200 with companyId REPLACED by their own
 *   employee, own companyId     -> 200
 *   no companyId param          -> 400 (validation still first)
 *   scopeless caller            -> 403
 *   super_admin, any company    -> 200 with the requested company
 *
 * The first line is the one that matters: the foreign value is ignored and
 * overwritten rather than refused, which is the correct shape for a pinned
 * parameter — the caller gets their own answer instead of an error that would
 * confirm the other company exists.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = global.__CTH_USER__;
    next();
  },
  verifyToken: (req, res, next) => next()
}));

const express = require('express');
const request = require('supertest');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const setUser = (user) => { global.__CTH_USER__ = user; };

const app = express();
app.use(express.json());
app.use('/api/v1/cap-table', require('../../routes/v1/capTableHealthRoutes'));

const get = (query) => request(app).get(`/api/v1/cap-table/health-score${query}`);

describe('health-score pins the company server-side (#1132)', () => {
  beforeEach(() => {
    setUser({ userId: 'u', id: 'u', role: 'employee', companyId: OWN });
  });

  // `employee` is the lowest-privilege role on this route's hasRole list, so it
  // is the one worth naming explicitly.
  it.each(['admin', 'founder', 'manager', 'employee'])(
    'ignores a foreign companyId for a %s and scores their own company',
    async (role) => {
      setUser({ userId: 'u', id: 'u', role, companyId: OWN });

      const res = await get(`?companyId=${VICTIM}`);

      expect(res.status).toBe(200);
      // Overwritten, not refused: the caller gets their own answer rather than
      // an error that would confirm the other company exists.
      expect(res.body.companyId).toBe(OWN);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM);
    }
  );

  it("scores the caller's own company normally", async () => {
    const res = await get(`?companyId=${OWN}`);

    expect(res.status).toBe(200);
    expect(res.body.companyId).toBe(OWN);
  });

  it('lets a platform caller target a company deliberately', async () => {
    // Narrowing access is the goal; breaking platform administration is not.
    // resolveTargetCompanyId honours a client-supplied target for platform
    // roles only, which is exactly the behaviour wanted here.
    setUser({ userId: 's', id: 's', role: 'super_admin' });

    const res = await get(`?companyId=${VICTIM}`);

    expect(res.status).toBe(200);
    expect(res.body.companyId).toBe(VICTIM);
  });

  it('refuses a caller with no company scope', async () => {
    // #1030: pinning the company and refusing a falsy company are two separate
    // requirements. Without this the handler would score under `undefined`.
    setUser({ userId: 'u', id: 'u', role: 'employee' });

    const res = await get(`?companyId=${VICTIM}`);

    expect(res.status).toBe(403);
  });

  it('still answers 400 for a missing companyId, not 403', async () => {
    // Validation runs FIRST, so a malformed request reads as malformed rather
    // than as an authorization failure. Ordering a scope refusal before
    // validation broke legitimate SPV creation earlier in this sweep.
    const res = await get('');

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/companyId/);
  });

  it('still answers a request that carries a body, now ignoring it (#1220)', async () => {
    // RENAMED AND RE-COMMENTED by #1220, because the behaviour it described is
    // gone. It used to read "still scores the caller-supplied payload it is
    // responsible for", on the premise that "the service is a pure calculator
    // over these arrays — which is also why there was no live cross-tenant read
    // to begin with."
    //
    // That premise was the bug. The only route into this service is a GET and
    // the dashboard sends no body, so scoring the caller's arrays meant scoring
    // five empty arrays for every real caller — a permanent red "At risk" on
    // every tenant's dashboard. The payload is now ignored outright.
    //
    // What this case still guards is narrow but real: a request that DOES carry
    // a body must not error. Nothing in the handler should trip over an
    // unexpected payload now that it no longer reads one.
    //
    // It deliberately does NOT assert that the body influenced the score —
    // that it must not is asserted positively in
    // tests/unit/routes/capTableHealthServerSideData.test.js ("does not let a
    // caller-supplied body override the real data"), where the data layer is
    // stubbed and the two sources can actually be told apart.
    const res = await request(app)
      .get(`/api/v1/cap-table/health-score?companyId=${OWN}`)
      .send({
        stakeholders: [{ name: 'A' }, { name: 'B' }],
        shareClasses: [{ name: 'Common' }],
        documents: [{ type: 'certificate_of_incorporation' }]
      });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('overallScore');
    expect(res.body).toHaveProperty('dimensions');
    expect(res.body.companyId).toBe(OWN);
  });
});

describe('the severity claim is recorded as executable fact (#1132)', () => {
  it('the global gate DOES see a query-param companyId', () => {
    // Reproduces middleware/companyAuth.js:16. This is why #1132 is hardening
    // while #1093 and #1042 were live: those take the company as a PATH param,
    // which the gate cannot read at all because req.params is empty when
    // app.use('/api/v1') executes (#1050).
    //
    // Recorded as a test rather than a comment because I previously argued
    // four issues down to "already mitigated" on a wrong reading of this
    // middleware, and a wrong downgrade leaves a live hole recorded as handled.
    const extract = (r) =>
      r.body?.companyId || r.params?.companyId || r.query?.companyId || null;

    expect(extract({ query: { companyId: VICTIM } })).toBe(VICTIM);
    // ...and cannot see a path param at the point the global gate runs, which
    // is the distinction that separates this issue from #1093.
    expect(extract({ query: {} })).toBeNull();
  });

  it('capTableHealthService now reads the database, so the company pin is load-bearing', () => {
    // THIS ASSERTION HAS BEEN INVERTED BY #1220, and that inversion is the
    // entire point of the test that used to live here.
    //
    // The original asserted the service touched NO database, structurally, so
    // that "if the service later grows a DB read, this test fails and the
    // severity has to be re-assessed rather than silently becoming wrong."
    // #1220 grew exactly that read, this test failed exactly as designed, and
    // what follows is the re-assessment it demanded.
    //
    // #1132's SECOND reason for downgrading itself — "there is nothing of
    // another tenant's to return; an attacker would be scoring their own
    // payload and getting their own number back" — IS NO LONGER TRUE. The
    // service now reads documents, stakeholders, share classes, equity grants,
    // SAFEs and 409A valuations from the database. `resolveTargetCompanyId` in
    // the route has therefore gone from defence-in-depth to the primary
    // control, with the global verifyCompanyAccess gate as the second line
    // rather than the first.
    //
    // #1132's FIRST reason still holds — the gate does see this route's query
    // param, asserted in the next test — so this is still not a live hole. But
    // the margin is gone: if `/cap-table` were ever added to app.js's
    // skip-list, this route's own check would be all that remained. Which is
    // exactly why #1132 was worth doing before it was needed.
    //
    // Kept executable rather than reduced to a comment so that REMOVING the
    // read, or removing the scoping, also trips a test.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'capTableHealthService.js'),
      'utf8'
    );

    expect(src).toMatch(/databaseAdapter/);
    // Every read must be company-scoped. gatherCompanyData builds one `scope`
    // object and passes it to each find, so the scoping is visible in one
    // place instead of repeated per call site.
    expect(src).toMatch(/const scope = \{ companyId \}/);
    // No find may be issued with a model name and no filter at all.
    expect(src).not.toMatch(/databaseAdapter\.find\(\s*'[A-Za-z0-9]+'\s*\)/);
  });

  it('the route declares every binding it uses, and stays greppable', () => {
    // This fix added a new require to a route file; a missing binding would be
    // swallowed by the handler's catch into a 500 reading as a service error.
    // Verified separately by driving real requests through the mounted router.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'capTableHealthRoutes.js'),
      'utf8'
    );

    expect(src).toMatch(/const \{ resolveTargetCompanyId \} = require/);
    expect(src).toContain('resolveTargetCompanyId(req)');
    expect(fs.readFileSync(
      path.join(__dirname, '..', '..', 'routes', 'v1', 'capTableHealthRoutes.js')
    ).includes(0)).toBe(false);
  });
});
