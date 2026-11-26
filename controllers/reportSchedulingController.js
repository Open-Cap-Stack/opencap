/**
 * Report Scheduling Controller
 * Issue #112: Create Report Scheduling System
 *
 * REST API controller for managing scheduled reports
 */

const ReportSchedulingService = require('../services/reportSchedulingService');


// Issues #988 / #989: companyId arrived from the client and was never compared
// against req.user.companyId. The route gate only proves the caller holds a
// privileged role at SOME company. resolveTargetCompanyId honours an override
// only for admin/super_admin; everyone else is pinned to their JWT company,
// and a non-admin with no resolvable company gets nothing rather than
// everything (the #834 falsy-fallback shape).
const { resolveTargetCompanyId,
  PLATFORM_ROLES,
  isPlatformRole,
} = require('../middleware/companyScope');

/**
 * Issue #1137: which company's schedules may this caller act on?
 *
 * Returns null for a platform caller (cross-company access preserved) or the
 * caller's own companyId. Returns DENY_SCOPE for a non-platform caller with no
 * company at all — passing undefined down would be read by the service as
 * "platform caller" and silently skip the check, which is #1030's lesson:
 * pinning the company and refusing a falsy company are two separate
 * requirements.
 */
const DENY_SCOPE = Symbol('deny-scope');

const resolveScheduleScope = (req) => {
  if (isPlatformRole(req.user?.role)) return null;
  return req.user?.companyId || DENY_SCOPE;
};
// Issue #1007/#1008: this file used to define its own
// `SCOPE_ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const SCOPE_ADMIN_ROLES = PLATFORM_ROLES;
const isScopeAdmin = (req) =>
  SCOPE_ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Create a new scheduled report
 * POST /api/v1/reports/schedules
 */
const createSchedule = async (req, res) => {
  try {
    // Issue #1183: req.body went straight through with NO companyId pinning —
    // not even the broken `req.body.companyId || null` pattern that #988 swept,
    // just nothing. So whatever company the client named became the schedule's
    // own, and a scheduled report is a RECURRING deliverable: the cross-tenant
    // target is written once and then mails that company's report on a cron
    // thereafter. Same deferred-parameter shape as #1194's trigger recipients.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    // Applied AFTER the spread so it wins. Resolving and then spreading the
    // request over it is how #1041 went wrong — worse than not resolving,
    // because the handler then reads as fixed.
    const payload = { ...req.body, companyId: resolvedCompanyId };
    delete payload._id;
    delete payload.row_id;

    const schedule = await ReportSchedulingService.createSchedule(payload);
    res.status(201).json({
      success: true,
      data: schedule,
      message: 'Report schedule created successfully'
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get all schedules for a company
 * GET /api/v1/reports/schedules
 */
const getSchedules = async (req, res) => {
  try {
    // Issue #1183: companyId came from req.query and was checked only for
    // PRESENCE — a presence check reads like authorization and provides none
    // (#1034/#989's shape). Naming another tenant listed their scheduled
    // reports, including recipient lists.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        error: 'companyId is required'
      });
    }

    const filters = {};
    if (req.query.status) {
      filters.status = req.query.status;
    }

    const schedules = await ReportSchedulingService.getSchedulesByCompany(companyId, filters);
    res.status(200).json({
      success: true,
      data: schedules,
      count: schedules.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get a single schedule by ID
 * GET /api/v1/reports/schedules/:scheduleId
 */
const getScheduleById = async (req, res) => {
  try {
    const { scheduleId } = req.params;

    const scope = resolveScheduleScope(req);
    if (scope === DENY_SCOPE) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }

    const schedule = await ReportSchedulingService.getScheduleById(scheduleId, scope);

    if (!schedule) {
      return res.status(404).json({
        success: false,
        error: 'Schedule not found'
      });
    }

    res.status(200).json({
      success: true,
      data: schedule
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Update a schedule
 * PUT /api/v1/reports/schedules/:scheduleId
 */
const updateSchedule = async (req, res) => {
  try {
    const { scheduleId } = req.params;

    const scope = resolveScheduleScope(req);
    if (scope === DENY_SCOPE) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }

    const schedule = await ReportSchedulingService.updateSchedule(scheduleId, req.body, scope);

    res.status(200).json({
      success: true,
      data: schedule,
      message: 'Schedule updated successfully'
    });
  } catch (error) {
    if (error.message === 'Schedule not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Delete a schedule
 * DELETE /api/v1/reports/schedules/:scheduleId
 */
const deleteSchedule = async (req, res) => {
  try {
    const { scheduleId } = req.params;

    const scope = resolveScheduleScope(req);
    if (scope === DENY_SCOPE) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }

    await ReportSchedulingService.deleteSchedule(scheduleId, scope);

    res.status(200).json({
      success: true,
      message: 'Schedule deleted successfully'
    });
  } catch (error) {
    if (error.message === 'Schedule not found') {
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
 * Pause a schedule
 * POST /api/v1/reports/schedules/:scheduleId/pause
 */
const pauseSchedule = async (req, res) => {
  try {
    const { scheduleId } = req.params;
    const scope = resolveScheduleScope(req);
    if (scope === DENY_SCOPE) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }

    const schedule = await ReportSchedulingService.pauseSchedule(scheduleId, scope);

    res.status(200).json({
      success: true,
      data: schedule,
      message: 'Schedule paused successfully'
    });
  } catch (error) {
    if (error.message === 'Schedule not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Resume a paused schedule
 * POST /api/v1/reports/schedules/:scheduleId/resume
 */
const resumeSchedule = async (req, res) => {
  try {
    const { scheduleId } = req.params;
    const scope = resolveScheduleScope(req);
    if (scope === DENY_SCOPE) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }

    const schedule = await ReportSchedulingService.resumeSchedule(scheduleId, scope);

    res.status(200).json({
      success: true,
      data: schedule,
      message: 'Schedule resumed successfully'
    });
  } catch (error) {
    if (error.message === 'Schedule not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Run a scheduled report manually
 * POST /api/v1/reports/schedules/:scheduleId/run
 */
const runSchedule = async (req, res) => {
  try {
    const { scheduleId } = req.params;
    const scope = resolveScheduleScope(req);
    if (scope === DENY_SCOPE) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }

    const execution = await ReportSchedulingService.runScheduledReport(scheduleId, scope);

    res.status(200).json({
      success: true,
      data: execution,
      message: 'Report execution started'
    });
  } catch (error) {
    if (error.message === 'Schedule not found') {
      return res.status(404).json({
        success: false,
        error: error.message
      });
    }
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get execution history for a schedule
 * GET /api/v1/reports/schedules/:scheduleId/history
 */
const getExecutionHistory = async (req, res) => {
  try {
    const { scheduleId } = req.params;
    const options = {
      limit: req.query.limit ? parseInt(req.query.limit, 10) : 50,
      status: req.query.status
    };

    const scope = resolveScheduleScope(req);
    if (scope === DENY_SCOPE) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }

    const history = await ReportSchedulingService.getExecutionHistory(scheduleId, options, scope);

    res.status(200).json({
      success: true,
      data: history,
      count: history.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Get upcoming reports
 * GET /api/v1/reports/upcoming
 */
const getUpcomingReports = async (req, res) => {
  try {
    const minutes = req.query.minutes ? parseInt(req.query.minutes, 10) : 60;

    // Issue #988: this was `req.query.companyId || null`, and the service
    // treats null as EVERY company — so omitting the param returned
    // platform-wide upcoming reports and supplying another company's returned
    // theirs.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId && !isScopeAdmin(req)) {
      return res.status(200).json({ success: true, data: [], count: 0 });
    }

    const reports = await ReportSchedulingService.getUpcomingReports(minutes, companyId);

    res.status(200).json({
      success: true,
      data: reports,
      count: reports.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Validate a cron expression
 * POST /api/v1/reports/validate-cron
 */
const validateCron = async (req, res) => {
  try {
    const { expression, timezone } = req.body;

    if (!expression) {
      return res.status(400).json({
        success: false,
        error: 'expression is required'
      });
    }

    const isValid = ReportSchedulingService.validateCronExpression(expression);

    if (!isValid) {
      return res.status(200).json({
        success: true,
        data: {
          valid: false,
          message: 'Invalid cron expression'
        }
      });
    }

    const nextRun = ReportSchedulingService.calculateNextRunTime(expression, timezone || 'UTC');

    res.status(200).json({
      success: true,
      data: {
        valid: true,
        expression,
        nextRun
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

module.exports = {
  createSchedule,
  getSchedules,
  getScheduleById,
  updateSchedule,
  deleteSchedule,
  pauseSchedule,
  resumeSchedule,
  runSchedule,
  getExecutionHistory,
  getUpcomingReports,
  validateCron
};
