/**
 * Invite Management Controller - ZeroDB Migration
 * Issue #20 - Batch 3 Controllers
 * Uses DatabaseAdapter for database-agnostic operations
 */

const databaseAdapter = require('../services/databaseAdapter');
const User = require('../models/User');
const { getPlanById } = require('../config/stripe');
const invitationService = require('../services/invitationService');
const { isValidEmailFormat } = require('../utils/emailFormat');
const { isPlatformRole } = require('../middleware/companyScope');

// Issue #2273: the roles an invite may carry. Mirrors the User model's own
// role enum (models/User.js) — an invite mints a User, so the invite's role
// must be a role a User can hold. Lowercased comparison, since createInvite
// already normalises role for its employee-path branch and the Team UI has
// historically sent capitalised spellings. A create whose role is absent or
// outside this set is a 400, not a stored invite with a null/garbage role.
const VALID_INVITE_ROLES = [
  'super_admin', 'admin', 'founder', 'investor',
  'manager', 'employee', 'client', 'accountant', 'service_provider'
];

/**
 * Issue #2273: validate POST /api/v1/invites input BEFORE any row is created.
 *
 * The bug: an empty `{}` body returned 201 and persisted a pending
 * user/invite with `email: null, role: null` — an undeletable orphan that
 * pollutes the invite list. POST /digital-signatures already rejects an
 * incomplete body with a 400; this makes the invite create match that.
 *
 * THROWS a 'Validation error: …' so the single catch in createInvite can turn
 * it into a 400 without swallowing it into the generic 500 that path otherwise
 * returns. The message names the offending field.
 *
 * @param {Object} body - the request body
 * @throws {Error} on missing/invalid email or role
 */
function validateInviteInput(body = {}) {
  const { email, role } = body;

  if (email === undefined || email === null || String(email).trim() === '') {
    throw new Error('Validation error: email is required');
  }
  if (!isValidEmailFormat(email)) {
    throw new Error('Validation error: email is not a valid email address');
  }

  if (role === undefined || role === null || String(role).trim() === '') {
    throw new Error('Validation error: role is required');
  }
  if (!VALID_INVITE_ROLES.includes(String(role).toLowerCase())) {
    throw new Error(
      `Validation error: role must be one of ${VALID_INVITE_ROLES.join(', ')}`
    );
  }
}

const {
  resolveTargetCompanyId,
  assertCompanyOwnership,
  stripTenancyFields,
} = require('../middleware/companyScope');

/**
 * Issue #923: resolve an invite and confirm it belongs to the caller's company.
 *
 * getInviteById/updateInvite/deleteInvite had no tenancy check of any kind —
 * they resolved by `req.params.id` and acted. The route admits
 * super_admin/admin/founder/manager/service_provider, and all but the first are
 * ordinary per-company roles (#1007/#1008), so any of them could read, rewrite
 * or delete another company's invite.
 *
 * An invite is an ACCOUNT-CREATION primitive, which makes the write side worse
 * than the read: rewriting another company's pending invite redirects who gets
 * an account there, and deleting one silently revokes a stranger's onboarding.
 *
 * Returns the invite when access is allowed; otherwise the response has already
 * been sent (404 absent, 403 cross-company) and the caller must return.
 */
const resolveOwnedInvite = async (req, res) => {
  const invite = await databaseAdapter.findById(MODEL_NAME, req.params.id);
  if (!invite) {
    res.status(404).json({ message: 'Invite not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, invite)) return null;
  return invite;
};
// Issue #2259: the model name MUST be one `databaseAdapter._modelToTableName`
// can resolve. 'Invite' is NOT in its `tableNameMap` and NOT grandfathered in
// `FALLBACK_ALLOWED_MODELS`, so every adapter call here threw
// `UNMAPPED_MODEL_TABLE` (#1023's fail-fast guard) and was caught into a blanket
// 500 — the exact symptom reported: GET/POST /api/v1/invites returned 500 even
// with a valid founder token. The existing unit test MOCKED databaseAdapter, so
// `_modelToTableName` never ran and the bug was invisible to it; it only
// manifested against the real adapter in production.
//
// 'InviteManagement' IS mapped (-> the real `invite_management` table, the same
// table models/inviteManagementModel.js declares via createModel), so the
// handlers resolve a known table and stop throwing. A guard test now exercises
// the REAL adapter resolution for this name so a mocked unit test can never hide
// a recurrence (tests/security/inviteModelResolvable.test.js).
const MODEL_NAME = 'InviteManagement';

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

exports.createInvite = async (req, res) => {
  try {
    // Issue #1203: this read `req.user?.companyId || req.body.companyId`, so a
    // caller whose token carried no company got to NAME one — and an invite is
    // an account-creation primitive, so that plants a foothold in the named
    // company AND charges the seat against that company's plan, since the limit
    // check below is evaluated on whichever companyId won.
    //
    // The same expression has been fixed under #894/#1065/#1043/#1138 and the
    // #950 sweep; resolveTargetCompanyId honours a client-supplied company for
    // platform tiers only and pins everyone else to their JWT company.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }
    req.body.companyId = companyId;

    // Issue #2273: reject an incomplete body with a 400 BEFORE provisioning a
    // user or persisting a row. An empty `{}` previously returned 201 and
    // created an orphan invite (null email/role). Validation runs ahead of the
    // seat-limit check so a malformed request never consumes a seat slot either.
    // The validation error is returned here rather than falling through to the
    // generic 500 catch — a missing field is a client error, not a server one.
    try {
      validateInviteInput(req.body);
    } catch (validationError) {
      return res.status(400).json({ message: validationError.message });
    }

    // A platform role reaches every company, so only a platform caller offers one.
    if (isPlatformRole(req.body.role) && !isPlatformRole(req.user?.role)) {
      return res.status(403).json({ message: 'You cannot invite someone with that role' });
    }

    // Enforce user seat limit: count existing users + pending invites against the plan cap
    if (companyId) {
      const planId = await getCompanyPlanId(companyId);
      const plan = getPlanById(planId || 'free');
      const limit = plan?.limits?.users ?? 5;

      if (limit !== -1) {
        const [userCount, pendingInviteCount] = await Promise.all([
          User.countDocuments({ companyId }),
          databaseAdapter.count(MODEL_NAME, { companyId, status: { $in: ['pending', 'sent'] } })
        ]);
        const total = userCount + pendingInviteCount;
        if (total >= limit) {
          return res.status(403).json({
            message: `User limit reached. Your ${planId} plan allows up to ${limit} team members (${userCount} active, ${pendingInviteCount} pending). Upgrade to invite more.`,
            code: 'USER_SEAT_LIMIT_REACHED',
            limit,
            current: userCount,
            pending: pendingInviteCount
          });
        }
      }
    }

    // Issue #2259: an EMPLOYEE invite must actually provision a login, not just
    // persist a row. Delegate to invitationService, which creates a pending
    // `User` carrying a single-use invite token and sends the accept-invite
    // email — the SAME primitives the dedicated POST /employees/invite flow
    // uses, so there is one account-creation mechanism (the #1546 lesson). The
    // companyId is the server-resolved one above, never the body's (#1145).
    const role = String(req.body.role || '').toLowerCase();
    if (role === 'employee') {
      try {
        const provisioned = await invitationService.provisionEmployeeInvite({
          email: req.body.email,
          firstName: req.body.firstName,
          lastName: req.body.lastName,
          companyId,
          companyName: req.user?.companyName || null,
          invitedBy: req.user?.userId || null,
          equityGrantId: req.body.equityGrantId,
        });
        return res.status(201).json(provisioned);
      } catch (err) {
        // Validation / duplicate errors carry an explicit HTTP status; surface
        // it rather than collapsing a 400/409 into a 500.
        if (err && err.status) {
          return res.status(err.status).json({ message: err.message });
        }
        throw err;
      }
    }

    const savedInvite = await databaseAdapter.create(MODEL_NAME, req.body);
    res.status(201).json(savedInvite);
  } catch (error) {
    console.error('Error creating invite:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

exports.getAllInvites = async (req, res) => {
  try {
    // Issue #923/#1033: `if (companyId) query.companyId` skipped itself for a
    // caller with no company scope, returning every company's invites — and
    // invite rows carry the invitee's email address.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json([]);

    // Issue #2267: the Team UI "Invitations" list was always empty because the
    // employee-invite path (the common case — see createInvite / #2259) records
    // the pending state on a `User` row (status `pending`), NOT on an
    // `invite_management` row, yet this handler only read `invite_management`.
    //
    // Return BOTH: the legacy `invite_management` rows (non-employee invites)
    // AND the company's pending `User`-backed invites, each company-scoped
    // server-side (#1145). invitationService normalizes the pending users into
    // the invite shape and strips the single-use token before it leaves.
    const [managementInvites, userInvites] = await Promise.all([
      databaseAdapter.find(MODEL_NAME, { companyId }),
      invitationService.listCompanyInvites(companyId),
    ]);

    const invites = [
      ...(Array.isArray(managementInvites) ? managementInvites : []),
      ...(Array.isArray(userInvites) ? userInvites : []),
    ];
    res.status(200).json(invites);
  } catch (error) {
    console.error('Error fetching invites:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

exports.getInviteById = async (req, res) => {
  try {
    const invite = await resolveOwnedInvite(req, res);
    if (!invite) return undefined;
    res.status(200).json(invite);
  } catch (error) {
    console.error('Error fetching invite by ID:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

exports.updateInvite = async (req, res) => {
  try {
    // Issue #923: authorize before writing.
    if (!(await resolveOwnedInvite(req, res))) return undefined;

    // #1170's shape: the ownership check answers "may this caller edit this
    // invite?", not "may they change which company it belongs to?". Without the
    // strip, a caller could reassign a pending invite into their own company
    // and then legitimately administer it.
    const updates = stripTenancyFields(req.body, req.user);
    if (isPlatformRole(updates.role) && !isPlatformRole(req.user?.role)) {
      return res.status(403).json({ message: 'You cannot invite someone with that role' });
    }

    const updatedInvite = await databaseAdapter.findByIdAndUpdate(MODEL_NAME, req.params.id, updates, { new: true });
    if (!updatedInvite) {
      return res.status(404).json({ message: 'Invite not found' });
    }
    res.status(200).json(updatedInvite);
  } catch (error) {
    console.error('Error updating invite:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

exports.deleteInvite = async (req, res) => {
  try {
    // Issue #923: authorize before an irreversible delete.
    if (!(await resolveOwnedInvite(req, res))) return undefined;

    const result = await databaseAdapter.findByIdAndDelete(MODEL_NAME, req.params.id);
    if (!result) {
      return res.status(404).json({ message: 'Invite not found' });
    }
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting invite:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};
