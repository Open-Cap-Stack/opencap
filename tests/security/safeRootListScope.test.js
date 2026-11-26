/**
 * Issue #996 — the last remaining `|| 'default'` site: GET /api/v1/safes.
 *
 * This is the issue's documented TRUE NEGATIVE, and these tests exist to keep
 * it one. The route's own comment claimed the dangerous behaviour:
 *
 *     // Always delegate to getCompanySAFEs — it handles null/default
 *     // companyId by returning all
 *
 * "by returning all" describes precisely the #834 leak that
 * `safeController.getCompanySAFEs` was hardened AGAINST. The code is correct
 * and the prose is wrong, which is the more dangerous way round: a future
 * "simplification" that makes the controller match its own documentation would
 * reintroduce a cross-tenant read, and nothing would fail.
 *
 * So the point of this suite is NOT to prove a bug — it is to convert that
 * prose into an executable assertion. #996's own lesson is that this pattern
 * produces false positives in both directions (`auditLogController.js:25` is
 * the other true negative), and the #962 route guard had to be behavioural
 * rather than a static grep for exactly this reason.
 *
 * The three properties pinned here:
 *   1. a caller with NO company scope gets an empty list, never every
 *      company's SAFEs (#834)
 *   2. a scoped caller is confined to their own company
 *   3. the literal string 'default' is never used as a tenant value in a query
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SAFE', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../middleware/companyScope', () => {
  const actual = jest.requireActual('../../middleware/companyScope');
  return actual;
});

const SAFE = require('../../models/SAFE');
const safeController = require('../../controllers/safeController');

function mockRes() {
  const res = {
    statusCode: 200,
    status: jest.fn(function (c) { this.statusCode = c; return this; }),
    json: jest.fn().mockReturnThis(),
  };
  return res;
}

/**
 * Drive the ROOT GET the way routes/v1/safeRoutes.js does. The route handler
 * is an inline closure, so this mirrors its one job — deriving the companyId
 * param from the caller — and then calls the real controller.
 *
 * Kept deliberately in step with the route rather than importing it: an
 * express Router cannot be invoked directly without a full request, and the
 * thing under test is the SCOPE DECISION, which lives in the controller.
 */
function rootListAsRouteDoes(user) {
  const req = {
    params: { companyId: user?.companyId },
    query: {},
    user,
  };
  return req;
}

beforeEach(() => {
  jest.clearAllMocks();
  // If the controller ever issues an unscoped read, this is what it would get:
  // every company's SAFEs. Any test that returns these rows has found a leak.
  SAFE.find.mockResolvedValue([
    { safeId: 'SAFE-1', companyId: 'comp_a', amount: 100000, createdAt: '2026-01-01' },
    { safeId: 'SAFE-2', companyId: 'comp_b', amount: 250000, createdAt: '2026-01-02' },
    { safeId: 'SAFE-3', companyId: 'comp_c', amount: 500000, createdAt: '2026-01-03' },
  ]);
});

describe('#996 GET /safes — a caller with no company scope must not receive every company\'s SAFEs', () => {
  it('returns an empty list rather than all tenants\' rows', async () => {
    // The platform really does mint scopeless tokens — every authController
        // mint site uses `companyId: user.companyId || null` (#996/#1033) — so
    // this is a reachable caller, not a synthetic one.
    const req = rootListAsRouteDoes({ userId: 'u1', role: 'founder', companyId: null });
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.success).toBe(true);
    expect(payload.data).toEqual([]);
    expect(payload.pagination.total).toBe(0);
  });

  it('does not query the SAFE table at all for an unscoped caller', async () => {
    // Stronger than asserting the response: a filter built from an undefined
    // companyId serialises away and matches every tenant (#1033), so "it
    // returned nothing" and "it read everything and the mock was empty" look
    // identical from the response alone.
    const req = rootListAsRouteDoes({ userId: 'u1', role: 'founder', companyId: undefined });
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    expect(SAFE.find).not.toHaveBeenCalled();
  });

  it('never uses the literal string \'default\' as a tenant value in a query', async () => {
    // The route used to synthesise `|| 'default'`. If that ever returns and
    // the controller stops special-casing it, 'default' becomes a REAL tenant
    // value written to and queried against — #996's whole point.
    const req = { params: { companyId: 'default' }, query: {}, user: { userId: 'u1', role: 'founder', companyId: null } };
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    for (const call of SAFE.find.mock.calls) {
      expect(call[0]?.companyId).not.toBe('default');
    }
    expect(res.json.mock.calls[0][0].data).toEqual([]);
  });

  it('treats an explicit \'default\' from a SCOPED caller as their own company, not a wildcard', async () => {
    const req = { params: { companyId: 'default' }, query: {}, user: { userId: 'u1', role: 'founder', companyId: 'comp_a' } };
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    expect(SAFE.find).toHaveBeenCalled();
    expect(SAFE.find.mock.calls[0][0].companyId).toBe('comp_a');
  });
});

describe('#996 GET /safes — a scoped caller is confined to their own company', () => {
  it('queries only the caller\'s own companyId', async () => {
    const req = rootListAsRouteDoes({ userId: 'u1', role: 'founder', companyId: 'comp_a' });
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    expect(SAFE.find).toHaveBeenCalled();
    expect(SAFE.find.mock.calls[0][0]).toMatchObject({ companyId: 'comp_a' });
  });

  it('403s a non-admin who names another company explicitly', async () => {
    const req = { params: { companyId: 'comp_b' }, query: {}, user: { userId: 'u1', role: 'founder', companyId: 'comp_a' } };
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SAFE.find).not.toHaveBeenCalled();
  });

  it('403s a company-scoped `admin` who names another company — admin is not platform-wide (#1007)', async () => {
    const req = { params: { companyId: 'comp_b' }, query: {}, user: { userId: 'u2', role: 'admin', companyId: 'comp_a' } };
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SAFE.find).not.toHaveBeenCalled();
  });

  it('lets super_admin name another company', async () => {
    const req = { params: { companyId: 'comp_b' }, query: {}, user: { userId: 'u3', role: 'super_admin', companyId: 'comp_hq' } };
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(SAFE.find.mock.calls[0][0].companyId).toBe('comp_b');
  });

  it('normalises role casing, so a stored \'Super_Admin\' is still a platform role (#1175)', async () => {
    const req = { params: { companyId: 'comp_b' }, query: {}, user: { userId: 'u4', role: 'Super_Admin', companyId: 'comp_hq' } };
    const res = mockRes();

    await safeController.getCompanySAFEs(req, res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(SAFE.find.mock.calls[0][0].companyId).toBe('comp_b');
  });
});

describe('#996 the route file itself no longer manufactures a tenant-shaped string', () => {
  const fs = require('fs');
  const path = require('path');
  const routeSrc = fs.readFileSync(
    path.join(__dirname, '../../routes/v1/safeRoutes.js'),
    'utf8'
  );

  /**
   * Comments stripped before scanning. The fix's own comment quotes the
   * expression it removed in order to explain why it was wrong, and the first
   * version of this assertion failed on that quotation — the same trap the
   * prose test below documents. An assertion about CODE has to look at code.
   *
   * Both comment forms are stripped. The first version of this helper handled
   * only line comments, on the assumption that this file had no block
   * comments — it has a file-header JSDoc, and the guard case below is what
   * caught that rather than the scan silently reading header prose as code.
   * That is the whole reason the guard exists: an assumption about the input
   * to a source scan should fail loudly, not quietly widen what gets scanned.
   *
   * This is still not a parser — a sequence appearing inside a string literal
   * would fool it. Adequate here because the thing being asserted is the
   * absence of a specific expression, and a false PASS would require someone
   * to write that expression inside a string, which no route file does.
   */
  const codeOnly = routeSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');

  it('strips comments without eating the route definitions', () => {
    // Non-vacuity for the stripper itself: the comment text is gone and the
    // live routes survive. Without this, a stripper that deleted everything
    // would make every scan below pass.
    expect(codeOnly).not.toMatch(/Issue #996/);
    expect(codeOnly).toMatch(/router\.get\('\/'/);
  });

  it('contains no `|| \'default\'` scope fallback in live code', () => {
    expect(codeOnly).not.toMatch(/\|\|\s*'default'/);
    // Non-vacuity: the strip must not have eaten the route handler itself.
    expect(codeOnly).toMatch(/getCompanySAFEs/);
  });

  it('does not claim in prose that a null/default companyId returns all companies', () => {
    // The comment that made this a liability was:
    //   "it handles null/default companyId by returning all"
    //
    // A naive /returning all/ scan over the whole file cannot work, and the
    // first version of this test proved it by failing on the FIX: the
    // replacement comment quotes the old claim in order to explain why it was
    // wrong. Quoting a falsehood and asserting it are opposites, and a regex
    // over raw source cannot tell them apart.
    //
    // So the assertion is narrowed to the shape that actually encodes the
    // dangerous instruction — the claim made ABOUT the delegation, in the
    // present tense, as a statement of how the code behaves. A quotation is
    // introduced by `"` or `claiming`/`claimed` and is excluded.
    const dangerousClaim = /(?<!["'`])\bit handles [^\n]*by returning all\b/i;
    expect(routeSrc).not.toMatch(dangerousClaim);

    // And the positive half: the file must still say what the behaviour IS,
    // so the next reader is not left to infer it from the controller.
    expect(routeSrc).toMatch(/own company|caller's own/i);
  });
});
