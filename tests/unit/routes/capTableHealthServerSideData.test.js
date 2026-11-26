/**
 * Issue #1220 — the Cap Table Health score scored an empty cap table for every
 * caller, on every company, no matter how much real data existed.
 *
 * `routes/v1/capTableHealthRoutes.js` built its scoring input from `req.body`:
 *
 *     documents:    req.body?.documents    || [],
 *     stakeholders: req.body?.stakeholders || [],
 *     shareClasses: req.body?.shareClasses || [],
 *     equityGrants: req.body?.equityGrants || [],
 *     safes:        req.body?.safes        || []
 *
 * but the route is a plain GET, and the dashboard calls it as a bodyless GET
 * (`GET /api/v1/cap-table/health-score?companyId=...`). A GET carries no body
 * in browser fetch, so every one of those five arrays fell back to `[]` for
 * every real caller, and four of the six weighted dimensions score 0 on an
 * empty array. The widget is the first and most prominent metric on the
 * dashboard and showed an alarming red "At risk" to every tenant permanently.
 *
 * The fix is the issue's option 2: the service fetches its own data, scoped to
 * the resolved companyId, so the score cannot be starved by a caller that sends
 * no payload. This matches how every other dashboard metric is computed and
 * removes the whole "caller forgot to send data" class.
 *
 * These tests drive the real route through supertest with the data layer
 * stubbed, so they exercise the actual wiring rather than the service in
 * isolation. RED on pre-fix code.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = global.__CTH1220_USER__;
    next();
  },
  verifyToken: (req, res, next) => next()
}));

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn().mockResolvedValue(null)
}));

const express = require('express');
const request = require('supertest');
const databaseAdapter = require('../../../services/databaseAdapter');

const OWN = 'COMP-OWN';

/**
 * Issue #1411: assert a read is scoped to the caller's own company, on the
 * VALUE rather than on one key name.
 *
 * This guard previously asserted `query.companyId === OWN` on every read. The
 * documents table carries tenancy under BOTH `companyId` and `ownerCompany`
 * (documentController.createDocument writes the first,
 * clerkyIntegrationController the second, and models/Document.js declares only
 * the second), and ZeroDB supports no OR — so a correctly-scoped read of that
 * table is now a PAIR of queries, one per spelling.
 *
 * The literal assertion failed the `ownerCompany` half of a read that is
 * properly scoped, which would have pushed the next person toward deleting the
 * second query and silently reintroducing the undercount this guard exists to
 * prevent. What it is actually for: every read names the caller's own company,
 * exactly one tenancy term per read, and no read goes out bare.
 */
const TENANCY_KEYS = /^(companyId|company_id|ownerCompany|ownerCompanyId|ParentCompanyID|parentCompanyId)$/;

function expectScopedToOwnCompany(query) {
  const scopeValues = Object.entries(query || {})
    .filter(([k]) => TENANCY_KEYS.test(k))
    .map(([, v]) => v);

  expect(scopeValues).toHaveLength(1);
  expect(scopeValues[0]).toBe(OWN);
}

const setUser = (user) => { global.__CTH1220_USER__ = user; };

const app = express();
app.use(express.json());
app.use('/api/v1/cap-table', require('../../../routes/v1/capTableHealthRoutes'));

const get = (query = `?companyId=${OWN}`) =>
  request(app).get(`/api/v1/cap-table/health-score${query}`);

/**
 * A company with a genuinely healthy cap table: all five required document
 * types, two fully-populated stakeholders, two clean share classes, no SAFEs.
 * Mirrors the shape the ainative-studio production account actually has.
 */
const healthyFixture = () => ({
  documents: [
    { companyId: OWN, type: 'articles_of_incorporation' },
    { companyId: OWN, type: 'bylaws' },
    { companyId: OWN, type: 'stock_plan' },
    { companyId: OWN, type: 'shareholder_agreement' },
    { companyId: OWN, type: 'board_consents' }
  ],
  stakeholders: [
    {
      companyId: OWN,
      stakeholderId: 'sh_1',
      name: 'Founder One',
      email: 'one@example.com',
      role: 'founder',
      sharesOwned: 8000000,
      shareClass: 'Class B Common',
      address: '1 Main St',
      taxId: '00-0000001'
    },
    {
      companyId: OWN,
      stakeholderId: 'sh_2',
      name: 'Employee Two',
      email: 'two@example.com',
      role: 'employee',
      sharesOwned: 500000,
      shareClass: 'Class A Common',
      address: '2 Main St',
      taxId: '00-0000002'
    }
  ],
  shareClasses: [
    {
      companyId: OWN,
      shareClassId: 'sc_1',
      name: 'Class A Common',
      classType: 'common',
      authorizedShares: 2000000,
      issuedShares: 500000
    },
    {
      companyId: OWN,
      shareClassId: 'sc_2',
      name: 'Class B Common',
      classType: 'common',
      authorizedShares: 8000000,
      issuedShares: 8000000
    }
  ],
  equityGrants: [],
  safes: []
});

/**
 * Route the stubbed adapter by model name so each dimension can be starved or
 * fed independently.
 *
 * `ShareClass` deliberately returns share classes AND SAFEs interleaved,
 * because that is what the real read does: models/ShareClass.js and
 * models/SAFE.js both `createModel('securities')`, so the two record types
 * share one table and a read for either returns both. A stub that separated
 * them would hide the bug the fix has to handle.
 */
const stubData = (fixture) => {
  databaseAdapter.find.mockImplementation(async (model) => {
    switch (model) {
      case 'Document': return fixture.documents || [];
      case 'Stakeholder': return fixture.stakeholders || [];
      case 'ShareClass': return [...(fixture.shareClasses || []), ...(fixture.safes || [])];
      case 'EquityGrant': return fixture.equityGrants || [];
      case 'Valuation409A': return fixture.valuations || [];
      default: return [];
    }
  });
};

describe('Issue #1220 — health score reads its own data on a bodyless GET', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setUser({ userId: 'u', id: 'u', role: 'founder', companyId: OWN });
  });

  it('scores a healthy cap table well above zero with NO request body', async () => {
    stubData(healthyFixture());

    // Exactly what the dashboard sends: a GET with no body at all.
    const res = await get();

    expect(res.status).toBe(200);
    // Pre-fix this was 23/'F' for every caller — the floor produced by
    // scoring five empty arrays (safeNoteStatus 100 and structuralCleanliness
    // 50 are the only non-zero dimensions on empty input).
    expect(res.body.overallScore).toBeGreaterThan(50);
    expect(res.body.grade).not.toBe('F');
  });

  it('reflects real documents in the documentCompleteness dimension', async () => {
    stubData(healthyFixture());

    const res = await get();

    expect(res.body.dimensions.documentCompleteness.score).toBe(100);
    expect(res.body.dimensions.documentCompleteness.missingTypes).toHaveLength(0);
  });

  it('reflects real stakeholders in the OCTA and completeness dimensions', async () => {
    stubData(healthyFixture());

    const res = await get();

    expect(res.body.dimensions.octaCompliance.score).toBeGreaterThan(0);
    expect(res.body.dimensions.octaCompliance.stakeholderCount).toBe(2);
    expect(res.body.dimensions.stakeholderCompleteness.score).toBeGreaterThan(0);
  });

  it('reflects real share classes in the structural dimension', async () => {
    stubData(healthyFixture());

    const res = await get();

    expect(res.body.dimensions.structuralCleanliness.shareClassCount).toBe(2);
    // Clean fixture: nothing issued beyond authorized.
    expect(res.body.dimensions.structuralCleanliness.issues).toHaveLength(0);
    expect(res.body.dimensions.structuralCleanliness.score).toBe(100);
  });

  it('does not let a caller-supplied body override the real data', async () => {
    // The old handler trusted the body. A caller must not be able to inflate
    // (or deflate) the score for a company by sending a fabricated payload —
    // this is the score the dashboard presents as fact about the tenant.
    stubData(healthyFixture());

    const res = await request(app)
      .get(`/api/v1/cap-table/health-score?companyId=${OWN}`)
      .send({
        documents: [],
        stakeholders: [],
        shareClasses: [],
        safes: [{ investor: 'fake' }]
      });

    expect(res.status).toBe(200);
    expect(res.body.dimensions.documentCompleteness.score).toBe(100);
    expect(res.body.dimensions.octaCompliance.stakeholderCount).toBe(2);
  });

  it('scopes every data read to the resolved company', async () => {
    stubData(healthyFixture());

    await get();

    expect(databaseAdapter.find).toHaveBeenCalled();
    // No read may go out unscoped: an unfiltered find on these tables would
    // score another tenant's documents and stakeholders into this answer.
    for (const [, query] of databaseAdapter.find.mock.calls) {
      expect(query).toBeDefined();
      expectScopedToOwnCompany(query);
    }
  });

  it('still pins the company server-side, ignoring a foreign query param (#1132)', async () => {
    stubData(healthyFixture());

    const res = await get('?companyId=COMP-VICTIM');

    expect(res.status).toBe(200);
    expect(res.body.companyId).toBe(OWN);
    // Every read must use the caller's own company, not the one they asked for.
    for (const [, query] of databaseAdapter.find.mock.calls) {
      expectScopedToOwnCompany(query);
    }
  });

  it('coerces numeric string share counts rather than comparing them as text', async () => {
    // Production returns these as STRINGS: the live ainative-studio share
    // classes come back as issuedShares "500000", authorizedShares "2000000".
    // `"500000" > "2000000"` is TRUE in JS (lexicographic), so an untouched
    // string comparison reports a bogus over-issuance and docks 25 points from
    // a perfectly clean cap table.
    const fixture = healthyFixture();
    fixture.shareClasses = [
      {
        companyId: OWN,
        shareClassId: 'sc_1',
        name: 'Class A Common',
        authorizedShares: '2000000',
        issuedShares: '500000'
      }
    ];
    stubData(fixture);

    const res = await get();

    expect(res.body.dimensions.structuralCleanliness.issues).toHaveLength(0);
    expect(res.body.dimensions.structuralCleanliness.score).toBe(100);
  });

  it('still flags a genuine over-issuance', async () => {
    const fixture = healthyFixture();
    fixture.shareClasses = [
      {
        companyId: OWN,
        shareClassId: 'sc_1',
        name: 'Class A Common',
        authorizedShares: 1000,
        issuedShares: 5000
      }
    ];
    stubData(fixture);

    const res = await get();

    expect(res.body.dimensions.structuralCleanliness.issues).toHaveLength(1);
    expect(res.body.dimensions.structuralCleanliness.score).toBeLessThan(100);
  });

  it('separates share classes from SAFEs even though both live in `securities`', async () => {
    // models/ShareClass.js and models/SAFE.js both createModel('securities'),
    // so a naive read of that table returns each other's rows. A SAFE counted
    // as a share class has no authorizedShares and would read as an
    // over-issuance or inflate shareClassCount.
    const fixture = healthyFixture();
    fixture.safes = [
      { companyId: OWN, safeId: 'safe_1', investorName: 'Angel', investmentAmount: 50000 }
    ];
    stubData(fixture);

    const res = await get();

    expect(res.body.dimensions.structuralCleanliness.shareClassCount).toBe(2);
    expect(res.body.dimensions.safeNoteStatus.count).toBe(1);
  });

  it('still scores a genuinely empty company low, rather than faking health', async () => {
    // The fix must not paper over a real problem: a company with nothing set up
    // should still read as unhealthy.
    stubData({ documents: [], stakeholders: [], shareClasses: [], equityGrants: [], safes: [] });

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body.overallScore).toBeLessThan(50);
    expect(res.body.dimensions.octaCompliance.score).toBe(0);
  });

  it('survives a data-layer failure instead of 500ing the whole dashboard', async () => {
    // One unreachable table must not take out the first widget on the page.
    databaseAdapter.find.mockRejectedValue(new Error('ZeroDB unavailable'));

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('overallScore');
  });

  it('still refuses a caller with no company scope', async () => {
    setUser({ userId: 'u', id: 'u', role: 'employee' });
    stubData(healthyFixture());

    const res = await get('?companyId=COMP-VICTIM');

    expect(res.status).toBe(403);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('still answers 400 for a missing companyId before reading anything', async () => {
    stubData(healthyFixture());

    const res = await get('');

    expect(res.status).toBe(400);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });
});
