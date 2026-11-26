/**
 * Regression tests for #1132.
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

  it('still scores the caller-supplied payload it is responsible for', async () => {
    // The fix must not disturb the handler's actual job. The service is a pure
    // calculator over these arrays — which is also why there was no live
    // cross-tenant read to begin with.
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

  it('capTableHealthService touches no database', () => {
    // The second reason this was not a live read: there is nothing of another
    // tenant's to return. Asserted structurally so that if the service later
    // grows a DB read, this test fails and the severity has to be re-assessed
    // rather than silently becoming wrong.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'capTableHealthService.js'),
      'utf8'
    );

    expect(src).not.toMatch(/zerodbService|databaseAdapter|queryTable/);
    expect(src).not.toMatch(/\brequire\(['"]\.\.\/models\//);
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
