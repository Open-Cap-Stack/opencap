'use strict';

/**
 * Employee Invite Controller
 *
 * Phase 3: Employee invite flow
 *
 * Endpoints:
 *   POST /api/v1/employees/invite        — admin/founder/manager sends invite
 *   POST /api/v1/employees/accept-invite — employee accepts invite and sets password
 *   GET  /api/v1/employees               — list employees for a company
 *   GET  /api/v1/employees/:userId       — get a single employee record
 */

const crypto = require('crypto');
const { signUserToken } = require('../utils/jwtSigner');
const User = require('../models/User');
const { sendEmployeeInvite } = require('../services/inviteEmailService');
const { sanitizeUser } = require('../utils/sanitizeUser');
const { assertCompanyOwnership, isPlatformRole } = require('../middleware/companyScope');

const INVITE_TOKEN_TTL_HOURS = 72;

// ---------------------------------------------------------------------------
// Helper: generate a cryptographically random invite token
// ---------------------------------------------------------------------------
function generateInviteToken() {
  return crypto.randomBytes(32).toString('hex');
}

// ---------------------------------------------------------------------------
// POST /api/v1/employees/invite
// ---------------------------------------------------------------------------
exports.inviteEmployee = async (req, res) => {
  try {
    const { email, firstName, lastName, equityGrantId } = req.body;

    // Validate required fields
    if (!email) {
      return res.status(400).json({ error: 'email is required' });
    }
    if (!firstName) {
      return res.status(400).json({ error: 'firstName is required' });
    }
    if (!lastName) {
      return res.status(400).json({ error: 'lastName is required' });
    }

    // Check for duplicate email
    const existing = await User.findByEmail(email.trim().toLowerCase());
    if (existing) {
      return res.status(409).json({ error: 'A user with that email already exists' });
    }

    const inviteToken = generateInviteToken();
    const inviteTokenExpires = new Date(
      Date.now() + INVITE_TOKEN_TTL_HOURS * 60 * 60 * 1000
    ).toISOString();

    const newUser = await User.create({
      email: email.trim().toLowerCase(),
      firstName,
      lastName,
      // Placeholder password — replaced when the employee accepts the invite
      password: crypto.randomBytes(32).toString('hex'),
      role: 'employee',
      status: 'pending',
      companyId: req.user?.companyId || null,
      inviteToken,
      inviteTokenExpires,
      invitedBy: req.user?.userId || null,
      ...(equityGrantId ? { equityGrantId } : {})
    });

    // Send invite email via Resend
    await sendEmployeeInvite({
      to: email,
      firstName,
      companyName: req.user?.companyName || null,
      inviteToken,
    }).catch(err => {
      // Email failure is non-fatal — the invite record is already created
      console.error('[EmployeeInvite] Email send failed:', err.message);
    });

    return res.status(201).json({
      success: true,
      userId: newUser.userId,
      inviteToken
    });
  } catch (error) {
    console.error('[employeeInviteController.inviteEmployee]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// POST /api/v1/employees/accept-invite
// ---------------------------------------------------------------------------
exports.acceptInvite = async (req, res) => {
  try {
    const { inviteToken, password } = req.body;

    if (!inviteToken) {
      return res.status(400).json({ error: 'inviteToken is required' });
    }
    if (!password) {
      return res.status(400).json({ error: 'password is required' });
    }

    // Find user by invite token
    const user = await User.findOne({ inviteToken });
    if (!user) {
      return res.status(404).json({ error: 'Invite token not found or already used' });
    }

    // Check token expiry
    if (user.inviteTokenExpires && new Date(user.inviteTokenExpires) < new Date()) {
      return res.status(400).json({ error: 'Invite token has expired' });
    }

    // Hash the new password and activate the account
    const hashedPassword = await User.hashPassword(password);

    // Use the _id from the findOne result — ZeroDB's findOneAndUpdate can't
    // reliably filter by arbitrary fields like inviteToken
    const userId = user._id || user.userId;
    const updatedUser = await User.findByIdAndUpdate(
      userId,
      {
        password: hashedPassword,
        status: 'active',
        inviteToken: null,
        inviteTokenExpires: null,
        lastLogin: new Date().toISOString()
      },
      { new: true }
    );

    // Fall back to the original user record if update didn't return the full object
    const effectiveUser = updatedUser || { ...user, status: 'active' };

    // Issue a JWT for immediate login
    const tokenPayload = {
      userId: effectiveUser.userId || userId,
      email: effectiveUser.email || user.email,
      role: effectiveUser.role || user.role || 'employee',
      companyId: effectiveUser.companyId || user.companyId
    };

    // Issue #1180: signed through the shared helper, which throws when
    // JWT_SECRET is unset rather than falling back to a public literal.
    const token = signUserToken(tokenPayload);

    // Sanitize — strip sensitive fields
    const safeUser = { ...effectiveUser };
    delete safeUser.password;
    delete safeUser.passwordResetToken;
    delete safeUser.passwordResetExpires;
    delete safeUser.inviteToken;
    delete safeUser.inviteTokenExpires;

    return res.status(200).json({
      token,
      user: safeUser
    });
  } catch (error) {
    console.error('[employeeInviteController.acceptInvite]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/employees
// ---------------------------------------------------------------------------
exports.listEmployees = async (req, res) => {
  try {
    // A falsy companyId must mean "return nothing". Leaving companyId off the
    // query left `{ role: 'employee' }`, which returned every company's
    // employee User rows — confirmed live leaking 14 records, with email
    // addresses, to a self-registered account with no company (see #834).
    const companyId = req.user?.companyId;
    if (!companyId) return res.status(200).json([]);

    const employees = await User.find({ role: 'employee', companyId });

    return res.status(200).json(employees.map(u => User.toJSON(u)));
  } catch (error) {
    console.error('[employeeInviteController.listEmployees]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/employees/:userId
// ---------------------------------------------------------------------------
exports.getEmployee = async (req, res) => {
  try {
    const { userId } = req.params;
    const requestingUser = req.user;

    const employee = await User.findOne({ userId });

    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    // Issue #922/#937: "admins/founders/managers can view any" meant ANY
    // company's. `founder`, `admin` and `manager` are ordinary per-company
    // roles (#1007/#1008), so the privileged branch carried no company term and
    // a manager at one company could read an employee record at another.
    //
    // Compounded by the sanitisation gap below, that was not a read leak but a
    // cross-tenant ACCOUNT TAKEOVER: the response carried the employee's live
    // `inviteToken`, and `POST /employees/accept-invite` is unauthenticated and
    // accepts only `{ inviteToken, password }`.
    //
    // #928 fixed `listEmployees` and left this handler untouched, which is what
    // #937 caught by reading the file rather than trusting the closing comment.
    // Tenancy is a PRECONDITION now: establish the company first, then apply
    // the per-record role rule inside it.
    //
    // A caller may always read their OWN record regardless of company — the
    // employee self-service case, which cannot cross a tenant boundary because
    // it compares userId to the caller's own.
    const isSelf =
      !!requestingUser?.userId && employee.userId === requestingUser.userId;

    if (!isSelf && !isPlatformRole(requestingUser?.role)) {
      // Only platform roles cross companies (#1007/#1008). Everyone else needs
      // the record to belong to their own company, and a record whose tenancy
      // cannot be established is denied rather than assumed (#970).
      if (!assertCompanyOwnership(req, res, employee)) return undefined;

      // Within the caller's own company the original role rule still applies:
      // a plain `employee` may read only their own record.
      const PRIVILEGED_ROLES = ['super_admin', 'admin', 'founder', 'manager'];
      if (!PRIVILEGED_ROLES.includes(requestingUser.role)) {
        return res.status(403).json({ error: 'Access denied: you may only view your own record' });
      }
    }

    // Issue #922/#937: this deleted three fields and NOT `inviteToken` /
    // `inviteTokenExpires`. Delegated to the shared sanitiser, where those are
    // now listed — the central list's omission was the root cause rather than
    // this handler's. Note the token is withheld even on a legitimate
    // SAME-company read: a manager viewing their own company's pending hire
    // still must not receive a credential that would let them claim it.
    return res.status(200).json(sanitizeUser(employee));
  } catch (error) {
    console.error('[employeeInviteController.getEmployee]', error.message);
    return res.status(500).json({ error: error.message });
  }
};
