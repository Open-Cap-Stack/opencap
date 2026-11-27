/**
 * Custom Report Controller
 * Issue #197: Build Custom Report Builder Engine
 *
 * Handles all custom report operations with ZeroDB integration.
 * Provides dynamic report building, execution, and management.
 */

const CustomReport = require('../models/CustomReport');
const CustomReportField = require('../models/CustomReportField');
const ReportFilter = require('../models/ReportFilter');
const queryBuilderService = require('../services/queryBuilderService');
const reportAggregationService = require('../services/reportAggregationService');
const zeroDbService = require('../services/zerodbService');
const { v4: uuidv4 } = require('uuid');
const { resolveTargetCompanyId,
  PLATFORM_ROLES,
  isPlatformRole,
  isCompanyScopeSatisfied,
  stripTenancyFields,
} = require('../middleware/companyScope');
const { refuseNonScalarQueryParams } = require('../utils/queryScalars');

/**
 * Issue #1067: access to a custom report was decided by USER IDENTITY alone,
 * with no company boundary anywhere:
 *
 *     const hasAccess =
 *       report.createdBy === user.userId ||
 *       report.isPublic ||                          // crossed companies
 *       report.sharedWith.includes(user.userId) ||  // crossed companies
 *       user.role === 'admin';                      // bare string (#1081)
 *
 * So an `isPublic` report was readable by EVERY authenticated user on the
 * platform rather than everyone in its company — and executeCustomReport then
 * runs it, returning the aggregated cap-table and financial data the report
 * selects, not merely its metadata.
 *
 * `sharedWith` had the same flaw, and the bare `role === 'admin'` is the form
 * #1007's role-set sweep could not see (#1081). Post-#1007 `admin` is
 * company-scoped, so that clause granted cross-tenant access to a role that
 * should not have it.
 *
 * THE FIX IS ORDERING, NOT REMOVAL
 *
 * Company is now a PRECONDITION rather than one alternative among several:
 * tenancy is established first, and only then do createdBy / isPublic /
 * sharedWith decide access WITHIN that company.
 *
 * isPublic and sharedWith are deliberately PRESERVED as intra-company
 * mechanisms. They are real features — deleting them to close the leak would
 * be a worse outcome than the leak, the same judgement as #1042's
 * `companyId: null` global partners. A test asserts an isPublic report is
 * still visible to a colleague in the owning company and not to an outsider,
 * because a fix that scoped by company while silently breaking sharing would
 * pass a refusal-only suite.
 *
 * CustomReport declares `companyId: { required: true }`
 * (models/CustomReport.js:23), verified before relying on it — the #1073 trap,
 * where tax calculations turned out to have no tenancy field at all and an
 * ownership check would have denied every row.
 *
 * @returns {boolean} true when the caller may access this report
 */
function canAccessReport(report, user) {
  // Tenancy first. A platform operator crosses companies; everyone else must
  // be in the report's own company before any sharing rule is consulted.
  if (!isCompanyScopeSatisfied(report, user)) return false;

  // Within the company: creator, explicitly shared, published to the company,
  // or a platform role.
  return report.createdBy === user?.userId
    || report.isPublic === true
    || (Array.isArray(report.sharedWith) && report.sharedWith.includes(user?.userId))
    || isPlatformRole(user?.role);
}

/**
 * Issue #1067: mutation requires the creator or a PLATFORM role — not a plain
 * `admin`, which is company-scoped post-#1007. Tenancy is still checked first,
 * so a platform operator is the only caller who may edit another company's
 * report.
 *
 * @returns {boolean} true when the caller may modify this report
 */
function canModifyReport(report, user) {
  if (!isCompanyScopeSatisfied(report, user)) return false;
  return report.createdBy === user?.userId || isPlatformRole(user?.role);
}

// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Issue #916: resolve the company every report must be confined to.
 *
 * The report builder lets a caller name a data source and filters; nothing
 * constrained the tenant, so any authenticated user — including the `investor`
 * role, which this route's hasRole() gate admits — could read raw rows from
 * stakeholders, transactions, equity_grants and financial_reports across every
 * company. No id to guess: a bulk-exfiltration primitive rather than an IDOR.
 *
 * Returns a concrete companyId for normal callers, `undefined` for an
 * admin-tier caller who legitimately has platform-wide reach, and `null` when
 * there is no scope at all — which the aggregation service refuses outright
 * rather than treating as platform-wide.
 */
function resolveReportCompanyId(req) {
  const isAdmin = ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());
  const resolved = resolveTargetCompanyId(req);
  if (resolved) return resolved;
  return isAdmin ? undefined : null;
}

class CustomReportController {
  /**
   * Create a new custom report
   * POST /api/v1/reports/custom
   */
  static async createCustomReport(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      // Validate report configuration
      const validation = await queryBuilderService.validateReportConfig(req.body);
      if (!validation.isValid) {
        return res.status(400).json({
          message: 'Invalid report configuration',
          errors: validation.errors
        });
      }

      // Create report
      const reportData = {
        ...req.body,
        reportId: uuidv4(),
        createdBy: user.userId,
        companyId: user.companyId
      };

      const report = await CustomReport.create(reportData);

      // Store in ZeroDB
      try {
        await zeroDbService.insertRow('custom_reports', {
          report_id: report.reportId,
          name: report.name,
          company_id: report.companyId,
          created_by: report.createdBy,
          data_sources: report.dataSources,
          fields: report.fields,
          status: report.status,
          created_at: report.createdAt
        });
      } catch (zeroDbError) {
        console.error('Failed to store in ZeroDB:', zeroDbError);
        // Continue - MongoDB is primary storage
      }

      return res.status(201).json(report);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get custom report by ID
   * GET /api/v1/reports/custom/:id
   */
  static async getCustomReport(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      const report = await CustomReport.findOne({ reportId: req.params.id });

      if (!report) {
        return res.status(404).json({ message: 'Report not found' });
      }

      // Check access permissions
      // Issue #1067: company is now a precondition — see canAccessReport.
      const hasAccess = canAccessReport(report, user);

      if (!hasAccess) {
        return res.status(403).json({ message: 'Access denied to this report' });
      }

      return res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  /**
   * List all custom reports
   * GET /api/v1/reports/custom
   */
  static async listCustomReports(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      const page = Math.max(parseInt(req.query.page) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 100);
      const skip = (page - 1) * limit;

      // Build query based on user permissions
      const query = {
        $or: [
          { createdBy: user.userId },
          { isPublic: true },
          { sharedWith: user.userId }
        ]
      };

      // Issue #1067: was `user.role === 'admin'` — the bare-string form from
      // #1081. Post-#1007 `admin` is company-scoped, so only a PLATFORM role
      // may drop the per-user visibility filter.
      //
      // Note the company filter applied below still constrains the whole query
      // either way (#916), so dropping $or widens visibility WITHIN a company
      // rather than across companies. That is the intended meaning of "see all
      // reports" here, and why this is a narrowing rather than a leak fix.
      if (isPlatformRole(user?.role)) {
        delete query.$or; // Platform operators see all reports in scope
      }

      // Add status filter if provided
      //
      // Issue #1442: Express parses `?status[$ne]=x` into an OBJECT, and this
      // forwarded req.query straight into the query. Refused rather than
      // stripped — stripping leaves an empty object that constrains nothing
      // and WIDENS the result set (#1033).
      if (refuseNonScalarQueryParams(req, res, ['status'])) return;
      if (req.query.status) {
        query.status = req.query.status;
      }

      // Issue #916 / #950: this was the client-supplied-companyId override in
      // if/else form — the query param won with no role check, so a caller
      // could list another tenant's saved reports (which carry their data
      // sources and filters). The `||` form of this bug was swept in #950; this
      // spelling escaped that pass, which is why the guard's pattern is widened
      // in this commit to catch both.
      //
      // A falsy scope must also mean "nothing", never "every company".
      const listCompanyId = resolveReportCompanyId(req);
      if (listCompanyId === null) {
        return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
      }
      if (listCompanyId) {
        query.companyId = listCompanyId;
      }

      // ZeroDB find() returns a plain array, not a MongoDB cursor.
      // Pass pagination options as the second argument instead of chaining.
      const reports = await CustomReport.find(query, {
        skip,
        limit,
        sort: { createdAt: -1 }
      });

      const totalCount = await CustomReport.countDocuments(query);
      const totalPages = Math.ceil(totalCount / limit);

      return res.status(200).json({
        reports,
        totalCount,
        currentPage: page,
        totalPages,
        limit
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update custom report
   * PUT /api/v1/reports/custom/:id
   */
  static async updateCustomReport(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      const report = await CustomReport.findOne({ reportId: req.params.id });

      if (!report) {
        return res.status(404).json({ message: 'Report not found' });
      }

      // Check permissions - only creator or admin can update
      // Issue #1067: was `user.role !== 'admin'` — the bare-string form from
      // #1081, which granted a company-scoped admin cross-tenant writes.
      if (!canModifyReport(report, user)) {
        return res.status(403).json({ message: 'Not authorized to update this report' });
      }

      // Validate updated configuration
      const validation = await queryBuilderService.validateReportConfig(req.body);
      if (!validation.isValid) {
        return res.status(400).json({
          message: 'Invalid report configuration',
          errors: validation.errors
        });
      }

      // Issue #1201: req.body went straight into the write, so a caller who
      // legitimately owns a report could reassign it to another company.
      //
      // canModifyReport above is correct and was never the gap — #1067 made it
      // require company scope AND creator-or-platform, and it still does. It
      // answers "may you write this record", not "may you change which company
      // owns it". A reviewer scanning for a missing ownership check finds one
      // present, which is exactly why this shape keeps surviving sweeps.
      //
      // stripTenancyFields covers every spelling in COMPANY_ID_ALIASES rather
      // than just `companyId`, and exempts platform roles deliberately.
      const safeUpdate = stripTenancyFields(req.body, user);

      // Update report and re-fetch for fresh data
      await CustomReport.updateOne({ reportId: report.reportId }, safeUpdate);
      const updatedReport = await CustomReport.findOne({ reportId: report.reportId });
      if (updatedReport) Object.assign(report, updatedReport);

      // Update in ZeroDB
      try {
        await zeroDbService.updateRows('custom_reports',
          {
            filter: { report_id: report.reportId },
            update: {
              $set: {
                name: report.name,
                data_sources: report.dataSources,
                fields: report.fields,
                status: report.status,
                updated_at: new Date()
              }
            }
          }
        );
      } catch (zeroDbError) {
        console.error('Failed to update in ZeroDB:', zeroDbError);
      }

      return res.status(200).json(report);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete custom report
   * DELETE /api/v1/reports/custom/:id
   */
  static async deleteCustomReport(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      const report = await CustomReport.findOne({ reportId: req.params.id });

      if (!report) {
        return res.status(404).json({ message: 'Report not found' });
      }

      // Check permissions
      // Issue #1067: was `user.role !== 'admin'` — the bare-string form from
      // #1081, which granted a company-scoped admin cross-tenant writes.
      if (!canModifyReport(report, user)) {
        return res.status(403).json({ message: 'Not authorized to delete this report' });
      }

      await CustomReport.deleteOne({ reportId: req.params.id });

      // Delete from ZeroDB
      try {
        await zeroDbService.deleteRows('custom_reports', { filter: { report_id: report.reportId } });
      } catch (zeroDbError) {
        console.error('Failed to delete from ZeroDB:', zeroDbError);
      }

      return res.status(200).json({ message: 'Report deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Execute custom report
   * POST /api/v1/reports/custom/:id/execute
   */
  static async executeCustomReport(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      const report = await CustomReport.findOne({ reportId: req.params.id });

      if (!report) {
        return res.status(404).json({ message: 'Report not found' });
      }

      // Check access permissions
      // Issue #1067: company is now a precondition — see canAccessReport.
      const hasAccess = canAccessReport(report, user);

      if (!hasAccess) {
        return res.status(403).json({ message: 'Access denied to this report' });
      }

      // Get filters for this report
      const filters = await ReportFilter.find({
        reportId: report.reportId,
        isActive: true
      });

      // Build filter query
      const filterQuery = queryBuilderService.buildFilterQuery(
        filters,
        report.fields
      );

      // Execute report with aggregations
      // Issue #916: confine the report to the caller's company.
      const reportCompanyId = resolveReportCompanyId(req);
      if (reportCompanyId === null) {
        return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
      }

      const results = await reportAggregationService.executeReport(
        report, filterQuery, reportCompanyId
      );

      // Update execution statistics
      //
      // Issue #1889: this was `executionCount: (report.executionCount || 0) + 1`
      // on a value `CustomReport.findOne` above had just read back from ZeroDB
      // as a STRING, so the read-modify-write CONCATENATED and then PERSISTED
      // the result — '0' -> '01' -> '011' -> '0111', one digit per run, never
      // a true count again. `models/CustomReport.js:146` then compared that
      // value with `> 0`, lexicographically.
      //
      // Fixed with `$inc` rather than by coercing the read, because $inc is
      // the better answer twice over: the adapter already coerces it with
      // Number() plus a finite check and refuses rather than writing NaN
      // (#972, services/zerodbService.js:1230-1248), AND it is relative to
      // current state, so it retries under contention (#1573) instead of
      // losing an increment the way any read-modify-write does — two
      // simultaneous runs of the same report previously recorded one.
      await CustomReport.updateOne({ reportId: report.reportId }, {
        $inc: { executionCount: 1 },
        lastExecutedAt: new Date()
      });

      return res.status(200).json({
        reportId: report.reportId,
        reportName: report.name,
        executedAt: new Date(),
        rowCount: results.length,
        data: results
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get available data sources
   * GET /api/v1/reports/custom/data-sources
   */
  static async getDataSources(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      // Get available tables from ZeroDB
      try {
        const tables = await zeroDbService.listTables();

        const dataSources = tables.map(table => ({
          name: table.table_name || table,
          displayName: (table.table_name || table).replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
          recordCount: table.row_count || 0
        }));

        return res.status(200).json({ dataSources });
      } catch (zeroDbError) {
        console.error('Failed to get tables from ZeroDB:', zeroDbError);
        // Return default data sources
        return res.status(200).json({
          dataSources: [
            { name: 'stakeholders', displayName: 'Stakeholders', recordCount: 0 },
            { name: 'transactions', displayName: 'Transactions', recordCount: 0 },
            { name: 'equity_grants', displayName: 'Equity Grants', recordCount: 0 },
            { name: 'financial_reports', displayName: 'Financial Reports', recordCount: 0 }
          ]
        });
      }
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get available fields for data sources
   * GET /api/v1/reports/custom/fields
   */
  static async getAvailableFields(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      const { dataSource } = req.query;

      if (dataSource) {
        // Get fields for specific data source
        const fields = await queryBuilderService.getAvailableFields(dataSource);
        return res.status(200).json({ fields });
      }

      // Get all fields grouped by data source
      // Issue #971: same Mongoose-chaining-on-ZeroDB defect as the service site
      // in queryBuilderService.getAvailableFields. This is the line the issue
      // named; it is a second instance, not the one that produced the reported
      // 500. Sorted in memory, multi-key (dataSource then displayName), with
      // nullish guards for older rows missing either field.
      const allFields = (await CustomReportField.find() || []).slice().sort((a, b) => {
        const bySource = String(a?.dataSource ?? '').localeCompare(String(b?.dataSource ?? ''));
        if (bySource !== 0) return bySource;
        return String(a?.displayName ?? '').localeCompare(String(b?.displayName ?? ''));
      });

      const groupedFields = allFields.reduce((acc, field) => {
        if (!acc[field.dataSource]) {
          acc[field.dataSource] = [];
        }
        acc[field.dataSource].push(field);
        return acc;
      }, {});

      return res.status(200).json({ fieldsByDataSource: groupedFields });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Preview report with sample data
   * POST /api/v1/reports/custom/preview
   */
  static async previewReport(req, res, next) {
    try {
      const { user } = req;
      if (!user) {
        return res.status(401).json({ message: 'User not authenticated' });
      }

      // Validate report configuration
      const validation = await queryBuilderService.validateReportConfig(req.body);
      if (!validation.isValid) {
        return res.status(400).json({
          message: 'Invalid report configuration',
          errors: validation.errors
        });
      }

      // Create temporary report object
      const tempReport = {
        ...req.body,
        reportId: 'preview',
        limit: Math.min(req.body.limit || 10, 50) // Limit preview to 50 rows
      };

      // Build filter query
      const filterQuery = queryBuilderService.buildFilterQuery(
        req.body.filters || [],
        req.body.fields
      );

      // Execute preview
      // Issue #916: preview runs the same engine, so it needs the same scope.
      const previewCompanyId = resolveReportCompanyId(req);
      if (previewCompanyId === null) {
        return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
      }

      const results = await reportAggregationService.executeReport(
        tempReport, filterQuery, previewCompanyId
      );

      return res.status(200).json({
        preview: true,
        rowCount: results.length,
        data: results
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = {
  createCustomReport: CustomReportController.createCustomReport.bind(CustomReportController),
  getCustomReport: CustomReportController.getCustomReport.bind(CustomReportController),
  listCustomReports: CustomReportController.listCustomReports.bind(CustomReportController),
  updateCustomReport: CustomReportController.updateCustomReport.bind(CustomReportController),
  deleteCustomReport: CustomReportController.deleteCustomReport.bind(CustomReportController),
  executeCustomReport: CustomReportController.executeCustomReport.bind(CustomReportController),
  getDataSources: CustomReportController.getDataSources.bind(CustomReportController),
  getAvailableFields: CustomReportController.getAvailableFields.bind(CustomReportController),
  previewReport: CustomReportController.previewReport.bind(CustomReportController)
};
