/**
 * Financial Report Model
 *
 * Migrated: ZeroDB Migration - Issue #175
 *
 * [Feature] OCAE-205: Implement financial reporting endpoints
 * [Feature] OCAE-206: Enhanced validation for financial reports
 * Schema for financial reports with revenue/expense tracking and calculations
 */

const { createModel } = require('./base/ZeroDBModel');
const {
    DOCUMENT_TYPES,
    PAGE_FOR_FILTERED_TOP,
    makeRowTypePredicate,
    makeRowFilter
} = require('./base/financialReportsRowType');
const { v4: uuidv4 } = require('uuid');

/**
 * Schema definition for Financial Report
 */
const financialReportSchema = {
    // Primary identifiers
    _id: { type: 'string', required: true },
    companyId: { type: 'string', required: true, trim: true, index: true },

    // Reporting period
    reportingPeriod: { type: 'string', required: true, trim: true },
    reportDate: { type: 'date', required: true, default: () => new Date().toISOString() },
    reportType: { type: 'string', enum: ['annual', 'quarterly', 'monthly'], required: true },

    // Revenue breakdown
    revenue: {
        sales: { type: 'number', default: 0, min: 0 },
        services: { type: 'number', default: 0, min: 0 },
        other: { type: 'number', default: 0, min: 0 }
    },

    // Expenses breakdown
    expenses: {
        salaries: { type: 'number', default: 0, min: 0 },
        marketing: { type: 'number', default: 0, min: 0 },
        operations: { type: 'number', default: 0, min: 0 },
        other: { type: 'number', default: 0, min: 0 }
    },

    // Calculated totals
    totalRevenue: { type: 'number', min: 0 },
    totalExpenses: { type: 'number', min: 0 },
    netIncome: { type: 'number' },

    // Metadata
    notes: { type: 'string', trim: true },
    tags: { type: 'array', default: [] },
    userId: { type: 'string', required: true, index: true },
    lastModifiedBy: { type: 'string' },

    // Timestamps
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('financial_reports', financialReportSchema);

/**
 * Issue #1675: is this row a financial report, rather than one of the four
 * sibling document types sharing the `financial_reports` table?
 *
 * The `documentType` terms in the reads below are INERT — `documentType` lives
 * in `row_data`, which ZeroDB cannot filter (`ZeroDBModel._scanPagesFor`), so
 * the term is accepted and ignored. Reproduced on `main`: `findOne({ reportId })`
 * returned an `income_statement` row, and `deleteOne({ reportId })` issued
 * `deleteRowById` against it — destroying an income statement through this
 * model. The terms are kept deliberately (see the shared module).
 *
 * This model OWNS the table's default shape, so the predicate accepts an
 * UNSTAMPED row: `financialReportController.zerodb.js` only began stamping
 * `documentType` at `dbe9de01` (#1613), so every report the API wrote before
 * that carries none. Refusing those would make them permanently unmanageable —
 * an availability outage, which #1658 and #1007 both establish as worse than
 * the bug. Positively-foreign stamps are still refused.
 */
const isFinancialReportRow = makeRowTypePredicate(DOCUMENT_TYPES.FINANCIAL_REPORT);

/** Keep only genuine financial-report rows from a read of the shared table. */
const onlyFinancialReportRows = makeRowFilter(isFinancialReportRow);

/**
 * Issue #1675: register the SAME predicate on the base instance, so the write
 * seams (`updateOne`/`updateMany`/`deleteOne`/`deleteMany`) refuse a row these
 * reads would refuse.
 *
 * Needed because a guard installed on the exported object literal below is
 * invisible to those seams: they resolve their target via `this.findOne` /
 * `this.find` on the base INSTANCE, which is a different object. That is this
 * issue's headline mechanism, and the reproduced `deleteOne` above is an
 * instance of it.
 *
 * Reusing `isFinancialReportRow` rather than writing a second predicate is the
 * point: the read and write sides cannot then drift apart.
 */
baseModel.setRowTypeGuard(isFinancialReportRow);

/**
 * Validates that all values in an object are positive numbers
 * @param {Object} obj - Object containing financial data
 * @returns {boolean} Whether all values are positive numbers
 */
function validatePositiveValues(obj) {
    if (!obj || typeof obj !== 'object') return true;
    return Object.values(obj).every(val =>
        typeof val === 'number' ? val >= 0 : true
    );
}

/**
 * Validates that provided totals match calculated totals
 * @param {Object} doc - The document being validated
 * @returns {boolean} Whether totals match
 */
function validateTotalsMatch(doc) {
    if (!doc.revenue || !doc.expenses) return true;

    // If no totals are provided, they will be calculated during save
    if (doc.totalRevenue === undefined &&
        doc.totalExpenses === undefined &&
        doc.netIncome === undefined) {
        return true;
    }

    // Calculate expected totals
    const expectedRevenue = Object.values(doc.revenue)
        .filter(val => typeof val === 'number')
        .reduce((sum, val) => sum + val, 0);

    const expectedExpenses = Object.values(doc.expenses)
        .filter(val => typeof val === 'number')
        .reduce((sum, val) => sum + val, 0);

    const expectedNetIncome = expectedRevenue - expectedExpenses;

    // Check if provided totals match calculated totals (allow small floating point differences)
    const isRevenueMatch = !doc.totalRevenue || Math.abs(doc.totalRevenue - expectedRevenue) < 0.01;
    const isExpensesMatch = !doc.totalExpenses || Math.abs(doc.totalExpenses - expectedExpenses) < 0.01;
    const isNetIncomeMatch = !doc.netIncome || Math.abs(doc.netIncome - expectedNetIncome) < 0.01;

    return isRevenueMatch && isExpensesMatch && isNetIncomeMatch;
}

/**
 * Calculate totals for revenue, expenses, and net income
 * @param {Object} doc - Financial report document
 * @returns {Object} Document with calculated totals
 */
function calculateTotals(doc) {
    // Ensure revenue and expenses are properly initialized
    doc.revenue = doc.revenue || {};
    doc.expenses = doc.expenses || {};

    // Calculate total revenue by summing all values, handling null/undefined
    doc.totalRevenue = Object.values(doc.revenue).reduce((sum, val) => {
        // Handle undefined, null, NaN or other invalid values
        const numVal = (val === undefined || val === null || isNaN(val)) ? 0 : val;
        return sum + numVal;
    }, 0);

    // Calculate total expenses by summing all values, handling null/undefined
    doc.totalExpenses = Object.values(doc.expenses).reduce((sum, val) => {
        // Handle undefined, null, NaN or other invalid values
        const numVal = (val === undefined || val === null || isNaN(val)) ? 0 : val;
        return sum + numVal;
    }, 0);

    // Calculate net income
    doc.netIncome = doc.totalRevenue - doc.totalExpenses;

    return doc;
}

// Extended model with custom methods
const FinancialReport = {
    ...baseModel,

    /**
     * Create a new financial report with validation
     * @param {Object} data - Financial report data
     * @returns {Object} Created financial report
     */
    async create(data) {
        // Set document type for identification in shared table
        data.documentType = DOCUMENT_TYPES.FINANCIAL_REPORT;

        // Validate positive values in revenue
        if (data.revenue && !validatePositiveValues(data.revenue)) {
            throw new Error('All revenue values must be positive numbers');
        }

        // Validate positive values in expenses
        if (data.expenses && !validatePositiveValues(data.expenses)) {
            throw new Error('All expense values must be positive numbers');
        }

        // Validate that provided totals match calculated totals
        if (!validateTotalsMatch(data)) {
            throw new Error('Provided totals do not match calculated totals');
        }

        // Always calculate totals before saving if they're not set
        if (!data.totalRevenue || !data.totalExpenses || !data.netIncome) {
            calculateTotals(data);
        }

        // Set default report date if not provided
        if (!data.reportDate) {
            data.reportDate = new Date().toISOString();
        }

        return baseModel.create(data);
    },

    /**
     * Update a financial report with validation
     * @param {Object} query - Query filter
     * @param {Object} update - Update data
     * @param {Object} options - Update options
     * @returns {Object} Updated financial report
     */
    async findOneAndUpdate(query, update, options = {}) {
        const updateData = update.$set || update;

        // Validate positive values if revenue/expenses are being updated
        if (updateData.revenue && !validatePositiveValues(updateData.revenue)) {
            throw new Error('All revenue values must be positive numbers');
        }

        if (updateData.expenses && !validatePositiveValues(updateData.expenses)) {
            throw new Error('All expense values must be positive numbers');
        }

        // If updating financial data, recalculate totals
        if (updateData.revenue || updateData.expenses) {
            /*
             * #1675: `baseModel.findOne` is the GUARDED read — it consults the
             * row-type guard registered above, so a sibling document type
             * cannot be the row whose figures get merged into the totals
             * written back. Verified by mutation testing: spelling this as the
             * model's own `findOne` instead made no difference, while removing
             * `setRowTypeGuard` turned 14 tests red. Naming the line that
             * actually carries the protection, so a later edit does not remove
             * the guard believing this call site is self-defending.
             */
            const existing = await baseModel.findOne(query);
            if (existing) {
                const merged = {
                    ...existing,
                    revenue: { ...existing.revenue, ...updateData.revenue },
                    expenses: { ...existing.expenses, ...updateData.expenses }
                };
                calculateTotals(merged);

                // Copy calculated fields to update
                updateData.totalRevenue = merged.totalRevenue;
                updateData.totalExpenses = merged.totalExpenses;
                updateData.netIncome = merged.netIncome;
            }
        }

        return baseModel.findOneAndUpdate(query, { $set: updateData }, options);
    },

    /**
     * Get financial report with calculated metrics
     * @param {string} id - Financial report ID
     * @returns {Object} Financial report with metrics
     */
    async findByIdWithMetrics(id) {
        const doc = await baseModel.findById(id);
        // #1675: by-id resolution carries no `documentType` term at all, so
        // this is the most direct of the five leaks — a sibling's row_id
        // resolves and is handed back dressed as a financial report, complete
        // with profit margins computed from a balance sheet's fields.
        if (!doc || !isFinancialReportRow(doc)) return null;

        const metrics = {};

        // Calculate profit margin
        if (doc.totalRevenue > 0) {
            metrics.profitMargin = doc.netIncome / doc.totalRevenue;
            metrics.expenseRatio = doc.totalExpenses / doc.totalRevenue;
        }

        // Calculate expense breakdown percentages
        if (doc.totalExpenses > 0) {
            metrics.expenseBreakdown = {
                salaries: (doc.expenses?.salaries || 0) / doc.totalExpenses,
                marketing: (doc.expenses?.marketing || 0) / doc.totalExpenses,
                operations: (doc.expenses?.operations || 0) / doc.totalExpenses,
                other: (doc.expenses?.other || 0) / doc.totalExpenses
            };
        }

        // Calculate revenue breakdown percentages
        if (doc.totalRevenue > 0) {
            metrics.revenueBreakdown = {
                sales: (doc.revenue?.sales || 0) / doc.totalRevenue,
                services: (doc.revenue?.services || 0) / doc.totalRevenue,
                other: (doc.revenue?.other || 0) / doc.totalRevenue
            };
        }

        return {
            ...doc,
            metrics
        };
    },

    /**
     * Get comparative financial reports for a company
     * @param {string} companyId - Company ID
     * @param {Array} periods - Reporting periods
     * @returns {Array} Financial reports
     */
    async getComparative(companyId, periods) {
        return onlyFinancialReportRows(await baseModel.find({
            companyId,
            documentType: DOCUMENT_TYPES.FINANCIAL_REPORT,
            reportingPeriod: { $in: periods }
        }, { sort: { reportDate: 1 } }));
    },

    /**
     * Get latest financial report for a company
     * @param {string} companyId - Company ID
     * @returns {Object} Latest financial report
     */
    async getLatest(companyId) {
        /*
         * #1675: `limit: 1` plus an inert `documentType` term is the worst
         * combination on this table — the one row fetched may be a sibling,
         * and filtering it away would report "no reports" for a company that
         * has them. Fetch a bounded page and take the newest row that is
         * actually a financial report.
         */
        const results = await baseModel.find(
            { companyId, documentType: DOCUMENT_TYPES.FINANCIAL_REPORT },
            { sort: { reportDate: -1 }, limit: PAGE_FOR_FILTERED_TOP }
        );
        return onlyFinancialReportRows(results)[0] || null;
    },

    /**
     * Get financial reports by user
     * @param {string} userId - User ID
     * @param {Object} options - Query options
     * @returns {Array} Financial reports
     */
    async findByUser(userId, options = {}) {
        return onlyFinancialReportRows(await baseModel.find(
            { userId, documentType: DOCUMENT_TYPES.FINANCIAL_REPORT },
            { sort: { reportDate: -1 }, ...options }
        ));
    },

    /**
     * Find financial reports by company
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Array} Financial reports
     */
    async find(query = {}, options = {}) {
        /*
         * #1675: build a COPY rather than writing into the caller's object.
         * The previous `query.documentType = …` mutated the filter in place,
         * so a caller reusing one filter object across calls had a
         * discriminator it never set silently injected into it — and on this
         * table that discriminator decides which rows it may see. Caught by
         * this fix's own test, where a reused key object poisoned a later
         * fixture two cases along.
         */
        const scoped = { ...query, documentType: DOCUMENT_TYPES.FINANCIAL_REPORT };
        return onlyFinancialReportRows(await baseModel.find(scoped, options));
    },

    /**
     * Find one financial report
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object} Financial report
     */
    async findOne(query = {}, options = {}) {
        const scoped = { ...query, documentType: DOCUMENT_TYPES.FINANCIAL_REPORT };
        /*
         * #1675: `baseModel.findOne` is already correct once the guard above is
         * registered — it escalates its own probe limit past `1` and SKIPS
         * foreign rows rather than returning or filtering them
         * (`ZeroDBModel:1017`). Re-filtering here would be a second, weaker
         * copy of that logic, and taking `[0]` of a `limit: 1` page would
         * reintroduce exactly the availability bug that escalation exists to
         * prevent: one foreign row sorting first hiding a genuine report.
         *
         * The explicit filter is kept only as the belt to that braces, for the
         * fallback path at `:1077` and for a future caller who passes their own
         * `limit`.
         */
        const doc = await baseModel.findOne(scoped, options);
        return doc && isFinancialReportRow(doc) ? doc : null;
    },

    // Expose utility functions
    calculateTotals,
    validatePositiveValues,
    validateTotalsMatch
};

module.exports = FinancialReport;
