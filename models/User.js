/**
 * User Model
 * Feature: OCDI-102: Create User data model
 * Updated: OCAE-302: Implement role-based access control
 * Migrated: ZeroDB Migration - Issue #175
 */

const { createModel } = require('./base/ZeroDBModel');
const { sanitizeUser } = require('../utils/sanitizeUser');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcrypt');

const SALT_ROUNDS = 10;

// Schema definition for documentation and validation
const userSchema = {
    userId: { type: 'string', required: true, unique: true },
    firstName: { type: 'string', required: true },
    lastName: { type: 'string', required: true },
    displayName: { type: 'string' },
    email: { type: 'string', required: true, unique: true },
    password: { type: 'string', required: true },
    role: {
        type: 'string',
        required: true,
        enum: ['super_admin', 'admin', 'founder', 'investor', 'manager', 'employee', 'client', 'accountant', 'service_provider']
    },
    permissions: { type: 'array', default: [] },
    status: {
        type: 'string',
        default: 'pending',
        enum: ['active', 'pending', 'inactive', 'suspended']
    },
    // Issue #851: whether the email address has been proven to receive mail.
    // Declared explicitly so the field is part of the schema contract rather than
    // an ad-hoc key that only exists on rows some write path happened to set.
    // Rows predating this have no value at all; they are grandfathered to true by
    // scripts/migrate-backfill-email-verified.js, never by defaulting true here —
    // defaulting true would silently re-open the gate for every new signup.
    emailVerified: { type: 'boolean', default: false },
    companyId: { type: 'string', default: null },
    profile: {
        type: 'object',
        default: {
            bio: '',
            avatar: null,
            avatarThumbnail: null,
            avatarFileId: null,
            avatarThumbnailFileId: null,
            phoneNumber: null,
            address: {
                street: null,
                city: null,
                state: null,
                zipCode: null,
                country: null
            }
        }
    },
    lastLogin: { type: 'date', default: null },
    passwordResetToken: { type: 'string', default: null },
    passwordResetExpires: { type: 'date', default: null },
    connectedIntegrations: { type: 'array', default: [] },
    deletedAt: { type: 'date', default: null },
    // authProvider/ainativeId were written by provisionAINativeUser
    // (middleware/authMiddleware.js) since that function's introduction but
    // never declared here — ZeroDBModel.create() passes undeclared fields
    // through untouched, so they already persist; declaring them makes that
    // contract explicit rather than implicit in one write site.
    authProvider: { type: 'string', default: null },
    ainativeId: { type: 'string', default: null },
    // Account-linking proof (fix for provisionAINativeUser's prior email-only
    // match): a single-use token proving control of a local password account
    // before an AINative login is allowed to link to it. Same jti-based,
    // single-use shape as passwordResetToken/passwordResetExpires, kept as a
    // SEPARATE field pair rather than reused — a pending password reset and a
    // pending account-link are independent requests, and sharing state would
    // let completing one silently invalidate the other.
    ainativeLinkToken: { type: 'string', default: null },
    ainativeLinkExpires: { type: 'date', default: null },
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

// Role-based permissions mapping
const rolePermissions = {
    super_admin: [
        'read:users', 'write:users', 'delete:users',
        'read:companies', 'write:companies', 'delete:companies',
        'read:reports', 'write:reports', 'delete:reports',
        'read:spv', 'write:spv', 'delete:spv',
        'read:assets', 'write:assets', 'delete:assets',
        'read:compliance', 'write:compliance', 'delete:compliance',
        'admin:all',
        'platform:manage_roles', 'platform:manage_tenants', 'platform:view_audit_logs'
    ],
    admin: [
        'read:users', 'write:users', 'delete:users',
        'read:companies', 'write:companies', 'delete:companies',
        'read:reports', 'write:reports', 'delete:reports',
        'read:spv', 'write:spv', 'delete:spv',
        'read:assets', 'write:assets', 'delete:assets',
        'read:compliance', 'write:compliance', 'delete:compliance',
        'admin:all'
    ],
    founder: [
        'read:users', 'write:users',
        'read:companies', 'write:companies',
        'read:reports', 'write:reports',
        'read:spv', 'write:spv',
        'read:assets', 'write:assets',
        'read:compliance', 'write:compliance',
        'read:equity', 'write:equity'
    ],
    investor: [
        'read:users',
        'read:companies',
        'read:reports',
        'read:spv',
        'read:assets',
        'read:compliance',
        'read:equity'
    ],
    manager: [
        'read:users', 'write:users',
        'read:companies', 'write:companies',
        'read:reports', 'write:reports',
        'read:spv', 'write:spv',
        'read:assets', 'write:assets',
        'read:compliance', 'write:compliance'
    ],
    employee: [
        'read:own_equity',
        'read:own_documents',
        'read:valuation',
        'read:companies',
        'read:compliance'
    ],
    service_provider: [
        'read:users',
        'read:companies',
        'read:reports',
        'read:compliance',
        'write:compliance',
        'read:documents',
        'read:spv',
        'read:assets'
    ],
    client: [
        'read:users',
        'read:reports',
        'read:spv',
        'read:assets'
    ],
    accountant: [
        'read:users',
        'read:companies',
        'read:reports',
        'read:compliance',
        'write:compliance',
        'read:valuations',
        'write:valuations',
        'sign:valuations'
    ]
};

// Create the base model
const baseModel = createModel('users', userSchema);

// Issue #2162: every write through this model drops the affected rows from
// authMiddleware's 60s user cache. Without this, authenticateToken kept
// evaluating requests against the PRE-write row (role, companyId, status,
// permissions) for up to a minute: a newly linked founder got 403s, and a
// deactivated or demoted user kept their old access.
//
// Invalidation runs AFTER the write settles (success or failure — a write that
// threw may still have landed), so a request racing the write cannot re-cache
// the old row after the invalidation. Done here rather than in each controller
// so a writer added later is covered without having to remember it.
const userCache = require('../middleware/userCache');

function invalidateFor(filter, result) {
    // The returned row (findOneAndUpdate / findByIdAndUpdate / *Delete) names
    // the user even when the filter does not.
    const namedByResult = result && typeof result === 'object' && !Array.isArray(result)
        ? userCache.invalidateCachedUser(result)
        : false;
    const namedByFilter = userCache.invalidateCachedUser(filter);
    // A filter that names no single user (e.g. { companyId }, { userId: { $in } })
    // could have touched anyone: clear rather than guess.
    if (!namedByFilter && !namedByResult) userCache.clearUserCache();
}

function invalidatingWrite(method, { byId = false, many = false } = {}) {
    return async function (first, ...rest) {
        let result;
        try {
            result = await method(first, ...rest);
            return result;
        } finally {
            if (many) {
                userCache.clearUserCache();
            } else {
                invalidateFor(byId ? { _id: first, row_id: first, id: first } : first, result);
            }
        }
    };
}

// Extended User model with business logic
const User = {
    ...baseModel,
    tableName: 'users',
    schema: userSchema,

    /**
     * Create a new user with defaults
     * @param {Object} data - User data
     * @returns {Object} Created user
     */
    async create(data) {
        // Generate userId if not provided
        if (!data.userId) {
            data.userId = `user_${uuidv4()}`;
        }

        // Set displayName if not provided
        if (!data.displayName && data.firstName && data.lastName) {
            data.displayName = `${data.firstName} ${data.lastName}`;
        }

        // Set default permissions based on role
        if (!data.permissions && data.role) {
            data.permissions = rolePermissions[data.role] || [];
        }

        // Set default status
        if (!data.status) {
            data.status = 'pending';
        }

        // Set default profile
        if (!data.profile) {
            data.profile = {
                bio: '',
                avatar: null,
                avatarThumbnail: null,
                avatarFileId: null,
                avatarThumbnailFileId: null,
                phoneNumber: null,
                address: {
                    street: null,
                    city: null,
                    state: null,
                    zipCode: null,
                    country: null
                }
            };
        }

        // Hash password if provided and not already hashed
        // bcrypt hashes start with "$2b$" or "$2a$"
        if (data.password && !data.password.startsWith('$2')) {
            data.password = await bcrypt.hash(data.password, SALT_ROUNDS);
        }

        const createdUser = await baseModel.create.call(baseModel, data);

        // Create default settings for the user asynchronously (don't wait)
        // This will not block user creation if settings creation fails
        try {
            const Settings = require('./Settings');
            await Settings.createUserSettings(createdUser.userId);
        } catch (settingsError) {
            console.error('Failed to create default user settings:', settingsError);
            // Continue anyway - settings can be created later if needed
        }

        return createdUser;
    },

    /**
     * Find user by email
     * @param {string} email - User email
     * @returns {Object|null} User or null
     */
    async findByEmail(email) {
        return baseModel.findOne.call(baseModel, { email });
    },

    /**
     * Find user by their linked AINative account id.
     *
     * This is the TRUSTED match for a returning AINative login — unlike
     * email, an ainativeId was only ever set after an explicit link (either
     * first-time provisioning, or a confirmed link per issue #2369), so a
     * match here does not need re-verification on every login the way an
     * email match would.
     * @param {string} ainativeId - AINative account id
     * @returns {Object|null} User or null
     */
    async findByAinativeId(ainativeId) {
        if (!ainativeId) return null;
        return baseModel.findOne.call(baseModel, { ainativeId });
    },

    /**
     * Find user by userId
     * @param {string} userId - User ID
     * @returns {Object|null} User or null
     */
    async findByUserId(userId) {
        return baseModel.findOne.call(baseModel, { userId });
    },

    /**
     * Find users by company
     * @param {string} companyId - Company ID
     * @returns {Array} Users in company
     */
    async findByCompany(companyId) {
        return baseModel.find.call(baseModel, { companyId });
    },

    /**
     * Update last login time
     * @param {string} userId - User ID
     * @returns {Object} Update result
     */
    async updateLastLogin(userId) {
        // lastLogin is not read by authMiddleware, so this write does not
        // need to (and deliberately does not) invalidate the auth cache.
        return baseModel.updateOne.call(baseModel,
            { userId },
            { $set: { lastLogin: new Date().toISOString() } }
        );
    },

    /**
     * Transform user object for JSON output (hide sensitive fields)
     * @param {Object} user - User object
     * @returns {Object} Sanitized user object
     */
    toJSON(user) {
        if (!user) return null;
        // Issue #922/#937: this carried its own three-field list and so missed
        // `inviteToken` — an unauthenticated account-takeover credential (see
        // utils/sanitizeUser.js). THREE separate sanitisers existed in this
        // codebase and none stripped it; delegating here means one list to
        // correct rather than three to keep in step (#984).
        //
        // listEmployees is why this matters beyond the filed handler: it was
        // correctly company-scoped by #928 and still returned every pending
        // colleague's live token, through this function.
        return sanitizeUser(user);
    },

    /**
     * Compare a plaintext password with a user's hashed password
     * @param {string} plaintext - Plaintext password to check
     * @param {string} hashedPassword - Hashed password to compare against
     * @returns {boolean} True if passwords match
     */
    async comparePassword(plaintext, hashedPassword) {
        if (!plaintext || !hashedPassword) return false;
        return bcrypt.compare(plaintext, hashedPassword);
    },

    /**
     * Hash a plaintext password
     * @param {string} plaintext - Plaintext password to hash
     * @returns {string} Hashed password
     */
    async hashPassword(plaintext) {
        return bcrypt.hash(plaintext, SALT_ROUNDS);
    },

    /**
     * Check if user has permission
     * @param {Object} user - User object
     * @param {string} permission - Permission to check
     * @returns {boolean} True if has permission
     */
    hasPermission(user, permission) {
        if (!user || !user.permissions) return false;
        if (user.permissions.includes('admin:all')) return true;
        return user.permissions.includes(permission);
    },

    /**
     * Get permissions for role
     * @param {string} role - Role name
     * @returns {Array} Permissions array
     */
    getPermissionsForRole(role) {
        return rolePermissions[role] || [];
    },

    // Expose base model methods
    find: baseModel.find.bind(baseModel),
    findOne: baseModel.findOne.bind(baseModel),
    findById: baseModel.findById.bind(baseModel),
    updateOne: invalidatingWrite(baseModel.updateOne.bind(baseModel)),
    updateMany: invalidatingWrite(baseModel.updateMany.bind(baseModel), { many: true }),
    findOneAndUpdate: invalidatingWrite(baseModel.findOneAndUpdate.bind(baseModel)),
    findByIdAndUpdate: invalidatingWrite(baseModel.findByIdAndUpdate.bind(baseModel), { byId: true }),
    deleteOne: invalidatingWrite(baseModel.deleteOne.bind(baseModel)),
    deleteMany: invalidatingWrite(baseModel.deleteMany.bind(baseModel), { many: true }),
    findOneAndDelete: invalidatingWrite(baseModel.findOneAndDelete.bind(baseModel)),
    findByIdAndDelete: invalidatingWrite(baseModel.findByIdAndDelete.bind(baseModel), { byId: true }),
    countDocuments: baseModel.countDocuments.bind(baseModel),
    exists: baseModel.exists.bind(baseModel),
    distinct: baseModel.distinct.bind(baseModel),
    aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = User;
