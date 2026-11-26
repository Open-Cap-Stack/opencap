/**
 * Security Audit Routes
 * 
 * [Feature] OCAE-306: Implement security audit logging
 * 
 * This module provides API endpoints for viewing and managing security audit logs.
 * Access is restricted to administrators and security personnel.
 */

const express = require('express');
const router = express.Router();
const SecurityAudit = require('../../models/SecurityAudit');
const { securityLogger } = require('../../middleware/securityAuditLogger');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const { csvRow } = require('../../utils/csvSafe');

// Apply authentication to all routes
router.use(authenticateToken);

// Apply admin/security role requirement to all routes
router.use(hasRole(['admin', 'security_analyst']));

/**
 * Issue #1238 / #1044 — these routes had no company filtering at all (grep: 0
 * occurrences of companyId in this file), and they are gated at
 * hasRole(['admin','security_analyst']) where `admin` is a PER-COMPANY role
 * post-#1007.
 *
 * That was harmless only because the table was permanently empty: nothing in
 * the codebase ever created a SecurityAudit row (#1238). Now that the logger
 * persists events, these same unscoped reads would expose every company's
 * userEmail, userRole, IP, URL and session id to any one company's admin — so
 * the write-side fix and this scoping must ship together. Either alone is
 * wrong: the write alone creates the leak, and the scoping alone scopes a
 * query that returns nothing.
 *
 * Three-state contract, per #916:
 *   concrete id -> confine to that company
 *   undefined   -> deliberately platform-wide
 *   null        -> refused
 *
 * security_analyst is a platform security role rather than a tenant role, so
 * it keeps cross-company visibility — that is the point of the job. A plain
 * `admin` is confined to their own company.
 */
const PLATFORM_AUDIT_ROLES = new Set(['super_admin', 'superadmin', 'security_analyst']);

const auditReadScope = (req) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (PLATFORM_AUDIT_ROLES.has(role)) return undefined;
  return req.resolvedCompanyId || req.user?.companyId || null;
};

/**
 * Applies the scope to a filter. Returns null when the caller has no company
 * to resolve to, so the handler refuses rather than querying unfiltered — the
 * #1146 shape, where an absent filter value matched everything.
 */
const applyAuditScope = (filter, req) => {
  const scope = auditReadScope(req);
  if (scope === undefined) return filter;
  if (!scope) return null;
  return { ...filter, companyId: scope };
};

const SCOPE_REFUSED = {
  success: false,
  error: 'Company scope is required to read security audit logs'
};

/**
 * @swagger
 * /api/v1/security-audits:
 *   get:
 *     tags: [Security Audits]
 *     summary: Get security audit logs
 *     description: Retrieve security audit logs with filtering and pagination
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: eventType
 *         schema:
 *           type: string
 *         description: Filter by event type
 *       - in: query
 *         name: level
 *         schema:
 *           type: string
 *           enum: [low, medium, high, critical]
 *         description: Filter by security level
 *       - in: query
 *         name: userId
 *         schema:
 *           type: string
 *         description: Filter by user ID
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 7
 *         description: Number of days to look back
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *         description: Items per page
 *       - in: query
 *         name: reviewed
 *         schema:
 *           type: boolean
 *         description: Filter by review status
 *     responses:
 *       200:
 *         description: Security audit logs retrieved successfully
 *       403:
 *         description: Access denied
 */
router.get('/', async (req, res) => {
  try {
    const {
      eventType,
      level,
      userId,
      days = 7,
      page = 1,
      limit = 50,
      reviewed
    } = req.query;

    // Build filter query
    const filter = {};
    
    // Date filter
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - parseInt(days));
    filter.timestamp = { $gte: cutoff };

    // Add optional filters
    if (eventType) filter.eventType = eventType;
    if (level) filter.level = level;
    if (userId) filter['userContext.userId'] = userId;
    if (reviewed !== undefined) filter.reviewed = reviewed === 'true';

    // Issue #1238/#1044: confine to the caller's company unless they hold a
    // platform security role.
    const scopedFilter = applyAuditScope(filter, req);
    if (!scopedFilter) return res.status(403).json(SCOPE_REFUSED);

    // Calculate pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Execute query
    const [logs, total] = await Promise.all([
      SecurityAudit.find(scopedFilter, { sort: { timestamp: -1 }, skip, limit: parseInt(limit) }),
      SecurityAudit.countDocuments(scopedFilter)
    ]);

    // Log this access
    securityLogger.logAuditEvent(
      'data.access',
      {
        action: 'security_audit_logs_accessed',
        filters: filter,
        resultCount: logs.length
      },
      req
    );

    res.json({
      logs,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });

  } catch (error) {
    console.error('Error fetching security audit logs:', error);
    res.status(500).json({ error: 'Failed to fetch security audit logs' });
  }
});

/**
 * @swagger
 * /api/v1/security-audits/summary:
 *   get:
 *     tags: [Security Audits]
 *     summary: Get security audit summary
 *     description: Get aggregated statistics of security events
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 7
 *         description: Number of days to analyze
 *     responses:
 *       200:
 *         description: Security audit summary retrieved successfully
 */
router.get('/summary', async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7;

    // Issue #1238/#1044: without this, a per-company admin saw platform-wide
    // event counts — disclosing other tenants' activity volume and which
    // security events they generate, even though no individual row is shown.
    const scope = auditReadScope(req);
    if (scope === null) return res.status(403).json(SCOPE_REFUSED);

    const [summary, suspicious, unreviewed] = await Promise.all([
      SecurityAudit.getSecuritySummary(days, scope),
      SecurityAudit.getSuspiciousActivity(1, scope), // Last 24 hours
      SecurityAudit.getUnreviewedCritical(scope)
    ]);

    res.json({
      period: `${days} days`,
      summary,
      recentSuspiciousActivity: suspicious.slice(0, 10),
      unreviewedCriticalEvents: unreviewed.slice(0, 5),
      stats: {
        totalSuspicious: suspicious.length,
        totalUnreviewedCritical: unreviewed.length
      }
    });

  } catch (error) {
    console.error('Error generating security audit summary:', error);
    res.status(500).json({ error: 'Failed to generate security audit summary' });
  }
});

/**
 * @swagger
 * /api/v1/security-audits/suspicious:
 *   get:
 *     tags: [Security Audits]
 *     summary: Get suspicious activity
 *     description: Retrieve recent suspicious security events
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Number of days to look back
 *     responses:
 *       200:
 *         description: Suspicious activities retrieved successfully
 */
router.get('/suspicious', async (req, res) => {
  try {
    // Issue #1238/#1044: confine the aggregate to the caller's company unless
    // they hold a platform security role.
    const scope = auditReadScope(req);
    if (scope === null) return res.status(403).json(SCOPE_REFUSED);

    const days = parseInt(req.query.days) || 1;
    const suspicious = await SecurityAudit.getSuspiciousActivity(days, scope);

    res.json({
      period: `${days} days`,
      events: suspicious
    });

  } catch (error) {
    console.error('Error fetching suspicious activity:', error);
    res.status(500).json({ error: 'Failed to fetch suspicious activity' });
  }
});

/**
 * @swagger
 * /api/v1/security-audits/{id}/review:
 *   patch:
 *     tags: [Security Audits]
 *     summary: Mark audit log as reviewed
 *     description: Mark a security audit log entry as reviewed
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Audit log ID
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               notes:
 *                 type: string
 *                 description: Review notes
 *     responses:
 *       200:
 *         description: Audit log marked as reviewed
 *       404:
 *         description: Audit log not found
 */
router.patch('/:id/review', async (req, res) => {
  try {
    const { id } = req.params;
    const { notes } = req.body;

    const auditLog = await SecurityAudit.findById(id);
    if (!auditLog) {
      return res.status(404).json({ error: 'Audit log not found' });
    }

    // Issue #1238/#1044: a by-ID fetch cannot be covered by a filter, so the
    // ownership check happens here. 404 rather than 403, so audit-log ids
    // cannot be probed. Platform security roles (scope undefined) pass through,
    // and a row with no company is refused to tenants per #970.
    const scope = auditReadScope(req);
    if (scope !== undefined && auditLog.companyId !== scope) {
      return res.status(404).json({ error: 'Audit log not found' });
    }

    await SecurityAudit.updateOne(
      { _id: auditLog._id },
      { reviewed: true, reviewedBy: req.user?.userId, reviewedAt: new Date().toISOString(), ...(notes ? { notes } : {}) }
    );

    // Log this review action
    securityLogger.logAuditEvent(
      'admin.action',
      {
        action: 'security_audit_reviewed',
        auditLogId: id,
        reviewNotes: notes ? 'provided' : 'none'
      },
      req
    );

    // Re-fetch to return updated data
    const updatedLog = await SecurityAudit.findById(id);
    res.json({
      message: 'Audit log marked as reviewed',
      auditLog: updatedLog || auditLog
    });

  } catch (error) {
    console.error('Error reviewing audit log:', error);
    res.status(500).json({ error: 'Failed to review audit log' });
  }
});

/**
 * @swagger
 * /api/v1/security-audits/user/{userId}:
 *   get:
 *     tags: [Security Audits]
 *     summary: Get user-specific audit logs
 *     description: Retrieve security audit logs for a specific user
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 30
 *         description: Number of days to look back
 *     responses:
 *       200:
 *         description: User audit logs retrieved successfully
 */
router.get('/user/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const days = parseInt(req.query.days) || 30;

    // Issue #1238/#1044: confine the aggregate to the caller's company unless
    // they hold a platform security role.
    const scope = auditReadScope(req);
    if (scope === null) return res.status(403).json(SCOPE_REFUSED);

    const logs = await SecurityAudit.findByUser(userId, days, scope);

    // Log this access
    securityLogger.logAuditEvent(
      'data.access',
      {
        action: 'user_audit_logs_accessed',
        targetUserId: userId,
        days,
        resultCount: logs.length
      },
      req
    );

    res.json({
      userId,
      period: `${days} days`,
      logs
    });

  } catch (error) {
    console.error('Error fetching user audit logs:', error);
    res.status(500).json({ error: 'Failed to fetch user audit logs' });
  }
});

/**
 * @swagger
 * /api/v1/security-audits/export:
 *   get:
 *     tags: [Security Audits]
 *     summary: Export audit logs
 *     description: Export security audit logs in CSV format
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 30
 *         description: Number of days to export
 *       - in: query
 *         name: level
 *         schema:
 *           type: string
 *         description: Filter by security level
 *     responses:
 *       200:
 *         description: Audit logs exported successfully
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 */
router.get('/export', async (req, res) => {
  try {
    const { days = 30, level } = req.query;

    // Build filter
    const filter = {};
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - parseInt(days));
    filter.timestamp = { $gte: cutoff };
    
    if (level) filter.level = level;

    // Issue #1238/#1044: the highest-volume path here — up to 10000 rows of
    // user emails, IPs and URLs in a downloadable artifact.
    const scopedFilter = applyAuditScope(filter, req);
    if (!scopedFilter) return res.status(403).json(SCOPE_REFUSED);

    const logs = await SecurityAudit.find(scopedFilter, { sort: { timestamp: -1 }, limit: 10000 });

    // Log this export
    securityLogger.logAuditEvent(
      'data.export_request',
      {
        action: 'security_audit_export',
        exportType: 'csv',
        recordCount: logs.length,
        filters: filter
      },
      req
    );

    // Convert to CSV
    const csvHeaders = [
      'Event ID',
      'Timestamp',
      'Event Type',
      'Level',
      'User ID',
      'User Email',
      'IP Address',
      'Method',
      'URL',
      'Details'
    ];

    // #1268: this previously hand-rolled its escaping as `"${field}"` — which
    // left a value containing a `"` able to break out of its own field (no
    // doubling), pre-doubled `details` so it was escaped twice, and applied no
    // formula guard at all. A `userEmail` or request `url` is attacker-settable
    // and this export is explicitly downloaded and opened by an operator, so
    // route every cell through the shared helper instead.
    const csvRows = logs.map(log => csvRow([
      log.eventId,
      log.timestamp.toISOString(),
      log.eventType,
      log.level,
      log.userContext.userId || '',
      log.userContext.userEmail || '',
      log.requestContext.ip || '',
      log.requestContext.method || '',
      log.requestContext.url || '',
      JSON.stringify(log.details)
    ]));

    const csvContent = [csvRow(csvHeaders), ...csvRows].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="security-audit-${Date.now()}.csv"`);
    res.send(csvContent);

  } catch (error) {
    console.error('Error exporting audit logs:', error);
    res.status(500).json({ error: 'Failed to export audit logs' });
  }
});

module.exports = router;