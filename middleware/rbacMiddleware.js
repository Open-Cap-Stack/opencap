/**
 * Role-Based Access Control (RBAC) Middleware
 * [Feature] OCAE-302: Implement role-based access control
 * 
 * This middleware provides role and permission-based access control
 * for API endpoints following Semantic Seed security standards.
 */

// Issue #1252: the single definition of the platform tier, so hasRole and
// companyScope cannot drift on which spellings count as platform-wide.
// companyScope.js has no requires of its own, so this cannot cycle.
const { isPlatformRole } = require('./companyScope');

/**
 * Role-to-permissions mapping
 * This defines what permissions each role has access to
 */
const rolePermissions = {
  'super_admin': [
    'read:users', 'write:users', 'delete:users',
    'read:companies', 'write:companies', 'delete:companies',
    'read:reports', 'write:reports', 'delete:reports',
    'read:spv', 'write:spv', 'delete:spv',
    'read:assets', 'write:assets', 'delete:assets',
    'read:compliance', 'write:compliance', 'delete:compliance',
    'read:equity', 'write:equity',
    'read:documents', 'write:documents',
    'read:valuations', 'write:valuations', 'sign:valuations',
    'financialReports.view',
    'admin:all',
    'platform:manage_roles', 'platform:manage_tenants', 'platform:view_audit_logs'
  ],
  'admin': [
    'read:users', 'write:users', 'delete:users',
    'read:companies', 'write:companies', 'delete:companies',
    'read:reports', 'write:reports', 'delete:reports',
    'read:spv', 'write:spv', 'delete:spv',
    'read:assets', 'write:assets', 'delete:assets',
    'read:compliance', 'write:compliance', 'delete:compliance',
    'read:equity', 'write:equity',
    'read:documents', 'write:documents',
    'read:valuations', 'write:valuations',
    'financialReports.view',
    'admin:all'
  ],
  'founder': [
    'read:users', 'write:users',
    'read:companies', 'write:companies',
    'read:reports', 'write:reports',
    'read:spv', 'write:spv',
    'read:assets', 'write:assets',
    'read:compliance', 'write:compliance',
    'read:equity', 'write:equity',
    'read:documents', 'write:documents',
    'read:valuations',
    'financialReports.view'
  ],
  'accountant': [
    'read:users',
    'read:companies',
    'read:reports',
    'read:compliance', 'write:compliance',
    'read:documents',
    'read:valuations', 'write:valuations', 'sign:valuations'
  ],
  'investor': [
    'read:users',
    'read:companies',
    'read:reports',
    'read:spv',
    'read:assets',
    'read:compliance',
    'read:equity'
  ],
  'manager': [
    'read:users', 'write:users',
    'read:companies', 'write:companies',
    'read:reports', 'write:reports',
    'read:spv', 'write:spv',
    'read:assets', 'write:assets',
    'read:compliance', 'write:compliance'
  ],
  'employee': [
    'read:own_equity',
    'read:own_documents',
    'read:valuation',
    'read:companies',
    'read:compliance'
  ],
  'service_provider': [
    'read:users',
    'read:companies',
    'read:reports',
    'read:compliance', 'write:compliance',
    'read:documents',
    'read:spv',
    'read:assets'
  ],
  'client': [
    'read:companies',
    'read:reports',
    'read:spv',
    'read:assets'
  ],
  // Issue #1165: 'security_analyst' was named in securityAuditRoutes' hasRole
  // gate but defined in no role map, so the gate read as two audiences and
  // admitted one — a dead gate entry.
  //
  // Resolved by DEFINING the role rather than deleting the entry, because the
  // codebase already treats it as a deliberate platform security role rather
  // than a typo: securityAuditRoutes.js's PLATFORM_AUDIT_ROLES includes it
  // alongside super_admin/superadmin with the comment "security_analyst is a
  // platform security role rather than a tenant role, so it keeps
  // cross-company visibility — that is the point of the job", and
  // models/SecurityAudit.js carries the matching note. Dropping it from the
  // gate would have silently reversed that already-made decision.
  //
  // Scoped to read-only security/compliance visibility: the job is reading
  // audit trails, not administering tenants. Deliberately NOT given admin:all
  // or any platform:manage_* permission — cross-company *read* of audit logs
  // comes from securityAuditRoutes' own PLATFORM_AUDIT_ROLES check, not from
  // this list.
  'security_analyst': [
    'read:users',
    'read:companies',
    'read:compliance',
    'read:reports',
    'platform:view_audit_logs'
  ]
};

/**
 * Get permissions for a user based on their role and explicit permissions
 * @param {Object} user - User object from request
 * @returns {Array} - Array of permissions the user has
 */
const getUserPermissions = (user) => {
  if (!user) return [];
  
  // Start with explicitly assigned permissions
  let permissions = Array.isArray(user.permissions) ? [...user.permissions] : [];
  
  // Add role-based permissions if role exists.
  //
  // Issue #1252: the role is lowercased before the lookup, for the same reason
  // hasRole normalises — a stored 'ADMIN' used to miss the `rolePermissions`
  // key entirely and silently resolve to zero role-derived permissions, so
  // hasPermission() denied a genuine admin on every permission-gated route.
  const roleKey = String(user.role || '').toLowerCase();
  if (roleKey && rolePermissions[roleKey]) {
    // Add permissions from role if not already included
    rolePermissions[roleKey].forEach(perm => {
      if (!permissions.includes(perm)) {
        permissions.push(perm);
      }
    });
  }
  
  return permissions;
};

/**
 * Check if user has a specific permission
 * @param {Object} user - User object from request
 * @param {String|Array} requiredPermission - Permission or array of permissions to check
 * @returns {Boolean} - Whether user has the required permission
 */
const checkPermission = (user, requiredPermission) => {
  if (!user) {
    return false;
  }

  // Get all user permissions (explicit + role-based)
  const permissions = getUserPermissions(user);
  
  if (Array.isArray(requiredPermission)) {
    // If any permission matches (OR logic)
    return requiredPermission.some(permission => 
      permissions.includes(permission)
    );
  }

  return permissions.includes(requiredPermission);
};

/**
 * Middleware to verify if user has required role
 *
 * Issue #1252: both sides are lowercased before comparison. Roles come from a
 * stored user record, not a validated enum — authMiddleware resolves `role`
 * straight from the DB row, and the codebase demonstrably writes non-lowercase
 * values (`role: 'ADMIN'` in scripts/testZeroDB.js, `role: 'Founder'` in
 * services/dataRoomReconstructorService.js) with nothing normalising on write.
 * A case-sensitive `includes` therefore 403'd correctly-privileged callers on
 * every one of the 109 route files that mount this gate — the platform-operator
 * tier most of all, since `super_admin` appears on essentially every privileged
 * route. It failed closed, so it was a lockout rather than an escalation, but
 * the 403 message pointed investigations at permissions instead of casing.
 *
 * Verified safe to normalise: the only role literals passed to hasRole anywhere
 * in routes/, controllers/ and middleware/ are the nine in `rolePermissions`
 * (all already lowercase) — no two differ only by case, so nothing that was
 * previously distinguishable becomes conflated.
 *
 * Issue #1252 also unifies the platform tier: `hasRole` now defers to
 * companyScope's `isPlatformRole` for the platform spellings, so 'superadmin'
 * (no underscore) — which PLATFORM_ROLES deliberately recognises as an
 * alternate spelling but which no hasRole call site ever lists — is admitted
 * wherever 'super_admin' is. One definition of "platform role" instead of two
 * that can drift (the #999/#1001 shape).
 *
 * @param {Array|String} allowedRoles - Role or roles that can access this resource
 * @returns {Function} Express middleware
 */
const hasRole = (allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const roles = (Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles]).map(
      (r) => String(r || '').toLowerCase()
    );
    const callerRole = String(req.user.role || '').toLowerCase();

    if (roles.includes(callerRole)) {
      return next();
    }

    // A gate that admits 'super_admin' admits every recognised spelling of the
    // platform tier, including 'superadmin'. Deliberately does NOT widen gates
    // that omit super_admin — those stay exactly as narrow as written.
    if (roles.includes('super_admin') && isPlatformRole(callerRole)) {
      return next();
    }

    return res.status(403).json({ message: 'Access denied: Insufficient role permissions' });
  };
};

/**
 * Middleware to verify if user has required permission
 * @param {String|Array} requiredPermission - Permission or permissions to check
 * @returns {Function} Express middleware
 */
const hasPermission = (requiredPermission) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    if (checkPermission(req.user, requiredPermission)) {
      return next();
    }

    return res.status(403).json({ message: 'Access denied: Insufficient permissions' });
  };
};

/**
 * Agent capability scope map
 * Defines which capability labels an agent JWT may carry, and what
 * underlying access those labels grant. Agents are provisioned with
 * one or more capability strings; access is denied unless the agent's
 * capabilities array contains the exact scope required.
 */
const agentCapabilities = {
  // Canonical spelling is hyphenated, matching VALID_CAPABILITIES in
  // routes/v1/agentOnboardingRoutes.js — the capability string agent tokens
  // are actually issued with. This key was previously 'read:cap_table'
  // (underscore), so it could never match an issued token.
  'read:cap-table':  ['read:equity', 'read:companies', 'read:users'],
  'read:documents':  ['read:documents'],
  'read:reports':    ['read:reports'],
  'write:documents': ['read:documents', 'write:documents'],
  'admin:all':       ['admin:all'], // only for explicitly provisioned agents
};

/**
 * The only capability a 'pending_review' agent may exercise.
 *
 * Agents minted by POST /api/v1/agents/self-provision are unauthenticated
 * self-registrations held in 'pending_review' until a human approves them.
 * Capping them here — rather than trusting the token's capabilities array —
 * means a tampered or over-broad array still cannot buy more than read access
 * to the cap table.
 */
const PENDING_REVIEW_ALLOWED_CAPABILITY = 'read:cap-table';

/**
 * Whether a request's principal is an agent still awaiting human review.
 * @param {Object} user - req.user
 * @returns {Boolean}
 */
const isPendingReviewAgent = (user) =>
  user?.type === 'agent' && user?.status === 'pending_review';

/**
 * Middleware factory: verify that an agent JWT carries a required capability.
 * For non-agent requests the check is skipped and next() is called immediately,
 * so the middleware is safe to stack in front of the normal hasRole/hasPermission
 * guards without affecting existing human-user flows.
 *
 * Agents in status 'pending_review' are additionally hard-capped to
 * read:cap-table regardless of what their capabilities array claims.
 *
 * @param {string} requiredCapability - One of the keys in agentCapabilities
 * @returns {Function} Express middleware
 */
const hasAgentCapability = (requiredCapability) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Non-agent requests fall through to normal RBAC handling
    if (req.user.type !== 'agent') {
      return next();
    }

    // Hard cap for self-provisioned agents awaiting review. Checked before the
    // capabilities array so a tampered array cannot widen access.
    if (
      isPendingReviewAgent(req.user) &&
      requiredCapability !== PENDING_REVIEW_ALLOWED_CAPABILITY
    ) {
      return res.status(403).json({
        message:
          `Agent is pending_review and is limited to ${PENDING_REVIEW_ALLOWED_CAPABILITY}; ` +
          `cannot exercise ${requiredCapability}. An admin must approve via POST /api/v1/agents/onboard.`,
      });
    }

    const capabilities = Array.isArray(req.user.capabilities) ? req.user.capabilities : [];
    if (capabilities.includes(requiredCapability)) {
      return next();
    }

    return res.status(403).json({
      message: `Agent token lacks required capability: ${requiredCapability}`,
    });
  };
};

/**
 * Middleware: block agent tokens that are still in 'pending_review'.
 *
 * Use this on any route that must never be reachable by a self-provisioned,
 * unreviewed credential but that is not already gated by a
 * hasAgentCapability() check (which applies the same cap itself).
 * Human users and active agents pass through untouched.
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 */
const rejectPendingReviewAgent = (req, res, next) => {
  if (isPendingReviewAgent(req.user)) {
    return res.status(403).json({
      message:
        'Agent is pending_review and cannot access this endpoint. ' +
        'An admin must approve via POST /api/v1/agents/onboard.',
    });
  }
  return next();
};

/**
 * Middleware: block agent tokens from reaching user-sensitive endpoints.
 * Apply after authenticateToken on routes that must never be accessible
 * to machine credentials (user management, billing, admin panel, API key
 * management).
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 */
const requireUserNotAgent = (req, res, next) => {
  if (req.user?.type === 'agent') {
    return res.status(403).json({ message: 'Agent tokens cannot access this endpoint' });
  }
  return next();
};

module.exports = {
  checkPermission,
  hasRole,
  hasPermission,
  getUserPermissions, // Export for testing
  rolePermissions,    // Export for reference
  agentCapabilities,
  hasAgentCapability,
  requireUserNotAgent,
  rejectPendingReviewAgent,
  isPendingReviewAgent,
  PENDING_REVIEW_ALLOWED_CAPABILITY,
};
