'use strict';

/**
 * 83(b) Election Compliance Routes
 * Issue #667: 83(b) deadline tracking and automated email reminders
 *
 * Endpoints:
 *   GET  /83b-status?companyId=xxx  — returns all grants with 83(b) deadline info
 *   POST /83b-filed                 — marks a grant's 83(b) election as filed
 *   POST /83b-remind                — manually triggers a reminder email
 */

const express = require('express');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const eightythreeBService = require('../../services/eightythreeBService');

const router = express.Router();

// All routes require authentication
router.use(authenticateToken);

const ALLOWED_ROLES = ['super_admin', 'admin', 'founder', 'manager', 'service_provider'];

const { isCompanyScopeSatisfied, ADMIN_ROLES } = require('../../middleware/companyScope');

const isAdminRole = (role) => ADMIN_ROLES.has(String(role || '').toLowerCase());

/**
 * Issue #900: all three 83(b) endpoints trusted a caller-supplied id with no
 * ownership check. /83b-status took companyId straight from the query, and the
 * two POSTs took a grantId straight from the body — the service then looked the
 * grant up by id alone, with no companyId constraint anywhere in the chain.
 *
 * The role gate admits founder, manager and service_provider, so any of them at
 * Company A could read Company B's full 83(b) deadline status (every grant,
 * every stakeholder, filing state), mark another company's election as filed —
 * a compliance-record write with real tax consequences — or trigger a reminder
 * EMAIL to another company's stakeholder, which is an externally-visible side
 * effect, not just a data read.
 *
 * resolveCompanyScope pins a non-admin to their own company regardless of what
 * they asked for. assertGrantCompany resolves the grant and confirms it belongs
 * to the caller, answering 404 so grant ids cannot be probed.
 */
function resolveCompanyScope(req, requestedCompanyId) {
  if (isAdminRole(req.user?.role)) {
    return requestedCompanyId || req.user?.companyId || null;
  }
  return req.user?.companyId || null;
}

async function assertGrantCompany(req, res, grantId) {
  if (isAdminRole(req.user?.role)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ success: false, message: 'Access denied: no company scope' });
    return false;
  }

  const databaseAdapter = require('../../services/databaseAdapter');
  let grant = await databaseAdapter.findOne('EquityGrant', { _id: grantId });
  if (!grant) grant = await databaseAdapter.findOne('EquityGrant', { row_id: grantId });
  if (!grant) {
    res.status(404).json({ success: false, message: 'Equity grant not found' });
    return false;
  }

  // Issue #984: shared decision; the old inline form allowed a falsy grant
  // companyId through, which matters here because /83b-remind SENDS EMAIL
  // against the resolved grant.
  if (!isCompanyScopeSatisfied(grant, req.user)) {
    res.status(404).json({ success: false, message: 'Equity grant not found' });
    return false;
  }

  return true;
}

/**
 * GET /83b-status?companyId=xxx
 * Returns all equity grants with their 83(b) deadline status.
 */
router.get('/83b-status', hasRole(ALLOWED_ROLES), async (req, res) => {
  try {
    // Issue #900: a non-admin is pinned to their own company regardless of the
    // companyId they asked for; previously the query param was used verbatim.
    const companyId = resolveCompanyScope(req, req.query.companyId);

    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: 'companyId query parameter is required',
      });
    }

    const statuses = await eightythreeBService.get83bStatus(companyId);

    return res.status(200).json({
      success: true,
      companyId,
      count: statuses.length,
      grants: statuses,
    });
  } catch (error) {
    console.error('[83b] GET /83b-status error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve 83(b) status',
      error: error.message,
    });
  }
});

/**
 * POST /83b-filed
 * Marks an equity grant's 83(b) election as filed.
 * Body: { grantId: string }
 */
router.post('/83b-filed', hasRole(ALLOWED_ROLES), async (req, res) => {
  try {
    const { grantId } = req.body;

    if (!grantId) {
      return res.status(400).json({
        success: false,
        message: 'grantId is required in request body',
      });
    }

    // Issue #900: a compliance-record WRITE — confirm the grant is the caller's
    // before marking another company's 83(b) election as filed.
    if (!await assertGrantCompany(req, res, grantId)) return undefined;

    const result = await eightythreeBService.mark83bFiled(grantId);

    return res.status(200).json({
      success: true,
      message: '83(b) election marked as filed',
      grant: result,
    });
  } catch (error) {
    console.error('[83b] POST /83b-filed error:', error.message);

    if (error.message === 'Equity grant not found') {
      return res.status(404).json({
        success: false,
        message: 'Equity grant not found',
      });
    }

    return res.status(500).json({
      success: false,
      message: 'Failed to mark 83(b) as filed',
      error: error.message,
    });
  }
});

/**
 * POST /83b-remind
 * Manually triggers a reminder email for a specific grant/stakeholder.
 * Body: { stakeholderId: string, grantId: string }
 */
router.post('/83b-remind', hasRole(ALLOWED_ROLES), async (req, res) => {
  try {
    const { stakeholderId, grantId } = req.body;

    if (!stakeholderId || !grantId) {
      return res.status(400).json({
        success: false,
        message: 'stakeholderId and grantId are required in request body',
      });
    }

    // Issue #900: this SENDS AN EMAIL to the stakeholder — an externally
    // visible side effect on another company's person if left unchecked.
    if (!await assertGrantCompany(req, res, grantId)) return undefined;

    const result = await eightythreeBService.sendManualReminder(stakeholderId, grantId);

    return res.status(200).json({
      success: true,
      message: 'Reminder email sent successfully',
      email: result.email,
      daysRemaining: result.daysRemaining,
    });
  } catch (error) {
    console.error('[83b] POST /83b-remind error:', error.message);

    const notFoundMessages = [
      'Equity grant not found',
      'Stakeholder not found',
      'Stakeholder has no email address',
      'Grant has no grant date',
    ];

    if (notFoundMessages.includes(error.message)) {
      const statusCode = error.message.includes('not found') ? 404 : 400;
      return res.status(statusCode).json({
        success: false,
        message: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message: 'Failed to send reminder',
      error: error.message,
    });
  }
});

module.exports = router;
