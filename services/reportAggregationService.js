/**
 * Report Aggregation Service
 * Issue #197: Build Custom Report Builder Engine
 *
 * Provides aggregation and grouping functionality for custom reports.
 * Supports SUM, AVG, COUNT, MIN, MAX, and GROUP BY operations.
 */

const zeroDbService = require('./zerodbService');
const queryBuilderService = require('./queryBuilderService');
// Issue #1919: the shared ZeroDB row unwrap (#1326) — see normalizeRows below
// for the two properties a local copy was discarding.
const { unwrapRows } = require('./zerodbRowUnwrap');

/**
 * Issue #1904: bring a ZeroDB read to the shape the aggregation engine reads.
 *
 * `zerodbService.queryTable` returns the raw response body —
 * `{ data: [ { row_id, table_name, row_data: {...} } ], total }` — so every
 * field value lives one level down, inside `row_data`. The engine below reads
 * `row[agg.field]` and `row[groupByField]` at the TOP level, which on a
 * wrapped row is always `undefined`.
 *
 * Nothing threw, because `calculateAggregation` drops undefined values before
 * reducing: `SUM` then reduced an empty array to its `0` seed, `MIN`/`MAX`
 * returned null, and `GROUP BY` keyed every row on `""`. Measured for two real
 * ISO grants of 75,000 and 25,000 shares: `totalShares: 0` against a correct
 * `COUNT: 2`, which is the dangerous part — the row count, the company filter
 * and the scoping were all right, so the report reads as a fact about a company
 * with nothing in it rather than as a failure.
 *
 * Normalised HERE, at the one seam where rows enter the engine, rather than at
 * the four read sites (`calculateAggregation`, `performGroupedAggregation`, and
 * the two `data.length` counts). Fixing the read sites would work today and
 * leave the next read site to rediscover the same thing — and the two callers
 * had already drifted apart on exactly this: the scoped branch unwrapped rows
 * to post-filter them (`r?.row_data || r`) and then handed the still-wrapped
 * originals onward, while the platform-wide branch did not even reduce the
 * response to an array, so `performGroupedAggregation`'s `data.map` threw.
 *
 * Accepting an already-flat row rather than requiring `row_data`: this service
 * is also called with flat rows (every fixture in
 * tests/security/customReportScoping is shaped that way, and
 * `performInMemoryAggregation` is exported for direct use), so tolerating both
 * shapes is the behaviour, not a convenience. A row that genuinely has no
 * `row_data` is passed through untouched.
 *
 * ## Issue #1919: delegated to the SHARED unwrap, not a local copy
 *
 * This was a local `rows.map((r) => r.row_data ? r.row_data : r)`. Correct on
 * the headline bug — every aggregate value above is unchanged by this swap —
 * but it discarded two things the shared `unwrapRows` (#1326) keeps. Measured
 * against the real service with a mocked transport, not inferred:
 *
 *                                              local      unwrapRows
 *   markRowsFailed([], 'TABLE_NOT_FOUND') ->
 *     queryDidFail(rows)                       false      true
 *   {row_id:'R1', row_data:{...}}              no row_id  row_id kept
 *   {row_id:'E',  row_data:{}}                 {}         {row_id:'E'}
 *
 * THE MARKER IS THE ONE THAT MATTERS, and it is #1863 in a worse place.
 * `queryTable` resolves a MARKED empty array for a missing or unreachable
 * table (`markRowsFailed`, on a non-enumerable property so `.length`,
 * iteration and JSON.stringify are unchanged). A `.map()` produces a fresh
 * array, so the marker was gone — and an unreachable `equity_grants` then
 * aggregated to a confident `SUM: 0` / `COUNT: 0`, indistinguishable from a
 * company that genuinely has no grants. `assertRealRows`'s own docblock is
 * about exactly this: "An empty result here means the request did not reach a
 * table, NOT that the table is empty."
 *
 * #1904's whole finding is that a confident zero in a report reads as a fact
 * about the company's cap table. An outage producing that same zero is the
 * same harm with no bug to point at.
 *
 * ACTING on the marker — reporting unavailability instead of aggregating — is
 * deliberately NOT done here. That is a response-contract change for two live
 * endpoints (`POST /reports/custom/:id/execute` and `/preview`) and belongs on
 * its own issue, decided the way #1863's was. This change only stops throwing
 * away the information needed to decide.
 *
 * `row_id` is the secondary gain: a row whose payload is empty became `{}` —
 * counted but unaddressable — and `row_id` is the only id a ZeroDB row
 * reliably has (#1661).
 *
 * Verified a drop-in for every shape this service sees: wrapped rows, a bare
 * array, a `{data}` envelope, already-flat rows, `undefined`/`null`, and an
 * empty result. #1915's 19 cases and #916's 14 pass unchanged.
 *
 * Also the consolidation #1326 exists for: `zerodbService.js:1335` already
 * names `reportAggregationService` as one of the services that rediscovered
 * this unwrap independently. A fourth local copy is how #984's drift happened
 * — a correction to the shared rule would not have reached it.
 *
 * @param {*} result - whatever queryTable resolved
 * @param {string} tableName - names the table in the queryFailed marker
 * @returns {Array<Object>} flat rows; marked when the query did not land
 */
function normalizeRows(result, tableName) {
  return unwrapRows(result, tableName);
}

class ReportAggregationService {
  /**
   * Validate aggregation function
   * @param {string} func - Aggregation function name
   * @returns {boolean} - Whether function is valid
   */
  validateAggregationFunction(func) {
    const validFunctions = ['SUM', 'AVG', 'COUNT', 'MIN', 'MAX', 'DISTINCT_COUNT'];
    return validFunctions.includes(func);
  }

  /**
   * Build aggregation pipeline for MongoDB
   * @param {Object} reportConfig - Report configuration
   * @param {Object} filterQuery - Pre-built filter query
   * @returns {Array} - MongoDB aggregation pipeline
   */
  buildAggregationPipeline(reportConfig, filterQuery = {}) {
    const pipeline = [];

    // Stage 1: Match (filter)
    if (Object.keys(filterQuery).length > 0) {
      pipeline.push({ $match: filterQuery });
    }

    // Stage 2: Group (if groupBy specified)
    if (reportConfig.groupBy && reportConfig.groupBy.length > 0) {
      const groupStage = this.buildGroupStage(reportConfig);
      pipeline.push(groupStage);
    }

    // Stage 3: Aggregations (if no groupBy, aggregate all)
    if (reportConfig.aggregations && reportConfig.aggregations.length > 0) {
      if (!reportConfig.groupBy || reportConfig.groupBy.length === 0) {
        const aggStage = this.buildAggregationStage(reportConfig.aggregations);
        pipeline.push(aggStage);
      }
    }

    // Stage 4: Project (select fields)
    if (reportConfig.fields && reportConfig.fields.length > 0) {
      const projectStage = this.buildProjectStage(reportConfig);
      pipeline.push(projectStage);
    }

    // Stage 5: Sort
    if (reportConfig.sortBy && reportConfig.sortBy.field) {
      const sortStage = {
        $sort: {
          [reportConfig.sortBy.field]: reportConfig.sortBy.order === 'DESC' ? -1 : 1
        }
      };
      pipeline.push(sortStage);
    }

    // Stage 6: Limit
    if (reportConfig.limit) {
      pipeline.push({ $limit: reportConfig.limit });
    }

    return pipeline;
  }

  /**
   * Build group stage for aggregation pipeline
   * @param {Object} reportConfig - Report configuration
   * @returns {Object} - MongoDB $group stage
   */
  buildGroupStage(reportConfig) {
    const groupStage = {
      $group: {
        _id: {}
      }
    };

    // Build _id with groupBy fields
    for (const field of reportConfig.groupBy) {
      if (!queryBuilderService.validateField(field, reportConfig.fields)) {
        throw new Error(`Invalid groupBy field: ${field}`);
      }
      groupStage.$group._id[field] = `$${field}`;
    }

    // Add aggregations to group stage
    if (reportConfig.aggregations && reportConfig.aggregations.length > 0) {
      for (const agg of reportConfig.aggregations) {
        if (!this.validateAggregationFunction(agg.function)) {
          throw new Error(`Invalid aggregation function: ${agg.function}`);
        }

        const alias = agg.alias || `${agg.function.toLowerCase()}_${agg.field}`;
        groupStage.$group[alias] = this.buildAggregationExpression(agg);
      }
    }

    return groupStage;
  }

  /**
   * Build aggregation stage (for non-grouped aggregations)
   * @param {Array} aggregations - Array of aggregation configs
   * @returns {Object} - MongoDB $group stage
   */
  buildAggregationStage(aggregations) {
    const groupStage = {
      $group: {
        _id: null
      }
    };

    for (const agg of aggregations) {
      if (!this.validateAggregationFunction(agg.function)) {
        throw new Error(`Invalid aggregation function: ${agg.function}`);
      }

      const alias = agg.alias || `${agg.function.toLowerCase()}_${agg.field}`;
      groupStage.$group[alias] = this.buildAggregationExpression(agg);
    }

    return groupStage;
  }

  /**
   * Build aggregation expression for a single aggregation
   * @param {Object} agg - Aggregation configuration
   * @returns {Object} - MongoDB aggregation expression
   */
  buildAggregationExpression(agg) {
    switch (agg.function) {
      case 'SUM':
        return { $sum: `$${agg.field}` };
      case 'AVG':
        return { $avg: `$${agg.field}` };
      case 'COUNT':
        return { $sum: 1 };
      case 'MIN':
        return { $min: `$${agg.field}` };
      case 'MAX':
        return { $max: `$${agg.field}` };
      case 'DISTINCT_COUNT':
        return { $addToSet: `$${agg.field}` };
      default:
        throw new Error(`Unsupported aggregation function: ${agg.function}`);
    }
  }

  /**
   * Build project stage for selecting fields
   * @param {Object} reportConfig - Report configuration
   * @returns {Object} - MongoDB $project stage
   */
  buildProjectStage(reportConfig) {
    const projectStage = {
      $project: {
        _id: 0
      }
    };

    // Include selected fields
    for (const field of reportConfig.fields) {
      if (!queryBuilderService.validateField(field, reportConfig.fields)) {
        throw new Error(`Invalid field: ${field}`);
      }
      projectStage.$project[field] = 1;
    }

    // Include aggregation aliases
    if (reportConfig.aggregations && reportConfig.aggregations.length > 0) {
      for (const agg of reportConfig.aggregations) {
        const alias = agg.alias || `${agg.function.toLowerCase()}_${agg.field}`;
        projectStage.$project[alias] = 1;
      }
    }

    // Include groupBy fields
    if (reportConfig.groupBy && reportConfig.groupBy.length > 0) {
      for (const field of reportConfig.groupBy) {
        projectStage.$project[field] = `$_id.${field}`;
      }
    }

    return projectStage;
  }

  /**
   * Execute aggregation query
   * @param {string} tableName - Table name
   * @param {Array} pipeline - Aggregation pipeline
   * @returns {Promise<Array>} - Aggregation results
   */
  async executeAggregation(tableName, pipeline, companyId = undefined) {
    try {
      // Validate table name
      if (!queryBuilderService.validateField(tableName, null)) {
        throw new Error(`Invalid table name: ${tableName}`);
      }

      // Issue #916: this read `filter: {}` with a 10,000-row limit against any
      // caller-named table, so the custom report builder was a direct
      // cross-tenant bulk-exfiltration primitive — raw rows from stakeholders,
      // transactions, equity_grants and financial_reports for EVERY company,
      // reachable by the `investor` role with no id to guess.
      //
      // companyId is enforced HERE rather than only in the controller because
      // this service is shared: scoping just the two current callers would
      // leave the next one exploitable. `undefined` means "platform-wide",
      // which only an admin-resolved call may pass — a non-admin caller resolves
      // to a concrete company upstream, and `null` is rejected outright so a
      // missing scope can never be mistaken for admin intent.
      if (companyId === null) {
        throw new Error('Report aggregation requires a company scope');
      }

      const filter = companyId ? { companyId } : {};

      const results = await zeroDbService.queryTable(tableName, {
        filter,
        limit: 10000 // Increase limit for aggregation
      });

      // Issue #1904: unwrap `row_data` before anything else, so the rows this
      // returns are the shape the aggregation engine reads — and so the
      // platform-wide branch returns an ARRAY like the scoped one does, rather
      // than the raw `{ data, total }` response object it used to hand back.
      const rows = normalizeRows(results, tableName);

      // ZeroDB substring-matches string fields and does not post-filter reads,
      // so a companyId that prefixes another tenant's would match their rows.
      if (!companyId) return rows;
      return rows.filter((row) => !row?.companyId || row.companyId === companyId);
    } catch (error) {
      throw new Error(`Aggregation execution failed: ${error.message}`);
    }
  }

  /**
   * Perform in-memory aggregation on results
   * @param {Array} data - Data to aggregate
   * @param {Object} reportConfig - Report configuration
   * @returns {Array} - Aggregated results
   */
  performInMemoryAggregation(data, reportConfig) {
    if (!data || data.length === 0) {
      return [];
    }

    // If no groupBy, perform global aggregation
    if (!reportConfig.groupBy || reportConfig.groupBy.length === 0) {
      return this.performGlobalAggregation(data, reportConfig);
    }

    // Perform grouped aggregation
    return this.performGroupedAggregation(data, reportConfig);
  }

  /**
   * Perform global aggregation (no grouping)
   * @param {Array} data - Data to aggregate
   * @param {Object} reportConfig - Report configuration
   * @returns {Array} - Aggregated result (single object)
   */
  performGlobalAggregation(data, reportConfig) {
    const result = {};

    if (reportConfig.aggregations && reportConfig.aggregations.length > 0) {
      for (const agg of reportConfig.aggregations) {
        const alias = agg.alias || `${agg.function.toLowerCase()}_${agg.field}`;
        result[alias] = this.calculateAggregation(data, agg);
      }
    }

    return [result];
  }

  /**
   * Perform grouped aggregation
   * @param {Array} data - Data to aggregate
   * @param {Object} reportConfig - Report configuration
   * @returns {Array} - Aggregated results
   */
  performGroupedAggregation(data, reportConfig) {
    // Group data by groupBy fields
    const groups = new Map();
    /**
     * Issue #2051: the ORIGINAL group values, kept beside the string key.
     *
     * `groupKey.split('|')` returns strings unconditionally, so reconstructing
     * the group values from the key destroyed the type of every numeric
     * column. When `sortBy.field` is one of the `groupBy` fields, the
     * comparator below then compared numbers lexicographically:
     *
     *     '9000000' < '10000000'  ->  false
     *      9000000  <  10000000   ->  true
     *
     * Because `limit` slices AFTER the sort, a "top 5 holders by shares"
     * report returned the WRONG FIVE ROWS rather than the right five
     * mis-ordered. Measured on the real method before the fix: top-2-by-shares
     * over 9,000,000 / 10,000,000 / 2,000,000 returned 9,000,000 and
     * 2,000,000 — the largest holder excluded outright.
     *
     * The values are CAPTURED rather than coerced. Coercing at the split would
     * need a guess about whether a given column is numeric, and would corrupt
     * a genuinely textual group value (a stakeholder name). Here the original
     * `row[field]` is still in scope, so the real value is simply kept and no
     * guess is required — a number stays a number and a string stays a string.
     *
     * `calculateAggregation` was already correct (it wraps in `parseFloat`),
     * which is exactly why this survived readings that checked the aggregation
     * maths: the defect is only on the groupBy path.
     */
    const groupValuesByKey = new Map();

    for (const row of data) {
      const rawValues = reportConfig.groupBy.map(field => row[field]);
      const groupKey = rawValues.join('|');

      if (!groups.has(groupKey)) {
        groups.set(groupKey, []);
        groupValuesByKey.set(groupKey, rawValues);
      }
      groups.get(groupKey).push(row);
    }

    // Perform aggregation for each group
    const results = [];

    for (const [groupKey, groupData] of groups.entries()) {
      const result = {};

      // Add groupBy fields. #2051: from the captured originals, not from
      // `groupKey.split('|')`, which stringified every value. The fallback to
      // the split is kept only so a key reaching here without a captured
      // entry still renders rather than throwing.
      const groupValues = groupValuesByKey.get(groupKey) || groupKey.split('|');
      reportConfig.groupBy.forEach((field, index) => {
        result[field] = groupValues[index];
      });

      // Add aggregations
      if (reportConfig.aggregations && reportConfig.aggregations.length > 0) {
        for (const agg of reportConfig.aggregations) {
          const alias = agg.alias || `${agg.function.toLowerCase()}_${agg.field}`;
          result[alias] = this.calculateAggregation(groupData, agg);
        }
      }

      results.push(result);
    }

    // Sort results
    if (reportConfig.sortBy && reportConfig.sortBy.field) {
      const sortField = reportConfig.sortBy.field;
      const sortOrder = reportConfig.sortBy.order === 'DESC' ? -1 : 1;

      /**
       * Issue #2051: compare numerically when BOTH operands are numeric.
       *
       * Restoring the group value's type above fixes the common case, but the
       * comparator is also hardened, for two measured reasons:
       *
       *   1. A stored value can itself be a numeric STRING. ZeroDB has no
       *      column types, so `row.shares` may arrive as `'9000000'` from the
       *      wire even though the writer meant a number (the #1811/#1784
       *      family). Type preservation alone cannot fix that case, because
       *      there was never a number to preserve.
       *
       *   2. A MIXED group is possible — `'9000000'` alongside `'unknown'` in
       *      one column. A comparator that coerced both operands blindly would
       *      produce `NaN` comparisons, and `NaN < x` and `NaN > x` are BOTH
       *      false, so both branches fall through, every pair compares
       *      "equal", and the sort silently degrades to storage order. That is
       *      a quieter version of the same bug, so the numeric path is taken
       *      only when both sides are genuinely numeric and the lexicographic
       *      path is kept for everything else.
       */
      const asNumber = (value) => {
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        if (typeof value !== 'string') return null;
        const trimmed = value.trim();
        if (trimmed === '') return null;
        // Reject trailing garbage, which `parseFloat` would accept —
        // `parseFloat('1e5abc')` is 100000, per utils/numericField.js.
        if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) return null;
        const n = Number(trimmed);
        return Number.isFinite(n) ? n : null;
      };

      /**
       * The comparator must be a TOTAL ORDER, or `Array.prototype.sort` is
       * free to return anything. My first attempt compared numerically when
       * both operands were numeric and lexicographically otherwise, and on a
       * mixed column that is NOT transitive — measured:
       *
       *     [9000000, 'unknown', 10000000]   DESC   ->  unchanged
       *
       * because 9000000-vs-'unknown' and 'unknown'-vs-10000000 were decided by
       * a different rule than 9000000-vs-10000000, so the three pairwise
       * verdicts cannot be satisfied at once. An incoherent comparator is the
       * quiet version of the original bug, so numerics are instead partitioned
       * ahead of all non-numerics and each part is ordered by its own rule.
       */
      const numericFirst = (x) => asNumber(x[sortField]) !== null;
      const numerics = results.filter(numericFirst);
      const others = results.filter((x) => !numericFirst(x));

      numerics.sort((a, b) => {
        const ln = asNumber(a[sortField]);
        const rn = asNumber(b[sortField]);
        if (ln < rn) return -1 * sortOrder;
        if (ln > rn) return 1 * sortOrder;
        return 0;
      });

      others.sort((a, b) => {
        const left = a[sortField];
        const right = b[sortField];
        if (left < right) return -1 * sortOrder;
        if (left > right) return 1 * sortOrder;
        return 0;
      });

      // Numerics always lead, in BOTH directions. Deliberate, and the reason
      // is the `limit` slice below: a non-numeric group ('unknown', or a null
      // rendered as '') must never displace a real figure from the top of a
      // "top N by shares" report. Ordering it last on ASC would be defensible
      // in isolation, but "no value" is not a quantity and should not occupy a
      // ranked slot either way — the same call numericField.js makes when it
      // sorts missing keys LAST regardless of direction (#1676 part 4).
      results.length = 0;
      results.push(...numerics, ...others);
    }

    // Apply limit
    if (reportConfig.limit) {
      return results.slice(0, reportConfig.limit);
    }

    return results;
  }

  /**
   * Calculate aggregation value for a dataset
   * @param {Array} data - Data to aggregate
   * @param {Object} agg - Aggregation configuration
   * @returns {number|any} - Aggregation result
   */
  calculateAggregation(data, agg) {
    const values = data.map(row => row[agg.field]).filter(v => v !== null && v !== undefined);

    switch (agg.function) {
      case 'SUM':
        return values.reduce((sum, val) => sum + parseFloat(val), 0);

      case 'AVG':
        if (values.length === 0) return 0;
        return values.reduce((sum, val) => sum + parseFloat(val), 0) / values.length;

      case 'COUNT':
        return data.length;

      case 'MIN':
        if (values.length === 0) return null;
        return Math.min(...values.map(v => parseFloat(v)));

      case 'MAX':
        if (values.length === 0) return null;
        return Math.max(...values.map(v => parseFloat(v)));

      case 'DISTINCT_COUNT':
        return new Set(values).size;

      default:
        throw new Error(`Unsupported aggregation function: ${agg.function}`);
    }
  }

  /**
   * Execute complete report with aggregations
   * @param {Object} report - Report configuration
   * @param {Object} filterQuery - Filter query
   * @returns {Promise<Array>} - Report results
   */
  async executeReport(report, filterQuery = {}, companyId = undefined) {
    try {
      // Get data from primary data source
      const tableName = report.dataSources[0];

      // Issue #916: same enforcement as executeAggregation — the caller's
      // filterQuery alone never constrained the tenant, so a report could read
      // every company's rows. A null scope is refused rather than treated as
      // platform-wide.
      if (companyId === null) {
        throw new Error('Report execution requires a company scope');
      }

      const scopedFilter = companyId
        ? { ...filterQuery, companyId }
        : { ...filterQuery };

      // Fetch raw data
      const fetched = await zeroDbService.queryTable(tableName, {
        filter: scopedFilter,
        limit: 10000
      });

      // Issue #1904: normalise first, then post-filter, so both branches feed
      // the engine flat rows. Previously the scoped branch unwrapped a row only
      // to decide whether to KEEP it and then passed the wrapped original on
      // (every aggregation read `undefined`), and the platform-wide branch
      // passed `fetched` straight through — the whole `{ data, total }` object,
      // on which `performGroupedAggregation`'s `data.map` throws.
      const rows = normalizeRows(fetched, tableName);
      const rawData = companyId
        ? rows.filter((row) => !row?.companyId || row.companyId === companyId)
        : rows;

      // Apply aggregations in memory
      const results = this.performInMemoryAggregation(rawData, report);

      return results;
    } catch (error) {
      throw new Error(`Report execution failed: ${error.message}`);
    }
  }
}

module.exports = new ReportAggregationService();
