/**
 * Issue #1719: the four REMAINING route-reachable analysis methods in
 * services/networkAnalysisService.js never got #1103/#1131/#1399's fix.
 *
 *   calculateCentrality   POST /graph/analysis/centrality
 *   detectCommunities     POST /graph/analysis/communities
 *   analyzeInfluence      POST /graph/analysis/influence
 *   getVisualizationData  GET  /graph/analysis/visualization
 *
 * The issue named the first three. getVisualizationData is the fourth, found
 * by sweeping every `${...}` interpolation in the file rather than reading the
 * methods the issue listed: it has the identical shape, it is reached from
 * controller line 821 via a real route, and nothing in the issue mentions it.
 *
 * SHAPE. Each takes a caller-supplied node label and relationship type from
 * req.body/req.query, interpolates both straight into Cypher text, and applies
 * no companyId predicate anywhere:
 *
 *     const labelFilter = label ? `:${label}` : '';
 *     const relFilter = relationshipType ? `:${relationshipType}` : '';
 *     query = `MATCH (n${labelFilter}) OPTIONAL MATCH (n)-[r${relFilter}]-() ...`
 *
 * TWO DEFECTS, TESTED SEPARATELY, because one does not imply the other.
 *
 * 1. INJECTION. Neither value is validated. `relationshipType` matters as much
 *    as `label` here and is NOT covered by #1399's work: Cypher cannot
 *    parameterise a relationship type either, it is interpolated at nine sites
 *    across these methods, and `analyzeInfluence` interpolates it inside a
 *    variable-length pattern (`-[${relFilter}*]-`) where a break-out has the
 *    whole query to play with. `sourceNode.label` (service line 528) is a
 *    third unvalidated interpolation the issue listed only as a maybe
 *    ("accepted but never validated either IF used downstream") — it IS used
 *    downstream, in the influence-paths query.
 *
 * 2. SCOPING, WHICH IS NOT THE SAME FIX. These are aggregates over a SET of
 *    nodes, not by-id lookups, so there is no "target node" whose ownership
 *    could be checked. Scoping only the driving variable `n` is not enough:
 *    every other bound node variable in the same query (`neighbor`, `m`, `a`,
 *    `b`, `connected`, `target`, `source`) contributes to the returned numbers,
 *    so an unscoped one leaves a cross-tenant figure in the response even when
 *    `n` is correctly filtered. That is the same lesson #1103 recorded for
 *    getInfluenceScore's rank/percentile, generalised: these tests assert on
 *    EVERY node binding in the emitted query, not just the first.
 *
 * WHY TESTS AT ALL FOR AN UNMOUNTED ROUTE. routes/v1/graphAnalyticsRoutes.js
 * is still not referenced in app.js (asserted at the bottom of this file, as
 * #1399's suite does). So this is hardening a landmine, not closing a live
 * IDOR — and that is exactly why it needs tests rather than a careful diff:
 * nothing exercises this code in production, so a regression here would be
 * silent until the day someone mounts the route. The tests drive the real
 * service and controller and assert on the Cypher actually emitted.
 */
process.env.SKIP_DB_SETUP = 'true';

// neo4j-driver is not installed — Neo4j was removed in the ZeroDB migration
// (Phase 6, #34). graphDatabaseService requires it at module load, so it is
// stubbed before the service graph is pulled in. Same stub as #1399's suite.
jest.mock('neo4j-driver', () => ({
  driver: jest.fn(() => ({ session: jest.fn(), close: jest.fn() })),
  auth: { basic: jest.fn() },
  types: {},
  int: (n) => n,
}), { virtual: true });

jest.mock('../../services/graphDatabaseService');

const graphDatabaseService = require('../../services/graphDatabaseService');
const networkAnalysisService = require('../../services/networkAnalysisService');
const controller = require('../../controllers/graphAnalyticsController');

const OWN = 'COMP-OWN';

const founder = { userId: 'u-f', role: 'founder', companyId: OWN };
const manager = { userId: 'u-m', role: 'manager', companyId: OWN };
const serviceProvider = { userId: 'u-sp', role: 'service_provider', companyId: OWN };
const admin = { userId: 'u-a', role: 'admin', companyId: OWN };
const platform = { userId: 'u-s', role: 'super_admin', companyId: OWN };
const scopeless = { userId: 'u-n', role: 'admin', companyId: null };

const rec = (obj) => ({ get: (k) => obj[k] });

function build(user, { body = {}, query = {}, params = {} } = {}) {
  const req = { user, body, query, params };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

const sentQueries = () =>
  graphDatabaseService.runCypherQuery.mock.calls.map((c) => c[0]);

const sentParams = () =>
  graphDatabaseService.runCypherQuery.mock.calls.map((c) => c[1] || {});

/**
 * Every node pattern in a Cypher string that INTRODUCES a variable, each
 * paired with its variable name. These are the patterns that must carry the
 * company predicate.
 *
 * The distinction between introducing and RE-REFERENCING a variable is the
 * whole subtlety here, and getting it wrong in either direction makes the test
 * useless:
 *
 *  - Asserting only that the whole query string matches /companyId/ passes
 *    while three of four bindings stay unscoped. That is the precise failure
 *    #1103 recorded for getInfluenceScore's comparison set, so the assertion
 *    has to be per-pattern.
 *  - Asserting on EVERY `(x)` occurrence instead demands the predicate on
 *    re-references too — `MATCH (n {companyId: ...}) WITH n MATCH (n)-[]-(m)`
 *    re-mentions `n` only to extend the pattern from it, and `n` is already
 *    constrained by its introduction. Requiring it there would fail a correct
 *    fix (it did, on the first run of this suite) and, if "satisfied", would
 *    push the implementation into repeating a redundant filter.
 *
 * So: first occurrence of a variable must be scoped; later ones are skipped.
 * UNION branches are separate scopes in Cypher and this walks the string in
 * order, so a variable re-introduced after a UNION ALL is correctly treated as
 * a fresh binding that needs its own predicate.
 */
const scopeRelevantBindings = (cypher) => {
  // Relationship brackets can contain `:TYPE` and `*0..3`, which would confuse
  // the node-pattern match; collapse them first.
  const text = cypher.replace(/\[[^\]]*\]/g, '[]');
  const out = [];
  const seen = new Set();
  // A node binding appears directly after MATCH / OPTIONAL MATCH / `p = `, or
  // after a relationship arrow. `count(r)`, `size(neighbors)`, `collect(n)`
  // and `id(n)` are function calls, not bindings, and are excluded by that
  // preceding-context rule.
  const re = /(MATCH\s*|[-<>]\s*)\((?<rest>[A-Za-z_]\w*(?::\w+)?[^()]*)\)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const inner = m.groups.rest;
    const variable = inner.match(/^[A-Za-z_]\w*/)[0];
    // Which UNION branch this occurrence is in. Keying on it means the same
    // variable name introduced again in a later branch is checked again,
    // because each branch is its own scope.
    const branch = text.slice(0, m.index).split(/\bUNION\b/).length;
    const key = `${variable}@${branch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ variable, pattern: `(${inner})` });
  }
  return out;
};

/** Assert every introducing binding in every emitted query is company-scoped. */
const expectEveryBindingScoped = (queries) => {
  expect(queries.length).toBeGreaterThan(0);
  for (const q of queries) {
    const bindings = scopeRelevantBindings(q);
    expect(bindings.length).toBeGreaterThan(0);
    for (const { variable, pattern } of bindings) {
      // The variable name is in the failure message so a regression names the
      // binding that lost its predicate, not just "a string did not match".
      expect(`${variable}: ${pattern}`).toMatch(/companyId/);
    }
  }
};

beforeEach(() => {
  jest.clearAllMocks();
  graphDatabaseService.runCypherQuery = jest.fn().mockResolvedValue({
    records: [rec({
      node: { properties: { id: 'n-1' } },
      centrality: 0.5,
      score: 0.4,
      communityId: 3,
      nodes: [{ properties: { id: 'n-1' } }],
      size: 2,
      influenceScore: 1,
      connections: 2,
      betweenness: 1,
      pagerank: 0.2,
      modularity: 0.72,
      source: { properties: { id: 's-1' } },
      target: { properties: { id: 't-1' } },
      relationship: { type: 'OWNS', properties: {} },
      distance: 1,
      avgInfluence: 1,
      path: {},
      length: 2,
      count: 1,
    })],
  });
});

// ---------------------------------------------------------------------------
// Defect 1: injection via label AND relationshipType
// ---------------------------------------------------------------------------

/**
 * The payloads are chosen to break out of the exact pattern each value lands
 * in, not to look alarming. `Document) MATCH (n) RETURN n //` closes the node
 * pattern and comments out whatever the fix appends after it — which is how an
 * injection defeats the scoping rather than merely existing alongside it.
 */
const LABEL_INJECTIONS = [
  'Document) MATCH (n) RETURN n //',
  'Document {companyId: "COMP-OTHER"}',
  'Document`) RETURN 1 //',
  'Document;MATCH(x)DELETE x',
  '*',
  'Document WHERE true',
  'Document}) OPTIONAL MATCH (z',
  'Doc ument',
];

/**
 * Relationship-type payloads. These break out of `-[r:${relFilter}]-` and, in
 * analyzeInfluence, out of a variable-length `-[${relFilter}*]-`, where the
 * trailing `*` makes a crafted value able to rewrite the traversal bound as
 * well as the pattern.
 */
const REL_INJECTIONS = [
  'OWNS]-() MATCH (x) RETURN x //',
  'OWNS|*0..99',
  'OWNS]->(:Company)<-[',
  'OWNS*0..999999',
  'OWNS ]-() DETACH DELETE n //',
  'OWNS`',
  'OWNS;MATCH(y)RETURN y',
];

describe('#1719 defect 1 — label injection on the aggregate analysis methods', () => {
  const labelCases = [
    ['calculateCentrality', (label) => ({ body: { type: 'degree', label } })],
    ['detectCommunities', (label) => ({ body: { algorithm: 'louvain', nodeLabel: label } })],
    ['analyzeInfluence', (label) => ({ body: { label } })],
    ['getVisualizationData', (label) => ({ query: { label } })],
  ];

  describe.each(labelCases)('%s', (handler, makeReq) => {
    it.each(LABEL_INJECTIONS)('refuses the label %p without running a query', async (label) => {
      const { req, res } = build(founder, makeReq(label));

      await controller[handler](req, res);

      expect(res.statusCode).toBe(400);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    });

    it('still accepts a well-formed label', async () => {
      const { req, res } = build(founder, makeReq('Document'));

      await controller[handler](req, res);

      expect(res.statusCode).toBeLessThan(400);
      expect(graphDatabaseService.runCypherQuery).toHaveBeenCalled();
    });

    it('still accepts an absent label (the deliberate "all nodes" case)', async () => {
      // An omitted label means no label filter, which is a legitimate request
      // shape the original code supports. Validation must not turn absence
      // into a 400 — that would be a functional regression dressed as a fix.
      const { req, res } = build(founder, makeReq(undefined));

      await controller[handler](req, res);

      expect(res.statusCode).toBeLessThan(400);
      expect(graphDatabaseService.runCypherQuery).toHaveBeenCalled();
    });
  });
});

describe('#1719 defect 1 — relationshipType is interpolated too, and was never validated', () => {
  const relCases = [
    ['calculateCentrality', (rt) => ({ body: { type: 'degree', relationshipType: rt } })],
    ['detectCommunities', (rt) => ({ body: { algorithm: 'louvain', relationshipType: rt } })],
    ['analyzeInfluence', (rt) => ({ body: { relationshipType: rt } })],
    ['getVisualizationData', (rt) => ({ query: { relationshipType: rt } })],
  ];

  describe.each(relCases)('%s', (handler, makeReq) => {
    it.each(REL_INJECTIONS)('refuses the relationshipType %p without running a query', async (rt) => {
      const { req, res } = build(founder, makeReq(rt));

      await controller[handler](req, res);

      expect(res.statusCode).toBe(400);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    });

    it('still accepts a well-formed relationshipType', async () => {
      const { req, res } = build(founder, makeReq('OWNS'));

      await controller[handler](req, res);

      expect(res.statusCode).toBeLessThan(400);
      expect(graphDatabaseService.runCypherQuery).toHaveBeenCalled();
    });

    it('still accepts an absent relationshipType', async () => {
      const { req, res } = build(founder, makeReq(undefined));

      await controller[handler](req, res);

      expect(res.statusCode).toBeLessThan(400);
    });
  });
});

describe('#1719 defect 1 — every centrality type and community algorithm is covered', () => {
  // The injection sites are inside a switch: `calculateCentrality` builds five
  // different queries and `detectCommunities` three, each interpolating the
  // same two values at different points. Validating before the switch covers
  // all of them, but only a per-branch test proves it — a guard placed inside
  // one case would pass a single-branch test.
  it.each(['degree', 'betweenness', 'closeness', 'eigenvector', 'pagerank'])(
    'calculateCentrality type=%s refuses an injected relationshipType',
    async (type) => {
      const { req, res } = build(founder, {
        body: { type, relationshipType: 'OWNS]-() MATCH (x) RETURN x //' },
      });

      await controller.calculateCentrality(req, res);

      expect(res.statusCode).toBe(400);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    }
  );

  it.each(['louvain', 'labelPropagation', 'wcc'])(
    'detectCommunities algorithm=%s refuses an injected nodeLabel',
    async (algorithm) => {
      const { req, res } = build(founder, {
        body: { algorithm, nodeLabel: 'Document) MATCH (n) RETURN n //' },
      });

      await controller.detectCommunities(req, res);

      expect(res.statusCode).toBe(400);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    }
  );
});

describe('#1719 defect 1 — analyzeInfluence\'s secondary queries interpolate too', () => {
  // Three of analyzeInfluence's interpolation sites are in queries built only
  // under an option flag, so a guard that covered the main query alone would
  // leave them reachable. sourceNode.label (service line 528) is the one the
  // issue listed only as a possibility.
  it('refuses an injected sourceNode.label on the influence-paths query', async () => {
    const { req, res } = build(founder, {
      body: {
        label: 'Document',
        includeInfluencePaths: true,
        sourceNode: { label: 'Document) MATCH (n) RETURN n //', id: 's-1' },
      },
    });

    await controller.analyzeInfluence(req, res);

    expect(res.statusCode).toBe(400);
    // Not merely "the paths query was not built" — nothing at all should run,
    // because the main query already emitted results by the time the paths
    // query is reached, and a late throw would mean the first query ran.
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it('still runs the influence-paths query for a well-formed sourceNode', async () => {
    const { req, res } = build(founder, {
      body: {
        label: 'Document',
        includeInfluencePaths: true,
        sourceNode: { label: 'Document', id: 's-1' },
      },
    });

    await controller.analyzeInfluence(req, res);

    expect(res.statusCode).toBeLessThan(400);
    expect(graphDatabaseService.runCypherQuery.mock.calls.length).toBeGreaterThan(1);
  });

  it('refuses an injected relationshipType on the decay query', async () => {
    const { req, res } = build(founder, {
      body: {
        label: 'Document',
        calculateDecay: true,
        relationshipType: 'OWNS]-() MATCH (x) RETURN x //',
      },
    });

    await controller.analyzeInfluence(req, res);

    expect(res.statusCode).toBe(400);
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Defect 2: company scoping of the aggregate
// ---------------------------------------------------------------------------

describe('#1719 defect 2 — the aggregate is scoped to the caller\'s company', () => {
  const scopeCases = [
    ['calculateCentrality', { body: { type: 'degree', label: 'Document' } }],
    ['detectCommunities', { body: { algorithm: 'louvain', nodeLabel: 'Document' } }],
    ['analyzeInfluence', { body: { label: 'Document' } }],
    ['getVisualizationData', { query: { label: 'Document' } }],
  ];

  const roles = [
    ['founder', founder],
    ['manager', manager],
    ['service_provider', serviceProvider],
    ['admin', admin],
  ];

  describe.each(scopeCases)('%s', (handler, reqShape) => {
    it.each(roles)('scopes the Cypher to the caller\'s company for a %s', async (_n, user) => {
      const { req, res } = build(user, reqShape);

      await controller[handler](req, res);

      const queries = sentQueries();
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) {
        expect(q).toMatch(/companyId/);
      }
      for (const p of sentParams()) {
        expect(p.companyId).toBe(OWN);
      }
    });

    it('scopes EVERY node binding, not just the driving variable', async () => {
      // This is the assertion that separates a real fix from a plausible one.
      // These queries bind several node variables and the returned numbers are
      // aggregates over all of them, so leaving `neighbor`/`m`/`a`/`b`/
      // `connected`/`target` unscoped keeps a cross-tenant figure in the
      // response while the query string still contains the word companyId.
      const { req, res } = build(founder, reqShape);

      await controller[handler](req, res);

      expectEveryBindingScoped(sentQueries());
    });

    it('refuses a scopeless caller rather than querying every tenant', async () => {
      // null means "no companyId filter" to these services, so a caller with
      // no usable scope must be refused, not passed through — otherwise the
      // fix reinstates the exact leak for the one caller shape that matters.
      const { req, res } = build(scopeless, reqShape);

      await controller[handler](req, res);

      expect(res.statusCode).toBe(403);
      expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
    });

    it('does not constrain a platform role to one company', async () => {
      const { req, res } = build(platform, reqShape);

      await controller[handler](req, res);

      expect(res.statusCode).toBeLessThan(400);
      for (const p of sentParams()) {
        expect(p.companyId).toBeUndefined();
      }
    });
  });
});

describe('#1719 defect 2 — the unlabelled case is scoped too', () => {
  // With no label the pattern is a bare `MATCH (n)` — the widest possible read,
  // and the one a scoping fix is most likely to miss because there is no label
  // literal to hang the filter off. It must still carry the company predicate.
  const unlabelled = [
    ['calculateCentrality', { body: { type: 'degree' } }],
    ['detectCommunities', { body: { algorithm: 'louvain' } }],
    ['analyzeInfluence', { body: {} }],
    ['getVisualizationData', { query: {} }],
  ];

  it.each(unlabelled)('%s scopes an unlabelled match', async (handler, reqShape) => {
    const { req, res } = build(founder, reqShape);

    await controller[handler](req, res);

    expectEveryBindingScoped(sentQueries());
    for (const p of sentParams()) {
      expect(p.companyId).toBe(OWN);
    }
  });
});

describe('#1719 defect 2 — secondary queries are scoped as well as the main one', () => {
  it('analyzeInfluence scopes the influence-paths query', async () => {
    const { req, res } = build(founder, {
      body: {
        label: 'Document',
        includeInfluencePaths: true,
        sourceNode: { label: 'Document', id: 's-1' },
      },
    });

    await controller.analyzeInfluence(req, res);

    expect(res.statusCode).toBeLessThan(400);
    const queries = sentQueries();
    expect(queries.length).toBeGreaterThan(1);
    // Including the paths query, which reaches a `target` bound by traversal —
    // an unscoped target discloses a foreign node's properties in the path.
    expectEveryBindingScoped(queries);
    // And `source` is reached by id, so it needs the id+company pattern rather
    // than the set pattern — a different helper in the fix, asserted
    // separately so that using the wrong one of the two is caught.
    const pathQuery = queries.find((q) => /MATCH p = \(source\)/.test(q));
    expect(pathQuery).toMatch(/\(source:\w+ \{id: \$id, companyId: \$companyId\}\)/);
  });

  it('analyzeInfluence scopes the decay query', async () => {
    const { req, res } = build(founder, {
      body: { label: 'Document', calculateDecay: true },
    });

    await controller.analyzeInfluence(req, res);

    expect(res.statusCode).toBeLessThan(400);
    const queries = sentQueries();
    expect(queries.length).toBeGreaterThan(1);
    expectEveryBindingScoped(queries);
    // The decay query is three UNION ALL branches, each re-introducing `n` and
    // `m`. UNION branches are separate Cypher scopes, so each branch needs its
    // own predicate — a fix that scoped only the first branch would still make
    // the query string match /companyId/.
    const decay = queries.find((q) => /UNION ALL/.test(q));
    expect(decay).toBeDefined();
    const branches = decay.split(/\bUNION ALL\b/);
    expect(branches.length).toBe(3);
    for (const branch of branches) {
      expect(branch).toMatch(/companyId/);
    }
  });

  it('detectCommunities does not leak via the modularity query', async () => {
    // The modularity query is a hardcoded `RETURN 0.72 as modularity`
    // placeholder. It binds no node, so it cannot leak — asserted as "binds
    // nothing" rather than skipped, so that if someone implements real
    // modularity later with a MATCH in it, this test makes them scope it.
    const { req, res } = build(founder, {
      body: { algorithm: 'louvain', nodeLabel: 'Document', calculateModularity: true },
    });

    await controller.detectCommunities(req, res);

    expect(res.statusCode).toBeLessThan(400);
    const queries = sentQueries();
    expect(queries.length).toBe(2);
    for (const q of queries) {
      const bindings = scopeRelevantBindings(q);
      for (const { variable, pattern } of bindings) {
        expect(`${variable}: ${pattern}`).toMatch(/companyId/);
      }
    }
    // Specifically: the modularity query is the one with no bindings at all.
    const modularity = queries.find((q) => /as modularity/.test(q));
    expect(scopeRelevantBindings(modularity)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Service layer directly — a non-controller caller must be covered too
// ---------------------------------------------------------------------------

describe('#1719 the service enforces both halves itself', () => {
  it('calculateCentrality rejects a bad label with no query run', async () => {
    await expect(
      networkAnalysisService.calculateCentrality({ type: 'degree', label: 'Document) RETURN 1 //', companyId: OWN })
    ).rejects.toThrow();
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it('calculateCentrality rejects a bad relationshipType with no query run', async () => {
    await expect(
      networkAnalysisService.calculateCentrality({ type: 'degree', relationshipType: 'OWNS]-() RETURN 1 //', companyId: OWN })
    ).rejects.toThrow();
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it('detectCommunities rejects a bad nodeLabel with no query run', async () => {
    await expect(
      networkAnalysisService.detectCommunities({ algorithm: 'louvain', nodeLabel: '*', companyId: OWN })
    ).rejects.toThrow();
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it('analyzeInfluence rejects a bad label with no query run', async () => {
    await expect(
      networkAnalysisService.analyzeInfluence({ label: 'Doc ument', companyId: OWN })
    ).rejects.toThrow();
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it('getVisualizationData rejects a bad label with no query run', async () => {
    await expect(
      networkAnalysisService.getVisualizationData({ label: 'Document;DELETE', companyId: OWN })
    ).rejects.toThrow();
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['calculateCentrality', { type: 'degree', label: 'Document' }],
    ['detectCommunities', { algorithm: 'louvain', nodeLabel: 'Document' }],
    ['analyzeInfluence', { label: 'Document' }],
    ['getVisualizationData', { label: 'Document' }],
  ])('%s puts companyId in the query when given one', async (method, opts) => {
    await networkAnalysisService[method]({ ...opts, companyId: OWN });

    expect(sentQueries()[0]).toMatch(/companyId/);
    expect(sentParams()[0].companyId).toBe(OWN);
  });

  it.each([
    ['calculateCentrality', { type: 'degree', label: 'Document' }],
    ['detectCommunities', { algorithm: 'louvain', nodeLabel: 'Document' }],
    ['analyzeInfluence', { label: 'Document' }],
    ['getVisualizationData', { label: 'Document' }],
  ])('%s omits the filter on the platform path', async (method, opts) => {
    await networkAnalysisService[method]({ ...opts, companyId: null });

    expect(sentParams()[0].companyId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Existing behaviour that must survive
// ---------------------------------------------------------------------------

describe('#1719 the existing contract is unchanged', () => {
  it('calculateCentrality still rejects an invalid centrality type as 400', async () => {
    const { req, res } = build(founder, { body: { type: 'nonsense' } });

    await controller.calculateCentrality(req, res);

    expect(res.statusCode).toBe(400);
  });

  it('calculateCentrality still requires a type', async () => {
    const { req, res } = build(founder, { body: {} });

    await controller.calculateCentrality(req, res);

    expect(res.statusCode).toBe(400);
  });

  it('detectCommunities still rejects an invalid algorithm', async () => {
    const { req, res } = build(founder, { body: { algorithm: 'nonsense' } });

    await controller.detectCommunities(req, res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('calculateCentrality still returns its documented response shape', async () => {
    const { req, res } = build(founder, { body: { type: 'degree', label: 'Document' } });

    await controller.calculateCentrality(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload).toMatchObject({ type: 'degree', label: 'Document' });
    expect(Array.isArray(res.payload.nodes)).toBe(true);
  });

  it('detectCommunities still returns its statistics block', async () => {
    const { req, res } = build(founder, { body: { algorithm: 'louvain', nodeLabel: 'Document' } });

    await controller.detectCommunities(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.statistics).toBeDefined();
    expect(res.payload.statistics.totalCommunities).toBeGreaterThanOrEqual(0);
  });

  it('analyzeInfluence still returns influentialNodes', async () => {
    const { req, res } = build(founder, { body: { label: 'Document' } });

    await controller.analyzeInfluence(req, res);

    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.payload.influentialNodes)).toBe(true);
  });

  it('getVisualizationData still returns nodes and edges', async () => {
    const { req, res } = build(founder, { query: { label: 'Document' } });

    await controller.getVisualizationData(req, res);

    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.payload.nodes)).toBe(true);
    expect(Array.isArray(res.payload.edges)).toBe(true);
  });

  it('analyzeInfluence still throws without options', async () => {
    await expect(networkAnalysisService.analyzeInfluence(null)).rejects.toThrow();
  });
});

/**
 * Issue #1795 — behavioural coverage for the traversal quantifier in analyzePaths.
 *
 * It lives here rather than in cypherInterpolationLedger.test.js because that
 * file deliberately asserts on query TEXT only — neo4j-driver is not installed,
 * so per its own header "a runtime claim would be fiction" — while this suite
 * already carries the module stub needed to load the service. The ledger pins
 * the query text; this pins the behaviour.
 *
 * What is being tested is #1795's generalisation. #1399/#1719 established
 * "constrain the identifier before interpolating it", and that rule is
 * necessary and NOT sufficient: a quantifier bound takes a NUMBER, so it needs
 * a type check plus a RANGE bound. A well-formed 999999 passes every format
 * rule in the file and is still an unbounded graph walk over a cross-product
 * of two label sets.
 */
describe('#1795 analyzePaths constrains its traversal quantifier', () => {
  const ok = { fromLabel: 'Document', toLabel: 'Company' };

  beforeEach(() => {
    graphDatabaseService.runCypherQuery.mockReset();
    graphDatabaseService.runCypherQuery.mockResolvedValue({
      records: [rec({ length: 2, count: 3 })],
    });
  });

  const rejects = async (maxDepth) => {
    const err = await networkAnalysisService
      .analyzePaths({ ...ok, maxDepth })
      .then(() => null, (e) => e);

    expect(err).toBeTruthy();
    // Must be the VALIDATION error, not the catch block's generic rewrap. If
    // the validator ran INSIDE the try, this is exactly where that shows up:
    // the message becomes "Failed to analyze paths" and the 400 plus the
    // isValidationError flag the controller matches on are both lost.
    expect(err.isValidationError).toBe(true);
    expect(err.statusCode).toBe(400);
    expect(err.message).toMatch(/Invalid traversal depth/);
    // and nothing was sent to the database
    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  };

  it('rejects a well-formed but out-of-range integer — the DoS case', async () => {
    // Nothing about 999999's FORMAT is wrong. This is the case a format rule
    // cannot catch, and the reason the control has to be a range.
    await rejects(999999);
  });

  it('rejects a string that injects Cypher through the quantifier', async () => {
    // No label involved at all, which is why #1795 was filed separately from
    // the label-injection family.
    await rejects('3]-(x) MATCH (y) RETURN y //');
  });

  it('rejects a numeric STRING, which looks harmless', async () => {
    // Number.isInteger is strict on purpose: if '5' were coerced the door is
    // open to every other string and the type check stops meaning anything.
    await rejects('5');
  });

  it('rejects zero, negatives, fractions, NaN and Infinity', async () => {
    await rejects(0);
    await rejects(-1);
    await rejects(5.5);
    await rejects(Number.NaN);
    await rejects(Number.POSITIVE_INFINITY);
  });

  it('accepts an in-range integer and interpolates it into the quantifier', async () => {
    await networkAnalysisService.analyzePaths({ ...ok, maxDepth: 3 });

    expect(sentQueries()[0]).toContain('*1..3');
  });

  it('accepts the boundary value, so the ceiling is inclusive', async () => {
    await networkAnalysisService.analyzePaths({ ...ok, maxDepth: 10 });

    expect(sentQueries()[0]).toContain('*1..10');
  });

  it('treats an ABSENT maxDepth as the documented default of 5, not a 400', async () => {
    // Absence is a legitimate request shape — the property
    // assertValidOptionalLabel preserves for "no filter". A range bound that
    // rejected absence would refuse requests the original code served.
    await networkAnalysisService.analyzePaths({ ...ok });

    expect(sentQueries()[0]).toContain('*1..5');
  });

  it('still validates the LABELS, which were unguarded here too', async () => {
    // #1795 lists fromLabel/toLabel alongside maxDepth. They are the ordinary
    // shape assertValidLabel already existed for; it simply was never called
    // from this method.
    await expect(
      networkAnalysisService.analyzePaths({ ...ok, fromLabel: 'Document) RETURN 1 //' })
    ).rejects.toThrow(/Invalid node label/);

    await expect(
      networkAnalysisService.analyzePaths({ ...ok, toLabel: 'Company;DROP' })
    ).rejects.toThrow(/Invalid node label/);

    expect(graphDatabaseService.runCypherQuery).not.toHaveBeenCalled();
  });

  it('validates an optional relationshipType, and still allows its absence', async () => {
    await expect(
      networkAnalysisService.analyzePaths({ ...ok, relationshipType: 'OWNS]-() RETURN 1 //' })
    ).rejects.toThrow(/Invalid relationship type/);

    // absent means "any relationship type", which is a real request shape
    await networkAnalysisService.analyzePaths({ ...ok });
    expect(graphDatabaseService.runCypherQuery).toHaveBeenCalledTimes(1);
  });

  it('is STILL unreachable — this hardening did not wire anything up', async () => {
    // #1795 classifies this as a landmine rather than a live defect BECAUSE
    // nothing calls it, and that remains true: the fix hardens the code
    // without changing reachability. The ledger pins the same property across
    // controllers/ and routes/; this records the intent alongside the fix.
    const fs = require('fs');
    const path = require('path');
    const controllerSrc = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/graphAnalyticsController.js'), 'utf8'
    );

    expect(controllerSrc).not.toContain('analyzePaths');
  });
});

describe('#1719 still unmounted — no route added by this fix', () => {
  it('app.js does not mount graphAnalyticsRoutes', () => {
    const fs = require('fs');
    const path = require('path');
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../../app.js'), 'utf8');
    // #1399 left this unmounted deliberately and said so. This fix hardens the
    // code without changing that; wiring the route up stays a separate call.
    expect(appSrc).not.toMatch(/graphAnalyticsRoutes/);
  });
});
