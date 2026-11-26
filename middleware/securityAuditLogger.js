/**
 * OpenCap Security Audit Logging Middleware
 * 
 * [Feature] OCAE-306: Implement security audit logging
 * 
 * This module provides comprehensive security event logging for compliance,
 * threat detection, and security monitoring across the OpenCap platform.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Issue #1238 — this logger and the SecurityAudit model were two disconnected
 * halves of one feature. The logger captured the events but wrote them only to
 * files (and in production to /tmp/opencap-logs, wiped on every container
 * restart); the model had a full schema, a validator, and several read
 * endpoints built on it, but nothing in the codebase ever created a row. So
 * the audit trail was ephemeral at best and the admin-facing queries returned
 * empty regardless of what actually happened.
 *
 * The two taxonomies match exactly — all 17 SECURITY_EVENTS values are in the
 * model's EVENT_TYPES enum, and the severity levels match too. These were
 * designed to connect and never wired up.
 *
 * Persistence is deliberately BEST-EFFORT and additive: the file/console
 * output is unchanged, and a database failure must never propagate into the
 * request being audited. An audit write that can break a login is worse than
 * a missing audit row.
 *
 * Loaded lazily inside the write path rather than at module scope, because
 * this middleware is required from app.js very early and the model pulls in
 * the ZeroDB client.
 */
let SecurityAuditModel;
const getSecurityAuditModel = () => {
  if (SecurityAuditModel === undefined) {
    try {
      SecurityAuditModel = require('../models/SecurityAudit');
    } catch (error) {
      console.warn('SecurityAudit model unavailable, audit rows will not persist:', error.message);
      SecurityAuditModel = null;
    }
  }
  return SecurityAuditModel;
};

// Security event types
const SECURITY_EVENTS = {
  AUTH_LOGIN_SUCCESS: 'auth.login.success',
  AUTH_LOGIN_FAILURE: 'auth.login.failure',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_TOKEN_REFRESH: 'auth.token.refresh',
  AUTH_TOKEN_INVALID: 'auth.token.invalid',
  AUTH_PASSWORD_RESET: 'auth.password.reset',
  AUTH_UNAUTHORIZED_ACCESS: 'auth.unauthorized',
  DATA_ACCESS: 'data.access',
  DATA_MODIFICATION: 'data.modification',
  DATA_DELETION: 'data.deletion',
  ADMIN_ACTION: 'admin.action',
  RBAC_PERMISSION_DENIED: 'rbac.permission_denied',
  RATE_LIMIT_EXCEEDED: 'security.rate_limit_exceeded',
  SUSPICIOUS_ACTIVITY: 'security.suspicious_activity',
  FILE_UPLOAD: 'data.file_upload',
  EXPORT_REQUEST: 'data.export_request',
  CONFIGURATION_CHANGE: 'admin.config_change'
};

// Security levels
const SECURITY_LEVELS = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical'
};

class SecurityAuditLogger {
  constructor() {
    this.setupLogDirectories();
    this.initializeLogger();
  }

  setupLogDirectories() {
    // In production environments, use /tmp for logs or disable file logging
    const isProduction = process.env.NODE_ENV === 'production';
    const baseDir = isProduction ? '/tmp/opencap-logs' : path.join(__dirname, '../logs');
    
    this.securityLogDir = path.join(baseDir, 'security');
    this.auditLogDir = path.join(baseDir, 'audit');
    this.loggingEnabled = true;
    
    // Create directories if they don't exist and we have permissions
    try {
      [baseDir, this.securityLogDir, this.auditLogDir].forEach(dir => {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      });
    } catch (error) {
      console.warn('Unable to create log directories, disabling file logging:', error.message);
      this.loggingEnabled = false;
      
      // In production, we'll log to console only
      if (isProduction) {
        console.log('Security audit logging will use console output only in production');
      }
    }
  }

  initializeLogger() {
    if (this.loggingEnabled) {
      const date = new Date().toISOString().split('T')[0];
      this.securityLogFile = path.join(this.securityLogDir, `security-${date}.log`);
      this.auditLogFile = path.join(this.auditLogDir, `audit-${date}.log`);
    }
  }

  /**
   * Generate a unique event ID for tracking
   */
  generateEventId() {
    return crypto.randomBytes(16).toString('hex');
  }

  /**
   * Create structured security log entry
   */
  createLogEntry(eventType, level, details, req) {
    const timestamp = new Date().toISOString();
    const eventId = this.generateEventId();
    
    // Extract user context
    // Issue #1238: this read `req.user?.id` only. No req.user assignment in
    // middleware/authMiddleware.js ever sets `id` — all four sites set
    // `userId` and `_id` (:193, :218, :240) — so EVERY security event ever
    // logged recorded 'anonymous', including for fully authenticated users.
    // The audit trail could not attribute an action to a person.
    const userContext = {
      userId: req.user?.userId || req.user?.id || req.user?._id || 'anonymous',
      userEmail: req.user?.email || 'unknown',
      userRole: req.user?.role || 'guest',
      sessionId: req.sessionID || req.headers?.['x-session-id'] || 'unknown'
    };

    // Extract request context
    const requestContext = {
      ip: req.ip || req.connection?.remoteAddress || 'unknown',
      userAgent: req.get('User-Agent') || 'unknown',
      method: req.method,
      url: req.originalUrl || req.url,
      headers: {
        authorization: req.headers.authorization ? '[REDACTED]' : 'none',
        'x-api-version': req.headers['x-api-version'] || 'none',
        'x-forwarded-for': req.headers['x-forwarded-for'] || 'none',
        'x-real-ip': req.headers['x-real-ip'] || 'none'
      }
    };

    return {
      eventId,
      timestamp,
      eventType,
      level,
      details,
      userContext,
      requestContext,
      // Issue #1238: without a company these rows are untenanted (#1188
      // bucket 3) — no company-scoped read can ever return them, and
      // analyticsController's existing SecurityAudit.find({ companyId })
      // stays a filter that matches nothing. null is recorded honestly for
      // genuinely pre-auth events (a failed login has no company), which also
      // keeps them out of every tenant's view.
      companyId: req.user?.companyId || null,
      environment: process.env.NODE_ENV || 'unknown',
      nodeVersion: process.version
    };
  }

  /**
   * Issue #1238: persist the event so the audit trail survives a redeploy.
   *
   * Best-effort by design — failures are logged and swallowed, never thrown
   * into the request being audited. Not awaited by the callers for the same
   * reason: a slow database must not add latency to a login.
   */
  persistLogEntry(logEntry) {
    const model = getSecurityAuditModel();
    if (!model || typeof model.create !== 'function') return;

    try {
      const result = model.create({ ...logEntry });
      if (result && typeof result.catch === 'function') {
        result.catch((error) => {
          console.warn('Failed to persist security audit row:', error.message);
        });
      }
    } catch (error) {
      console.warn('Failed to persist security audit row:', error.message);
    }
  }

  /**
   * Write log entry to file or console
   */
  writeLogEntry(logEntry, isAuditLog = false) {
    const logLine = JSON.stringify(logEntry) + '\n';
    
    // Always log to console if file logging is disabled or in development
    const shouldLogToConsole = !this.loggingEnabled || 
                               process.env.NODE_ENV === 'development' || 
                               process.env.NODE_ENV === 'production';
    
    if (shouldLogToConsole) {
      const logType = isAuditLog ? 'AUDIT' : 'SECURITY';
      console.log(`🔒 [${logType}] [${logEntry.level.toUpperCase()}] ${logEntry.eventType}:`, logEntry.details);
    }
    
    // Try to write to file if logging is enabled
    if (this.loggingEnabled && this.securityLogFile && this.auditLogFile) {
      const logFile = isAuditLog ? this.auditLogFile : this.securityLogFile;
      
      try {
        fs.appendFileSync(logFile, logLine);
      } catch (error) {
        console.warn('Failed to write security log to file, using console only:', error.message);
        // Disable file logging on write errors
        this.loggingEnabled = false;
      }
    }
  }

  /**
   * Log security events
   */
  logSecurityEvent(eventType, level, details, req) {
    const logEntry = this.createLogEntry(eventType, level, details, req);
    this.writeLogEntry(logEntry, false);

    // Critical events should also go to audit log
    if (level === SECURITY_LEVELS.CRITICAL) {
      this.writeLogEntry(logEntry, true);
    }

    // Issue #1238: persisted ONCE, outside the CRITICAL branch above. Writing
    // inside both file branches would double-count critical events, and
    // getSecuritySummary would then report twice the real number.
    this.persistLogEntry(logEntry);
  }

  /**
   * Log compliance audit events
   */
  logAuditEvent(eventType, details, req) {
    const logEntry = this.createLogEntry(eventType, SECURITY_LEVELS.MEDIUM, details, req);
    this.writeLogEntry(logEntry, true);
    this.persistLogEntry(logEntry);   // Issue #1238
  }

  /**
   * Middleware factory for different security events
   */
  createMiddleware() {
    return {
      // Authentication events
      authSuccess: (req, res, next) => {
        this.logSecurityEvent(
          SECURITY_EVENTS.AUTH_LOGIN_SUCCESS,
          SECURITY_LEVELS.LOW,
          { action: 'successful_login', userId: req.user?.id },
          req
        );
        next();
      },

      authFailure: (req, res, next) => {
        this.logSecurityEvent(
          SECURITY_EVENTS.AUTH_LOGIN_FAILURE,
          SECURITY_LEVELS.MEDIUM,
          { 
            action: 'failed_login_attempt',
            attemptedEmail: req.body?.email || 'unknown',
            reason: res.locals?.authError || 'unknown'
          },
          req
        );
        next();
      },

      unauthorizedAccess: (req, res, next) => {
        this.logSecurityEvent(
          SECURITY_EVENTS.AUTH_UNAUTHORIZED_ACCESS,
          SECURITY_LEVELS.HIGH,
          { 
            action: 'unauthorized_access_attempt',
            resource: req.originalUrl,
            requiredPermission: res.locals?.requiredPermission
          },
          req
        );
        next();
      },

      // Data access logging
      dataAccess: (resourceType) => (req, res, next) => {
        this.logAuditEvent(
          SECURITY_EVENTS.DATA_ACCESS,
          {
            action: 'data_access',
            resourceType,
            resourceId: req.params.id || 'collection',
            operation: 'read'
          },
          req
        );
        next();
      },

      dataModification: (resourceType) => (req, res, next) => {
        this.logAuditEvent(
          SECURITY_EVENTS.DATA_MODIFICATION,
          {
            action: 'data_modification',
            resourceType,
            resourceId: req.params.id || 'new',
            operation: req.method.toLowerCase(),
            changes: this.sanitizeRequestBody(req.body)
          },
          req
        );
        next();
      },

      // Admin actions
      adminAction: (req, res, next) => {
        this.logSecurityEvent(
          SECURITY_EVENTS.ADMIN_ACTION,
          SECURITY_LEVELS.HIGH,
          {
            action: 'admin_operation',
            operation: `${req.method} ${req.originalUrl}`,
            adminUserId: req.user?.id
          },
          req
        );
        next();
      },

      // Rate limiting
      rateLimitExceeded: (req, res, next) => {
        this.logSecurityEvent(
          SECURITY_EVENTS.RATE_LIMIT_EXCEEDED,
          SECURITY_LEVELS.MEDIUM,
          {
            action: 'rate_limit_exceeded',
            limit: res.locals?.rateLimit?.limit,
            remaining: res.locals?.rateLimit?.remaining,
            resetTime: res.locals?.rateLimit?.resetTime
          },
          req
        );
        next();
      },

      // File operations
      fileUpload: (req, res, next) => {
        this.logAuditEvent(
          SECURITY_EVENTS.FILE_UPLOAD,
          {
            action: 'file_upload',
            fileName: req.file?.originalname || 'unknown',
            fileSize: req.file?.size || 0,
            mimeType: req.file?.mimetype || 'unknown'
          },
          req
        );
        next();
      }
    };
  }

  /**
   * Sanitize request body for logging (remove sensitive data)
   */
  sanitizeRequestBody(body) {
    if (!body || typeof body !== 'object') return body;
    
    const sanitized = { ...body };
    const sensitiveFields = ['password', 'token', 'secret', 'key', 'ssn', 'creditCard'];
    
    sensitiveFields.forEach(field => {
      if (sanitized[field]) {
        sanitized[field] = '[REDACTED]';
      }
    });
    
    return sanitized;
  }

  /**
   * Express error handler for security events
   */
  errorHandler() {
    return (err, req, res, next) => {
      // Log security-related errors
      if (err.status === 401 || err.status === 403) {
        this.logSecurityEvent(
          SECURITY_EVENTS.AUTH_UNAUTHORIZED_ACCESS,
          SECURITY_LEVELS.MEDIUM,
          {
            action: 'access_denied',
            error: err.message,
            statusCode: err.status
          },
          req
        );
      } else if (err.status >= 400 && err.status < 500) {
        this.logSecurityEvent(
          SECURITY_EVENTS.SUSPICIOUS_ACTIVITY,
          SECURITY_LEVELS.LOW,
          {
            action: 'client_error',
            error: err.message,
            statusCode: err.status
          },
          req
        );
      }
      
      next(err);
    };
  }

  /**
   * Manual logging methods for use in controllers
   */
  static log = {
    authSuccess: (req, details = {}) => securityLogger.logSecurityEvent(
      SECURITY_EVENTS.AUTH_LOGIN_SUCCESS, SECURITY_LEVELS.LOW, details, req
    ),
    
    authFailure: (req, details = {}) => securityLogger.logSecurityEvent(
      SECURITY_EVENTS.AUTH_LOGIN_FAILURE, SECURITY_LEVELS.MEDIUM, details, req
    ),
    
    dataExport: (req, details = {}) => securityLogger.logAuditEvent(
      SECURITY_EVENTS.EXPORT_REQUEST, details, req
    ),
    
    configChange: (req, details = {}) => securityLogger.logSecurityEvent(
      SECURITY_EVENTS.CONFIGURATION_CHANGE, SECURITY_LEVELS.HIGH, details, req
    ),
    
    suspiciousActivity: (req, details = {}) => securityLogger.logSecurityEvent(
      SECURITY_EVENTS.SUSPICIOUS_ACTIVITY, SECURITY_LEVELS.HIGH, details, req
    )
  };
}

// Create singleton instance
const securityLogger = new SecurityAuditLogger();

module.exports = {
  SecurityAuditLogger,
  securityLogger,
  SECURITY_EVENTS,
  SECURITY_LEVELS
};