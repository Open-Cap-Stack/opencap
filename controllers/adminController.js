/**
 * Admin Controller
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 *
 * Handles CRUD operations for admin users using DatabaseAdapter
 * for ZeroDB migration support
 */

const databaseAdapter = require('../services/databaseAdapter');

/**
 * Create a new admin
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createAdmin = async (req, res) => {
  const { UserID, Name, Email, UserRoles, NotificationSettings } = req.body;

  if (!UserID || !Name || !Email || !UserRoles || !NotificationSettings) {
    return res.status(400).json({ message: "Invalid admin data" });
  }

  try {
    const createdAdmin = await databaseAdapter.create('Admin', {
      UserID,
      Name,
      Email,
      UserRoles,
      NotificationSettings,
    });
    return res.status(201).json(createdAdmin);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Get all admins
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAllAdmins = async (req, res) => {
  try {
    const admins = await databaseAdapter.find('Admin', {}, {});
    if (admins.length === 0) {
      return res.status(404).json({ message: 'No admins found' });
    }
    res.status(200).json(admins);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * Get admin by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAdminById = async (req, res) => {
  try {
    const admin = await databaseAdapter.findById('Admin', req.params.id);

    if (!admin) {
      return res.status(404).json({ message: "Admin not found" });
    }

    res.status(200).json(admin);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Update admin by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateAdmin = async (req, res) => {
  try {
    const updatedAdmin = await databaseAdapter.findByIdAndUpdate(
      'Admin',
      req.params.id,
      req.body,
      { new: true }
    );

    if (!updatedAdmin) {
      return res.status(404).json({ message: "Admin not found" });
    }

    res.status(200).json(updatedAdmin);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Delete admin by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteAdmin = async (req, res) => {
  try {
    const deletedAdmin = await databaseAdapter.findByIdAndDelete('Admin', req.params.id);

    if (!deletedAdmin) {
      return res.status(404).json({ message: "Admin not found" });
    }

    res.status(200).json({ message: "Admin deleted" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Login admin
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.loginAdmin = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    // Find admin by email using DatabaseAdapter
    const admin = await databaseAdapter.findOne('Admin', { Email: email });
    if (!admin) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    // In a real implementation, you would verify the password here
    // For now, we'll require the JWT_SECRET environment variable
    if (!process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET environment variable is required');
    }

    // Return success without a token (requires proper JWT implementation)
    res.status(501).json({
      message: "Login functionality requires proper JWT implementation",
      error: "JWT authentication not yet implemented"
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Logout admin
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
/**
 * Issue #1319: returned `200 {"message":"Admin logged out"}` having invalidated
 * no session and no token. See changePassword below for why these stubs now
 * answer 501 rather than a success they did not deliver.
 */
exports.logoutAdmin = async (req, res) => {
  res.status(501).json({
    message: 'Admin logout is not implemented',
    error: 'NOT_IMPLEMENTED',
  });
};

/**
 * Change admin password
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 *
 * Issue #1319: this returned `200 {"message":"Password changed"}` from an EMPTY
 * body — no lookup, no hashing, no write. A 200 on a no-op is worse than an
 * error, and worse here than on the sibling stubs:
 *
 *   - A super_admin rotating a credential they believe is compromised is told
 *     the old password is dead. It is not. A silent no-op is actively more
 *     dangerous than a loud failure on a credential-rotation endpoint.
 *   - Any runbook or automation built on this response reads 200 as
 *     confirmation, so the gap propagates into operational assumptions.
 *
 * 501 rather than 404 or 410: the route exists, the caller was authorised to
 * reach it, and the server has no implementation — which is precisely what 501
 * means. 404 would imply the endpoint is gone (it is still mounted and still
 * reachable) and 410 would imply it once worked; by #1319's evidence this CRUD
 * has never functioned, so "gone" would be a second untruth. It also matches
 * what loginAdmin already returns, so all three auth stubs agree.
 *
 * Deliberately NOT implemented, and deliberately not deleted. #1319 proposes
 * removing the admins CRUD but gates that on inspecting the orphaned SINGULAR
 * `admin` table — the model name 'Admin' resolves to `admin` (no tableNameMap
 * entry) while the provisioned schema is `admins`, and databaseAdapter
 * auto-creates the missing table, so past createAdmin calls may have written
 * real records there. That check needs live ZeroDB access, which is
 * unavailable, so the deletion stays open and this change only stops the
 * endpoints lying.
 */
exports.changePassword = async (req, res) => {
  // A real, fully implemented password change already exists at
  // PUT /api/v1/auth/change-password (authController.changePassword: verifies
  // the current password, enforces strength rules, hashes and writes). Naming
  // it here means the 501 tells the caller where to go instead of leaving them
  // to discover that this endpoint was always a stub.
  res.status(501).json({
    message: 'Admin password change is not implemented; use PUT /api/v1/auth/change-password',
    error: 'NOT_IMPLEMENTED',
  });
};

/**
 * Activate all pending user accounts
 * Issue #513: Users created with status='pending' when SMTP was not configured
 * are locked out. This endpoint bulk-activates them.
 *
 * POST /api/v1/admin/users/activate-pending
 * Query params:
 *   dry_run=true  - preview affected users without making changes
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.activatePendingUsers = async (req, res) => {
  try {
    // Issue #1159: the old check was
    // `['admin','super_admin'].includes(req.user.role)` — the pre-#1007
    // spelling that treats a company-scoped `admin` as platform-wide, and
    // case-sensitive in the way #1252 just fixed in hasRole. Normalised here
    // for the same reason: `role` is resolved from a stored user record, not a
    // validated enum, so its casing is whatever was written.
    const role = String(req.user?.role || '').toLowerCase();
    if (!req.user || !['admin', 'super_admin', 'superadmin'].includes(role)) {
      return res.status(403).json({ message: 'Admin access required' });
    }

    const dryRun = req.query.dry_run === 'true';
    const User = require('../models/User');
    const { isPlatformRole } = require('../middleware/companyScope');

    // Issue #1159: this swept EVERY tenant. `User.find({ status: 'pending' })`
    // carried no companyId filter, so any company-scoped admin could
    // bulk-activate every pending account platform-wide — defeating the
    // email-verification gate #851 added, since authMiddleware refuses any
    // user who is not 'active' and this flipped them all — and could read back
    // `{ userId, email, createdAt }` for all of them, a platform-wide account
    // enumeration. That response leak is why the dry_run path is scoped too:
    // read-only mode was the cheapest way to harvest the list.
    //
    // models/User.js:41 carries companyId, so unlike the tenancy-less admins
    // table this half is scoped by filter rather than by role. #970: a
    // company-scoped caller with no companyId is refused outright rather than
    // being allowed to fall through to the unscoped sweep.
    const platformWide = isPlatformRole(req.user.role);
    if (!platformWide && !req.user.companyId) {
      return res.status(403).json({ message: 'Admin access required' });
    }

    // Find users with pending status — scoped to the caller's own company
    // unless the caller holds a platform role.
    const pendingUsers = await User.find(
      platformWide
        ? { status: 'pending' }
        : { status: 'pending', companyId: req.user.companyId }
    );

    if (!pendingUsers || pendingUsers.length === 0) {
      return res.status(200).json({
        message: 'No pending accounts found',
        activated: 0,
        users: []
      });
    }

    const userSummaries = pendingUsers.map(u => ({
      userId: u.userId,
      email: u.email,
      createdAt: u.createdAt
    }));

    if (dryRun) {
      return res.status(200).json({
        message: `Dry run: found ${pendingUsers.length} pending account(s)`,
        dryRun: true,
        count: pendingUsers.length,
        users: userSummaries
      });
    }

    // Activate each pending user
    let activated = 0;
    const errors = [];

    for (const user of pendingUsers) {
      try {
        await User.updateOne(
          { _id: user._id },
          { $set: { status: 'active', updatedAt: new Date() } }
        );
        activated++;
      } catch (err) {
        errors.push({ userId: user.userId, email: user.email, error: err.message });
      }
    }

    return res.status(200).json({
      message: `Activated ${activated} of ${pendingUsers.length} pending account(s)`,
      activated,
      failed: errors.length,
      errors: errors.length > 0 ? errors : undefined,
      users: userSummaries
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
