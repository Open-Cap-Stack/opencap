const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { requireUserNotAgent, hasRole } = require('../../middleware/rbacMiddleware');
const adminController = require('../../controllers/adminController');

// Apply authentication middleware to all routes — agents are blocked from admin panel
router.use(authenticateToken);
router.use(requireUserNotAgent);

// Issue #1159: these were all gated hasRole(['super_admin', 'admin']).
//
// Per the resolved #1007/#1008 decision, plain `admin` is COMPANY-scoped; only
// super_admin is platform-wide (middleware/companyScope.js:52, PLATFORM_ROLES).
// The `admins` table carries NO tenancy column at all — see
// scripts/createZeroDBTables.js:82, whose fields are UserID / Name / Email /
// UserRoles / NotificationSettings — so there is nothing to filter these
// handlers by, and any company's own admin had full cross-tenant read, write
// and delete over every Admin record on the platform.
//
// Scoping by role rather than by companyId is therefore not a shortcut, it is
// the only correct option: filtering on a column no stored row has is the #1033
// trap, where `{companyId: undefined}` matches everything while reading like a
// fix. These are platform-wide administrative records, so super_admin only —
// the same shape as the #921/#1118 precedent in subscriptionRoutes.js:54-57.
//
// (The duplicate `POST /admins` mount that used to sit here — createAdmin was
// registered twice, identically — is removed. The second registration was
// unreachable, but it is exactly how a laxer gate survives a review that only
// checks the first occurrence.)
router.post('/admins', hasRole(['super_admin']), adminController.createAdmin);                       // Create a new admin
router.get('/admins', hasRole(['super_admin']), adminController.getAllAdmins);                       // Retrieve all admins
router.get('/admins/:id', hasRole(['super_admin']), adminController.getAdminById);                   // Retrieve a single admin by ID
router.put('/admins/:id', hasRole(['super_admin']), adminController.updateAdmin);                    // Update an admin by ID
router.delete('/admins/:id', hasRole(['super_admin']), adminController.deleteAdmin);                 // Delete an admin by ID
router.post('/admins/login', adminController.loginAdmin);                  // Route for admin login
router.post('/admins/logout', adminController.logoutAdmin);                // Route for admin logout
router.put('/admins/:id/change-password', hasRole(['super_admin']), adminController.changePassword); // Change admin password

// Issue #513: Bulk-activate pending user accounts.
// Issue #1159: left reachable by `admin`, but the handler now scopes the sweep
// to the caller's own company — unlike the admins table, models/User.js:41
// carries companyId, so this one is scoped by filter rather than by role.
router.post('/users/activate-pending', hasRole(['super_admin', 'admin']), adminController.activatePendingUsers);

module.exports = router;