'use strict';

/**
 * Single-use invite-token redemption.
 * Issue #1546 (the #1333 race family, applied to a credential rather than a ledger).
 *
 * TWO unauthenticated public endpoints redeem an invite token to activate an
 * account and set its password — `POST /api/v1/employees/accept-invite` and
 * `POST /api/v1/service-providers/accept-invite`. Both were read-check-write
 * with the write conditioned on nothing:
 *
 *     const user = await User.findOne({ inviteToken });   // READ
 *     if (expired) refuse;                               // CHECK
 *     await User.findByIdAndUpdate(user._id, { ... });    // WRITE, unconditional
 *     const token = signUserToken(...);                   // and mint a JWT
 *
 * Two concurrent redemptions of the same still-valid token both pass the check
 * before either write lands, so both write and both get a 200 with a signed
 * JWT. The last write silently decides the account's real password, while the
 * other caller walks away holding a live session for an account whose password
 * they do not know — a session that outlives the credential it was tied to.
 *
 * Reachable with no authentication at all, and reachable NON-maliciously: a
 * double-click, or a client retrying after a slow response, is the same race.
 *
 * WHY THIS IS A SHARED HELPER AND NOT TWO FIXES
 *
 * #984: N hand-rolled copies of one rule drift apart. The two handlers already
 * demonstrate the drift — identical logic, but one wrote via
 * `findByIdAndUpdate(user._id, ...)` and the other via
 * `findOneAndUpdate({ inviteToken }, ...)`. Fixing them separately would leave
 * two different single-use guards to keep in step, and this one is a
 * credential check.
 *
 * WHY NOT `guardedTransition` DIRECTLY, WHICH #1546 SUGGESTS
 *
 * It is the right primitive and is used underneath. But it cannot be called
 * with `filter: { inviteToken }`, which is the obvious reading, because it
 * reuses the caller's filter for a POST-WRITE RE-READ — and this write NULLS
 * the invite token. Verified rather than assumed: with `{ inviteToken }` as
 * the filter, `guardedTransition` returns `null`, and both handlers would then
 * throw on `updatedUser.userId` — turning a race fix into a 500 on the happy
 * path.
 *
 * So the token is resolved to the row's STABLE business key first, and the
 * guarded write filters on that. The token is then re-checked inside the
 * precondition, which runs against the freshly-read row whose version is the
 * one being asserted — so "has this token already been spent" is evaluated
 * against the same snapshot the write is conditional on, which is the entire
 * point.
 */

const User = require('../models/User');
const { guardedTransition } = require('../models/base/guardedTransition');

/** Thrown when the token is absent, expired, or already spent. */
class InviteRedemptionError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'InviteRedemptionError';
    this.status = status;
  }
}

/**
 * The message a caller gets when the token does not resolve to a live invite.
 *
 * Deliberately IDENTICAL for "no such token" and "already redeemed" — the two
 * must not be distinguishable, or the endpoint becomes an oracle telling an
 * attacker which guessed tokens were real. The pre-existing handlers already
 * used this wording for the not-found case; the race loser now joins it.
 */
const NOT_FOUND_MESSAGE = 'Invite token not found or already used';

/**
 * Is this row's invite still live?
 *
 * @param {Object} row - a freshly-read user row
 * @returns {string|null} a refusal message, or null to allow
 */
function refuseIfNotRedeemable(row) {
  // The token being cleared is the single-use marker. Checking it on the FRESH
  // row is what makes the second concurrent caller lose: by the time its
  // precondition runs against the post-winner row, the token is null.
  if (!row.inviteToken) return NOT_FOUND_MESSAGE;

  // `status: 'active'` is the second marker, checked independently. Either one
  // being set means the invite is spent; requiring both would let a row that
  // was half-written by some other path be redeemed again.
  if (row.status === 'active') return NOT_FOUND_MESSAGE;

  if (row.inviteTokenExpires && new Date(row.inviteTokenExpires) < new Date()) {
    // Expiry IS safe to distinguish: it tells a legitimate invitee something
    // actionable ("ask for a new invite") and reveals nothing an attacker
    // could not learn by waiting.
    return 'Invite token has expired';
  }

  return null;
}

/**
 * Redeem an invite token exactly once: set the password, activate the account,
 * and clear the token, in a single version-asserted write.
 *
 * Of N concurrent callers holding the same token, exactly one reaches the
 * success path. The rest get `InviteRedemptionError` and so never reach the
 * caller's `signUserToken` — which is the actual security property, since a
 * JWT minted for a password that did not win is a session nobody can account
 * for.
 *
 * @param {Object} params
 * @param {string} params.inviteToken
 * @param {string} params.password - plaintext; hashed here
 * @param {string[]} [params.allowedRoles] - if given, the row's role must be one
 *   of these. Keeps the employee endpoint from redeeming a service-provider
 *   invite and vice versa.
 * @returns {Promise<Object>} the post-write user row
 * @throws {InviteRedemptionError}
 */
async function redeemInviteToken({ inviteToken, password, allowedRoles = null }) {
  if (!inviteToken) throw new InviteRedemptionError('inviteToken is required', 400);
  if (!password) throw new InviteRedemptionError('password is required', 400);

  const found = await User.findOne({ inviteToken });

  /**
   * #979: ZeroDB substring-matches string fields on reads, so a token filter
   * can return a row whose token merely CONTAINS the supplied value. For an
   * invite token that is an authentication bypass — a short guessed prefix
   * could match a real token — so the value is re-compared exactly here.
   *
   * This is not theoretical for this field: invite tokens are generated as hex
   * strings, so a prefix of a real token is a plausible guess, and a substring
   * match would accept it.
   */
  if (!found || String(found.inviteToken ?? '') !== String(inviteToken)) {
    throw new InviteRedemptionError(NOT_FOUND_MESSAGE, 404);
  }

  if (allowedRoles && !allowedRoles.includes(found.role)) {
    // Same opaque message: which endpoint a token belongs to is not something
    // an unauthenticated caller should be able to probe.
    throw new InviteRedemptionError(NOT_FOUND_MESSAGE, 404);
  }

  // Report expiry before attempting the write, so a legitimately-expired
  // invite gets its own actionable message rather than the generic refusal.
  const earlyRefusal = refuseIfNotRedeemable(found);
  if (earlyRefusal) {
    throw new InviteRedemptionError(earlyRefusal, earlyRefusal === NOT_FOUND_MESSAGE ? 404 : 400);
  }

  // Hashing is slow by design (bcrypt), which WIDENS the race window — all the
  // more reason the write below is conditional rather than trusting the read
  // above.
  const hashedPassword = await User.hashPassword(password);

  const stableKey = found.userId
    ? { userId: found.userId }
    : { _id: found._id || found.row_id };

  try {
    return await guardedTransition({
      model: User,
      // The stable key, NOT { inviteToken } — see the header note.
      filter: stableKey,
      statusField: 'status',
      nextStatus: 'active',
      // Re-checked against the freshly-read row inside guardedTransition, so
      // the single-use decision and the write assert the same version.
      precondition: refuseIfNotRedeemable,
      fields: {
        password: hashedPassword,
        inviteToken: null,
        inviteTokenExpires: null,
        lastLogin: new Date().toISOString(),
      },
      notFoundMessage: NOT_FOUND_MESSAGE,
    });
  } catch (error) {
    // A lost race and a spent token are the same thing to the caller, and must
    // read the same way: 409 would tell an attacker their timing was close.
    if (error && (error.code === 'TRANSITION_CONFLICT' || error.code === 'VERSION_CONFLICT')) {
      throw new InviteRedemptionError(NOT_FOUND_MESSAGE, 404);
    }
    if (error && error.message === NOT_FOUND_MESSAGE) {
      throw new InviteRedemptionError(NOT_FOUND_MESSAGE, 404);
    }
    if (error && error.message === 'Invite token has expired') {
      throw new InviteRedemptionError(error.message, 400);
    }
    throw error;
  }
}

module.exports = {
  redeemInviteToken,
  refuseIfNotRedeemable,
  InviteRedemptionError,
  NOT_FOUND_MESSAGE,
};
