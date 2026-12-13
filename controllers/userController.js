/**
 * User Controller
 *
 * Handles user management operations with ZeroDB.
 * Uses User model directly for database operations.
 *
 * Issue #15: Migrate User controller to ZeroDB
 * Issue #187: Add Profile Photo Upload Endpoint
 */

const User = require('../models/User');
const { resolveTargetCompanyId, isCompanyScopeSatisfied, isPlatformRole } = require('../middleware/companyScope');
const ApiKey = require('../models/ApiKey');
const StripeCustomer = require('../models/StripeCustomer');
const bcrypt = require('bcrypt');
const fileStorageService = require('../services/fileStorageService');
const sharp = require('sharp');
const { sanitizeUser, sanitizeUsers, LEGACY_AVATAR_KEYS } = require('../utils/sanitizeUser');

// Clears any pre-fix photo keys, so an old URL cannot come back after a change.
const clearLegacyAvatarKeys = (user) => Object.fromEntries(
  LEGACY_AVATAR_KEYS.filter((key) => user[key]).map((key) => [key, null])
);
const { refuseNonScalarQueryParams } = require('../utils/queryScalars');

const { getPlanById } = require('../config/stripe');

/**
 * Issue #1442: the query parameters `getAllUsers` forwards into its ZeroDB
 * filter. Each is a scalar string by API contract, so anything else is a
 * filter shape the API never offered and is refused.
 *
 * Named here rather than inlined so a future filter param is added to one list
 * instead of needing its own type check — the #984 drift in miniature.
 */
const QUERY_STRING_FILTERS = ['role', 'status'];

const SALT_ROUNDS = 10;

/** Maximum number of users that can be bulk-deleted in a single request */
const BULK_DELETE_MAX = 10;

/**
 * Check whether a company has hit its user seat limit.
 * Only the free plan has a seat cap (5 users).
 * Starter and Professional are usage-based with no seat limit.
 *
 * @param {string} companyId
 * @param {string} planId - e.g. 'free', 'starter', 'professional', 'enterprise'
 * @returns {{ allowed: boolean, limit: number, current: number }}
 */
async function checkUserSeatLimit(companyId, planId) {
  const plan = getPlanById(planId || 'free');
  const limit = plan?.limits?.users ?? 5; // default to free tier limit if unknown

  if (limit === -1) return { allowed: true, limit: -1, current: 0 }; // usage-based, no cap

  const current = await User.countDocuments({ companyId });
  return { allowed: current < limit, limit, current };
}

/**
 * Resolve a company's active plan ID.
 * Falls back to 'free' if no subscription record is found.
 *
 * @param {string} companyId
 * @returns {string} planId
 */
const { getCompanyPlanId: resolveCompanyPlanId } = require('../utils/activeSubscription');

// Issue #1991: this function was BYTE-IDENTICAL in investorController,
// inviteManagementController and userController, and all three had the same
// bug: `findOne` defaults no sort and `companyId` is not unique on
// `subscriptions`, so the plan enforced against a company came from an
// ARBITRARY one of its rows. Consolidated into utils/activeSubscription.js —
// the status rank that makes it correct is exactly the knowledge that does not
// survive copy-paste (the #1949 argument).
async function getCompanyPlanId(companyId) {
  const databaseAdapter = require('../services/databaseAdapter');
  return resolveCompanyPlanId(databaseAdapter, companyId);
}

/**
 * Create a new user
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const createUser = async (req, res) => {
  const { userId, name, username, email, password, role } = req.body;

  // Creating an account means choosing its role, so only company
  // administrators may do it, and only the platform tier may mint itself.
  if (!canAdministerUsers(req.user)) {
    return res.status(403).json({ error: 'Admin or founder access required' });
  }

  if (!userId || !name || !username || !email || !password || !role) {
    return res.status(400).json({ error: 'All fields are required' });
  }

  if (mayNotAssignRole(req.user, role)) {
    return res.status(403).json({ error: 'You cannot assign that role' });
  }

  try {
    // Enforce user seat limit for free plan
    const companyId = resolveTargetCompanyId(req);
    if (companyId) {
      const planId = await getCompanyPlanId(companyId);
      const seatCheck = await checkUserSeatLimit(companyId, planId);
      if (!seatCheck.allowed) {
        return res.status(403).json({
          error: `User limit reached. Your ${planId} plan allows up to ${seatCheck.limit} team members (currently ${seatCheck.current}). Upgrade to add more.`,
          code: 'USER_SEAT_LIMIT_REACHED',
          limit: seatCheck.limit,
          current: seatCheck.current
        });
      }
    }

    // Check if email already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ error: 'Email already exists' });
    }

    // Create user
    const user = await User.create({
      userId,
      name,
      username,
      email,
      password,
      role,
      // Without a company the new account is invisible to whoever made it.
      ...(companyId ? { companyId } : {})
    });

    // Issue #386: Remove password from response
    res.status(201).json(sanitizeUser(user));
  } catch (error) {
    console.error('Error creating user:', error);
    res.status(500).json({ error: 'Server error while creating user' });
  }
};

/**
 * Get all users
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getAllUsers = async (req, res) => {
  try {
    // Build filter from query params.
    //
    // companyId was applied only when the CALLER supplied it, with no fallback
    // to req.user.companyId and no rejection when absent — so omitting the
    // param returned the entire platform's user directory, every real account
    // on every tenant, to any authenticated caller (#849). The route's role
    // gate covers effectively every role including the self-registration
    // default, so this was reachable by a brand-new account.
    //
    // resolveTargetCompanyId honours a cross-company override for admin tiers
    // only and otherwise pins to the caller's own company.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(200).json({ users: [] });
    }
    // Issue #1442: query parameters are STRINGS by contract, but Express
    // parses `?role[$ne]=user` into an OBJECT, and this put it straight into
    // the filter — exposing an operator query surface the API never offered,
    // including `$regex`, which is a ReDoS primitive.
    //
    // REJECTED RATHER THAN STRIPPED, which is the load-bearing choice. The
    // existing `sanitizeMongoQuery` helper strips the operator key and leaves
    // `role: {}` behind — an empty object that constrains nothing, so the
    // query silently WIDENS to every role in the tenant. That is the #1033
    // evaporating-filter shape reached from a different direction: the caller
    // asked for a narrower set and would have been handed a broader one.
    //
    // Rejected rather than allowlisted, too: an allowlist must enumerate what
    // is dangerous, whereas "a query parameter is a string" enumerates what is
    // legitimate — the smaller and more durable set.
    if (refuseNonScalarQueryParams(req, res, QUERY_STRING_FILTERS)) return;

    const filter = { companyId };
    if (req.query.role) {
      filter.role = req.query.role;
    }
    if (req.query.status) {
      filter.status = req.query.status;
    }

    const users = await User.find(filter);
    // Issue #386: Remove passwords from all user responses
    res.status(200).json({ users: sanitizeUsers(users || []) });
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ error: 'Error fetching users' });
  }
};

/**
 * Issue #1077: the ownership gate every by-ID handler in this file must pass.
 *
 * Every handler in this file that resolves a User by a client-supplied id —
 * getUserById, updateUserById, deleteUserById, hardDeleteUserById and each
 * iteration of bulkDeleteUsers — acted on that record with no comparison
 * against the caller's company. (getProfile and the two profile-photo handlers
 * resolve by `req.user.userId` instead, so they are already self-scoped and are
 * deliberately left alone.) The route gate
 * (routes/v1/userRoutes.js) admits EVERY role — including `investor`, `client`
 * and `employee` — so the read, the write and the soft-delete were all reachable
 * by the platform's lowest-privilege authenticated account against any user
 * record on any tenant. On the User model specifically that is not a data leak
 * but an authentication-surface compromise: `updateUserById` writes `password`
 * (hashed on the way in) and `role`, so an unguarded write is a direct
 * account-takeover and privilege-escalation primitive.
 *
 * `hardDeleteUserById` and `bulkDeleteUsers` are included even though they
 * already gate on a role, because a role gate is not a tenancy gate: an `admin`
 * at company A passed their check and could then permanently destroy a user at
 * company B, with API-key revocation and Stripe-customer cleanup running
 * against the victim tenant. That is the strictly worse half of this issue and
 * the filed report did not name it.
 *
 * Returns true when the request has been answered (403) and the caller must
 * stop; false when it is safe to proceed. Deliberately 403 rather than 404 to
 * match the sibling behaviour already in this file and the shared helper's
 * contract — user ids here are already known to the caller in the enumeration
 * cases that matter, so anti-enumeration buys nothing a 403 does not.
 */
const denyCrossCompanyUser = (req, res, targetUser) => {
  if (isCompanyScopeSatisfied(targetUser, req.user)) {
    return false;
  }
  return !!res.status(403).json({
    error: 'Forbidden — user belongs to another company'
  });
};

/**
 * Issue #1077: fields on a User record that decide authentication and
 * authorization outcomes rather than describing the person.
 *
 * `companyId` was already stripped unconditionally below, but `role`,
 * `password`, `permissions`, `status` and `email` were not — and each is an
 * escalation or takeover primitive on its own: `role`/`permissions` grant
 * privilege, `password` and `email` both reset the credential used to sign in,
 * and `status` can reactivate a suspended account. Closing the cross-company
 * hole alone would still leave an `investor` or `client` at the SAME company
 * able to promote themselves to super_admin or seize a founder's account, which
 * the route's all-roles gate puts well within reach.
 */
const PRIVILEGED_USER_FIELDS = ['role', 'password', 'permissions', 'status', 'email'];

/**
 * Issue #1227: the list above mixes two kinds of field, and #1077's
 * `targetIsSelf` exemption was only ever valid for one of them.
 *
 * #1077's comment names exactly one motivating case — "changing your own
 * password is the normal flow" — and that is right. But `role`, `permissions`
 * and `status` rode the same exemption, so `PUT /api/v1/users/<own id>` with
 * `{"role":"super_admin"}` was accepted from any role the route admits, which
 * is every role including `client` and `investor`.
 *
 * That is the SAME escalation #693/#1197 closed on `PUT /auth/profile`, at the
 * endpoint that was supposed to be the hardened alternative to it, and it
 * escalates for the same reason: authMiddleware reads the role back off the
 * STORED ROW and the row wins over the signed token
 * (`const effectiveRole = user.role || decoded.role` — authMiddleware:239), so
 * the next request really is super_admin.
 *
 * `status` is the smaller variant of the same thing: a suspended user could set
 * `status: 'active'` on themselves, defeating the check at authMiddleware:235
 * that refuses non-active accounts.
 *
 * SELF-TARGETING IS A REASON TO REFUSE THESE, NOT A REASON TO ALLOW THEM.
 * Nobody sets their own role, permissions or status — not an admin, not a
 * super_admin. An admin changing SOMEONE ELSE'S role within their own company
 * stays legitimate (the account-management flow #1077 deliberately preserved);
 * only the self-targeted case is refused. Without that, one compromised admin
 * session silently becomes a compromised platform session.
 *
 * Verified before narrowing: the invite-acceptance flow activates accounts via
 * `User.findByIdAndUpdate` in employeeInviteController, not through this
 * handler, so refusing a self-targeted `status` write breaks no onboarding
 * path; and no test or flow relies on an admin self-demoting to reach the
 * last-admin guard below.
 */
const NEVER_SELF_EDITABLE_FIELDS = ['role', 'permissions', 'status'];

/**
 * Issue #1077: roles permitted to change the privileged fields above.
 *
 * Intentionally NOT middleware/companyScope.js's PLATFORM_ROLES — that set
 * answers "may act across companies" and is super_admin-only (#1007/#1008).
 * This set answers a different question, "may administer accounts within this
 * company", which `admin` and `founder` legitimately may. The two must not be
 * conflated: using PLATFORM_ROLES here would lock every company's own admins
 * out of managing their own users, and using this set for the tenancy check
 * would re-open the cross-company hole.
 */
const USER_ADMIN_ROLES = ['founder', 'admin', 'super_admin'];

const canAdministerUsers = (user) =>
  isPlatformRole(user?.role) ||
  USER_ADMIN_ROLES.includes(String(user?.role || '').toLowerCase());

// A platform role reaches every company, so only a platform caller grants one.
const mayNotAssignRole = (caller, role) =>
  isPlatformRole(role) && !isPlatformRole(caller?.role);

/**
 * Get user by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Issue #1077: the record must belong to the caller's company.
    if (denyCrossCompanyUser(req, res, user)) {
      return undefined;
    }
    // Issue #386: Remove password from response
    res.status(200).json(sanitizeUser(user));
  } catch (error) {
    console.error('Error fetching user by ID:', error);
    res.status(500).json({ error: 'Error fetching user' });
  }
};

/**
 * Get current user's profile
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getProfile = async (req, res) => {
  try {
    // The user ID is attached to the request by the auth middleware
    let user;

    // Try to find by userId first (new format)
    if (req.user.userId) {
      user = await User.findOne({ userId: req.user.userId });
    }
    // Fall back to _id if userId not found
    if (!user && req.user._id) {
      user = await User.findById(req.user._id);
    }

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Issue #386: Use sanitizeUser utility
    res.status(200).json(sanitizeUser(user));
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Error fetching user profile' });
  }
};

/**
 * Update user by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
// Issue #1077: the lockout check below and the privileged-field gate above ask
// the same question — "which roles administer a company's accounts" — so they
// share one definition rather than each carrying a copy that does not inherit
// corrections (the #984 drift).
const ADMIN_ROLES = USER_ADMIN_ROLES;

const updateUserById = async (req, res) => {
  try {
    const updateData = { ...req.body };

    const existingUser = await User.findById(req.params.id);
    if (!existingUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Issue #1077: the record must belong to the caller's company. Checked
    // BEFORE any write, and before the lockout probe below, which would
    // otherwise disclose another company's admin headcount.
    if (denyCrossCompanyUser(req, res, existingUser)) {
      return undefined;
    }

    // Issue #1077: role/password/permissions/status/email are authentication
    // and authorization controls, not profile data. The route admits every
    // role, so without this an investor or client could promote themselves or
    // overwrite a colleague's password. Callers may edit their OWN password and
    // email (the normal self-service flow); editing any of these on someone
    // else's record requires administering this company's accounts.
    const targetIsSelf =
      !!req.user?.userId && String(existingUser.userId) === String(req.user.userId);
    if (!targetIsSelf && !canAdministerUsers(req.user)) {
      const attempted = PRIVILEGED_USER_FIELDS.filter((f) => updateData[f] !== undefined);
      if (attempted.length > 0) {
        return res.status(403).json({
          error: 'Forbidden — administering another user\'s account requires an admin or founder role',
          fields: attempted
        });
      }
    }

    // Issue #1227: authorization state is never self-editable, whoever asks.
    // #1077's targetIsSelf exemption above was written for "changing your own
    // password", which is correct, but role/permissions/status rode it too —
    // leaving the #693/#1197 escalation open at this endpoint. Note the
    // `targetIsSelf ||`: an admin may still set SOMEONE ELSE'S role in their own
    // company (the flow #1077 preserved), but nobody sets their own, including
    // an admin or super_admin. Granting yourself authority is the definition of
    // escalation, and allowing it for admins means one compromised admin
    // session silently becomes a compromised platform session.
    const escalating = NEVER_SELF_EDITABLE_FIELDS.filter((f) => updateData[f] !== undefined);
    if (escalating.length > 0 && (targetIsSelf || !canAdministerUsers(req.user))) {
      return res.status(403).json({
        error: targetIsSelf
          ? 'Forbidden — role, permissions and status cannot be changed on your own account'
          : 'Forbidden — changing role, permissions or status requires an admin or founder role',
        fields: escalating
      });
    }

    if (updateData.role !== undefined && mayNotAssignRole(req.user, updateData.role)) {
      return res.status(403).json({ error: 'You cannot assign that role' });
    }

    // Prevent role demotion if user is the last admin/founder in their company
    if (updateData.role && ADMIN_ROLES.includes(existingUser.role) && !ADMIN_ROLES.includes(updateData.role)) {
      const companyAdmins = await User.find({
        companyId: existingUser.companyId,
        role: { $in: ADMIN_ROLES },
        _id: { $ne: existingUser._id },
        status: 'active'
      });
      if (!companyAdmins || companyAdmins.length === 0) {
        return res.status(400).json({
          error: 'Cannot change role — this is the only admin/founder in the company. Promote another user first.'
        });
      }
    }

    // Never overwrite companyId from the request body — it must stay with the original company
    delete updateData.companyId;

    // Hash password if it's being updated and not already hashed
    if (updateData.password && !updateData.password.startsWith('$2')) {
      updateData.password = await bcrypt.hash(updateData.password, SALT_ROUNDS);
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true }
    );
    if (!updatedUser) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Issue #386: Remove password from response
    res.status(200).json(sanitizeUser(updatedUser));
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({ error: 'Error updating user' });
  }
};

/**
 * Soft-delete user by ID (sets deletedAt timestamp)
 * Issue #485: Prevent orphaned data by preferring soft-delete
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const deleteUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Issue #1077: the record must belong to the caller's company. Checked
    // before the soft-delete probe so a cross-company caller cannot use the
    // 404-vs-200 difference to learn whether a foreign account is deactivated.
    if (denyCrossCompanyUser(req, res, user)) {
      return undefined;
    }

    // Issue #1077: deactivating an account is an account-administration action,
    // not a self-service one. The route gate admits every role, so without this
    // a `client` could deactivate a founder in their own company.
    if (!canAdministerUsers(req.user)) {
      return res.status(403).json({ error: 'Admin or founder access required' });
    }

    // Already soft-deleted
    if (user.deletedAt) {
      return res.status(404).json({ error: 'User not found' });
    }

    const now = new Date().toISOString();
    await User.findByIdAndUpdate(
      req.params.id,
      { deletedAt: now, status: 'inactive' },
      { new: true }
    );

    console.log(`[UserDelete] Soft-deleted user ${user.userId || req.params.id} by ${req.user?.userId || 'unknown'}`);
    res.status(200).json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ error: 'Error deleting user' });
  }
};

/**
 * Clean up all related data for a user being hard-deleted.
 * Issue #485: Prevent orphaned ZeroDB data, API keys, and billing records
 *
 * @param {Object} user - The user object being deleted
 * @param {string} adminUserId - ID of the admin performing the action
 * @returns {Object} Summary of cleanup actions
 */
const cleanupUserData = async (user, adminUserId) => {
  const userId = user.userId || user._id;
  const cleanup = { apiKeysRevoked: 0, stripeCustomerMarked: false, errors: [] };

  // 1. Revoke / delete API keys owned by this user (via partnerId which maps to userId)
  try {
    const apiKeys = await ApiKey.find({ partnerId: userId });
    for (const key of (apiKeys || [])) {
      await ApiKey.updateOne(
        { apiKeyId: key.apiKeyId },
        { $set: { status: 'revoked', revokedAt: new Date().toISOString() } }
      );
      cleanup.apiKeysRevoked++;
    }
  } catch (err) {
    cleanup.errors.push({ step: 'apiKeys', message: err.message });
  }

  // 2. Mark Stripe customer as deleted (soft -- no Stripe API call to avoid coupling)
  try {
    if (user.companyId) {
      const stripeCustomer = await StripeCustomer.findOne({ userId });
      if (!stripeCustomer && user.companyId) {
        // Also try by companyId
        const byCompany = await StripeCustomer.findOne({ companyId: user.companyId });
        if (byCompany) {
          await StripeCustomer.updateOne(
            { companyId: user.companyId },
            { $set: { metadata: { ...((byCompany.metadata) || {}), deletedUserId: userId, markedDeletedAt: new Date().toISOString() } } }
          );
          cleanup.stripeCustomerMarked = true;
        }
      } else if (stripeCustomer) {
        await StripeCustomer.updateOne(
          { userId },
          { $set: { metadata: { ...((stripeCustomer.metadata) || {}), deletedUserId: userId, markedDeletedAt: new Date().toISOString() } } }
        );
        cleanup.stripeCustomerMarked = true;
      }
    }
  } catch (err) {
    cleanup.errors.push({ step: 'stripeCustomer', message: err.message });
  }

  console.log(`[UserCleanup] User ${userId} cleanup by admin ${adminUserId}: apiKeys=${cleanup.apiKeysRevoked}, stripe=${cleanup.stripeCustomerMarked}, errors=${cleanup.errors.length}`);
  return cleanup;
};

/**
 * Hard-delete a single user (admin only)
 * Issue #485: Ensure cleanup of API keys, billing, and related data
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const hardDeleteUserById = async (req, res) => {
  try {
    if (!req.user || !['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Issue #1077: the role gate above is not a tenancy gate. An `admin` at
    // company A passed it and could then permanently destroy a user at company
    // B — with cleanupUserData revoking the victim tenant's API keys and
    // flagging their Stripe customer on the way. Checked before cleanup runs,
    // because a 403 returned after the keys are already revoked is no fix.
    if (denyCrossCompanyUser(req, res, user)) {
      return undefined;
    }

    const cleanup = await cleanupUserData(user, req.user.userId);

    // Now hard-delete the user record
    await User.findByIdAndDelete(req.params.id);

    console.log(`[UserHardDelete] Hard-deleted user ${user.userId || req.params.id} by admin ${req.user.userId}`);

    res.status(200).json({
      message: 'User permanently deleted',
      cleanup
    });
  } catch (error) {
    console.error('Error hard-deleting user:', error);
    res.status(500).json({ error: 'Error deleting user' });
  }
};

/**
 * Bulk delete users (admin only, with safety guards)
 * Issue #487: Prevent mass wipe by requiring confirmation and enforcing a cap
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const bulkDeleteUsers = async (req, res) => {
  try {
    if (!req.user || !['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const { userIds, confirm, hard } = req.body;

    // Validate userIds array
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ error: 'userIds must be a non-empty array' });
    }

    // Guard: require explicit confirmation
    if (confirm !== true) {
      return res.status(400).json({ error: 'Bulk delete requires explicit confirmation' });
    }

    // Guard: enforce maximum batch size
    if (userIds.length > BULK_DELETE_MAX) {
      return res.status(400).json({
        error: `Bulk delete limited to ${BULK_DELETE_MAX} users at a time`,
        requested: userIds.length,
        max: BULK_DELETE_MAX
      });
    }

    console.log(`[BulkDelete] Admin ${req.user.userId} initiating bulk delete of ${userIds.length} users: ${JSON.stringify(userIds)}, hard=${!!hard}`);

    const results = [];
    for (const id of userIds) {
      try {
        const user = await User.findById(id);
        if (!user) {
          results.push({ id, status: 'not_found' });
          continue;
        }

        // Issue #1077: per-id tenancy check. The handler's role gate let an
        // admin at one company submit a batch of up to BULK_DELETE_MAX ids
        // belonging to another tenant and have every one of them destroyed.
        // Reported as an explicit 'forbidden' status rather than skipped
        // silently, so a partially-refused batch is visible to the caller
        // instead of looking like the ids did not exist.
        if (!isCompanyScopeSatisfied(user, req.user)) {
          results.push({ id, status: 'forbidden' });
          continue;
        }

        if (hard === true) {
          // Hard delete with cleanup
          const cleanup = await cleanupUserData(user, req.user.userId);
          await User.findByIdAndDelete(id);
          results.push({ id, status: 'hard_deleted', cleanup });
        } else {
          // Soft delete
          const now = new Date().toISOString();
          await User.findByIdAndUpdate(id, { deletedAt: now, status: 'inactive' }, { new: true });
          results.push({ id, status: 'soft_deleted' });
        }
      } catch (err) {
        results.push({ id, status: 'error', error: err.message });
      }
    }

    console.log(`[BulkDelete] Completed: ${results.filter(r => r.status.includes('deleted')).length}/${userIds.length} deleted`);

    res.status(200).json({
      message: 'Bulk delete completed',
      results
    });
  } catch (error) {
    console.error('Error in bulk delete:', error);
    res.status(500).json({ error: 'Error processing bulk delete' });
  }
};

/**
 * Upload profile photo
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const uploadProfilePhoto = async (req, res) => {
  try {
    // Check if file was uploaded
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No photo file provided'
      });
    }

    // Get authenticated user ID
    const userId = req.user.userId;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    // Verify user exists
    let user = await User.findOne({ userId });
    if (!user && req.user._id) {
      user = await User.findById(req.user._id);
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Generate thumbnail (200x200px) using sharp
    const thumbnailBuffer = await sharp(req.file.buffer)
      .resize(200, 200, {
        fit: 'cover',
        position: 'center'
      })
      .jpeg({ quality: 90 })
      .toBuffer();

    // Prepare metadata for file storage
    const metadata = {
      userId: userId,
      fileType: 'profile_photo',
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      uploadedAt: new Date().toISOString()
    };

    // Upload original photo to ZeroDB
    const uploadResult = await fileStorageService.uploadFile(
      req.file.buffer,
      `profile-${userId}-${Date.now()}${req.file.originalname.substring(req.file.originalname.lastIndexOf('.'))}`,
      {
        companyId: user.companyId,
        uploadedBy: userId,
        category: 'profile_photos',
        metadata: metadata
      }
    );

    // Upload thumbnail to ZeroDB
    const thumbnailResult = await fileStorageService.uploadFile(
      thumbnailBuffer,
      `profile-thumb-${userId}-${Date.now()}.jpg`,
      {
        companyId: user.companyId,
        uploadedBy: userId,
        category: 'profile_photos',
        metadata: { ...metadata, isThumbnail: true }
      }
    );

    // Generate presigned URL for the photo (expires in 1 year)
    const photoUrl = await fileStorageService.getPresignedUrl(
      uploadResult.id,
      { expiresIn: 31536000 } // 1 year
    );

    const thumbnailUrl = await fileStorageService.getPresignedUrl(
      thumbnailResult.id,
      { expiresIn: 31536000 } // 1 year
    );

    // Update user profile with photo URLs
    // ZeroDB does not expand dotted keys, so write the whole profile object.
    const updateData = {
      ...clearLegacyAvatarKeys(user),
      profile: {
        ...(user.profile || {}),
        avatar: photoUrl.url,
        avatarThumbnail: thumbnailUrl.url,
        avatarFileId: uploadResult.id,
        avatarThumbnailFileId: thumbnailResult.id
      }
    };

    // ZeroDB: Use direct update without MongoDB $set operator
    const updatedUser = await User.findOneAndUpdate(
      { userId },
      updateData,
      { new: true }
    );

    // If update by userId failed, try by _id
    if (!updatedUser && user._id) {
      await User.findByIdAndUpdate(
        user._id,
        updateData,
        { new: true }
      );
    }

    res.status(200).json({
      success: true,
      photoUrl: photoUrl.url,
      thumbnailUrl: thumbnailUrl.url,
      message: 'Profile photo uploaded successfully'
    });
  } catch (error) {
    console.error('Error uploading profile photo:', error);

    // Handle specific errors
    if (error.message && error.message.includes('size exceeds')) {
      return res.status(400).json({
        success: false,
        message: 'File size exceeds maximum allowed size'
      });
    }

    if (error.message && error.message.includes('not allowed')) {
      return res.status(400).json({
        success: false,
        message: 'Invalid file type. Only image files are allowed'
      });
    }

    res.status(500).json({
      success: false,
      message: 'Failed to upload profile photo',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Delete profile photo
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const deleteProfilePhoto = async (req, res) => {
  try {
    // Get authenticated user ID
    const userId = req.user.userId;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    // Verify user exists
    let user = await User.findOne({ userId });
    if (!user && req.user._id) {
      user = await User.findById(req.user._id);
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Check if user has a profile photo
    const avatarFileId = user.profile?.avatarFileId || user['profile.avatarFileId'];
    const avatarThumbnailFileId = user.profile?.avatarThumbnailFileId || user['profile.avatarThumbnailFileId'];

    if (!avatarFileId) {
      return res.status(404).json({
        success: false,
        message: 'No profile photo to delete'
      });
    }

    // Delete files from ZeroDB storage
    try {
      await fileStorageService.deleteFile(avatarFileId, { soft: false });
      if (avatarThumbnailFileId) {
        await fileStorageService.deleteFile(avatarThumbnailFileId, { soft: false });
      }
    } catch (deleteError) {
      console.error('Error deleting files from storage:', deleteError);
      // Continue to update user profile even if file deletion fails
    }

    // Update user profile to remove photo URLs
    const updateData = {
      ...clearLegacyAvatarKeys(user),
      profile: {
        ...(user.profile || {}),
        avatar: null,
        avatarThumbnail: null,
        avatarFileId: null,
        avatarThumbnailFileId: null
      }
    };

    // ZeroDB: Use direct update without MongoDB $set operator
    await User.findOneAndUpdate(
      { userId },
      updateData,
      { new: true }
    );

    res.status(200).json({
      success: true,
      message: 'Profile photo deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting profile photo:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete profile photo',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

module.exports = {
  createUser,
  getAllUsers,
  getUserById,
  updateUserById,
  deleteUserById,
  hardDeleteUserById,
  bulkDeleteUsers,
  getProfile,
  uploadProfilePhoto,
  deleteProfilePhoto,
  BULK_DELETE_MAX
};
