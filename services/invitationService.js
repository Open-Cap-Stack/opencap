'use strict';

/**
 * Invitation Service
 *
 * Issue #2259: provisions an EMPLOYEE invitation for the generic
 * `POST /api/v1/invites` endpoint.
 *
 * The invites controller used to persist a bare row through
 * `databaseAdapter.create(...)` — which neither created a login, nor sent an
 * email, nor tied the invitee to a company. An invited employee therefore had
 * no way to accept and log in, so the Gcore "employee-level data privacy"
 * requirement (each employee sees only their own ESOP) had no account to hang
 * off of.
 *
 * This service reuses the SAME proven primitives the dedicated
 * `POST /api/v1/employees/invite` flow (employeeInviteController) already uses —
 * a pending `User` row carrying a single-use `inviteToken`, redeemed by
 * `POST /api/v1/employees/accept-invite` (inviteRedemptionService) — so there is
 * one account-creation mechanism, not two that can drift apart on the
 * credential check or the role the minted JWT carries (the #1546 lesson).
 *
 * The companyId is ALWAYS supplied by the caller (resolved server-side from the
 * auth context in the controller, never from the request body — #1145/#1203).
 */

const crypto = require('crypto');
const User = require('../models/User');
const { sanitizeUser } = require('../utils/sanitizeUser');
const emailService = require('./emailService');

// Keep the TTL identical to employeeInviteController so a token minted through
// either path expires on the same clock.
const INVITE_TOKEN_TTL_HOURS = 72;

/**
 * Generate a cryptographically random, single-use invite token.
 * @returns {string} 64-char hex token
 */
function generateInviteToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Build the accept-invite link an admin can hand to the invitee when email
 * delivery is unavailable. Mirrors emailService.sendEmployeeInvite's URL shape
 * so the two never point at different pages.
 * @param {string} inviteToken
 * @returns {string}
 */
function buildInviteLink(inviteToken) {
  const appUrl = process.env.FRONTEND_URL || 'https://opencapstack.com';
  return `${appUrl}/accept-invite?token=${inviteToken}`;
}

/**
 * Provision an employee invitation: create a pending User scoped to the
 * company, carrying a single-use invite token, and trigger the invite email.
 *
 * Email failure is NON-FATAL by design: the invite record already exists and
 * the returned `inviteLink` lets an admin deliver it out of band. This matches
 * employeeInviteController.inviteEmployee, which also swallows a send failure.
 *
 * @param {Object} params
 * @param {string} params.email      - invitee email (required)
 * @param {string} params.firstName  - invitee first name (required)
 * @param {string} params.lastName   - invitee last name (required)
 * @param {string} params.companyId  - resolved server-side (required)
 * @param {string} [params.companyName] - for the email body
 * @param {string} [params.invitedBy]   - inviting user's id
 * @param {string} [params.equityGrantId] - optional grant to link on accept
 * @returns {Promise<{userId:string, email:string, role:string, status:string,
 *   companyId:string, inviteToken:string, inviteLink:string, emailSent:boolean}>}
 * @throws {Error} with `.status` 400 for missing fields, 409 for a duplicate
 */
async function provisionEmployeeInvite({
  email,
  firstName,
  lastName,
  companyId,
  companyName,
  invitedBy,
  equityGrantId,
}) {
  const fail = (status, message) => {
    const err = new Error(message);
    err.status = status;
    return err;
  };

  if (!email) throw fail(400, 'email is required');
  if (!firstName) throw fail(400, 'firstName is required');
  if (!lastName) throw fail(400, 'lastName is required');
  if (!companyId) throw fail(403, 'Access denied: no company scope');

  const normalizedEmail = String(email).trim().toLowerCase();

  // Reject a duplicate before minting anything, the way the dedicated employee
  // invite does — a second invite to an existing account is a 409, not a new
  // shadow user.
  const existing = await User.findByEmail(normalizedEmail);
  if (existing) {
    throw fail(409, 'A user with that email already exists');
  }

  const inviteToken = generateInviteToken();
  const inviteTokenExpires = new Date(
    Date.now() + INVITE_TOKEN_TTL_HOURS * 60 * 60 * 1000
  ).toISOString();

  const newUser = await User.create({
    email: normalizedEmail,
    firstName,
    lastName,
    // Placeholder password — replaced when the employee accepts the invite and
    // sets their own. A random value means the account cannot be logged into
    // until redemption even if the row leaked.
    password: crypto.randomBytes(32).toString('hex'),
    role: 'employee',
    status: 'pending',
    companyId,
    inviteToken,
    inviteTokenExpires,
    invitedBy: invitedBy || null,
    ...(equityGrantId ? { equityGrantId } : {}),
  });

  let emailSent = true;
  try {
    await emailService.sendEmployeeInvite({
      to: normalizedEmail,
      firstName,
      companyName: companyName || null,
      inviteToken,
    });
  } catch (err) {
    // Non-fatal: the invite record is already created and the caller still gets
    // the link back so delivery can happen out of band.
    emailSent = false;
    console.error('[invitationService] invite email send failed:', err.message);
  }

  return {
    userId: newUser.userId,
    email: normalizedEmail,
    role: 'employee',
    status: 'pending',
    companyId,
    inviteToken,
    inviteLink: buildInviteLink(inviteToken),
    emailSent,
  };
}

/**
 * Issue #2267: normalize a pending `User` row (the record an employee invite
 * actually creates — see `provisionEmployeeInvite`) into the invite shape the
 * Team UI "Invitations" list reads: `{ email, role, status, invitedAt }` plus
 * identifiers for per-row actions (re-send / revoke).
 *
 * The user row is sanitized first so the single-use `inviteToken` — a full
 * account-takeover credential (#922/#937) — never rides out in the list, the
 * way `listEmployees` leaked it before sanitizeUser owned that field.
 *
 * `invitedAt` prefers the explicit invite timestamp if one is ever set, else
 * the row's `createdAt` (synthesised by the base model on create), so the UI
 * always has a time to show.
 *
 * @param {Object} user - a pending User row
 * @returns {Object} invite-shaped record
 */
function normalizePendingUserInvite(user) {
  const safe = sanitizeUser(user) || {};
  return {
    id: safe.userId || safe._id || null,
    userId: safe.userId || null,
    email: safe.email || null,
    firstName: safe.firstName || null,
    lastName: safe.lastName || null,
    role: safe.role || null,
    status: safe.status || 'pending',
    companyId: safe.companyId || null,
    invitedBy: safe.invitedBy || null,
    invitedAt: safe.invitedAt || safe.createdAt || null,
    createdAt: safe.createdAt || null,
    // Flags the UI/consumer that this invite is backed by a pending User row
    // (the employee-invite path), not an `invite_management` row.
    source: 'user',
  };
}

/**
 * Issue #2267: list a company's pending invitations that live on `User` rows.
 *
 * ROOT CAUSE this addresses: `POST /api/v1/invites` with role `employee`
 * provisions a pending `User` (status `pending`) and NEVER writes an
 * `invite_management` row, but `GET /api/v1/invites` only read the
 * `invite_management` table — so the Team UI list was always empty even though
 * the invite (and its email) had gone out. This returns those pending users in
 * the invite shape the list expects, so `GET /invites` can merge them with any
 * `invite_management` rows.
 *
 * Company-scoped (#1145): the caller passes the server-resolved companyId; the
 * query is pinned to it, so one company never sees another's pending invitees
 * (whose rows carry email addresses).
 *
 * @param {string} companyId - server-resolved company scope (required)
 * @returns {Promise<Array<Object>>} normalized pending invites (empty if none)
 */
async function listCompanyInvites(companyId) {
  if (!companyId) return [];
  const pendingUsers = await User.find({ companyId, status: 'pending' });
  if (!Array.isArray(pendingUsers)) return [];
  return pendingUsers.map(normalizePendingUserInvite);
}

module.exports = {
  provisionEmployeeInvite,
  buildInviteLink,
  generateInviteToken,
  listCompanyInvites,
  normalizePendingUserInvite,
  INVITE_TOKEN_TTL_HOURS,
};
