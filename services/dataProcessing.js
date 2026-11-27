/**
 * Advanced Data Processing Service
 *
 * [Feature] OCAE-405: Advanced Data Processing Pipeline
 * [Issue #175] ZeroDB Migration - Conditional MongoDB Loading
 *
 * Implements comprehensive data processing, transformation, validation,
 * and quality monitoring with Apache Spark integration capabilities.
 *
 * MongoDB is only used for the loadFromMongoDB method when MIGRATION_MODE
 * requires MongoDB (mongodb-only or parallel mode).
 */

const { DataFrame } = require('data-forge');

/**
 * Issue #1480: build a DataFrame from whatever a caller or a remote supplied.
 *
 * THE BUG THIS REPLACES. Nine sites called the static `fromArray` method on
 * DataFrame, and that method DOES NOT EXIST on data-forge:
 *
 *     typeof DataFrame.fromArray        -> 'undefined'
 *     new DataFrame([{a:1}]).toArray()  -> works
 *
 * So the constructor was always fine; only the static was imaginary. Every
 * loader in this file threw a TypeError AFTER completing its I/O — the CSV was
 * read, the Mongo query ran, the HTTP request went out, and only then did it
 * fail. The caller saw a TypeError rather than a data problem, with the
 * fetch's side effects already done.
 *
 * WHY A HELPER RATHER THAN NINE `new DataFrame(x)` SUBSTITUTIONS. #1480 notes
 * that `loadFromAPI` receives whatever shape the remote returned, so the
 * mechanical substitution would simply move the error there: `new DataFrame`
 * on a string, a number or null does not produce a usable frame. Normalising
 * in one place means every site behaves identically on a surprising payload,
 * and the next loader added gets that for free.
 *
 * A lone object becomes ONE ROW rather than being discarded — a detail
 * endpoint returning a single record is an ordinary shape, and dropping it
 * would lose data silently. Anything that is neither an array nor an object
 * yields an empty frame: there is no honest way to read a row out of `42`.
 *
 * @param {*} value - rows, a single row, or an unexpected payload
 * @returns {DataFrame} always a usable DataFrame, never a throw
 */
function toDataFrame(value) {
  if (Array.isArray(value)) return new DataFrame(value);
  if (value && typeof value === 'object') return new DataFrame([value]);
  return new DataFrame([]);
}

/**
 * Issue #1228: a non-executing evaluator, replacing four raw `eval()` calls.
 *
 * The four sites (filter/map transformations at ~453 and ~455, compliance rules
 * at ~579, validation rules at ~882) all did the same thing: `eval()` a string
 * from a caller-shaped object against a `row` in scope. That is a complete
 * arbitrary-code-execution primitive in the Node process — environment
 * variables, other requests' data, the filesystem, outbound network — and it is
 * the only finding in this entire sweep that is not about data access at all.
 *
 * REACHABILITY, traced rather than assumed, because it is what sets the
 * severity. Two independent links are broken:
 *   1. routes/v1/dataProcessingRoutes.js exists and declares real routes, but
 *      is NOT mounted in app.js.
 *   2. dataProcessingController requires etlService, dataQualityService,
 *      batchProcessingService and streamProcessingService — NOT this file. All
 *      four load, and none requires this module or contains an eval of its own.
 * So mounting the route would still not reach these evals; a second edit would
 * be needed. That is a better margin than "one line away", and the fix is
 * applied anyway because the siblings are live and routed, so this module
 * plausibly has a future.
 *
 * WHY AN EVALUATOR RATHER THAN DELETION. Unlike #1147's Cypher passthrough —
 * where I recommended deleting the stack because it cannot even load and its
 * database was removed in Phase 6 — these functions have real callers' shapes
 * and live siblings. Replacing the mechanism preserves the feature; deleting
 * the file on my own judgement would be a product decision.
 *
 * WHAT THIS SUPPORTS, deliberately narrow: `field op value` comparisons and
 * their conjunctions, which is what every rule in the test fixtures and the
 * surrounding code actually uses. Dotted paths are read safely. Anything else —
 * a function call, a property assignment, `require`, a template literal, a
 * constructor — is REFUSED rather than best-effort parsed, because a partial
 * parser that falls back to eval is worse than no parser.
 *
 * Refusing throws rather than returning false: a rule that cannot be evaluated
 * is a configuration error, and silently treating it as "did not match" would
 * hide a broken compliance rule as a passing one.
 */
const SAFE_EXPR = /^\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+?)\s*$/;

/** Read a dotted path without executing anything. */
function readPath(root, path) {
  return path.split('.').reduce((acc, key) => {
    if (acc === null || acc === undefined) return undefined;
    // Never traverse the prototype chain: __proto__/constructor/prototype are
    // the standard escape from a "safe" property reader into real code.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`Unsafe property access in expression: ${key}`);
    }
    return acc[key];
  }, root);
}

/** Parse a literal: quoted string, number, boolean, null. Nothing else. */
function parseLiteral(raw) {
  const t = raw.trim();
  if (/^'[^']*'$/.test(t) || /^"[^"]*"$/.test(t)) return t.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if (t === 'undefined') return undefined;
  throw new Error(`Unsupported literal in expression: ${t}`);
}

/**
 * Evaluate a single `field op value` comparison against a row.
 * @param {string} expression
 * @param {Object} row
 * @returns {boolean}
 */
function evaluateComparison(expression, row) {
  const m = SAFE_EXPR.exec(expression);
  if (!m) {
    throw new Error(`Unsupported expression: ${expression}`);
  }
  const [, path, op, rawValue] = m;

  // A bare `row` prefix is how the original eval'd strings referred to the
  // record; accept both `row.field` and `field`.
  const lhs = path.startsWith('row.')
    ? readPath(row, path.slice(4))
    : readPath(row, path);
  const rhs = parseLiteral(rawValue);

  switch (op) {
    case '===': return lhs === rhs;
    case '!==': return lhs !== rhs;
    // eslint-disable-next-line eqeqeq
    case '==': return lhs == rhs;
    // eslint-disable-next-line eqeqeq
    case '!=': return lhs != rhs;
    case '>': return lhs > rhs;
    case '<': return lhs < rhs;
    case '>=': return lhs >= rhs;
    case '<=': return lhs <= rhs;
    default: throw new Error(`Unsupported operator: ${op}`);
  }
}

/**
 * Evaluate a condition against a row WITHOUT executing it.
 *
 * Supports `&&` and `||` conjunctions of comparisons, which covers every rule
 * shape in this file's callers and fixtures. Precedence is left-to-right with
 * no parentheses — asserted in tests, so a caller relying on grouping gets a
 * refusal rather than a silently different answer.
 *
 * @param {string} condition
 * @param {Object} row
 * @returns {boolean}
 */
function evaluateCondition(condition, row) {
  if (typeof condition !== 'string' || condition.trim() === '') {
    throw new Error('Condition must be a non-empty string');
  }
  if (/[()`;{}[\]]|=>|\brequire\b|\bprocess\b|\bFunction\b|\bimport\b/.test(condition)) {
    // Refused up front rather than left to the comparison parser: these are the
    // tokens an injection needs, and naming them makes the refusal legible in
    // a log rather than appearing as a generic parse failure.
    throw new Error(`Unsafe token in condition: ${condition}`);
  }

  const orParts = condition.split('||');
  return orParts.some((orPart) =>
    orPart.split('&&').every((andPart) => evaluateComparison(andPart, row))
  );
}

/**
 * Evaluate a mapper against a row WITHOUT executing it.
 *
 * Supports only a field reference (`row.total`, `total`) — the shape a `map`
 * transformation actually needs. Arithmetic and function calls are refused, so
 * a caller needing them gets an explicit error rather than silent RCE.
 *
 * @param {string} mapper
 * @param {Object} row
 * @returns {*}
 */
function evaluateMapper(mapper, row) {
  if (typeof mapper !== 'string' || mapper.trim() === '') {
    throw new Error('Mapper must be a non-empty string');
  }
  const t = mapper.trim();
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(t)) {
    throw new Error(`Unsupported mapper expression: ${mapper}`);
  }
  return t.startsWith('row.') ? readPath(row, t.slice(4)) : readPath(row, t);
}

const fs = require('fs').promises;
const path = require('path');
const csv = require('csv-parser');
const { createReadStream, createWriteStream } = require('fs');
const streamingService = require('./streamingService');
// #1444: SSRF guard for loadFromAPI — the same validator #345 added for webhooks.
// #1531: plus request-time enforcement, since the validator checks a string.
const { validateWebhookUrl } = require('../utils/urlValidator');
const { safeRequest } = require('../utils/safeOutboundRequest');
const memoryService = require('./memoryService');
const vectorService = require('./vectorService');
const databaseAdapter = require('./databaseAdapter');

// Determine if MongoDB is required based on migration mode
const migrationMode = process.env.MIGRATION_MODE || 'mongodb-only';
const isMongoDBRequired = migrationMode !== 'zerodb-only';

// Lazy load mongoose only when needed
let mongoose = null;
function getMongoose() {
  if (!mongoose) {
    if (!isMongoDBRequired) {
      throw new Error(
        'loadFromMongoDB requires MongoDB but MIGRATION_MODE is set to zerodb-only. ' +
        'Use a different data source or change MIGRATION_MODE.'
      );
    }
    mongoose = require('mongoose');
  }
  return mongoose;
}

class DataProcessingService {
  constructor() {
    this.processingQueue = [];
    this.activeJobs = new Map();
    this.jobResults = new Map();
    this.qualityThresholds = {
      completeness: 0.95,
      accuracy: 0.98,
      consistency: 0.97,
      timeliness: 0.90
    };
  }

  /**
   * Create a new data processing job
   */
  async createProcessingJob(jobConfig) {
    const jobId = this.generateJobId();
    const job = {
      id: jobId,
      type: jobConfig.type,
      source: jobConfig.source,
      destination: jobConfig.destination,
      transformations: jobConfig.transformations || [],
      validationRules: jobConfig.validationRules || [],
      schedule: jobConfig.schedule,
      priority: jobConfig.priority || 'medium',
      status: 'pending',
      createdAt: new Date(),
      progress: 0,
      metadata: jobConfig.metadata || {}
    };

    this.processingQueue.push(job);
    
    // Store job in memory for tracking
    await memoryService.store(`processing_job_${jobId}`, job);
    
    // Publish job creation event
    await streamingService.publishEvent('data.processing.job.created', {
      jobId,
      type: job.type,
      priority: job.priority,
      timestamp: new Date()
    });

    return { jobId, status: 'queued' };
  }

  /**
   * Process CSV files with advanced transformations
   */
  async processCSVFile(filePath, transformations = []) {
    try {
      const data = await this.loadCSVData(filePath);
      let processedData = data;

      // Apply transformations
      for (const transformation of transformations) {
        processedData = await this.applyTransformation(processedData, transformation);
      }

      // Validate data quality
      const qualityReport = await this.validateDataQuality(processedData);
      
      return {
        data: processedData,
        qualityReport,
        recordCount: processedData.count(),
        processedAt: new Date()
      };
    } catch (error) {
      console.error('CSV processing error:', error);
      throw error;
    }
  }

  /**
   * Process financial data with specialized transformations
   */
  async processFinancialData(data, options = {}) {
    const {
      currency = 'USD',
      fiscalYearStart = '01-01',
      includeRatios = true,
      aggregationLevel = 'monthly'
    } = options;

    let processedData = toDataFrame(data);

    /**
     * Issue #1509, defect 1: `.parseFloats([...]).parseDates([...])` stood
     * here and threw on the NORMAL case.
     *
     * data-forge's parseFloats requires every value in the series to already
     * be a STRING:
     *     new DataFrame([{revenue:'100'}]).parseFloats(['revenue'])  -> works
     *     new DataFrame([{revenue:100}]).parseFloats(['revenue'])    -> throws
     *
     * Financial data arrives as numbers, so the first realistic input to this
     * method crashed it. It had never been observed because #1480's
     * `DataFrame.fromArray` TypeError fired first.
     *
     * WHY THE COERCION IS DROPPED RATHER THAN MADE CONDITIONAL. #1509 flagged
     * that `loadCSVData` produces string-valued rows, so parseFloats might be
     * right for a CSV-sourced caller. Traced instead of assumed:
     * `loadCSVData` feeds `processCSVFile`, which never calls this method.
     * `processFinancialData` only ever receives a caller-supplied array with
     * no string guarantee — so the coercion was unconditionally wrong here and
     * nothing real depended on it.
     *
     * Replaced with a defensive numeric coercion that handles BOTH shapes, so
     * a caller passing CSV-sourced strings still gets numbers out rather than
     * silently comparing strings in the filter below.
     */
    const NUMERIC_FIELDS = ['revenue', 'expenses', 'assets', 'liabilities', 'equity',
      'current_assets', 'current_liabilities'];

    processedData = processedData
      .select((row) => {
        const coerced = { ...row };
        for (const field of NUMERIC_FIELDS) {
          if (coerced[field] !== undefined && coerced[field] !== null) {
            const n = Number(coerced[field]);
            // Leave an unparseable value alone rather than writing NaN, which
            // serialises to null and reads as "no data" rather than bad data.
            if (Number.isFinite(n)) coerced[field] = n;
          }
        }
        return coerced;
      })
      // The pre-existing rule, preserved. It had never actually run, being
      // attached to the chain that threw — so it is pinned by a test rather
      // than assumed to still work.
      .where(row => row.revenue !== null && row.revenue !== undefined && row.revenue >= 0);

    /**
     * Issue #1509, defects 2 and 3: the summary is computed HERE, before
     * aggregation, and carried through.
     *
     * `aggregateByMonth`/`aggregateByQuarter` return
     * `data.groupBy(...).select(...)` — a SERIES, not a DataFrame — so the old
     * `processedData.getSeries('date')` in the return block threw
     * `TypeError: getSeries is not a function`.
     *
     * AND getSeries('date') WAS WRONG FOR A SECOND REASON, which is what
     * settles #1509's open design question. The aggregate's rows are
     * `{period, revenue, expenses, record_count}` — there is NO `date` field
     * left. So wrapping the Series back into a DataFrame would have fixed the
     * TypeError and still returned `dateRange: {start: undefined, end:
     * undefined}`. The range only exists pre-aggregation.
     *
     * `totalRecords` moves with it for the same reason and reads correctly
     * either way: the caller asked how many records were processed, not how
     * many buckets they fell into — and each bucket already carries its own
     * `record_count`.
     */
    const preAggregationRows = processedData.toArray();
    const dateValues = preAggregationRows
      .map((row) => (row.date ? new Date(row.date) : null))
      .filter((d) => d && !Number.isNaN(d.getTime()));

    const summaryBase = {
      totalRecords: preAggregationRows.length,
      dateRange: {
        // null rather than an Invalid Date: an unparseable range must not
        // serialise into a response looking like real data.
        start: dateValues.length ? new Date(Math.min(...dateValues)) : null,
        end: dateValues.length ? new Date(Math.max(...dateValues)) : null,
      },
    };

    // Calculate financial metrics
    if (includeRatios) {
      processedData = processedData.generateSeries({
        'profit_margin': row => row.revenue > 0 ? (row.revenue - row.expenses) / row.revenue : 0,
        'debt_to_equity': row => row.equity > 0 ? row.liabilities / row.equity : 0,
        'current_ratio': row => row.current_liabilities > 0 ? row.current_assets / row.current_liabilities : 0
      });
    }

    // Aggregate data by specified level
    if (aggregationLevel === 'monthly') {
      processedData = this.aggregateByMonth(processedData);
    } else if (aggregationLevel === 'quarterly') {
      processedData = this.aggregateByQuarter(processedData);
    }

    // Currency conversion if needed
    if (currency !== 'USD') {
      processedData = await this.convertCurrency(processedData, currency);
    }

    return {
      // `toArray()` is safe on both a DataFrame and the Series an aggregation
      // returns, which is why only the getSeries calls failed — and why a
      // partial fix here could easily have looked like it worked.
      processedData: processedData.toArray(),
      summary: {
        ...summaryBase,
        currency,
        aggregationLevel
      }
    };
  }

  /**
   * Process compliance data with validation and anomaly detection
   */
  async processComplianceData(data, complianceRules = []) {
    let processedData = toDataFrame(data);
    const violations = [];
    const anomalies = [];

    // Apply compliance rules
    for (const rule of complianceRules) {
      const ruleViolations = await this.applyComplianceRule(processedData, rule);
      violations.push(...ruleViolations);
    }

    // Detect anomalies
    const anomalyResults = await this.detectDataAnomalies(processedData);
    anomalies.push(...anomalyResults);

    // Flag high-risk records
    processedData = processedData.generateSeries({
      'risk_score': row => this.calculateRiskScore(row, violations, anomalies),
      'compliance_status': row => this.determineComplianceStatus(row, violations)
    });

    return {
      processedData: processedData.toArray(),
      violations,
      anomalies,
      summary: {
        totalRecords: processedData.count(),
        violationCount: violations.length,
        anomalyCount: anomalies.length,
        highRiskRecords: processedData.where(row => row.risk_score > 0.7).count()
      }
    };
  }

  /**
   * Real-time data stream processing
   */
  async processDataStream(streamName, processor) {
    const streamId = `stream_${Date.now()}`;
    
    try {
      // Subscribe to data stream
      await streamingService.subscribeToStream(streamName, async (data) => {
        try {
          // Process incoming data
          const processedData = await processor(data);
          
          // Publish processed data
          await streamingService.publishEvent(`data.processed.${streamName}`, {
            streamId,
            originalData: data,
            processedData,
            timestamp: new Date()
          });
          
          // Store in vector database if applicable
          //
          // Issue #1982: this call passed FOUR positional arguments against a
          // five-parameter signature, so `processedData.metadata` landed in
          // the `type` slot — and `type` selects the vector namespace. An
          // object is neither 'compliance_document' nor 'financial_report', so
          // every stream-processed document silently fell through to the
          // generic namespace with an object as its recorded type. The `type`
          // argument is now supplied explicitly and metadata sits in its own
          // slot, where the company key can be resolved from it.
          if (processedData.vectorizable) {
            await vectorService.indexDocument(
              processedData.id,
              processedData.title,
              processedData.content,
              processedData.type || processedData.category || 'stream_document',
              processedData.metadata || {}
            );
          }
          
        } catch (error) {
          console.error('Stream processing error:', error);
          await streamingService.publishEvent('data.processing.error', {
            streamId,
            error: error.message,
            timestamp: new Date()
          });
        }
      });
      
      return { streamId, status: 'active' };
      
    } catch (error) {
      console.error('Stream setup error:', error);
      throw error;
    }
  }

  /**
   * Batch data processing with parallel execution
   */
  async processBatchData(batchConfig) {
    const batchId = this.generateJobId();
    const { dataSource, transformations, outputFormat, parallelism = 4 } = batchConfig;

    try {
      // Load data from source
      const sourceData = await this.loadDataFromSource(dataSource);
      
      // Split data into chunks for parallel processing
      const chunks = this.splitDataIntoChunks(sourceData, parallelism);
      
      // Process chunks in parallel
      const processedChunks = await Promise.all(
        chunks.map(async (chunk, index) => {
          const chunkId = `${batchId}_chunk_${index}`;
          return await this.processDataChunk(chunk, transformations, chunkId);
        })
      );
      
      // Combine processed chunks
      const combinedData = this.combineProcessedChunks(processedChunks);
      
      // Save processed data
      const outputPath = await this.saveProcessedData(combinedData, outputFormat);
      
      // Generate quality report
      const qualityReport = await this.generateQualityReport(combinedData);
      
      return {
        batchId,
        status: 'completed',
        outputPath,
        recordCount: combinedData.length,
        qualityReport,
        processingTime: new Date() - new Date(batchConfig.startTime)
      };
      
    } catch (error) {
      console.error('Batch processing error:', error);
      throw error;
    }
  }

  /**
   * Data validation with comprehensive rules
   */
  async validateData(data, validationRules) {
    const validationResults = {
      isValid: true,
      errors: [],
      warnings: [],
      validRecords: 0,
      invalidRecords: 0
    };

    const dataFrame = toDataFrame(data);
    
    for (const rule of validationRules) {
      const ruleResults = await this.applyValidationRule(dataFrame, rule);
      
      if (ruleResults.errors.length > 0) {
        validationResults.isValid = false;
        validationResults.errors.push(...ruleResults.errors);
      }
      
      if (ruleResults.warnings.length > 0) {
        validationResults.warnings.push(...ruleResults.warnings);
      }
    }
    
    validationResults.validRecords = dataFrame.count() - validationResults.errors.length;
    validationResults.invalidRecords = validationResults.errors.length;
    
    return validationResults;
  }

  /**
   * Data quality monitoring
   */
  async monitorDataQuality(dataSource, monitoringConfig = {}) {
    const {
      checkInterval = 3600000, // 1 hour
      alertThresholds = this.qualityThresholds,
      metrics = ['completeness', 'accuracy', 'consistency', 'timeliness']
    } = monitoringConfig;

    const monitoringId = `quality_monitor_${Date.now()}`;
    
    const monitor = setInterval(async () => {
      try {
        const data = await this.loadDataFromSource(dataSource);
        const qualityMetrics = await this.calculateQualityMetrics(data, metrics);
        
        // Check for quality issues
        const alerts = this.checkQualityThresholds(qualityMetrics, alertThresholds);
        
        if (alerts.length > 0) {
          await streamingService.publishEvent('data.quality.alert', {
            monitoringId,
            dataSource,
            alerts,
            metrics: qualityMetrics,
            timestamp: new Date()
          });
        }
        
        // Store quality metrics
        await memoryService.store(`quality_metrics_${dataSource}`, {
          metrics: qualityMetrics,
          timestamp: new Date()
        });
        
      } catch (error) {
        console.error('Quality monitoring error:', error);
        await streamingService.publishEvent('data.quality.monitoring.error', {
          monitoringId,
          error: error.message,
          timestamp: new Date()
        });
      }
    }, checkInterval);

    return { monitoringId, monitor };
  }

  /**
   * Apache Spark integration for big data processing
   */
  async processWithSpark(jobConfig) {
    const {
      appName = 'OpenCap-DataProcessing',
      inputPath,
      outputPath,
      transformations,
      sparkConfig = {}
    } = jobConfig;

    // Mock Spark integration - in real implementation, would use spark-submit or REST API
    const sparkJob = {
      id: this.generateJobId(),
      appName,
      inputPath,
      outputPath,
      status: 'submitted',
      submittedAt: new Date()
    };

    try {
      // Simulate Spark job execution
      await this.simulateSparkExecution(sparkJob, transformations);
      
      sparkJob.status = 'completed';
      sparkJob.completedAt = new Date();
      
      return sparkJob;
      
    } catch (error) {
      sparkJob.status = 'failed';
      sparkJob.error = error.message;
      sparkJob.failedAt = new Date();
      
      throw error;
    }
  }

  // Helper Methods

  /**
   * Load CSV data into DataFrame
   */
  async loadCSVData(filePath) {
    return new Promise((resolve, reject) => {
      const results = [];
      
      createReadStream(filePath)
        .pipe(csv())
        .on('data', (data) => results.push(data))
        .on('end', () => resolve(toDataFrame(results)))
        .on('error', reject);
    });
  }

  /**
   * Apply transformation to data
   */
  async applyTransformation(data, transformation) {
    const { type, parameters } = transformation;
    
    switch (type) {
      case 'filter':
        return data.where(row => evaluateCondition(parameters.condition, row));
      case 'map':
        return data.select(row => evaluateMapper(parameters.mapper, row));
      case 'aggregate':
        return data.groupBy(row => row[parameters.groupBy])
          .select(group => ({
            [parameters.groupBy]: group.first()[parameters.groupBy],
            ...parameters.aggregations
          }));
      case 'join':
        const joinData = await this.loadDataFromSource(parameters.source);
        return data.join(joinData, parameters.on, parameters.how);
      case 'sort':
        return data.orderBy(row => row[parameters.column]);
      default:
        return data;
    }
  }

  /**
   * Validate data quality
   */
  async validateDataQuality(data) {
    const totalRecords = data.count();
    const columns = data.getColumnNames();
    
    const qualityReport = {
      totalRecords,
      completeness: {},
      accuracy: {},
      consistency: {},
      timeliness: {}
    };

    // Completeness check
    for (const column of columns) {
      const nonNullCount = data.getSeries(column).where(value => value !== null && value !== '').count();
      qualityReport.completeness[column] = nonNullCount / totalRecords;
    }

    // Accuracy check (basic validation)
    qualityReport.accuracy.overall = await this.checkDataAccuracy(data);
    
    // Consistency check
    qualityReport.consistency.overall = await this.checkDataConsistency(data);
    
    // Timeliness check
    qualityReport.timeliness.overall = await this.checkDataTimeliness(data);

    return qualityReport;
  }

  /**
   * Generate unique job ID
   */
  generateJobId() {
    return `job_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Aggregate data by month
   */
  aggregateByMonth(data) {
    return data.groupBy(row => {
      const date = new Date(row.date);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    }).select(group => ({
      period: group.first().period,
      revenue: group.deflate(row => row.revenue).sum(),
      expenses: group.deflate(row => row.expenses).sum(),
      record_count: group.count()
    }));
  }

  /**
   * Aggregate data by quarter
   */
  aggregateByQuarter(data) {
    return data.groupBy(row => {
      const date = new Date(row.date);
      const quarter = Math.floor(date.getMonth() / 3) + 1;
      return `${date.getFullYear()}-Q${quarter}`;
    }).select(group => ({
      period: group.first().period,
      revenue: group.deflate(row => row.revenue).sum(),
      expenses: group.deflate(row => row.expenses).sum(),
      record_count: group.count()
    }));
  }

  /**
   * Convert currency (mock implementation)
   */
  async convertCurrency(data, targetCurrency) {
    // Mock currency conversion - in real implementation, would use exchange rate API
    const conversionRate = await this.getExchangeRate('USD', targetCurrency);
    
    return data.generateSeries({
      'revenue': row => row.revenue * conversionRate,
      'expenses': row => row.expenses * conversionRate,
      'currency': () => targetCurrency
    });
  }

  /**
   * Get exchange rate (mock implementation)
   */
  async getExchangeRate(from, to) {
    // Mock exchange rates
    const rates = {
      'USD-EUR': 0.85,
      'USD-GBP': 0.73,
      'USD-JPY': 110.0,
      'USD-CAD': 1.25
    };
    
    return rates[`${from}-${to}`] || 1.0;
  }

  /**
   * Apply compliance rule
   */
  async applyComplianceRule(data, rule) {
    const violations = [];
    
    data.forEach((row, index) => {
      const ruleResult = evaluateCondition(rule.condition, row);
      if (!ruleResult) {
        violations.push({
          recordIndex: index,
          rule: rule.name,
          description: rule.description,
          severity: rule.severity,
          value: row[rule.field]
        });
      }
    });
    
    return violations;
  }

  /**
   * Detect data anomalies
   */
  async detectDataAnomalies(data) {
    const anomalies = [];
    
    // Statistical anomaly detection
    const numericColumns = data.getColumnNames().filter(col => {
      const series = data.getSeries(col);
      return series.any() && typeof series.first() === 'number';
    });
    
    for (const column of numericColumns) {
      const series = data.getSeries(column);
      const mean = series.average();
      const std = series.std();
      const threshold = 3; // Z-score threshold
      
      series.forEach((value, index) => {
        const zScore = Math.abs((value - mean) / std);
        if (zScore > threshold) {
          anomalies.push({
            recordIndex: index,
            column,
            value,
            type: 'statistical_outlier',
            zScore,
            severity: zScore > 4 ? 'high' : 'medium'
          });
        }
      });
    }
    
    return anomalies;
  }

  /**
   * Calculate risk score
   */
  calculateRiskScore(row, violations, anomalies) {
    let riskScore = 0;
    
    // Add risk based on violations
    violations.forEach(violation => {
      if (violation.severity === 'high') riskScore += 0.3;
      else if (violation.severity === 'medium') riskScore += 0.2;
      else riskScore += 0.1;
    });
    
    // Add risk based on anomalies
    anomalies.forEach(anomaly => {
      if (anomaly.severity === 'high') riskScore += 0.25;
      else if (anomaly.severity === 'medium') riskScore += 0.15;
      else riskScore += 0.05;
    });
    
    return Math.min(riskScore, 1.0);
  }

  /**
   * Determine compliance status
   */
  determineComplianceStatus(row, violations) {
    const rowViolations = violations.filter(v => v.recordIndex === row.index);
    
    if (rowViolations.length === 0) return 'compliant';
    if (rowViolations.some(v => v.severity === 'high')) return 'non_compliant';
    return 'warning';
  }

  /**
   * Load data from various sources
   */
  async loadDataFromSource(source) {
    switch (source.type) {
      case 'csv':
        return await this.loadCSVData(source.path);
      case 'mongodb':
        return await this.loadFromMongoDB(source.collection, source.query);
      case 'api':
        return await this.loadFromAPI(source.endpoint, source.params);
      default:
        throw new Error(`Unsupported data source type: ${source.type}`);
    }
  }

  /**
   * Load data from MongoDB
   * Note: This method is only available when MIGRATION_MODE is not zerodb-only
   */
  async loadFromMongoDB(collection, query = {}) {
    const mongooseInstance = getMongoose();
    const db = mongooseInstance.connection.db;
    const data = await db.collection(collection).find(query).toArray();
    return toDataFrame(data);
  }

  /**
   * Load data from API
   */
  async loadFromAPI(endpoint, params = {}) {
    const axios = require('axios');

    /**
     * Issue #1444: `endpoint` arrives from `source.endpoint` in
     * loadDataFromSource's dispatch with no scheme, host or allowlist check —
     * a classic SSRF shape if a job configuration is ever caller-supplied.
     *
     * Reuses the EXISTING validator rather than writing a second one. A repo
     * with two URL validators is the #984 drift waiting to happen, and this one
     * (from #345) already blocks what matters here: loopback and all three
     * private ranges, link-local — which is the AWS/GCP metadata endpoint
     * `169.254.169.254` — the named cloud metadata hostnames, non-HTTP schemes
     * such as `file:` and `gopher:`, embedded credentials, and the port range
     * usually probed for internal services.
     *
     * Validated rather than allowlisted by host: there is no legitimate host
     * list to draw from, since this loader exists to fetch arbitrary
     * caller-named APIs. Blocking the internal surface is the available
     * control; an allowlist would have to be invented and would be empty.
     *
     * Throws rather than returning empty, so a blocked endpoint is a loud
     * failure. Returning an empty DataFrame would let a pipeline silently
     * compute on no data, which is worse than a failed job.
     */
    const safeEndpoint = validateWebhookUrl(endpoint);

    /**
     * Issue #1531 — the same request-time gap, at a call site #1531's own text
     * does not mention. It names only webhookService, but `validateWebhookUrl`
     * has a SECOND caller, and this one has both findings too: the hostname is
     * checked as a string (so a rebind passes) and `axios.get` followed
     * redirects by default.
     *
     * This site is arguably worse than the webhook one, because `endpoint`
     * comes from a job configuration — so the gap between "URL was checked"
     * and "request is made" can be as long as the job's schedule.
     */
    const response = await safeRequest({ method: 'get', url: safeEndpoint, params });
    return toDataFrame(response.data);
  }

  /**
   * Split data into chunks for parallel processing
   */
  splitDataIntoChunks(data, chunkCount) {
    const chunks = [];
    const chunkSize = Math.ceil(data.length / chunkCount);
    
    for (let i = 0; i < data.length; i += chunkSize) {
      chunks.push(data.slice(i, i + chunkSize));
    }
    
    return chunks;
  }

  /**
   * Process data chunk
   */
  async processDataChunk(chunk, transformations, chunkId) {
    let processedChunk = toDataFrame(chunk);
    
    for (const transformation of transformations) {
      processedChunk = await this.applyTransformation(processedChunk, transformation);
    }
    
    return {
      chunkId,
      data: processedChunk.toArray(),
      recordCount: processedChunk.count()
    };
  }

  /**
   * Combine processed chunks
   */
  combineProcessedChunks(chunks) {
    const combinedData = [];
    
    chunks.forEach(chunk => {
      combinedData.push(...chunk.data);
    });
    
    return combinedData;
  }

  /**
   * Save processed data
   */
  async saveProcessedData(data, format) {
    const outputPath = `output/processed_${Date.now()}.${format}`;
    
    switch (format) {
      case 'csv':
        await this.saveAsCSV(data, outputPath);
        break;
      case 'json':
        await this.saveAsJSON(data, outputPath);
        break;
      default:
        throw new Error(`Unsupported output format: ${format}`);
    }
    
    return outputPath;
  }

  /**
   * Save data as CSV
   */
  async saveAsCSV(data, filePath) {
    // Issue #1480: a local `const DataFrame = require('data-forge')` stood
    // here and SHADOWED the correct top-level destructured import with the
    // MODULE OBJECT, which is not a constructor:
    //     typeof require('data-forge')           -> 'object'
    //     new (require('data-forge'))([{a:1}])   -> "not a constructor"
    // So this site had two defects stacked, and the mechanical substitution
    // #1480 suggests would have fixed eight sites and swapped one TypeError
    // for another here.
    const df = toDataFrame(data);
    await df.asCSV().writeFile(filePath);
  }

  /**
   * Save data as JSON
   */
  async saveAsJSON(data, filePath) {
    await fs.writeFile(filePath, JSON.stringify(data, null, 2));
  }

  /**
   * Generate quality report
   */
  async generateQualityReport(data) {
    return await this.validateDataQuality(toDataFrame(data));
  }

  /**
   * Simulate Spark execution
   */
  async simulateSparkExecution(job, transformations) {
    // Mock Spark execution
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    // Simulate processing steps
    for (const transformation of transformations) {
      await new Promise(resolve => setTimeout(resolve, 500));
      console.log(`Executing Spark transformation: ${transformation.type}`);
    }
  }

  /**
   * Check data accuracy
   */
  async checkDataAccuracy(data) {
    // Mock accuracy check
    return Math.random() * 0.3 + 0.7; // 70-100% accuracy
  }

  /**
   * Check data consistency
   */
  async checkDataConsistency(data) {
    // Mock consistency check
    return Math.random() * 0.2 + 0.8; // 80-100% consistency
  }

  /**
   * Check data timeliness
   */
  async checkDataTimeliness(data) {
    // Mock timeliness check
    return Math.random() * 0.4 + 0.6; // 60-100% timeliness
  }

  /**
   * Calculate quality metrics
   */
  async calculateQualityMetrics(data, metrics) {
    const results = {};
    
    for (const metric of metrics) {
      switch (metric) {
        case 'completeness':
          results.completeness = await this.checkDataAccuracy(data);
          break;
        case 'accuracy':
          results.accuracy = await this.checkDataAccuracy(data);
          break;
        case 'consistency':
          results.consistency = await this.checkDataConsistency(data);
          break;
        case 'timeliness':
          results.timeliness = await this.checkDataTimeliness(data);
          break;
      }
    }
    
    return results;
  }

  /**
   * Check quality thresholds
   */
  checkQualityThresholds(metrics, thresholds) {
    const alerts = [];
    
    Object.keys(metrics).forEach(metric => {
      if (metrics[metric] < thresholds[metric]) {
        alerts.push({
          metric,
          value: metrics[metric],
          threshold: thresholds[metric],
          severity: metrics[metric] < thresholds[metric] * 0.8 ? 'high' : 'medium'
        });
      }
    });
    
    return alerts;
  }

  /**
   * Apply validation rule
   */
  async applyValidationRule(data, rule) {
    const results = {
      errors: [],
      warnings: []
    };
    
    data.forEach((row, index) => {
      try {
        const isValid = evaluateCondition(rule.condition, row);
        if (!isValid) {
          const issue = {
            recordIndex: index,
            rule: rule.name,
            message: rule.message,
            field: rule.field,
            value: row[rule.field]
          };
          
          if (rule.severity === 'error') {
            results.errors.push(issue);
          } else {
            results.warnings.push(issue);
          }
        }
      } catch (error) {
        results.errors.push({
          recordIndex: index,
          rule: rule.name,
          message: `Validation rule error: ${error.message}`,
          field: rule.field
        });
      }
    });
    
    return results;
  }
}

module.exports = new DataProcessingService();