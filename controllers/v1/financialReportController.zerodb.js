/**
 * Financial Report Controller (ZeroDB)
 *
 * Feature: OCAE-18: Migrate Financial Report controller to ZeroDB
 * Versioned controller for financial report management using ZeroDB as the data store
 */

const zerodbService = require('../../services/zerodbService');
const { KEYWORD_SEARCH_SCAN_LIMIT, rowMatchesKeyword } = require('../../utils/keywordSearch');
const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
  // Issue #1207: updateFinancialReport spread raw req.body into the write, so a
  // caller who legitimately owned a report could RETENANT it by including a
  // companyId. Shared rather than hand-written — #1161/#1162's first fix
  // defined this twice and a correction to either would not have reached the
  // other (#984's drift).
  stripTenancyFields,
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
 * Issue #1603: the three totals are DERIVED, never accepted.
 *
 * This was
 *   const totalRevenue = data.totalRevenue !== undefined && !data.revenue
 *     ? Number(data.totalRevenue) : computedRevenue;
 * which is the #1565/#1574 shape — a guard the caller disarms by OMITTING a
 * field. `PUT { totalRevenue: 99999999 }` with no breakdown was taken
 * verbatim, so a stored report's totals need not reconcile to any line items
 * at all; `POST { reportType: 'annual', totalRevenue: 500000 }` did the same
 * on the way in. These figures feed 409A exports, so they are now computed
 * from the breakdown and a client-supplied total is discarded, the way #1565
 * discards CalculatedTax.
 *
 * Sums EVERY numeric key of the breakdown rather than the three hardcoded
 * names it used to (`sales`/`services`/`other`). The old list silently dropped
 * any other key — a report with `revenue.subscriptions` undercounted with no
 * error — and models/financialReport.js's own calculateTotals already reduces
 * over Object.values, so this removes a divergence rather than inventing one.
 * Number() coercion is kept: several writers store these as strings and '1000'
 * + 1 must be 1001, not '10001'.
 *
 * @param {Object} data - Financial report data (already merged with the stored
 *   row on the update path — see deriveTotalsFor)
 * @returns {Object} - Data with the three totals recomputed
 */
const sumBreakdown = (breakdown) => Object.values(breakdown || {}).reduce((sum, value) => {
  const n = Number(value);
  return sum + (Number.isFinite(n) ? n : 0);
}, 0);

const calculateTotals = (data) => {
  const totalRevenue = sumBreakdown(data.revenue);
  const totalExpenses = sumBreakdown(data.expenses);

  return {
    ...data,
    totalRevenue,
    totalExpenses,
    netIncome: totalRevenue - totalExpenses
  };
};

/**
 * Issue #1603: `financial_reports` is a SHARED table. models/financialReport,
 * models/IncomeStatement, models/BalanceSheet, models/CashFlowStatement and
 * models/FinancialMetrics all sit in it, discriminated by `documentType` —
 * and this controller never filters on it, so a row_id belonging to any of
 * them resolves here and passes the ownership check.
 *
 * That makes an unconditional derive actively destructive rather than merely
 * wrong: an IncomeStatement stores `netIncome` as
 * `incomeBeforeTax - incomeTaxExpense` over `revenueTotal`/`cogsTotal` (flat
 * fields, no `revenue` object), so deriving `0 - 0` would overwrite a real
 * figure with a plausible zero — defect 1 again, across document types. A
 * BalanceSheet has neither field and would just gain three bogus ones.
 *
 * So the totals are only recomputed for rows that actually carry a
 * revenue/expenses breakdown, or that already carry one of the totals (a
 * legacy report whose breakdown was never stored still gets its netIncome
 * kept consistent). Anything else is left alone.
 */
const hasReportTotalsShape = (data) => (
  (data.revenue !== undefined && data.revenue !== null)
  || (data.expenses !== undefined && data.expenses !== null)
  || data.totalRevenue !== undefined
  || data.totalExpenses !== undefined
);

/**
 * Issue #1603 defect 1: derive the totals from the row as it will EXIST after
 * the write, not from the request body alone.
 *
 * The update handler called `calculateTotals(req.body)`. `zerodbService.
 * updateRows` is a read-modify-write MERGE, so on a body with neither
 * breakdown the derived totals came out 0 and landed on a row whose
 * `revenue`/`expenses` survived untouched. Renaming a report, or changing its
 * reportDate, silently zeroed its totals — the row then said revenue $155k and
 * totalRevenue $0, and getFinancialReportAnalytics (which sums totalRevenue)
 * reported zero revenue for the whole company. The #1080 shape: a plausible
 * zero rather than an error, so nothing surfaced.
 *
 * Merging the breakdowns KEY-BY-KEY rather than replacing them wholesale
 * matches models/financialReport.js's findOneAndUpdate, so a body that edits
 * one line item does not drop the siblings it did not mention.
 */
const deriveTotalsFor = (existingData, patch) => {
  const base = existingData || {};

  // The returned value is the WRITE PAYLOAD, so it carries only the caller's
  // fields plus the derived totals — never the whole merged row. Echoing every
  // stored field back into an updateRows merge would be a no-op at best and
  // would resurrect fields a prior write had removed.
  const payload = { ...patch };

  // Key-by-key so a body editing one line item does not drop its siblings.
  // This mirrors models/financialReport.js's findOneAndUpdate.
  const revenue = patch.revenue && base.revenue
    ? { ...base.revenue, ...patch.revenue }
    : (patch.revenue !== undefined ? patch.revenue : base.revenue);
  const expenses = patch.expenses && base.expenses
    ? { ...base.expenses, ...patch.expenses }
    : (patch.expenses !== undefined ? patch.expenses : base.expenses);

  if (patch.revenue !== undefined) payload.revenue = revenue;
  if (patch.expenses !== undefined) payload.expenses = expenses;

  const shapeProbe = {
    revenue,
    expenses,
    totalRevenue: patch.totalRevenue !== undefined ? patch.totalRevenue : base.totalRevenue,
    totalExpenses: patch.totalExpenses !== undefined ? patch.totalExpenses : base.totalExpenses
  };

  if (!hasReportTotalsShape(shapeProbe)) {
    // Not a revenue/expenses-shaped report — leave the totals untouched, and
    // drop any the client supplied so defect 2 is closed here too.
    delete payload.totalRevenue;
    delete payload.totalExpenses;
    delete payload.netIncome;
    return payload;
  }

  const { totalRevenue, totalExpenses, netIncome } = calculateTotals({ revenue, expenses });
  return { ...payload, totalRevenue, totalExpenses, netIncome };
};

/**
 * Issues #1124 / #1207: unwrap a ZeroDB query response into flat rows.
 *
 * getAllFinancialReports already does this inline. searchFinancialReports and
 * getFinancialReportAnalytics did NOT — and that is not merely untidy, it is
 * load-bearing for the scoping fix:
 *
 *   - search returned the raw envelope `{ data: [{ row_id, row_data }] }` to
 *     the client, so a post-filter on `row.companyId` would have inspected the
 *     WRAPPER (which has no companyId) and silently dropped every row. A
 *     tenancy filter that reads a field one level above where the field lives
 *     returns an empty list for everyone and looks like a correct fix.
 *   - analytics mapped `r.totalRevenue` over wrapped rows, so every revenue
 *     read `undefined`, every `|| 0` fired, and the endpoint reported zeros.
 *     That is the #1080 shape (totalRaised: 0 over real investments) in a
 *     second place, and it also means the pre-fix analytics leak was quieter
 *     than it looks: the rows were read cross-tenant, then mis-summed.
 *
 * Shared so the three read paths cannot drift on the row shape.
 */
const unwrapRows = (raw) => {
  const rows = raw?.data || raw?.rows || raw || [];
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => (r?.row_data ? { ...r.row_data, row_id: r.row_id } : r));
};

/**
 * Issues #1124 / #1207: enforce exact companyId equality on rows read back.
 *
 * Pinning the ZeroDB filter is necessary but not sufficient. ZeroDB
 * substring-matches string fields with no exact-match post-filter (#979/#875),
 * and this deployment hosts 'ainative-studio' alongside 'ainative-studio-team'
 * — two real customers in a prefix relationship. A filter-only fix still leaks
 * revenue, margins and notes between those two.
 *
 * Unlike securityIssuanceController's aggregate equivalent, a row with NO
 * companyId is DROPPED here rather than kept. The difference is deliberate: a
 * security-issuance aggregate feeds a filing-obligation count, where omitting
 * an untenanted row understates a legal deadline, whereas an untenanted
 * financial report has no obligation attached and showing it to an arbitrary
 * tenant discloses revenue. So this follows #970's default — indeterminable
 * tenancy denies — and the asymmetry is stated here so it reads as a decision
 * rather than drift.
 */
const filterRowsToCompany = (rows, companyId) =>
  (rows || []).filter((row) => row?.companyId === companyId);

/**
 * Create a new financial report
 */
// Revenue and expense line items are amounts, never negative. The model says
// the same (min: 0) but this controller writes past the model.
const hasNegativeAmount = (body) => ['revenue', 'expenses'].some((section) => (
  body[section] && typeof body[section] === 'object'
    && Object.values(body[section]).some((amount) => Number(amount) < 0)
));
const NEGATIVE_AMOUNT_ERROR = 'Revenue and expense amounts cannot be negative';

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

    // Issue #1124: this was
    //   `if (!body.companyId && req.user?.companyId) body.companyId = ...`
    // — the body value won whenever it was PRESENT, and was never compared to
    // the caller's own company. So a founder could create a financial report
    // attributed to another tenant: a PLANT, not a read leak. The row survives
    // the request and then looks native to the victim company, after which
    // every ownership comparison agrees they own it.
    //
    // resolveTargetCompanyId was already imported in this file and used
    // nowhere. It honours a body/query override for platform roles only and
    // pins everyone else to their JWT company.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }
    body.companyId = resolvedCompanyId;

    const { reportingPeriod, reportType } = body;

    // Validate required fields — only reportType is truly required for frontend usage
    if (!reportType && !body.type) {
      return res.status(400).json({
        error: 'Required fields missing: reportType (or type) is required'
      });
    }
    if (hasNegativeAmount(body)) {
      return res.status(400).json({ error: NEGATIVE_AMOUNT_ERROR });
    }

    // Derive the totals; a client-supplied total is discarded (#1603 defect 2).
    // No stored row to merge against on create, so the empty base is correct
    // and this reduces to "compute from the breakdown you sent".
    const reportData = deriveTotalsFor({}, {
      ...body,
      // Issue #1613: stamp the discriminator the shared table relies on.
      // models/financialReport.js:148 always set it; this controller never
      // did, so API-created rows carried NO documentType — invisible to the
      // model-layer reads that filter on `documentType = 'financial_report'`.
      // Placed AFTER the body spread so a client cannot label its row as a
      // balance sheet and reach the other handlers through this endpoint.
      documentType: FINANCIAL_REPORT_DOCUMENT_TYPE,
      userId: req.user?.userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reportDate: body.reportDate || new Date().toISOString()
    });

    const result = await zerodbService.insertRow('financial_reports', reportData);

    // insertRow resolves to { data: [{ row_id, row_data }] }. The row_id is how
    // every by-id route addresses the report, so it has to be in the response.
    const inserted = result?.data?.[0];
    const createdReport = inserted?.row_id ? { ...reportData, row_id: inserted.row_id } : reportData;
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
/**
 * Issue #1613: the `financial_reports` table hosts FIVE document types,
 * discriminated by `documentType` — financial_report, income_statement,
 * balance_sheet, cash_flow_statement and FinancialMetrics. Every MODEL filters
 * on it (models/BalanceSheet.js:344 `query.documentType = 'balance_sheet'`,
 * models/financialReport.js:308, and so on); this controller never did.
 *
 * So its by-id handlers resolved purely on row_id/_id: a balance sheet's id
 * resolved here, passed the company check (it IS the caller's company), and
 * was then acted on as a financial report. Measured against the real handlers:
 *
 *   DELETE /financial-reports/<income-statement-id> -> 200, deleteRows called
 *   GET    /financial-reports/<income-statement-id> -> 200, contents returned
 *
 * DELETE is the serious one — a sibling document is destroyed through an
 * endpoint unrelated to it, and the caller gets a success. Same-company only,
 * so this is wrong-object addressing rather than cross-tenant, which is why
 * #1124/#1207's tenancy work did not catch it.
 *
 * One shared predicate rather than three inline copies, deliberately: this
 * codebase's recurring failure is the same rule written out N times and
 * corrected in one place (#984's six controllers, #1007/#1008's ADMIN_ROLES,
 * #972's three unwraps). Three by-id handlers is exactly the N where that
 * starts.
 *
 * Rows predating this fix carry NO documentType (see createFinancialReport —
 * it never stamped one, while the model always did), so an ABSENT value is
 * accepted: refusing it would make every legacy report unreachable through its
 * own endpoints. Only a row explicitly labelled as something else is refused.
 */
const FINANCIAL_REPORT_DOCUMENT_TYPE = 'financial_report';

/**
 * @param {Object} row - the resolved row's data
 * @returns {boolean} true when this row is a financial report (or unlabelled)
 */
const isFinancialReportDocument = (row) => {
  const documentType = row?.documentType;
  if (documentType === undefined || documentType === null || documentType === '') {
    // Legacy row written before the discriminator was stamped.
    return true;
  }
  return documentType === FINANCIAL_REPORT_DOCUMENT_TYPE;
};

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

    // Issue #1613: refuse a sibling document type sharing this table. 404 (not
    // 403) because the row is genuinely not a financial report — the resource
    // this endpoint addresses does not exist at that id.
    if (!isFinancialReportDocument(report)) {
      return res.status(404).json({ error: 'Financial report not found' });
    }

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

    if (hasNegativeAmount(req.body)) {
      return res.status(400).json({ error: NEGATIVE_AMOUNT_ERROR });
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

    // Issue #1613: refuse a sibling document type sharing this table — see
    // isFinancialReportDocument. Checked BEFORE the company check and before
    // any write, so a balance sheet cannot be renamed or destroyed through the
    // financial-report endpoints.
    if (!isFinancialReportDocument(existingData)) {
      return res.status(404).json({ error: 'Financial report not found' });
    }
    // Issue #984: shared decision (see the read handler above).
    if (!isCompanyScopeSatisfied(existingData, req.user)) {
      return res.status(403).json({ error: 'Access denied: report belongs to another company' });
    }

    // Issue #1207: the ownership check above answers "may this caller EDIT
    // this report?" and never "may this caller change which company OWNS it?".
    // Those are different questions, and the check sitting immediately above
    // the write is exactly what made this handler read as complete — so the
    // payload never got a second look. Same shape as #1161/#1162/#1168/#1140/
    // #1145/#894/#1021/#1102.
    //
    // Reassignment is worse than a read leak and self-legitimising: once
    // `companyId` is rewritten, every subsequent isCompanyScopeSatisfied call
    // agrees the attacker owns the report, so there is no later refusal for
    // anyone to notice. The report carries revenue, expenses and free-text
    // notes, and it MOVES rather than being copied — the rightful owner loses
    // it.
    //
    // stripTenancyFields removes the whole COMPANY_ID_ALIASES list rather than
    // just `companyId`, because resourceCompanyId READS any of those
    // spellings, so writing any one of them is enough to retenant a row. It
    // leaves platform roles able to move a record deliberately.
    const safeBody = stripTenancyFields(req.body, req.user);

    // Issue #1603: derive against the STORED row, not the body alone. This was
    // `calculateTotals({ ...safeBody, ... })`, and because updateRows is a
    // read-modify-write merge, a body with no breakdown wrote three zeroes
    // over real figures while the breakdown survived — a rename destroyed the
    // totals and zeroed the company's revenue in analytics. existingData is
    // already in hand from the ownership check above.
    const updateData = deriveTotalsFor(existingData, {
      ...safeBody,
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

    // Issue #1613: refuse a sibling document type sharing this table — see
    // isFinancialReportDocument. Checked BEFORE the company check and before
    // any write, so a balance sheet cannot be renamed or destroyed through the
    // financial-report endpoints.
    if (!isFinancialReportDocument(existingData)) {
      return res.status(404).json({ error: 'Financial report not found' });
    }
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

    // Issue #1124: there was no companyId term in this filter at ALL — not an
    // override to pin, nothing. Any caller holding one of the four gated roles
    // (super_admin, admin, founder, accountant — the last three ordinary
    // customer-facing roles) could search every tenant's financial reports by
    // keyword and read revenue, expenses, net income and free-text `notes`.
    //
    // Worse than the sibling leaks in this file because `notes` is searchable:
    // an attacker does not need to guess ids or periods, they can fish the
    // narrative commentary directly. A one-character query matches broadly.
    //
    // #845 fixed exactly this shape in getAllFinancialReports above and did not
    // reach here — search had no companyId expression for that sweep to notice.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(200).json([]);
    }

    // Issue #2017 (site 3). This sent
    //   { companyId, $or: [{ reportingPeriod: { $regex } }, { reportType: ... },
    //                      { notes: ... }] }
    // and ZeroDB implements neither `$or` nor `$regex`: the local matcher
    // returned nothing and the remote post-filter returned the company's first
    // 100 reports, whatever `q` was. The wire filter is now the tenant term
    // ALONE — companyId still conjoins, it simply has nothing to conjoin with —
    // and the keyword is matched in JS as a literal, case-insensitive
    // substring (which is what the old escaping was approximating).
    //
    // Scan bound: at most KEYWORD_SEARCH_SCAN_LIMIT of the company's reports
    // are read per search (newest first, so a capped scan drops the oldest).
    // The response is a bare array, so a capped scan is reported with the
    // X-Search-Scan-Truncated header rather than a changed body shape.
    const financialReports = await zerodbService.queryTable('financial_reports', {
      filter: { companyId },
      sort: { reportDate: -1 },
      limit: KEYWORD_SEARCH_SCAN_LIMIT
    });

    // Unwrap and enforce exact company equality. This handler previously
    // returned the raw ZeroDB envelope, which is why the post-filter has to
    // unwrap first — see the note on unwrapRows. Tenancy is decided BEFORE
    // the keyword match, so another tenant's row can never be matched in.
    const scanned = unwrapRows(financialReports);
    const reports = filterRowsToCompany(scanned, companyId).filter((r) =>
      rowMatchesKeyword(r, q, ['reportingPeriod', 'reportType', 'notes'])
    );

    if (scanned.length >= KEYWORD_SEARCH_SCAN_LIMIT && typeof res.set === 'function') {
      res.set('X-Search-Scan-Truncated', 'true');
    }

    return res.status(200).json(reports);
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
    const { reportType, year } = req.query;

    // Issue #1124: `if (companyId) filter.companyId = companyId` — both
    // defects in one expression. A supplied companyId was never compared to
    // the caller's own (the #950 override), and an OMITTED one left the filter
    // constrained by nothing but an optional reportType/year, so an ordinary
    // parameterless request aggregated every tenant's revenue, margins and
    // growth into one response (#834/#1033's falsy-fallback). The omitted case
    // is the worse half: it needs no attacker input at all.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      // Same empty-analytics shape the no-reports branch below returns, so a
      // scopeless caller is indistinguishable from one with no data — and
      // emphatically not handed everyone else's.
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

    // Build filter. Unconditional now — the company is resolved server-side
    // and a caller without one was already refused above.
    const filter = { companyId };

    if (reportType) {
      filter.reportType = reportType;
    }

    if (year) {
      const startDate = new Date(`${year}-01-01`).toISOString();
      const endDate = new Date(`${year}-12-31`).toISOString();
      filter.reportDate = { $gte: startDate, $lte: endDate };
    }

    let rawReports = [];
    try {
      rawReports = await zerodbService.queryTable('financial_reports', {
        filter,
        sort: { reportDate: -1 }
      });
    } catch (dbError) {
      // Table may not exist yet - return empty analytics
      if (dbError.message?.includes('not found') || dbError.response?.data?.detail?.includes('not found')) {
        console.warn('financial_reports table not found, returning empty analytics');
        rawReports = [];
      } else {
        throw dbError;
      }
    }

    // Unwrap before filtering and before summing. Both matter: a post-filter
    // on `row.companyId` over WRAPPED rows reads the envelope (no companyId)
    // and drops everything, and `r.totalRevenue` over wrapped rows reads
    // undefined so every figure below collapses to 0 — the #1080 shape.
    const reports = filterRowsToCompany(unwrapRows(rawReports), companyId);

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

    // Add user ID and derive totals for each report. Issue #1603: the third
    // calculateTotals call site — bulk import is the likeliest place for a
    // spreadsheet to carry pre-totalled columns with no line items, so a
    // supplied total is discarded here as on the single create.
    const reportsWithUser = req.body.map(report => deriveTotalsFor({}, {
      ...report,
      // Issue #1613: same stamp on the bulk path — see createFinancialReport.
      documentType: FINANCIAL_REPORT_DOCUMENT_TYPE,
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
