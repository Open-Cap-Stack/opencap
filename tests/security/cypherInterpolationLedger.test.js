'use strict';

/**
 * Issue #1795 — ledger: every `${…}` inside a Cypher template literal in
 * `services/networkAnalysisService.js` is accounted for, by name.
 *
 * WHY A LEDGER AND NOT A BEHAVIOURAL TEST
 *
 * #1103/#1131 (PR #1399) and #1719 (PR #1790) between them validated and
 * company-scoped every graph-analysis method a caller can actually reach, and
 * `graphAnalysisAggregateScope.test.js` / `graphAnalyticsNodeScope.test.js`
 * cover those behaviourally by driving the controller handlers.
 *
 * Four methods in the same file are reachable from nothing:
 *
 *   analyzePaths          getSubgraphStats
 *   compareInfluence      getCommunityMembers
 *
 * `grep -rn` across `controllers/`, `routes/` and `app.js` finds no caller for
 * any of them, and `routes/v1/graphAnalyticsRoutes.js` is itself unmounted.
 * So the existing suites cannot reach them **even in principle** — not as an
 * omission someone can fix by adding a label case, but structurally, because a
 * behavioural test needs a request path and there is none. That is why #1795's
 * central claim is a detection claim:
 *
 *   "A future sweep for the same pattern will miss it again."
 *
 * WHAT GOT MISSED, AND WHY IT IS A DIFFERENT SHAPE
 *
 * `analyzePaths` interpolates three values:
 *
 *   MATCH (a:${fromLabel}), (b:${toLabel})
 *   MATCH p = shortestPath((a)-[${relFilter}*1..${maxDepth}]-(b))
 *
 * `fromLabel`/`toLabel` are the ordinary label-injection shape, and
 * `assertValidLabel` already exists in this file for exactly it. **`maxDepth`
 * is not that shape at all.** It is semantically a number, interpolated into a
 * traversal quantifier, and every control this file has is a *format rule on a
 * string-shaped identifier*. So #1719's sweep — which did look at every
 * `${…}` in the file — passed over it, because it reads as a number rather
 * than as an identifier.
 *
 * Two distinct problems live there, and only the first is injection:
 *
 *   maxDepth = "3]-(x) MATCH (y) RETURN y //"   -> injection, no label involved
 *   maxDepth = 999999                           -> a WELL-FORMED integer that
 *                                                  turns a bounded shortestPath
 *                                                  over a cross-product of two
 *                                                  unfiltered label sets into an
 *                                                  unbounded walk
 *
 * The second is the generalisation worth keeping: a numeric interpolation needs
 * a **range** bound, not a format bound, and no amount of identifier hygiene
 * provides one. "Constrain the identifier before interpolating it" is necessary
 * and not sufficient.
 *
 * WHAT THIS FILE DOES — AND DELIBERATELY DOES NOT DO
 *
 * It does **not** fix the four methods and does not delete them. #1795 states
 * that disposition is "a product/ownership call rather than a security one once
 * reachability is established", and hardening code that may be about to be
 * deleted is churn. This is the half that is correct under either answer:
 *
 *   methods stay    -> the ledger names each unguarded site, and goes RED the
 *                      moment one is hardened, so the ledger must be updated
 *                      rather than left describing coverage it no longer has
 *   methods deleted -> the ledger's entries go stale, the staleness assertion
 *                      fires, and the entries are removed with them
 *
 * Either way it keeps protecting the next interpolation anyone writes here.
 *
 * SCOPE — ONE FILE, ON PURPOSE
 *
 * A repo-wide interpolation sweep is the measured failure mode in this
 * codebase: #1707's naive regex produced **53 false positives**, and
 * #1235/#1590 are both guards whose exception lists grew long enough to excuse
 * the next regression. One file, a complete enumeration that reconciles, and an
 * explicit ledger is the shape that stays reviewable.
 *
 * It also asserts on query **text** only. `neo4j-driver` is not installed
 * (Neo4j was removed in ZeroDB migration Phase 6, #34), so none of this code
 * executes and a runtime claim would be fiction.
 *
 * KNOWN LIMITS
 *   - one file; a second Cypher-building service would need its own ledger
 *   - a value validated in a DIFFERENT function and passed in is read as raw
 *   - an interpolation assembled across two statements is attributed to the
 *     local, not to its ultimate source (`labelFilter`, `relFilter`, `scope`)
 *   - comments containing backticked Cypher are excluded, which is necessary
 *     (this file has two) and means a commented-out query is not checked
 */

const fs = require('fs');
const path = require('path');

const TARGET = 'services/networkAnalysisService.js';
const ABS = path.resolve(__dirname, '..', '..', TARGET);

/**
 * Every raw interpolation in a Cypher template in this file, by the expression
 * text, with the reason it is acceptable or the defect it represents.
 *
 * UNGUARDED entries are #1795's open findings. They are listed rather than
 * tolerated silently: the point is that they are now *named*, so the next
 * sweep cannot pass over them, and so hardening one forces this ledger to be
 * updated instead of silently misdescribing its coverage (#1702's lesson).
 */
const LEDGER = {
  // ---- validated upstream in the same function ----
  label: {
    status: 'VALIDATED',
    why: 'assertValidLabel(label) at the top of getNodeCentrality, '
      + 'getNodeCommunity and getInfluenceScore (#1103/#1131/#1399).',
  },
  'sourceNode.label': {
    status: 'VALIDATED',
    why: 'assertValidLabel(sourceNode.label) in analyzeInfluence (#1719).',
  },

  // ---- locals built from values validated upstream, in the REACHABLE methods ----
  labelFilter: {
    status: 'LOCAL',
    why: 'a `:${x}` prefix built from label/nodeLabel. Validated by '
      + 'assertValidOptionalLabel in the reachable methods; UNGUARDED in '
      + 'getSubgraphStats, which is unreachable — see getSubgraphStats below.',
  },
  relFilter: {
    status: 'LOCAL',
    why: 'a `:${x}` prefix built from relationshipType. Validated by '
      + 'assertValidOptionalRelationshipType in the reachable methods; '
      + 'UNGUARDED in getSubgraphStats and analyzePaths, both unreachable.',
  },
  scope: {
    status: 'LOCAL',
    why: 'precomputed scopedPattern(companyId) — a generated predicate, not '
      + 'caller input.',
  },

  // ---- the four unreachable methods: #1795's findings, named ----
  fromLabel: {
    status: 'UNGUARDED',
    why: 'analyzePaths — label injection, no assertValidLabel. Unreachable: no '
      + 'controller or route calls analyzePaths. #1795.',
  },
  toLabel: {
    status: 'UNGUARDED',
    why: 'analyzePaths — label injection, no assertValidLabel. Unreachable. #1795.',
  },
  maxDepth: {
    status: 'UNGUARDED',
    why: 'analyzePaths — interpolated as a NUMBER into a traversal quantifier '
      + '`*1..${maxDepth}`. Needs a type check AND a range bound; every '
      + 'existing control here is a format rule on a string, which is why '
      + "#1719's sweep passed over it. A well-formed 999999 is a DoS with no "
      + 'malformed input anywhere. #1795 — the finding this ledger exists for.',
  },
  'node1.label': {
    status: 'UNGUARDED',
    why: 'compareInfluence — label injection, unvalidated and unscoped. '
      + 'Unreachable. #1795 / #1719 addendum.',
  },
  'node2.label': {
    status: 'UNGUARDED',
    why: 'compareInfluence — label injection, unvalidated and unscoped. '
      + 'Unreachable. #1795 / #1719 addendum.',
  },
};

const CYPHER_KEYWORD = /\b(MATCH|OPTIONAL MATCH|RETURN|WHERE|WITH|UNION|CALL|MERGE)\b/;

/** Lines that are entirely a `//` comment — this file has two with backticked Cypher. */
const commentLineNumbers = (src) => {
  const out = new Set();
  src.split('\n').forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) out.add(i + 1);
  });
  return out;
};

/**
 * Pure: every interpolation inside a Cypher-bearing template literal, with its
 * line. Exported shape is driven directly by the anti-vacuity cases (#1635 —
 * two tests in resolveThenSpreadGuard certified a detector they never called).
 */
const findCypherInterpolations = (src) => {
  const comments = commentLineNumbers(src);
  const templates = [];

  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '`') continue;

    let j = i + 1;
    let depth = 0;
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === '$' && src[j + 1] === '{') { depth += 1; j += 2; continue; }
      if (src[j] === '}' && depth > 0) { depth -= 1; j += 1; continue; }
      if (src[j] === '`' && depth === 0) break;
      j += 1;
    }

    templates.push({
      body: src.slice(i + 1, j),
      line: src.slice(0, i).split('\n').length,
    });
    i = j;
  }

  const hits = [];
  for (const t of templates) {
    if (!CYPHER_KEYWORD.test(t.body)) continue;

    const re = /\$\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(t.body)) !== null) {
      const line = t.line + t.body.slice(0, m.index).split('\n').length - 1;
      // A backticked Cypher snippet inside a comment is documentation, not a
      // query. This file has two (lines ~697 and ~1018), both added by earlier
      // fixes to explain what they changed, and counting them would make the
      // ledger report a defect in a comment.
      if (comments.has(line)) continue;
      hits.push({ line, expr: m[1].trim() });
    }
  }

  return hits;
};

/** Interpolations whose expression is not a precomputed local or a helper call. */
const rawInterpolations = (hits) => hits.filter(({ expr }) => (
  !/^scoped(Pattern|IdPattern)\(/.test(expr) && !expr.includes('?')
));

describe('#1795 every Cypher interpolation in networkAnalysisService is on the ledger', () => {
  const src = fs.readFileSync(ABS, 'utf8');

  it('the enumeration reconciles, so the ledger is over a COMPLETE set', () => {
    // Anti-vacuity on the SWEEP. An enumeration that silently stops matching
    // makes every assertion below pass while measuring nothing — the #1355
    // shape, and how #1590's scanner reported a drift that did not exist.
    const hits = findCypherInterpolations(src);

    expect(hits.length).toBeGreaterThan(50);
    // The specific site this issue is about must still be found, or the ledger
    // has quietly stopped covering the defect it was written for.
    expect(hits.map((h) => h.expr)).toContain('maxDepth');
  });

  it('every raw interpolation is named on the ledger', () => {
    const unaccounted = [...new Set(
      rawInterpolations(findCypherInterpolations(src)).map((h) => h.expr)
    )].filter((expr) => !LEDGER[expr]);

    expect(unaccounted).toEqual([]);
    // If this failed for you: you added an interpolation to a Cypher template
    // in this file. Validate it (assertValidLabel / assertValidRelationshipType
    // already exist here) or scope it (scopedPattern / scopedIdPattern), then
    // add it to LEDGER above with its status and reason. A NUMERIC value needs
    // a type check AND a range bound — see the `maxDepth` entry; a format rule
    // does not constrain a well-formed 999999.
  });

  it('the ledger has no stale entries', () => {
    // Honest in the other direction, the way adapterIdKeyGuard and
    // tableNameDriftGuard are. This is also the assertion that makes the guard
    // correct under EITHER disposition of #1795: delete the four unreachable
    // methods and their entries go stale here, so they are removed with them.
    const present = new Set(
      rawInterpolations(findCypherInterpolations(src)).map((h) => h.expr)
    );
    const stale = Object.keys(LEDGER).filter((expr) => !present.has(expr));

    expect(stale).toEqual([]);
  });

  it('the UNGUARDED entries still describe the real state of the file', () => {
    // #1702's lesson: a guard that misdescribes its own coverage is worse than
    // none. If someone hardens analyzePaths, this goes RED and tells them to
    // update the ledger — rather than leaving an entry that claims a defect is
    // still open when it is fixed.
    const fn = src.slice(src.indexOf('async analyzePaths('));
    const body = fn.slice(0, fn.indexOf('\n  async ', 1));

    expect(body).toContain('${fromLabel}');
    expect(body).toContain('${maxDepth}');
    expect(body).not.toContain('assertValidLabel');
    expect(body).not.toContain('Number.isInteger');
  });

  it('the four ledgered methods are still unreachable, which sets their severity', () => {
    // #1795 classifies these as landmines rather than live defects BECAUSE
    // nothing calls them. That is load-bearing for the severity, so it is
    // pinned: if a route is wired up, this fires and the finding is promoted
    // from latent to live.
    const scan = (dir) => fs.readdirSync(path.resolve(__dirname, '..', '..', dir))
      .filter((f) => f.endsWith('.js'))
      .map((f) => fs.readFileSync(path.resolve(__dirname, '..', '..', dir, f), 'utf8'))
      .join('\n');

    const reachableSurface = [scan('controllers'), scan('routes'), scan('routes/v1')].join('\n');

    for (const method of ['analyzePaths', 'getSubgraphStats', 'compareInfluence', 'getCommunityMembers']) {
      expect(reachableSurface).not.toContain(method);
    }
  });

  it('the validators the ledger points callers at actually exist', () => {
    // Every failure message above tells the reader to use these. If they are
    // renamed the advice becomes wrong, so pin it rather than describe it.
    expect(src).toContain('const assertValidLabel =');
    expect(src).toContain('const assertValidRelationshipType =');
    expect(src).toMatch(/const scopedPattern|scopedPattern\(/);
  });

  // Anti-vacuity on the MATCHER, by calling it.
  describe('the enumerator actually enumerates', () => {
    it('finds an interpolation in a Cypher template', () => {
      const found = findCypherInterpolations('const q = `MATCH (a:${fromLabel}) RETURN a`;');

      expect(found).toEqual([{ line: 1, expr: 'fromLabel' }]);
    });

    it('finds the quantifier case this issue is about', () => {
      const found = findCypherInterpolations(
        'const q = `MATCH p = shortestPath((a)-[r*1..${maxDepth}]-(b)) RETURN p`;'
      );

      expect(found.map((h) => h.expr)).toEqual(['maxDepth']);
    });

    it('does NOT treat a non-Cypher template as a query', () => {
      // The opposite vacuity: an enumerator matching every template literal
      // would flag every error message in the file and make the ledger useless.
      expect(findCypherInterpolations(
        'throw new Error(`Failed to analyze paths: ${error.message}`);'
      )).toEqual([]);
    });

    it('does NOT count a backticked Cypher snippet inside a comment', () => {
      // This file genuinely contains two, added by #1103 and #1719 to explain
      // their own changes. Counting them would report a defect in prose.
      expect(findCypherInterpolations(
        '    // percentile were computed against `MATCH (m:${label})` — every node'
      )).toEqual([]);
    });

    it('STILL counts a real query on a line following a comment', () => {
      // The risk of the skip above: keyed too loosely it would swallow real
      // sites. Keyed per-line, so a comment above a query grants no exemption.
      const src2 = [
        '    // see `MATCH (m:${label})` above',
        '    const q = `MATCH (a:${fromLabel}) RETURN a`;',
      ].join('\n');

      expect(findCypherInterpolations(src2).map((h) => h.expr)).toEqual(['fromLabel']);
    });

    it('reports the line within a multi-line template', () => {
      const src2 = [
        'const q = `',
        '  MATCH (a:${fromLabel})',
        '  RETURN a',
        '`;',
      ].join('\n');

      expect(findCypherInterpolations(src2)).toEqual([{ line: 2, expr: 'fromLabel' }]);
    });

    it('classifies a scope-helper call as not raw', () => {
      const hits = findCypherInterpolations(
        'const q = `MATCH (n:Person ${scopedIdPattern(companyId)}) RETURN n`;'
      );

      expect(hits).toHaveLength(1);
      expect(rawInterpolations(hits)).toEqual([]);
    });
  });
});
