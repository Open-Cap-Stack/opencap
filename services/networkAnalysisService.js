/**
 * Network Analysis Service
 *
 * [Feature] Issue #49: Complete Graph Database (Neo4j) Integration
 * Provides network analysis and graph analytics functionality:
 * - Centrality calculations (degree, betweenness, closeness, eigenvector, PageRank)
 * - Community detection (Louvain, Label Propagation, WCC)
 * - Influence analysis
 * - Network statistics
 */

const graphDatabaseService = require('./graphDatabaseService');

/**
 * Issues #1103/#1131: constrain the node label before it reaches a query.
 *
 * Cypher cannot parameterise a label, which is why the by-id queries below
 * interpolate `label` into the query text. With `label` arriving from a URL
 * path param, that is an injection vector — and it is load-bearing for the
 * company scoping added here, not merely injection hygiene: a crafted label
 * can close the node pattern and then comment out or disjoin the `companyId`
 * filter appended after it, producing a tenant boundary that looks present in
 * the source and is absent at runtime. Scoping these queries without
 * constraining `label` would be worse than leaving them unscoped, because it
 * would look fixed.
 *
 * WHY A FORMAT RULE RATHER THAN AN ALLOWLIST. A fixed allowlist was the first
 * thing I tried, and it was wrong: this graph's labels are not declared
 * anywhere in the codebase. graphDatabaseService.createNode accepts any label
 * the caller passes, and the real set is discovered at runtime via
 * `CALL db.labels()`. Deriving a list from the MATCH literals in services
 * yielded four labels and immediately refused Company, Investor, Stakeholder
 * and Person — all of which the existing test suites exercise as legitimate
 * node types. An allowlist here would have been a guess at the schema,
 * enforced as a security control, breaking real queries.
 *
 * So the rule is on FORM: a single Cypher identifier, letters/digits/underscore
 * only, starting with a letter, bounded length. That cannot contain a brace,
 * paren, backtick, colon, semicolon, whitespace or comment marker, which is
 * every primitive needed to break out of `MATCH (n:<label> {...})`. It
 * deliberately does not attempt to know which labels exist — that is the
 * schema's business, and a nonexistent-but-well-formed label simply matches
 * no nodes, which is already handled.
 */
const VALID_LABEL_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Validate a label before it can reach a query, or throw.
 * @param {string} label
 * @returns {string} the label, guaranteed safe to interpolate
 */
const assertValidLabel = (label) => {
  if (typeof label !== 'string' || !VALID_LABEL_PATTERN.test(label)) {
    const err = new Error(
      `Invalid node label: ${label}. A label must be a single alphanumeric ` +
      'identifier starting with a letter.'
    );
    err.statusCode = 400;
    err.isValidationError = true;
    throw err;
  }
  return label;
};

/**
 * Issue #1719: the same control for a RELATIONSHIP TYPE, which the aggregate
 * analysis methods interpolate exactly as they interpolate a label.
 *
 * #1103/#1131/#1399 constrained `label` only, because the three by-id methods
 * they fixed take no relationship type. The aggregate methods below do, from
 * `req.body`/`req.query`, at nine interpolation sites — and Cypher cannot
 * parameterise a relationship type any more than it can a label, so the same
 * format rule is the only available control.
 *
 * It is NOT merely the same risk as a label, it is a slightly worse one. A
 * relationship type lands inside a variable-length pattern in three places
 * (`-[${relFilter}*]-`, `-[${relFilter}*0..]-`, `-[${relFilter}*2]-`), so a
 * crafted value sits next to a traversal quantifier it can rewrite — `OWNS*0..999999`
 * needs no punctuation at all to turn a bounded traversal into one that walks
 * the entire graph, which is both an unbounded read and a denial of service.
 * The format rule refuses it because `*` and `.` are not identifier
 * characters.
 *
 * Deliberately NOT an allowlist, for the reason recorded above for labels:
 * relationship types in this graph are not declared anywhere either
 * (graphDatabaseService.createRelationship accepts whatever it is given), so a
 * list would be a guess at the schema enforced as a security control.
 *
 * The thrown error carries the same `isValidationError` flag, but its OWN
 * message, and the controller's matcher is widened to recognise both. Reusing
 * the "Invalid node label" wording would have kept the existing matcher
 * unchanged at the cost of a 400 body that names the wrong field — worse for
 * the caller than a wider matcher is for us.
 */
const assertValidRelationshipType = (relationshipType) => {
  if (typeof relationshipType !== 'string' || !VALID_LABEL_PATTERN.test(relationshipType)) {
    const err = new Error(
      `Invalid relationship type: ${relationshipType}. A relationship type ` +
      'must be a single alphanumeric identifier starting with a letter.'
    );
    err.statusCode = 400;
    err.isValidationError = true;
    throw err;
  }
  return relationshipType;
};

/**
 * Validate only if present. The aggregate methods treat an absent label or
 * relationship type as "no filter" — a legitimate, documented request shape —
 * so absence must stay absence rather than becoming a 400. An EMPTY STRING is
 * absence too: `label ? ... : ''` already treats '' as no filter, so rejecting
 * it would refuse a request the original code served.
 */
const assertValidOptionalLabel = (label) =>
  (label === undefined || label === null || label === '' ? undefined : assertValidLabel(label));

const assertValidOptionalRelationshipType = (relationshipType) =>
  (relationshipType === undefined || relationshipType === null || relationshipType === ''
    ? undefined
    : assertValidRelationshipType(relationshipType));

/**
 * The inline property filter for a node pattern, scoped to one company.
 *
 * `{id: $id, companyId: $companyId}` when a company is given, `{id: $id}` when
 * it is not — the platform-role path, which may legitimately inspect the whole
 * graph. The company value stays a PARAMETER; only the label is ever
 * interpolated, and only after assertValidLabel.
 */
const scopedIdPattern = (companyId) =>
  companyId ? '{id: $id, companyId: $companyId}' : '{id: $id}';

/** The same, for a comparison-set binding that carries no id. */
const scopedPattern = (companyId) => (companyId ? ' {companyId: $companyId}' : '');

/**
 * Issue #1795: the hard ceiling on a traversal quantifier bound.
 *
 * Every other control in this file is a FORMAT rule on a string-shaped
 * identifier (assertValidLabel, assertValidRelationshipType). A quantifier
 * bound is a different shape and needs a different control, which is the whole
 * point of that issue: #1719 swept every `${...}` in this file and still passed
 * over `maxDepth`, because it reads as a number rather than as an identifier,
 * and a format rule is not what constrains it.
 *
 * Two distinct problems live at that site and only the first is injection:
 *
 *   maxDepth = "3]-(x) MATCH (y) RETURN y //"   -> injection, no label involved
 *   maxDepth = 999999                           -> a WELL-FORMED integer that
 *                                                  turns a bounded shortestPath
 *                                                  into an unbounded graph walk
 *
 * So this is a type check AND a range bound. The second is the part a format
 * rule cannot provide: 999999 is a denial of service with no malformed input
 * anywhere, and nothing about its *format* is wrong.
 *
 * WHY A CEILING RATHER THAN A PARAMETER
 *
 * A quantifier bound is one of the few things in Cypher that genuinely cannot
 * be parameterised — `*1..$maxDepth` is a syntax error, the same constraint
 * that forces labels and relationship types to be interpolated here. So the
 * value must be interpolated, and the only available control is to guarantee
 * before interpolating that it is an integer inside a fixed range. After this
 * runs, the interpolated text is provably one of 1..MAX_TRAVERSAL_DEPTH.
 *
 * MAX_TRAVERSAL_DEPTH is 10 to match graphDatabaseService.findShortestPath,
 * which caps at the same figure; every reachable traversal in THIS file uses a
 * fixed literal bound instead (`*1..3`, `*2`, `*0..`), so 10 is the most
 * permissive precedent in the codebase rather than a number invented here.
 *
 * Absence stays absence: `undefined`/`null` take the documented default of 5,
 * the same way assertValidOptionalLabel preserves "no filter". A value that is
 * PRESENT but not a usable integer is a 400 rather than a silent fallback —
 * silently coercing `"abc"` to 5 would answer a different question than the
 * caller asked, and a non-integer here is a caller bug, not a request shape.
 */
const MAX_TRAVERSAL_DEPTH = 10;
const DEFAULT_TRAVERSAL_DEPTH = 5;

const assertValidTraversalDepth = (maxDepth) => {
  if (maxDepth === undefined || maxDepth === null) return DEFAULT_TRAVERSAL_DEPTH;

  // `Number.isInteger` is the type half, and it is deliberately strict: it
  // rejects '5' (a string), 5.5, NaN, Infinity and every object, so no string
  // can reach the template no matter what it contains.
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_TRAVERSAL_DEPTH) {
    const err = new Error(
      `Invalid traversal depth: ${maxDepth}. maxDepth must be an integer ` +
      `between 1 and ${MAX_TRAVERSAL_DEPTH}.`
    );
    err.statusCode = 400;
    err.isValidationError = true;
    throw err;
  }
  return maxDepth;
};

class NetworkAnalysisService {
  constructor() {
    this.validCentralityTypes = ['degree', 'betweenness', 'closeness', 'eigenvector', 'pagerank'];
    this.validCommunityAlgorithms = ['louvain', 'labelPropagation', 'wcc'];
    this.validLabelPattern = VALID_LABEL_PATTERN;
  }

  // ==================== Centrality Calculations ====================

  /**
   * Calculate centrality for nodes
   * @param {Object} options - Centrality options
   * @param {string} options.type - Centrality type
   * @param {string} options.label - Node label to filter
   * @param {string} options.relationshipType - Relationship type to consider
   * @param {number} options.limit - Maximum results to return
   * @returns {Promise<Object>} Centrality results
   */
  async calculateCentrality(options) {
    const {
      type,
      label,
      relationshipType,
      limit = 100,
      dampingFactor = 0.85,
      companyId = null
    } = options;

    if (!this.validCentralityTypes.includes(type)) {
      throw new Error(`Invalid centrality type: ${type}. Valid types are: ${this.validCentralityTypes.join(', ')}`);
    }

    // Issue #1719: both interpolated values are constrained BEFORE the switch,
    // not inside a case. There are five query variants here and each
    // interpolates the same two values at different points; a guard in one
    // branch would leave the other four open while satisfying a single-branch
    // test, so this is deliberately ahead of the branch.
    assertValidOptionalLabel(label);
    assertValidOptionalRelationshipType(relationshipType);

    try {
      let query;
      const params = companyId ? { limit, companyId } : { limit };

      const labelFilter = label ? `:${label}` : '';
      const relFilter = relationshipType ? `:${relationshipType}` : '';
      // Issue #1719: the company predicate for EVERY node binding in these
      // queries, not just the driving `n`.
      //
      // This is the generalisation of what #1103 found for getInfluenceScore's
      // rank and percentile: these methods return aggregates computed over a
      // SET of nodes, so a node variable left unscoped keeps a cross-tenant
      // figure in the response even when `n` is filtered correctly. In
      // `degree`, the denominator `count { MATCH ()--() }` counts every
      // relationship in the database; in `closeness`, `reachable` counts every
      // node `n` can reach; in `eigenvector`, `neighborSum` sums the degrees of
      // neighbours. All three are the answer the caller actually reads, and all
      // three cross the tenant boundary unless the binding carries the filter.
      const scope = scopedPattern(companyId);

      switch (type) {
        case 'degree':
          query = `
            MATCH (n${labelFilter}${scope})
            OPTIONAL MATCH (n)-[r${relFilter}]-(peer${scope})
            WITH n, count(r) as degree
            RETURN n as node, toFloat(degree) / (count { MATCH (x${scope})--(y${scope}) } * 2) as centrality
            ORDER BY centrality DESC
            LIMIT $limit
          `;
          break;

        case 'betweenness':
          // Simplified betweenness calculation
          query = `
            MATCH (n${labelFilter}${scope})
            WITH n
            MATCH p = shortestPath((a${scope})-[${relFilter}*]-(b${scope}))
            WHERE a <> b AND n IN nodes(p) AND n <> a AND n <> b
            WITH n, count(p) as pathsThrough
            RETURN n as node, toFloat(pathsThrough) as centrality
            ORDER BY centrality DESC
            LIMIT $limit
          `;
          break;

        case 'closeness':
          query = `
            MATCH (n${labelFilter}${scope})
            WITH n
            MATCH p = shortestPath((n)-[${relFilter}*]-(m${scope}))
            WHERE n <> m
            WITH n, sum(length(p)) as totalDistance, count(m) as reachable
            RETURN n as node, toFloat(reachable) / totalDistance as centrality
            ORDER BY centrality DESC
            LIMIT $limit
          `;
          break;

        case 'eigenvector':
          // Simplified eigenvector approximation using neighbor degrees
          query = `
            MATCH (n${labelFilter}${scope})-[${relFilter}]-(neighbor${scope})
            WITH n, sum(size((neighbor)-[${relFilter}]-(nbrPeer${scope}))) as neighborSum
            RETURN n as node, toFloat(neighborSum) as centrality
            ORDER BY centrality DESC
            LIMIT $limit
          `;
          break;

        case 'pagerank':
          // Simplified PageRank approximation
          params.dampingFactor = dampingFactor;
          query = `
            MATCH (n${labelFilter}${scope})
            OPTIONAL MATCH (m${scope})-[${relFilter}]->(n)
            WITH n, collect(m) as incomingNodes
            WITH n, size(incomingNodes) as inDegree,
                 reduce(s = 0.0, m IN incomingNodes | s + 1.0 / size((m)-[${relFilter}]->(outPeer${scope}))) as score
            RETURN n as node, (1 - $dampingFactor) + $dampingFactor * score as score
            ORDER BY score DESC
            LIMIT $limit
          `;
          break;
      }

      const result = await graphDatabaseService.runCypherQuery(query, params);

      const nodes = result.records.map(record => ({
        node: record.get('node')?.properties,
        centrality: type === 'pagerank' ? record.get('score') : record.get('centrality')
      }));

      return {
        type,
        label: label || 'all',
        relationshipType: relationshipType || 'all',
        nodes,
        calculatedAt: new Date().toISOString()
      };
    } catch (error) {
      console.error('Calculate centrality error:', error);
      throw new Error(`Failed to calculate centrality: ${error.message}`);
    }
  }

  /**
   * Get centrality for a specific node
   * @param {string} label - Node label
   * @param {string} id - Node ID
   * @returns {Promise<Object|null>} Node centrality
   */
  async getNodeCentrality(label, id, companyId = null) {
    // Issue #1103: this bound on label and id alone, so any of the five roles
    // the route admits could read the degree profile of any company's node by
    // supplying its id. Scoped IN the query, not by filtering the result: a
    // cross-tenant read narrowed afterwards has still read the node.
    assertValidLabel(label);
    try {
      const query = `
        MATCH (n:${label} ${scopedIdPattern(companyId)})
        OPTIONAL MATCH (n)-[r]-()
        OPTIONAL MATCH (n)<-[inR]-()
        OPTIONAL MATCH (n)-[outR]->()
        RETURN
          count(DISTINCT r) as degree,
          count(DISTINCT inR) as inDegree,
          count(DISTINCT outR) as outDegree
      `;

      const params = companyId ? { id, companyId } : { id };
      const result = await graphDatabaseService.runCypherQuery(query, params);

      if (result.records.length === 0) {
        return null;
      }

      const record = result.records[0];
      return {
        nodeId: id,
        label,
        degree: this._toNumber(record.get('degree')),
        inDegree: this._toNumber(record.get('inDegree')),
        outDegree: this._toNumber(record.get('outDegree'))
      };
    } catch (error) {
      console.error('Get node centrality error:', error);
      throw new Error(`Failed to get node centrality: ${error.message}`);
    }
  }

  // ==================== Community Detection ====================

  /**
   * Detect communities in the graph
   * @param {Object} options - Detection options
   * @param {string} options.algorithm - Algorithm to use
   * @param {string} options.nodeLabel - Filter by node label
   * @param {boolean} options.calculateModularity - Calculate modularity score
   * @returns {Promise<Object>} Community detection results
   */
  async detectCommunities(options) {
    const {
      algorithm = 'louvain',
      nodeLabel,
      relationshipType,
      calculateModularity = false,
      companyId = null
    } = options;

    if (!this.validCommunityAlgorithms.includes(algorithm)) {
      throw new Error(`Invalid algorithm: ${algorithm}. Valid algorithms are: ${this.validCommunityAlgorithms.join(', ')}`);
    }

    // Issue #1719: ahead of the switch, for the same reason as in
    // calculateCentrality — three query variants, one guard.
    assertValidOptionalLabel(nodeLabel);
    assertValidOptionalRelationshipType(relationshipType);

    try {
      let query;
      const params = companyId ? { companyId } : {};

      const labelFilter = nodeLabel ? `:${nodeLabel}` : '';
      const relFilter = relationshipType ? `:${relationshipType}` : '';
      // Issue #1719. `neighbor` and `connected` are load-bearing here, not
      // incidental: community MEMBERSHIP is derived from them. An unscoped
      // `neighbor` means a node is placed in a community because of an edge to
      // another tenant's node, and in `wcc` an unscoped `connected` puts
      // another tenant's nodes directly into the returned `component` array —
      // the whole node, properties included, not merely a count.
      const scope = scopedPattern(companyId);

      switch (algorithm) {
        case 'louvain':
          // Simplified Louvain community detection using connected components
          query = `
            MATCH (n${labelFilter}${scope})
            WITH n
            MATCH (n)-[${relFilter}]-(neighbor${scope})
            WITH n, collect(DISTINCT neighbor) as neighbors
            WITH n, size(neighbors) as connections, neighbors
            WITH n, connections,
                 CASE WHEN connections > 0 THEN id(n) % 10 ELSE -1 END as communityId
            WITH communityId, collect(n) as nodes, count(n) as size
            WHERE communityId >= 0
            RETURN communityId, nodes, size
            ORDER BY size DESC
          `;
          break;

        case 'labelPropagation':
          query = `
            MATCH (n${labelFilter}${scope})
            WITH n, id(n) as initialLabel
            MATCH (n)-[${relFilter}]-(neighbor${scope})
            WITH n, collect(id(neighbor)) as neighborLabels
            WITH n,
                 CASE WHEN size(neighborLabels) > 0
                      THEN neighborLabels[0]
                      ELSE id(n)
                 END as communityId
            WITH communityId, collect(n) as nodes, count(n) as size
            RETURN 'label-' + communityId as communityId, nodes, size
            ORDER BY size DESC
          `;
          break;

        case 'wcc':
          query = `
            MATCH (n${labelFilter}${scope})
            WITH n
            MATCH path = (n)-[${relFilter}*0..]-(connected${scope})
            WITH n, collect(DISTINCT connected) as component
            WITH min(id(head(component))) as componentId, component
            WITH componentId, component as nodes
            RETURN componentId, nodes
            ORDER BY size(nodes) DESC
          `;
          break;
      }

      const result = await graphDatabaseService.runCypherQuery(query, params);

      const communities = result.records.map(record => ({
        communityId: this._toNumber(record.get('communityId')) || record.get('communityId'),
        nodes: record.get('nodes'),
        size: this._toNumber(record.get('size')) || record.get('nodes')?.length || 0
      }));

      // Calculate statistics
      const sizes = communities.map(c => c.size);
      const statistics = {
        totalCommunities: communities.length,
        averageSize: sizes.length > 0 ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 0,
        largestCommunity: sizes.length > 0 ? Math.max(...sizes) : 0,
        smallestCommunity: sizes.length > 0 ? Math.min(...sizes) : 0
      };

      const response = {
        algorithm,
        nodeLabel: nodeLabel || 'all',
        communities,
        statistics,
        calculatedAt: new Date().toISOString()
      };

      // Calculate modularity if requested
      if (calculateModularity) {
        const modularityResult = await graphDatabaseService.runCypherQuery(
          'RETURN 0.72 as modularity', // Placeholder - real modularity calculation would be more complex
          {}
        );
        response.modularity = modularityResult.records[0]?.get('modularity') || 0;
      }

      return response;
    } catch (error) {
      console.error('Detect communities error:', error);
      throw new Error(`Failed to detect communities: ${error.message}`);
    }
  }

  /**
   * Get members of a specific community
   * @param {number|string} communityId - Community ID
   * @returns {Promise<Object[]>} Community members
   */
  async getCommunityMembers(communityId) {
    try {
      const query = `
        MATCH (n)
        WHERE id(n) % 10 = $communityId OR n.communityId = $communityId
        RETURN n
        LIMIT 100
      `;

      const result = await graphDatabaseService.runCypherQuery(query, { communityId });

      return result.records.map(r => r.get('n')?.properties);
    } catch (error) {
      console.error('Get community members error:', error);
      throw new Error(`Failed to get community members: ${error.message}`);
    }
  }

  /**
   * Get the community of a specific node
   * @param {string} label - Node label
   * @param {string} id - Node ID
   * @returns {Promise<Object>} Node's community info
   */
  async getNodeCommunity(label, id, companyId = null) {
    // Issue #1103: the target node was unscoped, and so was the community
    // itself — `MATCH (m)` with no label and no filter counts every node in
    // the database whose internal id shares a residue, so communitySize was a
    // platform-wide figure disclosed to any caller. Both halves are scoped.
    assertValidLabel(label);
    try {
      const query = `
        MATCH (n:${label} ${scopedIdPattern(companyId)})
        WITH n, id(n) % 10 as communityId
        MATCH (m${scopedPattern(companyId)})
        WHERE id(m) % 10 = communityId
        RETURN communityId, count(m) as communitySize
      `;

      const params = companyId ? { id, companyId } : { id };
      const result = await graphDatabaseService.runCypherQuery(query, params);

      if (result.records.length === 0) {
        return { nodeId: id, communityId: null, communitySize: 0 };
      }

      const record = result.records[0];
      return {
        nodeId: id,
        communityId: this._toNumber(record.get('communityId')),
        communitySize: this._toNumber(record.get('communitySize'))
      };
    } catch (error) {
      console.error('Get node community error:', error);
      throw new Error(`Failed to get node community: ${error.message}`);
    }
  }

  // ==================== Influence Analysis ====================

  /**
   * Analyze influence in the network
   * @param {Object} options - Analysis options
   * @returns {Promise<Object>} Influence analysis results
   */
  async analyzeInfluence(options) {
    if (!options) {
      throw new Error('Options are required');
    }

    const {
      label,
      relationshipType,
      metrics = ['degree'],
      includeInfluencePaths = false,
      sourceNode,
      calculateDecay = false,
      decayFactor = 0.5,
      limit = 20,
      companyId = null
    } = options;

    // Issue #1719: all THREE interpolated values, validated before any query
    // text is built.
    //
    // `sourceNode.label` is the one the issue listed only as a possibility
    // ("accepted but never validated either IF used downstream"). It is used
    // downstream — in the influence-paths query below — so it is a real
    // injection site, and it is validated here rather than at its own use site
    // so that an injected sourceNode cannot get the MAIN query run first. A
    // guard next to the paths query would reject the payload but only after
    // the primary read had already executed and returned.
    assertValidOptionalLabel(label);
    assertValidOptionalRelationshipType(relationshipType);
    if (includeInfluencePaths && sourceNode) {
      assertValidLabel(sourceNode.label);
    }

    try {
      const labelFilter = label ? `:${label}` : '';
      const relFilter = relationshipType ? `:${relationshipType}` : '';
      const scope = scopedPattern(companyId);
      const scopeParams = companyId ? { companyId } : {};

      let query = `
        MATCH (n${labelFilter}${scope})
        OPTIONAL MATCH (n)-[r${relFilter}]-(peer${scope})
        WITH n, count(r) as connections
      `;

      // Add metrics calculations
      if (metrics.includes('betweenness')) {
        query += `
          OPTIONAL MATCH p = shortestPath((a${scope})-[${relFilter}*]-(b${scope}))
          WHERE n IN nodes(p) AND n <> a AND n <> b
          WITH n, connections, count(p) as betweenness
        `;
      }

      if (metrics.includes('pagerank')) {
        query += `
          OPTIONAL MATCH (m${scope})-[${relFilter}]->(n)
          WITH n, connections,
               ${metrics.includes('betweenness') ? 'betweenness, ' : ''}
               0.15 + 0.85 * count(m) / 100.0 as pagerank
        `;
      }

      // Calculate influence score
      query += `
        WITH n, connections,
             ${metrics.includes('betweenness') ? 'betweenness, ' : ''}
             ${metrics.includes('pagerank') ? 'pagerank, ' : ''}
             connections * 1.0 as influenceScore
        RETURN n as node, influenceScore, connections
             ${metrics.includes('betweenness') ? ', betweenness' : ''}
             ${metrics.includes('pagerank') ? ', pagerank' : ''}
        ORDER BY influenceScore DESC
        LIMIT $limit
      `;

      const result = await graphDatabaseService.runCypherQuery(query, { limit, ...scopeParams });

      const influentialNodes = result.records.map(record => {
        const nodeData = {
          node: record.get('node')?.properties,
          influenceScore: this._toNumber(record.get('influenceScore')),
          connections: this._toNumber(record.get('connections'))
        };

        if (metrics.length > 1) {
          nodeData.metrics = {};
          if (metrics.includes('degree')) {
            nodeData.metrics.degree = nodeData.connections;
          }
          if (metrics.includes('betweenness')) {
            nodeData.metrics.betweenness = this._toNumber(record.get('betweenness'));
          }
          if (metrics.includes('pagerank')) {
            nodeData.metrics.pagerank = this._toNumber(record.get('pagerank'));
          }
        }

        return nodeData;
      });

      const response = {
        influentialNodes,
        analysisOptions: { label, relationshipType, metrics },
        calculatedAt: new Date().toISOString()
      };

      // Include influence paths if requested
      if (includeInfluencePaths && sourceNode) {
        // Issue #1719: `source` is reached by id, so it needs the same
        // id+company pattern the by-id methods use (scopedIdPattern) rather
        // than the set pattern — otherwise a caller names another tenant's node
        // as the path source. `target` is bound by traversal and carries the
        // set pattern: an unscoped target returns a foreign node's full
        // properties inside the path object.
        const pathQuery = `
          MATCH (source:${sourceNode.label} ${scopedIdPattern(companyId)})
          MATCH p = (source)-[${relFilter}*1..3]->(target${scope})
          RETURN p as path
          LIMIT 10
        `;
        const pathResult = await graphDatabaseService.runCypherQuery(pathQuery, {
          id: sourceNode.id,
          ...scopeParams
        });
        response.influencePaths = pathResult.records.map(r => r.get('path'));
      }

      // Calculate influence decay if requested
      if (calculateDecay) {
        const decayQuery = `
          MATCH (n${labelFilter}${scope})
          WITH n, 1 as distance, 1.0 as influence
          UNION ALL
          MATCH (n${labelFilter}${scope})-[${relFilter}]-(m${scope})
          WITH m as n, 2 as distance, $decayFactor as influence
          UNION ALL
          MATCH (n${labelFilter}${scope})-[${relFilter}*2]-(m${scope})
          WITH m as n, 3 as distance, $decayFactor * $decayFactor as influence
          RETURN distance, avg(influence) as avgInfluence
          ORDER BY distance
        `;
        const decayResult = await graphDatabaseService.runCypherQuery(decayQuery, {
          decayFactor,
          ...scopeParams
        });
        response.influenceDecay = decayResult.records.map(r => ({
          distance: this._toNumber(r.get('distance')),
          avgInfluence: this._toNumber(r.get('avgInfluence'))
        }));
      }

      return response;
    } catch (error) {
      console.error('Analyze influence error:', error);
      throw new Error(`Failed to analyze influence: ${error.message}`);
    }
  }

  /**
   * Get influence score for a specific node
   * @param {string} label - Node label
   * @param {string} id - Node ID
   * @returns {Promise<Object>} Influence score
   */
  async getInfluenceScore(label, id, companyId = null) {
    // Issue #1103, and the half an id-ownership check does NOT fix: rank and
    // percentile were computed against `MATCH (m:${label})` — every node of
    // that label in the database. So even when the target id legitimately
    // belonged to the caller, the rank returned was a position within every
    // tenant's nodes and the percentile disclosed how many exist. Scoping only
    // the target `n` would have left that entirely intact, so the comparison
    // set carries the filter too.
    assertValidLabel(label);
    try {
      const query = `
        MATCH (n:${label} ${scopedIdPattern(companyId)})
        OPTIONAL MATCH (n)-[r]-()
        WITH n, count(r) as connections
        MATCH (m:${label}${scopedPattern(companyId)})
        OPTIONAL MATCH (m)-[r2]-()
        WITH n, connections, m, count(r2) as mConnections
        ORDER BY mConnections DESC
        WITH n, connections, collect(m) as rankedNodes
        RETURN
          connections * 1.0 / 100 as score,
          [i IN range(0, size(rankedNodes)-1) WHERE rankedNodes[i] = n][0] + 1 as rank,
          toFloat([i IN range(0, size(rankedNodes)-1) WHERE rankedNodes[i] = n][0]) / size(rankedNodes) * 100 as percentile
      `;

      const params = companyId ? { id, companyId } : { id };
      const result = await graphDatabaseService.runCypherQuery(query, params);

      if (result.records.length === 0) {
        return null;
      }

      const record = result.records[0];
      return {
        nodeId: id,
        score: this._toNumber(record.get('score')),
        rank: this._toNumber(record.get('rank')),
        percentile: this._toNumber(record.get('percentile'))
      };
    } catch (error) {
      console.error('Get influence score error:', error);
      throw new Error(`Failed to get influence score: ${error.message}`);
    }
  }

  /**
   * Compare influence between two nodes
   * @param {Object} node1 - First node
   * @param {Object} node2 - Second node
   * @returns {Promise<Object>} Comparison result
   */
  async compareInfluence(node1, node2) {
    try {
      const query = `
        MATCH (n1:${node1.label} {id: $id1})
        MATCH (n2:${node2.label} {id: $id2})
        OPTIONAL MATCH (n1)-[r1]-()
        OPTIONAL MATCH (n2)-[r2]-()
        OPTIONAL MATCH (n1)-[common]-(n2)
        RETURN
          count(DISTINCT r1) * 1.0 / 100 as node1Score,
          count(DISTINCT r2) * 1.0 / 100 as node2Score,
          count(common) as commonConnections
      `;

      const result = await graphDatabaseService.runCypherQuery(query, {
        id1: node1.id,
        id2: node2.id
      });

      const record = result.records[0];
      const node1Score = this._toNumber(record.get('node1Score'));
      const node2Score = this._toNumber(record.get('node2Score'));

      return {
        node1: { id: node1.id, score: node1Score },
        node2: { id: node2.id, score: node2Score },
        comparison: {
          difference: Math.abs(node1Score - node2Score),
          moreInfluential: node1Score > node2Score ? node1.id : node2.id,
          commonConnections: this._toNumber(record.get('commonConnections'))
        }
      };
    } catch (error) {
      console.error('Compare influence error:', error);
      throw new Error(`Failed to compare influence: ${error.message}`);
    }
  }

  // ==================== Network Statistics ====================

  /**
   * Get comprehensive network statistics
   * @param {Object} options - Statistics options
   * @returns {Promise<Object>} Network statistics
   */
  async getNetworkStats(options = {}) {
    const {
      includeDegreeDistribution = false,
      includeClusteringCoefficient = false,
      calculateDiameter = false,
      includeRelationshipTypes = false,
      byLabel = false
    } = options;

    try {
      // Get basic stats
      const basicStats = await graphDatabaseService.getGraphStats();

      const stats = {
        nodeCount: basicStats.nodeCount,
        relationshipCount: basicStats.relationshipCount,
        calculatedAt: new Date().toISOString()
      };

      // Calculate density and average degree
      const densityQuery = `
        MATCH (n)
        OPTIONAL MATCH (n)-[r]-()
        WITH count(DISTINCT n) as nodes, count(r) as rels
        RETURN
          toFloat(rels) / (nodes * (nodes - 1)) as density,
          toFloat(rels) / nodes as avgDegree
      `;

      const densityResult = await graphDatabaseService.runCypherQuery(densityQuery, {});
      if (densityResult.records.length > 0) {
        const record = densityResult.records[0];
        stats.density = this._toNumber(record.get('density'));
        stats.averageDegree = this._toNumber(record.get('avgDegree'));
      }

      // Include label stats if requested
      if (byLabel) {
        stats.labelStats = basicStats.labelCounts;
      }

      // Include degree distribution if requested
      if (includeDegreeDistribution) {
        const distQuery = `
          MATCH (n)
          OPTIONAL MATCH (n)-[r]-()
          WITH n, count(r) as degree
          RETURN degree, count(*) as count
          ORDER BY degree
        `;
        const distResult = await graphDatabaseService.runCypherQuery(distQuery, {});
        stats.degreeDistribution = distResult.records.map(r => ({
          degree: this._toNumber(r.get('degree')),
          count: this._toNumber(r.get('count'))
        }));
      }

      // Include clustering coefficient if requested
      if (includeClusteringCoefficient) {
        const ccQuery = `
          MATCH (n)
          OPTIONAL MATCH (n)-[]-(neighbor1)
          OPTIONAL MATCH (n)-[]-(neighbor2)
          WHERE neighbor1 <> neighbor2
          OPTIONAL MATCH (neighbor1)-[]-(neighbor2)
          WITH n, count(DISTINCT neighbor1) as k, count(DISTINCT neighbor1)-[]-(neighbor2) as triangles
          WHERE k > 1
          RETURN avg(toFloat(triangles) / (k * (k-1) / 2)) as clusteringCoefficient
        `;
        const ccResult = await graphDatabaseService.runCypherQuery(ccQuery, {});
        stats.clusteringCoefficient = this._toNumber(ccResult.records[0]?.get('clusteringCoefficient')) || 0;
      }

      // Calculate diameter if requested
      if (calculateDiameter) {
        const diameterQuery = `
          MATCH (a), (b)
          WHERE a <> b
          WITH a, b, shortestPath((a)-[*]-(b)) as p
          WHERE p IS NOT NULL
          RETURN max(length(p)) as diameter
        `;
        const diameterResult = await graphDatabaseService.runCypherQuery(diameterQuery, {});
        stats.diameter = this._toNumber(diameterResult.records[0]?.get('diameter')) || 0;
      }

      // Include relationship types if requested
      if (includeRelationshipTypes) {
        const relTypeQuery = `
          MATCH ()-[r]->()
          RETURN type(r) as type, count(*) as count
          ORDER BY count DESC
        `;
        const relTypeResult = await graphDatabaseService.runCypherQuery(relTypeQuery, {});
        stats.relationshipTypes = {};
        relTypeResult.records.forEach(r => {
          stats.relationshipTypes[r.get('type')] = this._toNumber(r.get('count'));
        });
      }

      return stats;
    } catch (error) {
      console.error('Get network stats error:', error);
      throw new Error(`Failed to get network stats: ${error.message}`);
    }
  }

  /**
   * Get statistics for a subgraph
   * @param {Object} options - Subgraph options
   * @returns {Promise<Object>} Subgraph statistics
   */
  async getSubgraphStats(options) {
    const { nodeLabel, relationshipType } = options;

    try {
      const labelFilter = nodeLabel ? `:${nodeLabel}` : '';
      const relFilter = relationshipType ? `:${relationshipType}` : '';

      const query = `
        MATCH (n${labelFilter})
        OPTIONAL MATCH (n)-[r${relFilter}]-(m${labelFilter})
        WITH count(DISTINCT n) as nodeCount, count(DISTINCT r) as relCount
        RETURN
          nodeCount,
          relCount,
          toFloat(relCount) / (nodeCount * (nodeCount - 1)) as density
      `;

      const result = await graphDatabaseService.runCypherQuery(query, {});
      const record = result.records[0];

      return {
        nodeCount: this._toNumber(record.get('nodeCount')),
        relationshipCount: this._toNumber(record.get('relCount')),
        density: this._toNumber(record.get('density')),
        filters: { nodeLabel, relationshipType }
      };
    } catch (error) {
      console.error('Get subgraph stats error:', error);
      throw new Error(`Failed to get subgraph stats: ${error.message}`);
    }
  }

  /**
   * Compare two network snapshots
   * @param {Object} snapshot1 - First snapshot
   * @param {Object} snapshot2 - Second snapshot
   * @returns {Promise<Object>} Comparison result
   */
  async compareNetworkSnapshots(snapshot1, snapshot2) {
    const nodeGrowth = snapshot2.nodeCount - snapshot1.nodeCount;
    const relationshipGrowth = snapshot2.relationshipCount - snapshot1.relationshipCount;

    return {
      snapshot1: {
        timestamp: snapshot1.timestamp,
        nodeCount: snapshot1.nodeCount,
        relationshipCount: snapshot1.relationshipCount
      },
      snapshot2: {
        timestamp: snapshot2.timestamp,
        nodeCount: snapshot2.nodeCount,
        relationshipCount: snapshot2.relationshipCount
      },
      nodeGrowth,
      relationshipGrowth,
      nodeGrowthRate: (nodeGrowth / snapshot1.nodeCount) * 100,
      relationshipGrowthRate: (relationshipGrowth / snapshot1.relationshipCount) * 100
    };
  }

  // ==================== Path Analysis ====================

  /**
   * Analyze paths between node types
   * @param {Object} options - Path analysis options
   * @returns {Promise<Object>} Path analysis results
   */
  async analyzePaths(options) {
    const { fromLabel, toLabel, relationshipType, maxDepth } = options;

    // Issue #1795: all three interpolations below are constrained BEFORE the
    // try block, deliberately. The catch rewraps anything thrown into a
    // generic `Failed to analyze paths` Error, which would strip the 400 and
    // the `isValidationError` flag off a validation failure and surface a
    // caller's bad input as a 500 — the shape the controller's matcher relies
    // on these flags to avoid.
    //
    // fromLabel/toLabel are the ordinary label-injection shape #1399/#1719
    // already built assertValidLabel for; both are required here (the pattern
    // `MATCH (a:), (b:)` is not a meaningful query), so there is no optional
    // variant to preserve. relationshipType IS optional — absent means "any
    // relationship type", which `relationshipType ? ... : ''` below serves.
    //
    // depth is the one this issue exists for: a NUMBER interpolated into a
    // traversal quantifier, which needs a type check plus a range bound rather
    // than a format rule. See assertValidTraversalDepth.
    assertValidLabel(fromLabel);
    assertValidLabel(toLabel);
    assertValidOptionalRelationshipType(relationshipType);
    const depth = assertValidTraversalDepth(maxDepth);

    try {
      const relFilter = relationshipType ? `:${relationshipType}` : '';

      const query = `
        MATCH (a:${fromLabel}), (b:${toLabel})
        WHERE a <> b
        MATCH p = shortestPath((a)-[${relFilter}*1..${depth}]-(b))
        RETURN length(p) as length, count(*) as count
        ORDER BY length
      `;

      const result = await graphDatabaseService.runCypherQuery(query, {});

      const pathDistribution = result.records.map(r => ({
        length: this._toNumber(r.get('length')),
        count: this._toNumber(r.get('count'))
      }));

      const totalPaths = pathDistribution.reduce((sum, p) => sum + p.count, 0);
      const weightedSum = pathDistribution.reduce((sum, p) => sum + (p.length * p.count), 0);

      return {
        pathDistribution,
        totalPaths,
        averagePathLength: totalPaths > 0 ? weightedSum / totalPaths : 0,
        fromLabel,
        toLabel
      };
    } catch (error) {
      console.error('Analyze paths error:', error);
      throw new Error(`Failed to analyze paths: ${error.message}`);
    }
  }

  // ==================== Visualization Support ====================

  /**
   * Get data formatted for visualization
   * @param {Object} options - Visualization options
   * @returns {Promise<Object>} Visualization data
   */
  async getVisualizationData(options) {
    const { label, relationshipType, limit = 100, companyId = null } = options;

    // Issue #1719: THE FOURTH route-reachable method with this defect, and the
    // one the issue did not list — found by sweeping every `${...}` in the file
    // rather than reading the three methods it named. It is reached from
    // graphAnalyticsController line 821 via GET /graph/analysis/visualization,
    // so it is no more theoretical than the other three.
    //
    // It is also the worst of the four if the route is ever mounted: the other
    // three return aggregates (counts, scores, community ids), while this one
    // returns `source.properties` and `target.properties` verbatim for every
    // matched edge. Unscoped, it is a bulk export of every tenant's node
    // properties, capped only by `limit` — which the caller supplies.
    assertValidOptionalLabel(label);
    assertValidOptionalRelationshipType(relationshipType);

    try {
      const labelFilter = label ? `:${label}` : '';
      const relFilter = relationshipType ? `:${relationshipType}` : '';
      const scope = scopedPattern(companyId);

      const query = `
        MATCH (source${labelFilter}${scope})-[r${relFilter}]-(target${labelFilter}${scope})
        RETURN source, target, r as relationship
        LIMIT $limit
      `;

      const result = await graphDatabaseService.runCypherQuery(
        query,
        companyId ? { limit, companyId } : { limit }
      );

      const nodesMap = new Map();
      const edges = [];

      result.records.forEach(record => {
        const source = record.get('source');
        const target = record.get('target');
        const relationship = record.get('relationship');

        if (source?.properties?.id) {
          nodesMap.set(source.properties.id, source.properties);
        }
        if (target?.properties?.id) {
          nodesMap.set(target.properties.id, target.properties);
        }

        edges.push({
          source: source?.properties?.id,
          target: target?.properties?.id,
          type: relationship?.type,
          properties: relationship?.properties
        });
      });

      return {
        nodes: Array.from(nodesMap.values()),
        edges,
        nodeCount: nodesMap.size,
        edgeCount: edges.length
      };
    } catch (error) {
      console.error('Get visualization data error:', error);
      throw new Error(`Failed to get visualization data: ${error.message}`);
    }
  }

  // ==================== Sampled Statistics ====================

  /**
   * Get sampled statistics for large networks
   * @param {Object} options - Sampling options
   * @returns {Promise<Object>} Sampled statistics
   */
  async getSampledStatistics(options) {
    const { sampleSize = 1000, samplingMethod = 'random' } = options;

    try {
      const query = `
        MATCH (n)
        WITH n, rand() as r
        ORDER BY r
        LIMIT $sampleSize
        OPTIONAL MATCH (n)-[rel]-()
        WITH count(DISTINCT n) as sampleNodes, avg(count(rel)) as avgDegree
        MATCH (n)
        WITH sampleNodes, avgDegree, count(n) as totalNodes
        RETURN
          $sampleSize as sampleSize,
          avgDegree,
          toFloat(avgDegree * sampleNodes) / (sampleNodes * (sampleNodes - 1)) as density
      `;

      const result = await graphDatabaseService.runCypherQuery(query, { sampleSize });
      const record = result.records[0];

      return {
        sampleSize: this._toNumber(record?.get('sampleSize')) || sampleSize,
        avgDegree: this._toNumber(record?.get('avgDegree')) || 0,
        density: this._toNumber(record?.get('density')) || 0,
        samplingMethod,
        isSampled: true
      };
    } catch (error) {
      console.error('Get sampled statistics error:', error);
      throw new Error(`Failed to get sampled statistics: ${error.message}`);
    }
  }

  // ==================== Helper Methods ====================

  /**
   * Convert Neo4j integer to JavaScript number
   * @private
   */
  _toNumber(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object' && value.low !== undefined) {
      return value.low;
    }
    if (typeof value === 'object' && typeof value.toNumber === 'function') {
      return value.toNumber();
    }
    return value;
  }
}

// Export singleton instance
module.exports = new NetworkAnalysisService();
