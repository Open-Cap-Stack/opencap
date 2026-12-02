/**
 * Security Audit Model
 *
 * Migrated: ZeroDB Migration - Issue #175
 *
 * Stores security audit events for compliance reporting, threat analysis,
 * and security monitoring.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

const EVENT_TYPES = [
    'auth.login.success',
    'auth.login.failure',
    'auth.logout',
    'auth.token.refresh',
    'auth.token.invalid',
    'auth.password.reset',
    'auth.unauthorized',
    'data.access',
    'data.modification',
    'data.deletion',
    'admin.action',
    'rbac.permission_denied',
    'security.rate_limit_exceeded',
    'security.suspicious_activity',
    'data.file_upload',
    'data.export_request',
    'admin.config_change'
];

const LEVELS = ['low', 'medium', 'high', 'critical'];

const securityAuditSchema = {
    eventId: { type: 'string', required: true, unique: true },
    eventType: { type: 'string', required: true, enum: EVENT_TYPES },
    level: { type: 'string', required: true, enum: LEVELS },
    timestamp: { type: 'date', required: true },
    userContext: {
        userId: { type: 'string' },
        userEmail: { type: 'string' },
        userRole: { type: 'string' },
        sessionId: { type: 'string' }
    },
    requestContext: {
        ip: { type: 'string', required: true },
        userAgent: { type: 'string' },
        method: { type: 'string' },
        url: { type: 'string' },
        headers: { type: 'object' }
    },
    details: { type: 'object', required: true },
    environment: { type: 'string', default: 'unknown' },
    nodeVersion: { type: 'string' },
    reviewed: { type: 'boolean', default: false },
    reviewedBy: { type: 'string' },
    reviewedAt: { type: 'date' },
    notes: { type: 'string' },
    riskScore: { type: 'number', min: 0, max: 100 },
    tags: { type: 'array' }
};

const baseModel = createModel('audit_logs', securityAuditSchema);

/**
 * Calculate risk score for an audit event
 * @param {Object} event - Security audit event
 * @returns {number} Risk score (0-100)
 */
function calculateRiskScore(event) {
    let score = 0;

    // Base score by level
    const levelScores = {
        low: 10,
        medium: 30,
        high: 60,
        critical: 90
    };
    score += levelScores[event.level] || 0;

    // Event type modifiers
    const eventTypeModifiers = {
        'auth.login.failure': 5,
        'auth.unauthorized': 10,
        'security.suspicious_activity': 15,
        'admin.action': 5,
        'data.deletion': 10
    };
    score += eventTypeModifiers[event.eventType] || 0;

    // Time-based decay (recent events are higher risk)
    const eventTime = event.timestamp ? new Date(event.timestamp) : new Date();
    const hoursSinceEvent = (Date.now() - eventTime.getTime()) / (1000 * 60 * 60);
    if (hoursSinceEvent < 1) score += 10;
    else if (hoursSinceEvent < 24) score += 5;

    // Cap at 100
    return Math.min(score, 100);
}

/**
 * Validate security audit data
 * @param {Object} data - Security audit data to validate
 * @returns {Object} Validation result with isValid and errors
 */
function validateSecurityAudit(data) {
    const errors = [];

    if (!data.eventId) {
        errors.push('eventId is required');
    }

    if (!data.eventType) {
        errors.push('eventType is required');
    } else if (!EVENT_TYPES.includes(data.eventType)) {
        errors.push(`eventType must be one of: ${EVENT_TYPES.join(', ')}`);
    }

    if (!data.level) {
        errors.push('level is required');
    } else if (!LEVELS.includes(data.level)) {
        errors.push(`level must be one of: ${LEVELS.join(', ')}`);
    }

    if (!data.requestContext || !data.requestContext.ip) {
        errors.push('requestContext.ip is required');
    }

    if (!data.details) {
        errors.push('details is required');
    }

    return {
        isValid: errors.length === 0,
        errors
    };
}

/**
 * Issue #1636: the mirror of models/Activity.js's guard.
 *
 * This model already names `_type: 'security_audit'` in every read, which looks
 * sufficient and is not: ZeroDB cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`) and `_type` lives there, so the term is accepted
 * and then ignored. Reads of the shared `audit_logs` table therefore came back
 * containing Activity rows, which have no `eventId`.
 *
 * The `_type` terms are KEPT in every query deliberately — they are correct,
 * and become effective for free if ZeroDB ever gains `row_data` filtering. The
 * predicate below is what enforces it today.
 *
 * Keyed on `eventId` presence to match `Activity.isActivityRow`: `eventId` is
 * `required: true` here and is never written by `Activity` (0 occurrences,
 * asserted in the test), so discrimination is exact in both directions.
 *
 * Applied through a single private `findAudits` helper rather than by wrapping
 * each of the ~9 internal `baseModel.find(...)` call sites. Those sites are
 * multi-line and each already post-filters by date/tenant, so wrapping them
 * individually is where a stray paren silently changes behaviour — and it would
 * leave the next added read unguarded by default. One seam is the thing to
 * audit.
 */
/*
 * Follow-up to #2159: `eventId` presence ALONE does not identify the row type.
 * controllers/activityController.js createActivity writes
 * `{ ...stripTenancyFields(req.body), companyId }`, so an activity row can carry
 * an `eventId`, and it then passed this guard on every write seam.
 *
 * Positive identification is safe here with NO legacy branch: every audit row
 * ever persisted was written by `create` below, which stamps
 * `_type: 'security_audit'` AFTER `...data` (so a caller cannot override it).
 * Rows were only persisted at all from #1243 (securityAuditLogger ->
 * `model.create`), and the stamp predates that (68644e3b). Activity writers
 * strip a client-supplied `_type`, so the stamp cannot be forged from there.
 */
const isSecurityAuditRow = (row) => Boolean(
    row && typeof row === 'object' && !Array.isArray(row)
    && row.eventId && row._type === 'security_audit'
);

/** Keep only genuine security-audit rows from a read of the shared table. */
const onlySecurityAudits = (rows) => (Array.isArray(rows) ? rows.filter(isSecurityAuditRow) : []);

/**
 * Issue #1675: the WRITE seams must refuse what the reads above already refuse.
 *
 * `onlySecurityAudits` is applied by `findAudits` on the object literal this
 * file EXPORTS, while `deleteOne`/`updateOne`/`deleteMany`/`updateMany` are
 * bound to the base INSTANCE and resolve their target through the instance's
 * own `findOne`. Two different objects, so the guard never applied to a write.
 *
 * WHERE THIS ACTUALLY BITES, stated precisely because the obvious reading
 * overstates it. `deleteOlderThan` reads via `findAudits`, so the rows it
 * ITERATES are always genuine audit rows — an `Activity` row sharing
 * `audit_logs` (#1636) cannot enter that loop. The exposure is one step
 * further in: for each aged row it calls
 * `baseModel.deleteOne({ eventId, _type: 'security_audit' })`, and THAT
 * resolves through the unguarded instance `findOne`. The `_type` term is inert
 * — ZeroDB cannot filter inside `row_data` (documented at
 * `ZeroDBModel._scanPagesFor`) — so a foreign row in the shared table carrying
 * a colliding `eventId` can be deleted instead of the intended one.
 *
 * `Activity` and `SecurityAudit` are discriminated by the PRESENCE of
 * `activityId` vs `eventId`, and #1636 established those are disjoint in both
 * directions, so the predicate is exact rather than heuristic here.
 *
 * Registered with the SAME predicate the reads use, rather than a fresh one.
 * #1675 makes the guard per-model specifically so the two sides cannot drift
 * apart — and a retention sweep that silently stopped deleting would be worse
 * than the bug, since nothing would report it.
 *
 * GUARDED CALL, for the reason spelled out in `models/Investor.js`:
 * `tests/security/securityAuditReadScope.test.js:58` mocks `createModel` with a
 * partial stub that has no `setRowTypeGuard`, so a bare call makes this module
 * unloadable and reports `Tests: 0 total` — which reads almost identically to a
 * clean pass. A real `createModel` always provides the method, so production
 * always registers.
 */
if (typeof baseModel.setRowTypeGuard === 'function') {
    baseModel.setRowTypeGuard(isSecurityAuditRow);
}

/**
 * The single guarded read seam every method in this model goes through.
 *
 * Calls `baseModel.find` directly and must NEVER be rewritten to call itself —
 * an earlier pass at this fix did exactly that and produced infinite recursion
 * (`RangeError: Maximum call stack size exceeded`) on every aggregate.
 * Worth recording because the new tests for this fix all PASSED through it:
 * they exercise `find`/`findRecent`/`findByEventId`, not the aggregates, and it
 * was `tests/security/securityAuditReadScope.test.js` — a pre-existing suite —
 * that caught it against a clean-main baseline.
 */
const findAudits = async (query, options) =>
    onlySecurityAudits(await baseModel.find(query, options));

const SecurityAudit = {
    ...baseModel,
    EVENT_TYPES,
    LEVELS,

    /**
     * Create a new security audit event with validation
     * @param {Object} data - Security audit data
     * @returns {Object} Created security audit event
     */
    async create(data) {
        const validation = validateSecurityAudit(data);
        if (!validation.isValid) {
            throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
        }

        const doc = {
            ...data,
            timestamp: data.timestamp || new Date().toISOString(),
            environment: data.environment || process.env.NODE_ENV || 'unknown',
            nodeVersion: data.nodeVersion || process.version,
            reviewed: data.reviewed || false,
            tags: data.tags || [],
            _type: 'security_audit'
        };

        // Calculate risk score if not provided
        if (doc.riskScore === undefined) {
            doc.riskScore = calculateRiskScore(doc);
        }

        return baseModel.create(doc);
    },

    /**
     * Find security audit by eventId
     * @param {string} eventId - Event ID
     * @returns {Object|null} Security audit or null
     */
    async findByEventId(eventId) {
        const found = await baseModel.findOne({ eventId, _type: 'security_audit' });
        return isSecurityAuditRow(found) ? found : null;
    },

    /**
     * Find security audits by user
     * @param {string} userId - User ID
     * @param {number} days - Number of days to look back
     * @returns {Array} Security audits for user
     */
    async findByUser(userId, days = 30, companyId) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);

        const allAudits = await findAudits(
            { 'userContext.userId': userId, _type: 'security_audit' },
            { sort: { timestamp: -1 } }
        );

    // Issue #1238/#1044: an optional companyId confines the aggregate to one
    // tenant. These helpers take no filter object, so the scoping has to be a
    // parameter. undefined keeps the platform-wide behaviour for security
    // roles; a concrete id confines. Rows with no companyId (pre-auth events
    // such as a failed login) are excluded from a tenant-scoped view, per
    // #970 — indeterminable tenancy is denied rather than shared.
    //
        return allAudits.filter(audit =>
            new Date(audit.timestamp) >= cutoff
            && (companyId === undefined || audit.companyId === companyId)
        );
    },

    /**
     * Find security audits by event type
     * @param {string} eventType - Event type
     * @param {number} days - Number of days to look back
     * @returns {Array} Security audits of type
     */
    async findByEventType(eventType, days = 7) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);

        const allAudits = await findAudits(
            { eventType, _type: 'security_audit' },
            { sort: { timestamp: -1 } }
        );

        return allAudits.filter(audit =>
            new Date(audit.timestamp) >= cutoff
        );
    },

    /**
     * Find security audits by level
     * @param {string} level - Security level
     * @param {number} limit - Maximum results
     * @returns {Array} Security audits at level
     */
    async findByLevel(level, limit = 100) {
        return findAudits(
            { level, _type: 'security_audit' },
            { sort: { timestamp: -1 }, limit }
        );
    },

    /**
     * Get unreviewed critical events
     * @returns {Array} Unreviewed critical security audits
     */
    async getUnreviewedCritical(companyId) {
        const rows = await findAudits(
            { level: 'critical', reviewed: false, _type: 'security_audit' },
            { sort: { timestamp: -1 } }
        );

    // Issue #1238/#1044: an optional companyId confines the aggregate to one
    // tenant. These helpers take no filter object, so the scoping has to be a
    // parameter. undefined keeps the platform-wide behaviour for security
    // roles; a concrete id confines. Rows with no companyId (pre-auth events
    // such as a failed login) are excluded from a tenant-scoped view, per
    // #970 — indeterminable tenancy is denied rather than shared.
    //
        if (companyId === undefined) return rows;
        return rows.filter(audit => audit.companyId === companyId);
    },

    /**
     * Get suspicious activity
     * @param {number} days - Number of days to look back
     * @returns {Array} Suspicious security audits
     */
    async getSuspiciousActivity(days = 1, companyId) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);

        const suspiciousTypes = [
            'auth.login.failure',
            'auth.unauthorized',
            'security.suspicious_activity',
            'security.rate_limit_exceeded'
        ];

        const allAudits = await findAudits(
            { _type: 'security_audit' },
            { sort: { timestamp: -1 } }
        );

        // Issue #1238/#1044: optional companyId confines the aggregate.
        // A trade-off made deliberately: most suspicious events are pre-auth
        // (a failed login has no company), so a tenant-scoped view of
        // suspicious activity is necessarily partial. That is correct — a
        // tenant must not see other tenants' failed logins — and it is why
        // security_analyst keeps platform-wide scope.
        return allAudits.filter(audit =>
            suspiciousTypes.includes(audit.eventType) &&
            new Date(audit.timestamp) >= cutoff &&
            (companyId === undefined || audit.companyId === companyId)
        );
    },

    /**
     * Get security summary
     * @param {number} days - Number of days to look back
     * @returns {Array} Security summary grouped by type and level
     */
    async getSecuritySummary(days = 7, companyId) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);

        const allAudits = await findAudits({ _type: 'security_audit' });
        // Issue #1238/#1044: optional companyId confines the summary. Without
        // it, a per-company admin saw platform-wide event counts — which
        // discloses other tenants' activity volume and which security events
        // they are generating, even though no individual row is returned.
        const filteredAudits = allAudits.filter(audit =>
            new Date(audit.timestamp) >= cutoff
            && (companyId === undefined || audit.companyId === companyId)
        );

        // Group by eventType and level
        const groups = {};
        filteredAudits.forEach(audit => {
            const key = `${audit.eventType}:${audit.level}`;
            if (!groups[key]) {
                groups[key] = {
                    eventType: audit.eventType,
                    level: audit.level,
                    count: 0,
                    lastOccurrence: null
                };
            }
            groups[key].count++;
            const auditTime = new Date(audit.timestamp);
            if (!groups[key].lastOccurrence || auditTime > groups[key].lastOccurrence) {
                groups[key].lastOccurrence = auditTime;
            }
        });

        return Object.values(groups).sort((a, b) => b.count - a.count);
    },

    /**
     * Find by IP address
     * @param {string} ip - IP address
     * @param {number} days - Number of days to look back
     * @returns {Array} Security audits from IP
     */
    async findByIP(ip, days = 7) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);

        const allAudits = await findAudits(
            { 'requestContext.ip': ip, _type: 'security_audit' },
            { sort: { timestamp: -1 } }
        );

        return allAudits.filter(audit =>
            new Date(audit.timestamp) >= cutoff
        );
    },

    /**
     * Mark an audit event as reviewed
     * @param {string} eventId - Event ID
     * @param {string} reviewedBy - Reviewer user ID
     * @param {string} notes - Review notes
     * @returns {Object|null} Updated security audit
     */
    async markReviewed(eventId, reviewedBy, notes = null) {
        const updateData = {
            reviewed: true,
            reviewedBy,
            reviewedAt: new Date().toISOString()
        };
        if (notes) {
            updateData.notes = notes;
        }

        await baseModel.updateOne(
            { eventId, _type: 'security_audit' },
            { $set: updateData }
        );
        return this.findByEventId(eventId);
    },

    /**
     * Add tag to audit event
     * @param {string} eventId - Event ID
     * @param {string} tag - Tag to add
     * @returns {Object|null} Updated security audit
     */
    async addTag(eventId, tag) {
        const audit = await this.findByEventId(eventId);
        if (!audit) {
            throw new Error(`Security audit not found: ${eventId}`);
        }

        const tags = audit.tags || [];
        if (!tags.includes(tag)) {
            tags.push(tag);
            await baseModel.updateOne(
                { eventId, _type: 'security_audit' },
                { $set: { tags } }
            );
        }

        return this.findByEventId(eventId);
    },

    /**
     * Find all security audits (filtered by type)
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Array} Security audits
     */
    async find(query = {}, options = {}) {
        return findAudits({ ...query, _type: 'security_audit' }, options);
    },

    /**
     * Find a single security audit
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object|null} Security audit or null
     */
    async findOne(query = {}, options = {}) {
        const found = await baseModel.findOne({ ...query, _type: 'security_audit' }, options);
        return isSecurityAuditRow(found) ? found : null;
    },

    /**
     * Count security audits matching query
     * @param {Object} query - Query filter
     * @returns {number} Count
     */
    async countDocuments(query = {}) {
        return baseModel.countDocuments({ ...query, _type: 'security_audit' });
    },

    /**
     * Delete old audit events (for cleanup)
     * @param {number} days - Delete events older than this many days
     * @returns {Object} Delete result
     */
    async deleteOlderThan(days) {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);

        const allAudits = await findAudits({ _type: 'security_audit' });
        const toDelete = allAudits.filter(audit =>
            new Date(audit.timestamp) < cutoff
        );

        let deletedCount = 0;
        for (const audit of toDelete) {
            await baseModel.deleteOne({ eventId: audit.eventId, _type: 'security_audit' });
            deletedCount++;
        }

        return { deletedCount };
    }
};

module.exports = SecurityAudit;
module.exports.isSecurityAuditRow = isSecurityAuditRow;
