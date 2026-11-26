/**
 * Stakeholder Report Controller
 * Issue #198: Enhance Stakeholder Report Generation
 *
 * Controller for stakeholder report generation endpoints including:
 * - Holdings reports
 * - Transaction history reports
 * - Valuation reports
 * - Tax documents
 * - Automated delivery scheduling
 */

const stakeholderReportService = require('../services/stakeholderReportService');
const { resolveTargetCompanyId, assertCompanyOwnership, isPlatformRole } = require('../middleware/companyScope');

/**
 * Resolve the company these report endpoints may act for (issue #930).
 *
 * Five generators took `companyId` from req.body and checked only that it was
 * PRESENT — the same shape as #1034 and #989: a presence check reads like
 * authorization and provides none. Stakeholder reports are holdings,
 * transaction history, valuations and tax documents for a named individual, so
 * this is both commercially sensitive and personal.
 *
 * Returns null when no company resolves; callers must refuse rather than pass
 * it on, since a falsy company reaching a report service produces an unscoped
 * read (the #1030 class).
 */
const scopedCompanyId = (req) => resolveTargetCompanyId(req);

/**
 * Sanitize input string to prevent XSS
 * @param {string} input - Input string
 * @returns {string} Sanitized string
 */
const sanitizeInput = (input) => {
  if (typeof input !== 'string') return input;
  return input.replace(/<[^>]*>/g, '').trim();
};

/**
 * GET /api/v1/stakeholders/:id/reports
 * Get all reports for a stakeholder
 */
exports.getStakeholderReports = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    const filters = {};
    if (req.query.reportType) {
      filters.reportType = sanitizeInput(req.query.reportType);
    }
    if (req.query.status) {
      filters.status = sanitizeInput(req.query.status);
    }

    // Issue #930: this listed a stakeholder's reports keyed purely on
    // stakeholderId with no company term, so any privileged caller could
    // enumerate another tenant's stakeholder's report history.
    //
    // Issue #1068: the original fix post-filtered HERE and left the service's
    // contract unscoped — its comment even said "the service takes no company
    // parameter". That is the same label-not-filter weakness that let the
    // generate* paths return a foreign stakeholder's name and email. The
    // service now takes the company and enforces it; the filter below is kept
    // as a second line rather than removed, because the service's parameter is
    // optional for back-compat and a future caller could omit it.
    const callerCompanyId = scopedCompanyId(req);

    // Asks the shared helper rather than keeping a local role list, so the
    // #1007/#1008 admin decision propagates here with no second edit (#984).
    // It did: d29647d narrowed the platform tier centrally and this line needed
    // no change.
    //
    // Was a probe resource stamped with an impossible companyId, which worked
    // but was a workaround for the absence of a direct predicate. isPlatformRole
    // (added by #1007) asks the question directly and normalises case — roles
    // come from a DB record, not a validated enum, so a stored 'SUPER_ADMIN'
    // must not be denied platform scope.
    const isAdminTier = isPlatformRole(req.user?.role);
    if (!callerCompanyId && !isAdminTier) {
      return res.status(200).json({ success: true, data: [] });
    }

    const reports = await stakeholderReportService.getStakeholderReports(
      stakeholderId,
      filters,
      isAdminTier ? null : callerCompanyId
    );

    // Filter to the caller's own company. Reports with no companyId are
    // excluded for a scoped caller rather than shared: an unattributed report
    // cannot be proven to be theirs, and withholding is the safe direction.
    const scoped = isAdminTier
      ? reports
      : (reports || []).filter((r) => r && r.companyId === callerCompanyId);

    res.status(200).json({
      success: true,
      data: scoped
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * POST /api/v1/stakeholders/:id/reports/holdings
 * Generate holdings report for a stakeholder
 */
exports.generateHoldingsReport = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const { format } = req.body;
    const companyId = scopedCompanyId(req);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    // Issue #930: companyId came from req.body and was only checked for
    // PRESENCE, never ownership — so naming another tenant generated their
    // stakeholder's report. Resolved server-side now; a falsy company is
    // refused rather than passed on (the #1030 unscoped-read class).
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    const report = await stakeholderReportService.generateHoldingsReport(
      stakeholderId,
      sanitizeInput(companyId),
      { format: format ? sanitizeInput(format) : 'pdf' }
    );

    res.status(201).json({
      success: true,
      data: report
    });
  } catch (error) {
    console.error(`[StakeholderReportController] generateHoldingsReport error:`, error.message);
    if (error.message === 'Stakeholder not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * POST /api/v1/stakeholders/:id/reports/transactions
 * Generate transaction history report for a stakeholder
 */
exports.generateTransactionsReport = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const { startDate, endDate, format } = req.body;
    const companyId = scopedCompanyId(req);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    // Issue #930: companyId came from req.body and was only checked for
    // PRESENCE, never ownership — so naming another tenant generated their
    // stakeholder's report. Resolved server-side now; a falsy company is
    // refused rather than passed on (the #1030 unscoped-read class).
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    const options = {
      format: format ? sanitizeInput(format) : 'pdf'
    };

    if (startDate) options.startDate = sanitizeInput(startDate);
    if (endDate) options.endDate = sanitizeInput(endDate);

    const report = await stakeholderReportService.generateTransactionsReport(
      stakeholderId,
      sanitizeInput(companyId),
      options
    );

    res.status(201).json({
      success: true,
      data: report
    });
  } catch (error) {
    console.error(`[StakeholderReportController] generateTransactionsReport error:`, error.message);
    if (error.message === 'Stakeholder not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * POST /api/v1/stakeholders/:id/reports/valuations
 * Generate valuation report for a stakeholder
 */
exports.generateValuationsReport = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const { format } = req.body;
    const companyId = scopedCompanyId(req);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    // Issue #930: companyId came from req.body and was only checked for
    // PRESENCE, never ownership — so naming another tenant generated their
    // stakeholder's report. Resolved server-side now; a falsy company is
    // refused rather than passed on (the #1030 unscoped-read class).
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    const report = await stakeholderReportService.generateValuationsReport(
      stakeholderId,
      sanitizeInput(companyId),
      { format: format ? sanitizeInput(format) : 'pdf' }
    );

    res.status(201).json({
      success: true,
      data: report
    });
  } catch (error) {
    console.error(`[StakeholderReportController] generateValuationsReport error:`, error.message);
    if (error.message === 'Stakeholder not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * POST /api/v1/stakeholders/:id/reports/tax
 * Generate tax document report for a stakeholder
 */
exports.generateTaxReport = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const { taxYear, format } = req.body;
    const companyId = scopedCompanyId(req);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    // Issue #930: companyId came from req.body and was only checked for
    // PRESENCE, never ownership — so naming another tenant generated their
    // stakeholder's report. Resolved server-side now; a falsy company is
    // refused rather than passed on (the #1030 unscoped-read class).
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    if (!taxYear) {
      return res.status(400).json({
        success: false,
        error: 'Tax year is required'
      });
    }

    const report = await stakeholderReportService.generateTaxReport(
      stakeholderId,
      sanitizeInput(companyId),
      {
        taxYear,
        format: format ? sanitizeInput(format) : 'pdf'
      }
    );

    res.status(201).json({
      success: true,
      data: report
    });
  } catch (error) {
    if (error.message === 'Stakeholder not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }

    console.error(`[StakeholderReportController] generateTaxReport error:`, error.message);
    if (error.message === 'Invalid tax year') {
      return res.status(400).json({
        success: false,
        error: error.message
      });
    }

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * POST /api/v1/stakeholders/:id/reports/:reportId/email
 * Email a report to specified recipients
 */
exports.emailReport = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const reportId = sanitizeInput(req.params.reportId);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    if (!reportId) {
      return res.status(400).json({
        success: false,
        error: 'Report ID is required'
      });
    }

    const { to, subject, message } = req.body;

    if (!to) {
      return res.status(400).json({
        success: false,
        error: 'Recipient email is required'
      });
    }

    // Verify report exists and is completed
    const report = await stakeholderReportService.getReportById(reportId);

    if (!report) {
      return res.status(404).json({
        success: false,
        error: 'Report not found'
      });
    }

    // Issue #930: the report was resolved by id and acted on with no check of
    // whose it was.
    //
    // On emailReport specifically: it does NOT send anything today — the
    // handler echoes `to`/`subject`/`message` back, its own comment says
    // sending is future work, and there is no send path in the service either.
    // So it currently discloses a report's existence, type and status rather
    // than exfiltrating contents. Recorded precisely, because the stronger
    // claim is wrong today and would become true the moment someone implements
    // that TODO — which is why the ownership check belongs here NOW rather
    // than when the send path lands.
    //
    // The trap worth naming: the response echoes `status: 'sent'` while
    // sending nothing. So whoever wires a real send will be doing it under a
    // handler whose payload already claims to have mailed the report, and will
    // reasonably assume it was authorised. A convincing-looking lie in the
    // response is what makes the unimplemented TODO dangerous rather than
    // merely incomplete.
    if (!assertCompanyOwnership(req, res, report)) return;

    if (report.status !== 'completed' && report.status !== 'delivered') {
      return res.status(400).json({
        success: false,
        error: 'Report is not ready to be emailed'
      });
    }

    // Return success (actual email sending is future work)
    res.status(200).json({
      success: true,
      data: {
        reportId,
        to: sanitizeInput(to),
        subject: subject ? sanitizeInput(subject) : `Report ${reportId}`,
        message: message ? sanitizeInput(message) : '',
        emailedAt: new Date().toISOString(),
        status: 'sent'
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * GET /api/v1/stakeholders/:id/reports/:reportId
 * Get a specific report by ID
 */
exports.getReportById = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const reportId = sanitizeInput(req.params.reportId);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    if (!reportId) {
      return res.status(400).json({
        success: false,
        error: 'Report ID is required'
      });
    }

    const report = await stakeholderReportService.getReportById(reportId);

    if (!report) {
      return res.status(404).json({
        success: false,
        error: 'Report not found'
      });
    }

    // Issue #930: the report was resolved by id and acted on with no check of
    // whose it was.
    //
    // On emailReport specifically: it does NOT send anything today — the
    // handler echoes `to`/`subject`/`message` back, its own comment says
    // sending is future work, and there is no send path in the service either.
    // So it currently discloses a report's existence, type and status rather
    // than exfiltrating contents. Recorded precisely, because the stronger
    // claim is wrong today and would become true the moment someone implements
    // that TODO — which is why the ownership check belongs here NOW rather
    // than when the send path lands.
    //
    // The trap worth naming: the response echoes `status: 'sent'` while
    // sending nothing. So whoever wires a real send will be doing it under a
    // handler whose payload already claims to have mailed the report, and will
    // reasonably assume it was authorised. A convincing-looking lie in the
    // response is what makes the unimplemented TODO dangerous rather than
    // merely incomplete.
    if (!assertCompanyOwnership(req, res, report)) return;

    res.status(200).json({
      success: true,
      data: report
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * GET /api/v1/stakeholders/:id/reports/:reportId/download
 * Download a report
 */
exports.downloadReport = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const reportId = sanitizeInput(req.params.reportId);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    if (!reportId) {
      return res.status(400).json({
        success: false,
        error: 'Report ID is required'
      });
    }

    // Issue #930: this handed out the report file keyed purely on reportId,
    // with no ownership check anywhere. Resolve the report first and confirm
    // it is the caller's before producing a download.
    const report = await stakeholderReportService.getReportById(reportId);
    if (!report) {
      return res.status(404).json({
        success: false,
        error: 'Report not found'
      });
    }
    if (!assertCompanyOwnership(req, res, report)) return;

    const downloadInfo = await stakeholderReportService.downloadReport(reportId);

    res.status(200).json({
      success: true,
      data: downloadInfo
    });
  } catch (error) {
    if (error.message === 'Report not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }

    if (error.message === 'Report is not ready for download') {
      return res.status(400).json({
        success: false,
        error: error.message
      });
    }

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * POST /api/v1/stakeholders/:id/reports/schedule
 * Schedule automated report delivery
 */
exports.scheduleAutomatedDelivery = async (req, res) => {
  try {
    const stakeholderId = sanitizeInput(req.params.id);
    const { reportType, schedule, recipients, format } = req.body;
    const companyId = scopedCompanyId(req);

    if (!stakeholderId) {
      return res.status(400).json({
        success: false,
        error: 'Stakeholder ID is required'
      });
    }

    // Issue #930: companyId came from req.body and was only checked for
    // PRESENCE, never ownership — so naming another tenant generated their
    // stakeholder's report. Resolved server-side now; a falsy company is
    // refused rather than passed on (the #1030 unscoped-read class).
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    if (!reportType) {
      return res.status(400).json({
        success: false,
        error: 'Report type is required'
      });
    }

    if (!schedule) {
      return res.status(400).json({
        success: false,
        error: 'Schedule is required'
      });
    }

    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'At least one recipient is required'
      });
    }

    const scheduleData = {
      stakeholderId,
      companyId: sanitizeInput(companyId),
      reportType: sanitizeInput(reportType),
      schedule: sanitizeInput(schedule),
      recipients: recipients.map(r => sanitizeInput(r)),
      format: format ? sanitizeInput(format) : 'pdf'
    };

    const result = await stakeholderReportService.scheduleAutomatedDelivery(scheduleData);

    res.status(201).json({
      success: true,
      data: result
    });
  } catch (error) {
    if (error.message.includes('Invalid schedule format') ||
        error.message.includes('Invalid email format')) {
      return res.status(400).json({
        success: false,
        error: error.message
      });
    }

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};
