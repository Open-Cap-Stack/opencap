/**
 * User Sanitization Utility
 * Issue #386: Remove password from API responses
 *
 * Provides utilities to remove sensitive fields from user objects
 * before sending them in API responses.
 */

/**
 * List of sensitive fields to remove from user objects.
 *
 * Issue #922/#937: `inviteToken` and `inviteTokenExpires` were missing, and
 * their absence HERE is the root cause rather than any one handler's bug.
 *
 * An invite token is a full ACCOUNT-TAKEOVER credential, not merely sensitive:
 * `POST /api/v1/employees/accept-invite` is UNAUTHENTICATED and takes only
 * `{ inviteToken, password }`. It then sets the password, activates the account
 * and issues a JWT. So whoever reads a pending employee's token owns that
 * account, in whatever company it belongs to.
 *
 * It belongs next to `password` for that reason. Every other entry on this list
 * protects a credential that still requires something else (knowing an email,
 * passing a login); this one requires nothing at all.
 *
 * THE DRIFT THAT HID IT. Two places already knew to strip it, each with its own
 * local code — `SPVInvestor.js`'s `stripInviteToken` helper and
 * `employeeSelfServiceController.getMyProfile`'s inline delete. The rule was
 * understood twice and written down nowhere shared, which is the #984 shape:
 * the knowledge lived in copies, so the central list never acquired it and
 * every other consumer leaked. `models/User.js`'s `toJSON` had the same gap and
 * now delegates here.
 *
 * Note `SPVInvestor` spells the expiry `inviteTokenExpiry` while User rows use
 * `inviteTokenExpires`. Both are listed — a sanitiser that silently misses a
 * field over a spelling difference is how this class of bug recurs.
 */
const SENSITIVE_FIELDS = [
  'password',
  'inviteToken',
  'inviteTokenExpires',
  'inviteTokenExpiry',
  'verificationToken',
  'verificationTokenExpires',
  'resetPasswordToken',
  'resetPasswordExpires',
  'passwordResetToken',
  'passwordResetExpires',
  '__v'
];

const LEGACY_AVATAR_KEYS = [
  'profile.avatar', 'profile.avatarThumbnail',
  'profile.avatarFileId', 'profile.avatarThumbnailFileId'
];

/**
 * Remove sensitive fields from a user object
 * @param {Object} user - User object (can be Mongoose doc or plain object)
 * @returns {Object} Sanitized user object without sensitive fields
 */
function sanitizeUser(user) {
  if (!user) return null;

  // Convert Mongoose document to plain object if needed
  const userObj = user.toObject ? user.toObject() : { ...user };

  // Photos saved before profile writes were fixed sit under literal
  // 'profile.avatar…' keys. Fold them into `profile` for the response.
  for (const key of LEGACY_AVATAR_KEYS) {
    const field = key.slice('profile.'.length);
    if (userObj[key] && !userObj.profile?.[field]) {
      userObj.profile = { ...(userObj.profile || {}), [field]: userObj[key] };
    }
    delete userObj[key];
  }

  // Remove sensitive fields
  SENSITIVE_FIELDS.forEach(field => {
    delete userObj[field];
  });

  return userObj;
}

/**
 * Remove sensitive fields from an array of user objects
 * @param {Array} users - Array of user objects
 * @returns {Array} Array of sanitized user objects
 */
function sanitizeUsers(users) {
  if (!Array.isArray(users)) return [];
  return users.map(user => sanitizeUser(user));
}

/**
 * Remove password field using destructuring (for inline use)
 * @param {Object} user - User object
 * @returns {Object} User object without password
 */
function removePassword(user) {
  if (!user) return null;
  const { password, ...userWithoutPassword } = user;
  return userWithoutPassword;
}

module.exports = {
  sanitizeUser,
  sanitizeUsers,
  removePassword,
  SENSITIVE_FIELDS,
  LEGACY_AVATAR_KEYS
};
