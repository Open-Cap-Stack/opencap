/**
 * Financial Report Controller (ZeroDB)
 *
 * Feature: OCAE-18: Migrate Financial Report controller to ZeroDB
 * Versioned controller for financial report management using ZeroDB as the data store
 */

const zerodbService = require('../../services/zerodbService');
const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
} = require('../../middleware/companyScope');

/**
 * Validate MongoDB ObjectId format
 * @param {string} id - The ID to validate
 * @returns {boolean} - Whether the ID is valid
 */
// Accept MongoDB ObjectIds AND ZeroDB UUIDs / any non-empty string ID
const isValidObjectId = (id) => {
  if (typeof id !== 'string' || !id.trim()) return false;
  // Accept MongoDB ObjectId format (24 hex chars) or UUID format
  const mongoIdRegex = /^[a-fA-F0-9]{24}$/;
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return mongoIdRegex.test(id) || uuidRegex.test(id);
};

/**
 * Calculate financial totals from revenue and expenses
 * @param {Object} data - Financial report data
 * @returns {Object} - Data with calculated totals
 */
const calculateTotals = (data) => {
  const revenue = data.revenue || {};
  const expenses = data.expenses || {};

  const computedRevenue = Number(revenue.sales || 0) + Number(revenue.services || 0) + Number(revenue.other || 0);
  const computedExpenses = Number(expenses.salaries || 0) + Number(expenses.marketing || 0) + Number(expenses.operations || 0) + Number(expenses.other || 0);

  const totalRevenue = data.totalRevenue !== undefined && !data.revenue ? Number(data.totalRevenue) : computedRevenue;
  const totalExpenses = data.totalExpenses !== undefined && !data.expenses ? Number(data.totalExpenses) : computedExpenses;

  return {
    ...data,
    totalRevenue,
    totalExpenses,
    netIncome: totalRevenue - totalExpenses
  };
};

/**
 * Create a new financial report
 */
const createFinancialReport = async (req, res) => {
  try {
    // Validate authentication
    if (!req.user?.userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Accept aliases: type→reportType, period→reportingPeriod, name→reportName
    const body = { ...req.body };
    if (body.type && !body.reportType) body.reportType = body.type;
    if (body.period && !body.reportingPeriod) body.reportingPeriod = body.period;
    if (body.name && !body.reportName) body.reportName = body.name;
    // companyId from user if not provided
    if (!body.companyId && req.user?.companyId) body.companyId = req.user.companyId;

    const { companyId, reportingPeriod, reportType } = body;

    // Validate required fields — only reportType is truly required for frontend usage
    if (!reportType && !body.type) {
      return res.status(400).json({
        error: 'Required fields missing: reportType (or type) is required'
      });
    }

    // Calculate totals and prepare report data (use merged body with aliases)
    const reportData = calculateTotals({
      ...body,
      userId: req.user?.userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reportDate: body.reportDate || new Date().toISOString()
    });

    const result = await zerodbService.insertRow('financial_reports', reportData);

    const createdReport = result.rows && result.rows[0] ? result.rows[0] : reportData;
    return res.status(201).json(createdReport);
  } catch (error) {
    console.error('Error creating financial report:', error);

    // Handle duplicate key errors
    if (error.code === 11000) {
      return res.status(409).json({
        error: 'A financial report with the same reporting period and company already exists'
      });
    }

    return res.status(500).json({ error: 'Failed to create financial report' });
  }
};

/**
 * Get all financial reports with optional filtering
 */
const getAllFinancialReports = async (req, res) => {
  try {
    const {
      reportType,
      startDate,
      endDate,
      limit = 50,
      page = 1
    } = req.query;

    // Scope to the caller's company. This previously built the filter purely
    // from the optional `companyId` QUERY param, so omitting it returned every
    // company's financial reports — revenue, expenses, net income — to any
    // authenticated caller (#845). A cross-company override stays available to
    // admin tiers only, via resolveTargetCompanyId.
    // Empty array matches this handler's success shape (it returns a bare
    // array, not a wrapper object).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(200).json([]);
    }

    // Build filter
    const filter = { companyId };
    if (reportType) filter.reportType = reportType;
    if (startDate || endDate) {
      filter.reportDate = {};
      if (startDate) filter.reportDate.$gte = new Date(startDate);
      if (endDate) filter.reportDate.$lte = new Date(endDate);
    }

    const limitNum = parseInt(limit);
    const skip = (parseInt(page) - 1) * limitNum;

    let financialReports = [];
    try {
      financialReports = await zerodbService.queryTable('financial_reports', {
        filter,
        skip,
        limit: limitNum,
        sort: { reportDate: -1 }
      });
    } catch (dbError) {
      if (dbError.message?.includes('not found') || dbError.response?.data?.detail?.includes('not found')) {
        console.warn('financial_reports table not found, returning empty data');
        return res.status(200).json([]);
      }
      throw dbError;
    }

    // Unwrap ZeroDB response format
    const rawRows = financialReports?.data || financialReports?.rows || financialReports || [];
    const reports = Array.isArray(rawRows) ? rawRows.map(r => r.row_data ? { ...r.row_data, row_id: r.row_id } : r) : [];

    return res.status(200).json(reports);
  } catch (error) {
    console.error('Error fetching financial reports:', error);
    return res.status(500).json({ error: 'Failed to retrieve financial reports' });
  }
};

/**
 * Get a single financial report by ID
 */
const getFinancialReportById = async (req, res) => {
  try {
    const { id } = req.params;

    // Validate ID format
    if (!isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid financial report ID format' });
    }

    // Try _id first, then row_id for compatibility
    let reports = await zerodbService.queryTable('financial_reports', { filter: { _id: id } });
    let rawRows = reports?.data || reports?.rows || reports || [];
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      reports = await zerodbService.queryTable('financial_reports', { filter: { row_id: id } });
      rawRows = reports?.data || reports?.rows || reports || [];
    }
    const existing = Array.isArray(rawRows) ? rawRows[0] : null;

    if (!existing) {
      return res.status(404).json({ error: 'Financial report not found' });
    }

    const report = existing.row_data ? { ...existing.row_data, row_id: existing.row_id } : existing;
    // Issue #984: shared decision. The old inline form allowed a falsy report
    // companyId (#970) and a scopeless caller straight through.
    if (!isCompanyScopeSatisfied(report, req.user)) {
      return res.status(403).json({ error: 'Access denied: report belongs to another company' });
    }

    return res.status(200).json(report);
  } catch (error) {
    console.error('Error fetching financial report:', error);
    return res.status(500).json({ error: 'Failed to retrieve financial report' });
  }
};

/**
 * Update an existing financial report
 */
const updateFinancialReport = async (req, res) => {
  try {
    // Validate authentication
    if (!req.user?.userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const { id } = req.params;

    // Validate ID format
    if (!isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid financial report ID format' });
    }

    // Check if report exists — try _id first, then row_id for compatibility
    let existingReports = await zerodbService.queryTable('financial_reports', { filter: { _id: id } });
    let rawRows = existingReports?.data || existingReports?.rows || existingReports || [];
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      existingReports = await zerodbService.queryTable('financial_reports', { filter: { row_id: id } });
      rawRows = existingReports?.data || existingReports?.rows || existingReports || [];
    }
    const existing = Array.isArray(rawRows) ? rawRows[0] : null;

    if (!existing) {
      return res.status(404).json({ error: 'Financial report not found' });
    }

    const existingData = existing.row_data || existing;
    // Issue #984: shared decision (see the read handler above).
    if (!isCompanyScopeSatisfied(existingData, req.user)) {
      return res.status(403).json({ error: 'Access denied: report belongs to another company' });
    }

    // Calculate totals and prepare update data
    const updateData = calculateTotals({
      ...req.body,
      lastModifiedBy: req.user?.userId,
      updatedAt: new Date().toISOString()
    });

    // Update by whichever key actually resolved this record above. Filtering
    // on `_id` unconditionally matched nothing for rows that only carry a
    // row_id, so the update silently affected zero rows (#835) — the same
    // id-field confusion fixed for securities in #829.
    const updateKey = existing.row_id
      ? { row_id: existing.row_id }
      : (existingData._id ? { _id: existingData._id } : null);

    if (!updateKey) {
      return res.status(404).json({ error: 'Financial report not found' });
    }

    await zerodbService.updateRows('financial_reports', { filter: updateKey, update: updateData });

    return res.status(200).json({ ...existingData, ...updateData, id });
  } catch (error) {
    console.error('Error updating financial report:', error);

    if (error.name === 'ValidationError') {
      return res.status(400).json({ error: error.message });
    }

    return res.status(500).json({ error: 'Failed to update financial report' });
  }
};

/**
 * Delete a financial report
 */
const deleteFinancialReport = async (req, res) => {
  try {
    const { id } = req.params;

    // Validate ID format
    if (!isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid financial report ID format' });
    }

    // Check if report exists — try _id first, then row_id for compatibility
    let existingReports = await zerodbService.queryTable('financial_reports', { filter: { _id: id } });
    let rawRows = existingReports?.data || existingReports?.rows || existingReports || [];
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      existingReports = await zerodbService.queryTable('financial_reports', { filter: { row_id: id } });
      rawRows = existingReports?.data || existingReports?.rows || existingReports || [];
    }
    const existing = Array.isArray(rawRows) ? rawRows[0] : null;

    if (!existing) {
      return res.status(404).json({ error: 'Financial report not found' });
    }

    const existingData = existing.row_data || existing;
    // Issue #984: shared decision (see the read handler above).
    if (!isCompanyScopeSatisfied(existingData, req.user)) {
      return res.status(403).json({ error: 'Access denied: report belongs to another company' });
    }

    // Two bugs lived here (#835):
    //
    // 1. deleteRows takes (tableName, { filter }). Passing the filter directly
    //    as the second argument left `options.filter` undefined, so the
    //    no-constraint guard threw and the handler returned 500 — the same
    //    signature mistake fixed for securities in #829.
    // 2. It deleted by `_id` even when the record had just been located by
    //    `row_id` above. Real rows carry row_id, so the filter matched nothing.
    //
    // Delete by whichever key actually resolved this record, and refuse to
    // proceed if neither did — an unresolved key would reach the guard as an
    // all-undefined filter (#818).
    const deleteKey = existing.row_id
      ? { row_id: existing.row_id }
      : (existingData._id ? { _id: existingData._id } : null);

    if (!deleteKey) {
      return res.status(404).json({ error: 'Financial report not found' });
    }

    await zerodbService.deleteRows('financial_reports', { filter: deleteKey });

    return res.status(200).json({ message: 'Financial report deleted successfully', id });
  } catch (error) {
    console.error('Error deleting financial report:', error);
    return res.status(500).json({ error: 'Failed to delete financial report' });
  }
};

/**
 * Search financial reports by keyword
 */
const searchFinancialReports = async (req, res) => {
  try {
    const { q } = req.query;

    if (!q) {
      return res.status(400).json({ error: 'Search query is required' });
    }

    // Escape regex special characters to prevent injection
    const escapedQ = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Build search filter using regex-like pattern
    const filter = {
      $or: [
        { reportingPeriod: { $regex: escapedQ, $options: 'i' } },
        { reportType: { $regex: escapedQ, $options: 'i' } },
        { notes: { $regex: escapedQ, $options: 'i' } }
      ]
    };

    const financialReports = await zerodbService.queryTable('financial_reports', {
      filter,
      sort: { reportDate: -1 }
    });

    return res.status(200).json(financialReports);
  } catch (error) {
    console.error('Error searching financial reports:', error);
    return res.status(500).json({ error: 'Failed to search financial reports' });
  }
};

/**
 * Get financial report analytics with calculations
 */
const getFinancialReportAnalytics = async (req, res) => {
  try {
    const { companyId, reportType, year } = req.query;

    // Build filter
    const filter = {};

    if (companyId) {
      filter.companyId = companyId;
    }

    if (reportType) {
      filter.reportType = reportType;
    }

    if (year) {
      const startDate = new Date(`${year}-01-01`).toISOString();
      const endDate = new Date(`${year}-12-31`).toISOString();
      filter.reportDate = { $gte: startDate, $lte: endDate };
    }

    let reports = [];
    try {
      reports = await zerodbService.queryTable('financial_reports', {
        filter,
        sort: { reportDate: -1 }
      });
    } catch (dbError) {
      // Table may not exist yet - return empty analytics
      if (dbError.message?.includes('not found') || dbError.response?.data?.detail?.includes('not found')) {
        console.warn('financial_reports table not found, returning empty analytics');
        reports = [];
      } else {
        throw dbError;
      }
    }

    if (!reports || reports.length === 0) {
      return res.status(200).json({
        totalReports: 0,
        averageRevenue: 0,
        averageExpenses: 0,
        totalRevenue: 0,
        totalExpenses: 0,
        totalNetIncome: 0,
        maxRevenue: 0,
        minRevenue: 0,
        revenueVariance: 0,
        averageProfitMargin: 0,
        revenueGrowthRate: 0
      });
    }

    // Calculate analytics
    const totalReports = reports.length;
    const revenues = reports.map(r => r.totalRevenue || 0);
    const expenses = reports.map(r => r.totalExpenses || 0);
    const netIncomes = reports.map(r => r.netIncome || 0);

    const totalRevenue = revenues.reduce((a, b) => a + b, 0);
    const totalExpenses = expenses.reduce((a, b) => a + b, 0);
    const totalNetIncome = netIncomes.reduce((a, b) => a + b, 0);

    const averageRevenue = totalRevenue / totalReports;
    const averageExpenses = totalExpenses / totalReports;

    const maxRevenue = Math.max(...revenues);
    const minRevenue = Math.min(...revenues);

    // Calculate variance
    const meanRevenue = totalRevenue / totalReports;
    const variance = revenues.reduce((acc, val) => acc + Math.pow(val - meanRevenue, 2), 0) / totalReports;
    const revenueVariance = Math.sqrt(variance);

    // Calculate profit margins
    const profitMargins = reports.map(r => {
      if (!r.totalRevenue || r.totalRevenue === 0) return 0;
      return r.netIncome / r.totalRevenue;
    });
    const averageProfitMargin = profitMargins.reduce((a, b) => a + b, 0) / profitMargins.length;

    // Calculate growth rate
    const revenueGrowthRate = minRevenue > 0 ? (maxRevenue - minRevenue) / minRevenue : 0;

    return res.status(200).json({
      totalReports,
      averageRevenue: parseFloat(averageRevenue.toFixed(2)),
      averageExpenses: parseFloat(averageExpenses.toFixed(2)),
      totalRevenue: parseFloat(totalRevenue.toFixed(2)),
      totalExpenses: parseFloat(totalExpenses.toFixed(2)),
      totalNetIncome: parseFloat(totalNetIncome.toFixed(2)),
      maxRevenue: parseFloat(maxRevenue.toFixed(2)),
      minRevenue: parseFloat(minRevenue.toFixed(2)),
      revenueVariance: parseFloat(revenueVariance.toFixed(2)),
      averageProfitMargin: parseFloat(averageProfitMargin.toFixed(4)),
      revenueGrowthRate: parseFloat(revenueGrowthRate.toFixed(4))
    });
  } catch (error) {
    console.error('Error getting financial report analytics:', error);
    return res.status(500).json({ error: 'Failed to get analytics' });
  }
};

/**
 * Create multiple financial reports in bulk
 */
const bulkCreateFinancialReports = async (req, res) => {
  try {
    // Validate authentication
    if (!req.user?.userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (!Array.isArray(req.body)) {
      return res.status(400).json({
        error: 'Bulk operation requires an array of financial reports'
      });
    }

    // Add user ID and calculate totals for each report
    const reportsWithUser = req.body.map(report => calculateTotals({
      ...report,
      userId: req.user.userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reportDate: new Date().toISOString()
    }));

    const result = await zerodbService.insertRow('financial_reports', reportsWithUser);

    const createdReports = result.rows || reportsWithUser;
    return res.status(201).json(createdReports);
  } catch (error) {
    console.error('Error creating financial reports in bulk:', error);

    if (error.code === 11000) {
      return res.status(409).json({
        error: 'One or more financial reports already exist with the same reporting period and company'
      });
    }

    if (error.name === 'ValidationError') {
      return res.status(400).json({ error: error.message });
    }

    return res.status(500).json({ error: 'Failed to create financial reports in bulk' });
  }
};

module.exports = {
  createFinancialReport,
  getAllFinancialReports,
  getFinancialReportById,
  updateFinancialReport,
  deleteFinancialReport,
  searchFinancialReports,
  getFinancialReportAnalytics,
  bulkCreateFinancialReports
};
