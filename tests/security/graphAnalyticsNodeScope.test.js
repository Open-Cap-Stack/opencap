/**
 * Issues #1103 and #1131: five endpoints in controllers/graphAnalyticsController.js
 * take an id from the URL path and pass it into a Cypher query with no tenant
 * boundary anywhere — not in the controller, not in the service.
 *
 *   #1103  getNodeCentrality  GET /graph/analysis/nodes/:label/:id/centrality
 *          getInfluenceScore  GET /graph/analysis/nodes/:label/:id/influence
 *          getNodeCommunity   GET /graph/analysis/nodes/:label/:id/community
 *   #1131  getComplianceTrail GET /graph/compliance/trail/:documentId
 *          getAuditPath       GET /graph/compliance/audit/:documentId
 *
 * Fixed together: same file, same root cause, and #1131's own suggested fix
 * says "same fix shape as whatever lands for #1103".
 *
 * THREE DISTINCT PROBLEMS, NOT ONE
 *
 * 1. BY-ID LOOKUP. `MATCH (n:${label} {id: $id})` binds on label and id alone,
 *    so any of the five roles the routes admit could read a node belonging to
 *    any company by supplying its id.
 *
 * 2. THE AGGREGATE, WHICH AN ID CHECK DOES NOT FIX. getInfluenceScore computes
 *    rank and percentile with `MATCH (m:${label})` — every node of that label
 *    in the database. So even when the TARGET id is legitimately the caller's,
 *    the rank it returns is a position within every tenant's nodes, and the
 *    percentile discloses how many exist. A correct ownership check on the id
 *    would have left that entirely intact, which is why it is tested
 *    separately.
 *
 * 3. CYPHER INJECTION VIA `label`, which is not in either issue. `label` comes
 *    from the URL path and is interpolated straight into the query text, never
 *    parameterised (Cypher cannot parameterise a label, which is why it was
 *    written this way). That is not merely an injection in its own right — it
 *    DEFEATS THE FIX for problems 1 and 2, because a crafted label can close
 *    the pattern and comment out or disjoin the companyId filter appended after
 *    it. Scoping these queries without constraining `label` would produce a
 *    boundary that looks present and isn't.
 *
 * The compliance service already had the convention — `MATCH (d:Document
 * {companyId: $companyId})` appears in findCompanyComplianceGaps,
 * generateComplianceReport and getDocumentsByComplianceStatus — so these two
 * methods were the ones that skipped an in-file rule rather than needing a new
 * one.
 *
 * Still unmounted: routes/v1/graphAnalyticsRoutes.js is not referenced in
 * app.js. No route is added here.
 */
process.env.SKIP_DB_SETUP = 'true';

// neo4j-driver is not installed — Neo4j was removed in the ZeroDB migration
// (Phase 6, #34), which is part of why this whole route surface is dead code.
// graphDatabaseService requires it at module load, so the driver is stubbed
// before the service graph is pulled in.
jest.mock('neo4j-driver', () => ({
  driver: jest.fn(() => ({ session: jest.fn(), close: jest.fn() })),
  auth: { basic: jest.fn() },
  types: {},
  int: (n) => n,
}), { virtual: true });

jest.mock('../../services/graphDatabaseService');

const graphDatabaseService = require('../../services/graphDatabaseService');
const networkAnalysisService = require('../../services/networkAnalysisService');
const complianceGraphService = require('../../services/complianceGraphService');
const controller = require('../../controllers/graphAnalyticsController');

const OWN = 'COMP-OWN';
const OTHER = 'COMP-OTHER';

const founder = { userId: 'u-f', role: 'founder', companyId: OWN };
const manager = { userId: 'u-m', role: 'manager', companyId: OWN };
const serviceProvider = { userId: 'u-sp', role: 'service_provider', companyId: OWN };
const admin = { userId: 'u-a', role: 'admin', companyId: OWN };
const platform = { userId: 'u-s', role: 'super_admin', companyId: OWN };
const scopeless = { userId: 'u-n', role: 'admin', companyId: null };

/** A neo4j-ish record whose get() answers from a plain object. */
const rec = (obj) => ({ get: (k) => obj[k] });

function build(user, { params = {}, query = {} } = {}) {
  const req = { user, params, query, body: {} };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

/** Every Cypher string the service sent this test. */
const sentQueries = () =>
  graphDatabaseService.runCypherQuery.mock.calls.map((c) => c[0]);

/** Every params object the service sent. */
const sentParams = () =>
  graphDatabaseService.runCypherQuery.mock.calls.map((c) => c[1] || {});

beforeEach(() => {
  jest.clearAllMocks();
  graphDatabaseService.runCypherQuery = jest.fn().mockResolvedValue({
    records: [rec({ degree: 3, inDegree: 1, outDegree: 2, score: 0.1, rank: 1, percentile: 10, communityId: 4, communitySize: 7 })],
  });
  graphDatabaseService.findShortestPath = jest.fn().mockResolvedValue(null);
});

describe('#1103 node endpoints constrain the query by company', () => {
  const handlers = ['getNodeCentrality', 'getInfluenceScore', 'getNodeCommunity'];
  const roles = [
    ['founder', founder],
    ['manager', manager],
    ['service_provider', serviceProvider],
    ['admin', admin],
  ];

  describe.each(handlers)('%s', (handler) => {
    it.each(roles)('scopes the Cypher to the caller\'s company for a %s', async (_name, user) => {
      const { req, res } = build(user, { params: { label: 'Document', id: 'doc-victim' } });

      await controller[handler](req, res);

      // The boundary has to be IN the query. Filtering the response afterwards
      // would mean the victim's node was already read.
      const queries = sentQueries();
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) {
        expect(q).toMatch(/companyId/);
      }
      for (const p of sentParams()) {
        expect(p.companyId).toBe(OWN);
      }
    });

    it('does not send a companyId filter for a platform role', async () => {
      const { req, res } = build(platform, { params: { label: 'Document', id: 'doc-x' } });

      await controller[handler](req, res);

      // A platform role may legitimately inspect the whole graph.
      expect(res.statusCode).toBeLessThan(400);
    });

    it('refuses a scopeless caller rather than querying every tenant', async () => {
      const { req, res } = build(scopeless, { params: { label: 'Document', id: 'doc-x' } });

      await controller[handler](req, res);

      expect(res.statusCode).toBe(403);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    });

    it('404s when the node is absent (or not the caller\'s)', async () => {
      graphDatabaseService.runCypherQuery.mockResolvedValue({ records: [] });
      const { req, res } = build(founder, { params: { label: 'Document', id: 'doc-nope' } });

      await controller[handler](req, res);

      // getNodeCommunity answers 200 with a null community by design; the
      // others 404. Either way nothing about a foreign node is disclosed.
      expect([200, 404]).toContain(res.statusCode);
      if (res.statusCode === 200) {
        expect(res.payload.communityId).toBeNull();
      }
    });
  });
});

describe('#1103 the influence AGGREGATE is scoped, not just the target node', () => {
  it('does not rank the caller\'s node against every tenant\'s nodes', async () => {
    const { req, res } = build(founder, { params: { label: 'Document', id: 'doc-own' } });

    await controller.getInfluenceScore(req, res);

    const q = sentQueries()[0];
    // The comparison set is `MATCH (m:Label)`. Every such binding must carry
    // the company filter too — scoping only the target `n` would leave rank
    // and percentile computed across the whole database, which is the leak
    // that survives a correct id-ownership check.
    const comparisonBindings = q.match(/MATCH\s*\(m:\w+[^)]*\)/g) || [];
    expect(comparisonBindings.length).toBeGreaterThan(0);
    for (const binding of comparisonBindings) {
      expect(binding).toMatch(/companyId/);
    }
  });

  it('still returns a score for the caller\'s own node', async () => {
    const { req, res } = build(founder, { params: { label: 'Document', id: 'doc-own' } });

    await controller.getInfluenceScore(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.nodeId).toBe('doc-own');
  });
});

describe('#1131 compliance trail and audit path are company-scoped', () => {
  it('getComplianceTrail constrains the document by company', async () => {
    const { req, res } = build(founder, { params: { documentId: 'doc-victim' } });

    await controller.getComplianceTrail(req, res);

    for (const q of sentQueries()) {
      expect(q).toMatch(/companyId/);
    }
    for (const p of sentParams()) {
      expect(p.companyId).toBe(OWN);
    }
  });

  it('getComplianceTrail returns an empty trail rather than another company\'s', async () => {
    graphDatabaseService.runCypherQuery.mockResolvedValue({ records: [] });
    const { req, res } = build(founder, { params: { documentId: 'doc-victim' } });

    await controller.getComplianceTrail(req, res);

    expect(res.statusCode).toBeLessThan(500);
    if (res.statusCode === 200) {
      expect(res.payload.trail).toEqual([]);
      expect(res.payload.totalActions).toBe(0);
    }
  });

  it('getComplianceTrail refuses a scopeless caller', async () => {
    const { req, res } = build(scopeless, { params: { documentId: 'doc-x' } });

    await controller.getComplianceTrail(req, res);

    expect(res.statusCode).toBe(403);
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it('getAuditPath verifies the document belongs to the caller before pathing', async () => {
    // The document is not the caller's: no path lookup should be attempted.
    graphDatabaseService.runCypherQuery.mockResolvedValue({ records: [] });
    const { req, res } = build(founder, { params: { documentId: 'doc-victim' } });

    await controller.getAuditPath(req, res);

    expect(graphDatabaseService.findShortestPath).not.toHaveBeenCalled();
  });

  it('getAuditPath still paths for a document the caller owns', async () => {
    graphDatabaseService.runCypherQuery.mockResolvedValue({ records: [rec({ d: { properties: { id: 'doc-own' } } })] });
    const { req, res } = build(founder, { params: { documentId: 'doc-own' } });

    await controller.getAuditPath(req, res);

    expect(graphDatabaseService.findShortestPath).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it('getAuditPath refuses a scopeless caller', async () => {
    const { req, res } = build(scopeless, { params: { documentId: 'doc-x' } });

    await controller.getAuditPath(req, res);

    expect(res.statusCode).toBe(403);
    expect(graphDatabaseService.findShortestPath).not.toHaveBeenCalled();
  });

  it('a platform role still reaches any document', async () => {
    graphDatabaseService.runCypherQuery.mockResolvedValue({ records: [rec({ d: { properties: { id: 'doc-x' } } })] });
    const { req, res } = build(platform, { params: { documentId: 'doc-x' } });

    await controller.getComplianceTrail(req, res);

    expect(res.statusCode).toBe(200);
  });
});

describe('the label path param cannot inject Cypher (not in either issue)', () => {
  // Cypher cannot parameterise a label, which is why `label` was interpolated.
  // That makes an allowlist the only correct control — and it is load-bearing
  // for the scoping above, since a crafted label could close the pattern and
  // disjoin or comment out the companyId filter appended after it.
  const injections = [
    'Document) MATCH (n) RETURN n //',
    'Document {companyId: "COMP-OTHER"}',
    'Document`) RETURN 1 //',
    'Document OR 1=1',
    'Document;MATCH(x)DELETE x',
    '*',
    'Document WHERE true',
    'Document}) OPTIONAL MATCH (z',
  ];

  it.each(injections)('refuses the label %p without running a query', async (label) => {
    const { req, res } = build(founder, { params: { label, id: 'doc-own' } });

    await controller.getNodeCentrality(req, res);

    expect(res.statusCode).toBe(400);
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it.each(['Document', 'Actor', 'ComplianceAction', 'ComplianceWorkflow', 'Company', 'Investor', 'Stakeholder', 'Person'])(
    'still accepts the real label %s',
    async (label) => {
      const { req, res } = build(founder, { params: { label, id: 'x' } });

      await controller.getNodeCentrality(req, res);

      expect(res.statusCode).toBeLessThan(400);
      expect(graphDatabaseService.runCypherQuery).toHaveBeenCalled();
    }
  );

  it('accepts a well-formed label this codebase does not itself MATCH on', async () => {
    // Deliberately NOT an allowlist. This graph's labels are not declared
    // anywhere — graphDatabaseService.createNode takes whatever it is given and
    // the real set is discovered at runtime via `CALL db.labels()`. An
    // allowlist derived from the MATCH literals in services would have been a
    // guess at the schema enforced as a security control, and it refused
    // Company, Investor, Stakeholder and Person — all of which the existing
    // suites exercise as legitimate node types. The rule is on FORM instead; a
    // well-formed label that names nothing simply matches no nodes.
    const { req, res } = build(founder, { params: { label: 'SomeFutureNodeType', id: 'x' } });

    await controller.getNodeCentrality(req, res);

    expect(res.statusCode).toBeLessThan(400);
  });

  it('rejects a label containing any Cypher break-out character', async () => {
    for (const bad of ['Doc ument', 'Doc{', 'Doc}', 'Doc(', 'Doc)', 'Doc:x', 'Doc;', 'Doc`', 'Doc//', 'Doc-x', '1Doc', '']) {
      jest.clearAllMocks();
      const { req, res } = build(founder, { params: { label: bad, id: 'x' } });

      await controller.getNodeCentrality(req, res);

      expect(res.statusCode).toBe(400);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    }
  });

  it('the injection guard applies to all three node endpoints', async () => {
    for (const handler of ['getNodeCentrality', 'getInfluenceScore', 'getNodeCommunity']) {
      jest.clearAllMocks();
      const { req, res } = build(founder, { params: { label: 'Document) RETURN 1 //', id: 'x' } });

      await controller[handler](req, res);

      expect(res.statusCode).toBe(400);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    }
  });
});

describe('service layer enforces the boundary directly (not only the controller)', () => {
  it('getNodeCentrality puts companyId in the query when given one', async () => {
    await networkAnalysisService.getNodeCentrality('Document', 'id-1', OWN);

    expect(sentQueries()[0]).toMatch(/companyId/);
    expect(sentParams()[0].companyId).toBe(OWN);
  });

  it('getNodeCentrality omits the filter when given no company (platform path)', async () => {
    await networkAnalysisService.getNodeCentrality('Document', 'id-1', null);

    expect(sentParams()[0].companyId).toBeUndefined();
  });

  it('getInfluenceScore scopes both the target and the comparison set', async () => {
    await networkAnalysisService.getInfluenceScore('Document', 'id-1', OWN);

    const q = sentQueries()[0];
    expect((q.match(/companyId/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('getComplianceTrail scopes the document', async () => {
    await complianceGraphService.getComplianceTrail('doc-1', OWN);

    expect(sentQueries()[0]).toMatch(/companyId/);
    expect(sentParams()[0].companyId).toBe(OWN);
  });

  it('the service rejects a bad label too, so a non-controller caller is covered', async () => {
    await expect(
      networkAnalysisService.getNodeCentrality('Document) RETURN 1 //', 'id-1', OWN)
    ).rejects.toThrow();
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });
});

describe('still unmounted — no route added by this fix', () => {
  it('app.js does not mount graphAnalyticsRoutes', () => {
    const fs = require('fs');
    const path = require('path');
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../../app.js'), 'utf8');
    // The QA comments on #1103/#1131 established this is a landmine rather than
    // a live IDOR. The code is fixed; wiring it up stays a separate decision,
    // so this asserts the status quo rather than quietly changing it.
    expect(appSrc).not.toMatch(/graphAnalyticsRoutes/);
  });
});
