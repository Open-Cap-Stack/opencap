/**
 * Financial Data Import/Export Service
 * 
 * [Feature] OCDI-201: Implement financial data import/export
 * 
 * This service handles importing and exporting financial data in various formats
 * including CSV, Excel, JSON, and integration with external accounting systems.
 */

const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const { parse } = require('csv-parse');
const { stringify } = require('csv-stringify');
const { neutralizeFormula } = require('../utils/csvSafe');
const { securityLogger } = require('../middleware/securityAuditLogger');

// Import data models
const Company = require('../models/Company');
const FinancialReport = require('../models/financialReport');
const SPV = require('../models/SPV');
const Transaction = require('../models/Transaction');

class FinancialDataService {
  constructor() {
    this.supportedFormats = ['csv', 'json', 'xlsx'];
    this.importValidationRules = {
      requiredFields: ['date', 'amount', 'type'],
      numericFields: ['amount', 'quantity', 'price'],
      dateFields: ['date', 'transactionDate', 'settlementDate']
    };
  }

  /**
   * Import financial data from various formats
   */
  async importFinancialData(filePath, format, options = {}) {
    const { companyId, userId, importType = 'transactions' } = options;
    
    try {
      // Log import attempt
      securityLogger.logAuditEvent(
        'data.import_request',
        {
          action: 'financial_data_import',
          filePath: path.basename(filePath),
          format,
          importType,
          companyId
        },
        { user: { id: userId } }
      );

      // Validate file
      await this.validateImportFile(filePath, format);
      
      // Parse data based on format
      let rawData;
      switch (format.toLowerCase()) {
        case 'csv':
          rawData = await this.parseCsvFile(filePath);
          break;
        case 'json':
          rawData = await this.parseJsonFile(filePath);
          break;
        case 'xlsx':
          rawData = await this.parseExcelFile(filePath);
          break;
        default:
          throw new Error(`Unsupported format: ${format}`);
      }

      // Validate and clean data
      const validatedData = await this.validateImportData(rawData, importType);
      
      // Process import based on type
      let importResult;
      switch (importType) {
        case 'transactions':
          importResult = await this.importTransactions(validatedData, companyId);
          break;
        case 'financial_reports':
          importResult = await this.importFinancialReports(validatedData, companyId);
          break;
        case 'spv_data':
          importResult = await this.importSPVData(validatedData, companyId);
          break;
        case 'chart_of_accounts':
          importResult = await this.importChartOfAccounts(validatedData, companyId);
          break;
        default:
          throw new Error(`Unsupported import type: ${importType}`);
      }

      // Log successful import
      securityLogger.logAuditEvent(
        'data.import_success',
        {
          action: 'financial_data_imported',
          recordsProcessed: importResult.recordsProcessed,
          recordsSuccessful: importResult.recordsSuccessful,
          recordsFailed: importResult.recordsFailed,
          importType
        },
        { user: { id: userId } }
      );

      return importResult;

    } catch (error) {
      // Log import failure
      securityLogger.logSecurityEvent(
        'data.import_failure',
        'medium',
        {
          action: 'financial_data_import_failed',
          error: error.message,
          filePath: path.basename(filePath),
          format,
          importType
        },
        { user: { id: userId } }
      );

      throw error;
    }
  }

  /**
   * Export financial data to various formats
   */
  async exportFinancialData(query, format, options = {}) {
    const { userId, exportType = 'transactions' } = options;
    
    try {
      // Log export attempt
      securityLogger.logAuditEvent(
        'data.export_request',
        {
          action: 'financial_data_export',
          exportType,
          format,
          query: this.sanitizeQueryForLogging(query)
        },
        { user: { id: userId } }
      );

      // Fetch data based on export type
      let data;
      switch (exportType) {
        case 'transactions':
          data = await this.fetchTransactionsForExport(query);
          break;
        case 'financial_reports':
          data = await this.fetchFinancialReportsForExport(query);
          break;
        case 'spv_performance':
          data = await this.fetchSPVPerformanceForExport(query);
          break;
        case 'compliance_report':
          data = await this.generateComplianceReport(query);
          break;
        default:
          throw new Error(`Unsupported export type: ${exportType}`);
      }

      // Format data for export
      let exportedData;
      switch (format.toLowerCase()) {
        case 'csv':
          exportedData = await this.formatDataAsCsv(data, exportType);
          break;
        case 'json':
          exportedData = await this.formatDataAsJson(data, exportType);
          break;
        case 'xlsx':
          exportedData = await this.formatDataAsExcel(data, exportType);
          break;
        case 'pdf':
          exportedData = await this.formatDataAsPdf(data, exportType);
          break;
        default:
          throw new Error(`Unsupported export format: ${format}`);
      }

      // Log successful export
      securityLogger.logAuditEvent(
        'data.export_success',
        {
          action: 'financial_data_exported',
          recordCount: data.length,
          exportType,
          format
        },
        { user: { id: userId } }
      );

      return exportedData;

    } catch (error) {
      // Log export failure
      securityLogger.logSecurityEvent(
        'data.export_failure',
        'medium',
        {
          action: 'financial_data_export_failed',
          error: error.message,
          exportType,
          format
        },
        { user: { id: userId } }
      );

      throw error;
    }
  }

  /**
   * Parse CSV file
   */
  async parseCsvFile(filePath) {
    return new Promise((resolve, reject) => {
      const results = [];
      
      fs.createReadStream(filePath)
        .pipe(csv())
        .on('data', (data) => results.push(data))
        .on('end', () => resolve(results))
        .on('error', (error) => reject(error));
    });
  }

  /**
   * Parse JSON file
   */
  async parseJsonFile(filePath) {
    const fileContent = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(fileContent);
  }

  /**
   * Parse Excel file (placeholder - would need xlsx library)
   */
  async parseExcelFile(filePath) {
    // This would require installing xlsx library
    // For now, return empty array as placeholder
    console.warn('Excel parsing not implemented - install xlsx library');
    return [];
  }

  /**
   * Validate import file
   */
  async validateImportFile(filePath, format) {
    if (!fs.existsSync(filePath)) {
      throw new Error('Import file not found');
    }

    const stats = fs.statSync(filePath);
    
    // Check file size (max 50MB)
    if (stats.size > 50 * 1024 * 1024) {
      throw new Error('Import file too large (max 50MB)');
    }

    // Check file extension
    const fileExtension = path.extname(filePath).toLowerCase().slice(1);
    if (fileExtension !== format.toLowerCase()) {
      throw new Error(`File extension .${fileExtension} does not match format ${format}`);
    }

    return true;
  }

  /**
   * Validate import data
   */
  async validateImportData(data, importType) {
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error('Import data must be a non-empty array');
    }

    const validatedData = [];
    const errors = [];

    for (let i = 0; i < data.length; i++) {
      const record = data[i];
      const validation = this.validateRecord(record, importType, i + 1);
      
      if (validation.isValid) {
        validatedData.push(validation.cleanedRecord);
      } else {
        errors.push(validation.errors);
      }
    }

    if (errors.length > 0 && errors.length === data.length) {
      throw new Error(`All records failed validation: ${JSON.stringify(errors.slice(0, 5))}`);
    }

    return {
      validData: validatedData,
      errors: errors,
      totalRecords: data.length,
      validRecords: validatedData.length
    };
  }

  /**
   * Validate individual record
   */
  validateRecord(record, importType, rowNumber) {
    const errors = [];
    const cleanedRecord = { ...record };

    // Check required fields
    this.importValidationRules.requiredFields.forEach(field => {
      if (!record[field] || record[field] === '') {
        errors.push(`Row ${rowNumber}: Missing required field '${field}'`);
      }
    });

    // Validate numeric fields
    this.importValidationRules.numericFields.forEach(field => {
      if (record[field] !== undefined && record[field] !== '') {
        const numValue = parseFloat(record[field]);
        if (isNaN(numValue)) {
          errors.push(`Row ${rowNumber}: Field '${field}' must be numeric`);
        } else {
          cleanedRecord[field] = numValue;
        }
      }
    });

    // Validate date fields
    this.importValidationRules.dateFields.forEach(field => {
      if (record[field] && record[field] !== '') {
        const date = new Date(record[field]);
        if (isNaN(date.getTime())) {
          errors.push(`Row ${rowNumber}: Field '${field}' must be a valid date`);
        } else {
          cleanedRecord[field] = date;
        }
      }
    });

    // Type-specific validations
    if (importType === 'transactions') {
      if (record.type && !['income', 'expense', 'transfer', 'investment'].includes(record.type)) {
        errors.push(`Row ${rowNumber}: Invalid transaction type '${record.type}'`);
      }
    }

    return {
      isValid: errors.length === 0,
      cleanedRecord,
      errors
    };
  }

  /**
   * Import transactions
   */
  async importTransactions(validatedData, companyId) {
    const { validData, errors } = validatedData;
    const results = {
      recordsProcessed: validatedData.totalRecords,
      recordsSuccessful: 0,
      recordsFailed: errors.length,
      importedRecords: [],
      errors: errors
    };

    // Issue #970/#1321 applied to a WRITE path: tenancy that cannot be
    // established must not produce rows. An import with no company would
    // create financial records that #970's deny-indeterminable rule makes
    // unreadable by everyone — the silent-orphan shape, on a whole file at a
    // time.
    if (!companyId) {
      results.errors.push('Import refused: no company scope resolved for this import');
      results.recordsFailed += (validData || []).length;
      return results;
    }

    for (const transactionData of validData) {
      try {
        // Issue #1487: this was `new Transaction({...})` then
        // `transaction.save()`. models/Transaction.js is built by
        // `createModel('transactions', ...)` and exports a PLAIN OBJECT with
        // `.create()`, not a class — `new Transaction({})` throws
        // "Transaction is not a constructor".
        //
        // And because that throw sat inside this per-record try/catch, the
        // endpoint did NOT 500: it answered 200 with recordsSuccessful: 0 and
        // one "not a constructor" error per row. A caller importing 500
        // transactions got a success status, a plausible per-row error list,
        // and nothing written — which reads as a validation problem on their
        // own side. That is probably why it survived, and it is worse than a
        // crash would have been.
        //
        // Same Mongoose-pattern-leftover family as #1185 in this file (the
        // read side) and #931/#971/#1164.
        //
        // The caller's fields are spread FIRST so `companyId` cannot be
        // overridden by a column in the uploaded file: the import payload is
        // caller-supplied file content, and a `companyId` column must not land
        // a transaction on another company's books (#1126/#1161).
        const transaction = await Transaction.create({
          ...transactionData,
          companyId,
          importedAt: new Date(),
          source: 'import'
        });

        results.importedRecords.push(transaction);
        results.recordsSuccessful++;

      } catch (error) {
        // Per-record, deliberately: one malformed row must not abort the
        // import, and the caller gets a reason for that row. The difference
        // between "3 of 500 rows were bad" and "nothing imported".
        results.recordsFailed++;
        results.errors.push(`Failed to save transaction: ${error.message}`);
      }
    }

    return results;
  }

  /**
   * Import financial reports
   */
  async importFinancialReports(validatedData, companyId) {
    const { validData, errors } = validatedData;
    const results = {
      recordsProcessed: validatedData.totalRecords,
      recordsSuccessful: 0,
      recordsFailed: errors.length,
      importedRecords: [],
      errors: errors
    };

    // Issue #970/#1321 applied to a WRITE path: tenancy that cannot be
    // established must not produce rows. An import with no company would
    // create financial records that #970's deny-indeterminable rule makes
    // unreadable by everyone — the silent-orphan shape, on a whole file at a
    // time.
    if (!companyId) {
      results.errors.push('Import refused: no company scope resolved for this import');
      results.recordsFailed += (validData || []).length;
      return results;
    }

    for (const reportData of validData) {
      try {
        // Issue #1487: same defect as importTransactions above — see the long
        // note there. models/financialReport.js is also a createModel() plain
        // object, so `new FinancialReport({})` threw on every record.
        const report = await FinancialReport.create({
          ...reportData,
          companyId,
          importedAt: new Date(),
          source: 'import'
        });

        results.importedRecords.push(report);
        results.recordsSuccessful++;

      } catch (error) {
        results.recordsFailed++;
        results.errors.push(`Failed to save financial report: ${error.message}`);
      }
    }

    return results;
  }

  /**
   * Import SPV data
   */
  async importSPVData(validatedData, companyId) {
    // Implementation for SPV data import
    const { validData, errors } = validatedData;
    const results = {
      recordsProcessed: validatedData.totalRecords,
      recordsSuccessful: 0,
      recordsFailed: errors.length,
      importedRecords: [],
      errors: errors
    };

    // Implementation would go here
    return results;
  }

  /**
   * Import chart of accounts
   */
  async importChartOfAccounts(validatedData, companyId) {
    // Implementation for chart of accounts import
    const { validData, errors } = validatedData;
    const results = {
      recordsProcessed: validatedData.totalRecords,
      recordsSuccessful: 0,
      recordsFailed: errors.length,
      importedRecords: [],
      errors: errors
    };

    // Implementation would go here
    return results;
  }

  /**
   * Fetch transactions for export
   *
   * Issue #1185: was
   *
   *     Transaction.find(filter).populate('companyId','name').sort({date:-1}).limit(n)
   *
   * `ZeroDBModel.find()` is `async` and resolves to a plain array
   * (models/base/ZeroDBModel.js:162-187), so `.populate` was called on the
   * PROMISE the async call returns and threw a TypeError before anything
   * resolved. GET /api/v1/export 500'd for every caller on all three of its
   * data-backed export types. Same family as #931 (SAFE.find().populate), #971
   * (custom report preview) and #1164 (analyticsController) — this file was
   * missed by that sweep.
   *
   * `.populate('companyId','name')` is DROPPED rather than re-implemented as a
   * Company lookup: getExportColumns('transactions') emits
   * ['date','description','amount','type','category','account'], so the company
   * name never reached the output. Re-adding a join for a field no format emits
   * would be read amplification with no observable effect.
   */
  async fetchTransactionsForExport(query) {
    const { filter, dateRange } = this.buildStoreFilter(query);
    const rows = await Transaction.find(filter, { limit: this.storeFetchLimit(query) });
    return this.narrowSortAndLimit(rows, {
      dateRange, dateField: 'date', sortBy: 'date', limit: query.limit || 10000
    });
  }

  /**
   * Fetch financial reports for export
   *
   * Issue #1185: same chained-Mongoose defect. `.populate` dropped for the same
   * reason — getExportColumns('financial_reports') emits only
   * period/revenue/expenses/netIncome/assets/liabilities/equity.
   *
   * Sorted on `period`, whose values look like '2026-Q3'; descending string
   * comparison is correct for that format and is what `.sort({period:-1})`
   * asked for.
   */
  async fetchFinancialReportsForExport(query) {
    const { filter, dateRange } = this.buildStoreFilter(query);
    const rows = await FinancialReport.find(filter, { limit: this.storeFetchLimit(query) });
    return this.narrowSortAndLimit(rows, {
      dateRange, dateField: 'date', sortBy: 'period', limit: query.limit || 1000
    });
  }

  /**
   * Fetch SPV performance for export
   *
   * Issue #1185: same chained-Mongoose defect, PLUS `spv.toObject()` — a ZeroDB
   * row is already a plain object and has no such method, so this threw a
   * second time even once the chaining was removed.
   *
   * `.populate('assets')` / `.populate('investors')` are dropped: neither is a
   * field on the SPV model (verified — assets live in spv_assets, LPs in
   * spv_investors), so under Mongoose these populated nothing, and
   * getExportColumns('spv_performance') emits only
   * name/totalCapital/currentValue/totalReturn/irr/multiple. Fabricating two
   * joins to preserve calls that never returned anything would add two queries
   * per SPV for no column.
   */
  async fetchSPVPerformanceForExport(query) {
    const { filter, dateRange } = this.buildStoreFilter(query);
    const rows = await SPV.find(filter, { limit: this.storeFetchLimit(query) });
    const spvs = this.narrowSortAndLimit(rows, {
      dateRange, dateField: 'createdAt', limit: query.limit || 1000
    });

    return spvs.map(spv => ({
      ...spv,
      performanceMetrics: this.calculateSPVPerformance(spv)
    }));
  }

  /**
   * Issue #1185: how many rows to ask the store for.
   *
   * The date window and the sort are both applied in memory below, so the store
   * cannot do the narrowing — asking it for exactly `query.limit` rows would
   * let it truncate before either runs, and the caller would get the
   * newest-N-of-an-arbitrary-subset rather than the newest N overall.
   * Over-fetch, then narrow, sort and slice locally. Capped so a large `limit`
   * cannot turn one export into an unbounded read.
   */
  storeFetchLimit(query) {
    const requested = parseInt(query?.limit, 10);
    const target = Number.isFinite(requested) && requested > 0 ? requested : 10000;
    return Math.min(Math.max(target, 1000) * 2, 50000);
  }

  /**
   * Issue #1185 (second defect, found while fixing the first): split the query
   * into a filter the STORE can honour and a date window applied in memory.
   *
   * `buildMongoFilter` emits `filter.date = { $gte: Date, $lte: Date }`, and
   * that object went straight to ZeroDB as an equality filter.
   * `zerodbService.queryTable` supports NO query operators — #972 implemented
   * UPDATE operators only — so the filter was JSON-serialised and
   * substring-matched remotely (#979). The range therefore did not fail loudly:
   * it matched nothing, and a date-ranged export returned an EMPTY result.
   *
   * That is strictly worse than the 500 this issue reports. A 200 with a
   * plausible empty CSV is indistinguishable from "this company had no
   * transactions in that period" — a wrong answer to a financial question,
   * where the 500 was at least a visible outage. So the window is extracted
   * here and evaluated in memory. `buildMongoFilter` itself is left untouched
   * for its other callers.
   */
  buildStoreFilter(query) {
    const full = this.buildMongoFilter(query) || {};
    const { date, ...filter } = full;

    const dateRange = (date && typeof date === 'object' && ('$gte' in date || '$lte' in date))
      ? { from: date.$gte ?? null, to: date.$lte ?? null }
      : null;

    return { filter, dateRange };
  }

  /**
   * Issue #1185: apply the date window, then the sort, then the limit.
   *
   * Order matters. Limiting before sorting yields the newest N of an arbitrary
   * subset instead of the newest N overall — the opposite of what a
   * `sort({x:-1})` + `limit(n)` pair means, and it would silently omit the most
   * recent records from a financial export.
   *
   * A row whose date cannot be parsed is KEPT, not dropped. In an export a
   * dropped row is a missing financial record, and "unparseable" is not
   * evidence that the row falls outside the requested window.
   */
  narrowSortAndLimit(rows, { dateRange, dateField, sortBy, limit }) {
    let out = Array.isArray(rows) ? rows.slice() : [];

    if (dateRange && dateField) {
      const from = dateRange.from ? new Date(dateRange.from).getTime() : null;
      const to = dateRange.to ? new Date(dateRange.to).getTime() : null;

      out = out.filter((row) => {
        const raw = row?.[dateField];
        if (raw === undefined || raw === null || raw === '') return true;
        const t = new Date(raw).getTime();
        if (Number.isNaN(t)) return true;
        if (from !== null && t < from) return false;
        if (to !== null && t > to) return false;
        return true;
      });
    }

    if (sortBy) {
      out.sort((a, b) =>
        String(b?.[sortBy] ?? '').localeCompare(String(a?.[sortBy] ?? ''))
      );
    }

    const max = parseInt(limit, 10);
    return Number.isFinite(max) && max > 0 ? out.slice(0, max) : out;
  }

  /**
   * Generate compliance report
   */
  async generateComplianceReport(query) {
    // This would generate a comprehensive compliance report
    // Implementation would depend on specific compliance requirements
    //
    // Issue #1185, from the issue's own "also noted in passing": this was
    //
    //     const companies = await Company.find(query.companyFilter || {});
    //
    // — the "absent filter = return everything" shape fixed repeatedly
    // (#845/#846/#848/#849/#854/#856). A caller supplying neither a
    // `companyFilter` nor a `companyId` got EVERY company on the platform, and
    // the default was the platform-wide read rather than the scoped one.
    //
    // FIXED HERE RATHER THAN DEFERRED because the chained-Mongoose crash above
    // is what made this path unreachable. Fixing only the crash would have
    // turned a dead code path into a live cross-tenant read in the same
    // release — the leak would have shipped as a side effect of the bug fix.
    //
    // A cross-company report is still reachable, because the export route
    // (#1069) deliberately omits companyId for a platform operator — but it now
    // has to be asked for (`allCompanies`, or an explicit `companyFilter`)
    // rather than being what happens when nothing was specified at all.
    let companyFilter;
    if (query?.companyFilter && Object.keys(query.companyFilter).length > 0) {
      companyFilter = query.companyFilter;
    } else if (query?.companyId) {
      companyFilter = { companyId: query.companyId };
    } else if (query?.allCompanies === true) {
      companyFilter = {};
    } else {
      throw new Error(
        'Compliance report requires a company scope: pass companyId, a non-empty '
        + 'companyFilter, or allCompanies:true to deliberately report across every company.'
      );
    }

    const companies = (await Company.find(companyFilter)) || [];
    const reports = [];

    for (const company of companies) {
      const complianceData = {
        // ZeroDB rows carry `row_id`, not `_id` (#1178), so reading only `_id`
        // put `undefined` in every row of the report.
        companyId: company.companyId || company.row_id || company._id || company.id,
        companyName: company.name,
        reportDate: new Date(),
        // Add compliance metrics here
      };

      reports.push(complianceData);
    }

    return reports;
  }

  /**
   * Format data as CSV
   */
  async formatDataAsCsv(data, exportType) {
    return new Promise((resolve, reject) => {
      const columns = this.getExportColumns(exportType);
      
      stringify(data, {
        header: true,
        columns: columns,
        // #1268: csv-stringify gets RFC 4180 quoting right but deliberately
        // never alters cell content, so a `description`/`name` beginning with
        // `=`/`+`/`-`/`@` was serialised faithfully and then parsed as a formula
        // by the spreadsheet that opened the download. Neutralise on the way out.
        cast: { string: (value) => neutralizeFormula(value) }
      }, (err, output) => {
        if (err) reject(err);
        else resolve(output);
      });
    });
  }

  /**
   * Format data as JSON
   */
  async formatDataAsJson(data, exportType) {
    return JSON.stringify({
      exportType,
      exportDate: new Date().toISOString(),
      recordCount: data.length,
      data: data
    }, null, 2);
  }

  /**
   * Format data as Excel (placeholder)
   */
  async formatDataAsExcel(data, exportType) {
    // Would require xlsx library
    console.warn('Excel export not implemented - install xlsx library');
    throw new Error('Excel export not available');
  }

  /**
   * Format data as PDF (placeholder)
   */
  async formatDataAsPdf(data, exportType) {
    // Would require pdf generation library
    console.warn('PDF export not implemented - install pdf library');
    throw new Error('PDF export not available');
  }

  /**
   * Build MongoDB filter from query parameters
   */
  buildMongoFilter(query) {
    const filter = {};

    if (query.companyId) {
      filter.companyId = query.companyId;
    }

    if (query.startDate || query.endDate) {
      filter.date = {};
      if (query.startDate) {
        filter.date.$gte = new Date(query.startDate);
      }
      if (query.endDate) {
        filter.date.$lte = new Date(query.endDate);
      }
    }

    if (query.type) {
      filter.type = query.type;
    }

    if (query.status) {
      filter.status = query.status;
    }

    return filter;
  }

  /**
   * Get export columns based on export type
   */
  getExportColumns(exportType) {
    switch (exportType) {
      case 'transactions':
        return ['date', 'description', 'amount', 'type', 'category', 'account'];
      case 'financial_reports':
        return ['period', 'revenue', 'expenses', 'netIncome', 'assets', 'liabilities', 'equity'];
      case 'spv_performance':
        return ['name', 'totalCapital', 'currentValue', 'totalReturn', 'irr', 'multiple'];
      default:
        return Object.keys(data[0] || {});
    }
  }

  /**
   * Calculate SPV performance metrics
   */
  calculateSPVPerformance(spv) {
    // Placeholder for SPV performance calculation
    return {
      totalInvestment: spv.totalCapital || 0,
      currentValue: spv.currentValue || 0,
      totalReturn: 0,
      irr: 0,
      multiple: 1
    };
  }

  /**
   * Sanitize query for logging (remove sensitive data)
   */
  sanitizeQueryForLogging(query) {
    const sanitized = { ...query };
    delete sanitized.password;
    delete sanitized.token;
    delete sanitized.secret;
    return sanitized;
  }

  /**
   * Validate export permissions
   */
  async validateExportPermissions(userId, exportType, query) {
    // Check if user has permission to export this type of data
    // Implementation would depend on RBAC system
    return true; // Placeholder
  }

  /**
   * Get import template for specific type
   */
  generateImportTemplate(importType, format = 'csv') {
    const templates = {
      transactions: {
        columns: ['date', 'description', 'amount', 'type', 'category', 'account'],
        sampleData: [
          {
            date: '2024-01-15',
            description: 'Office supplies',
            amount: -250.00,
            type: 'expense',
            category: 'Office',
            account: 'Operating Account'
          }
        ]
      },
      financial_reports: {
        columns: ['period', 'revenue', 'expenses', 'netIncome', 'assets', 'liabilities', 'equity'],
        sampleData: [
          {
            period: '2024-Q1',
            revenue: 1000000,
            expenses: 750000,
            netIncome: 250000,
            assets: 2000000,
            liabilities: 500000,
            equity: 1500000
          }
        ]
      }
    };

    const template = templates[importType];
    if (!template) {
      throw new Error(`No template available for import type: ${importType}`);
    }

    if (format === 'csv') {
      return this.formatDataAsCsv(template.sampleData, importType);
    } else {
      return template;
    }
  }
}

module.exports = new FinancialDataService();