/**
 * Settings Controller
 *
 * Handles user and company settings management operations including
 * retrieving and updating notification, security, and preference settings.
 *
 * Issue #189: Add Settings Management Endpoints
 */

const Settings = require('../models/Settings');
const User = require('../models/User');
const Company = require('../models/Company');

const { isPlatformRole } = require('../middleware/companyScope');

/**
 * Issue #1094: decide whether a caller may act on a company's settings.
 *
 * The three company-settings handlers each hand-rolled this, and all three
 * diverged from the shared rule in the same direction — toward permitting.
 *
 * THE WORST CASE WAS A CHECK THAT READ AS PRESENT AND WAS UNCONDITIONALLY TRUE.
 * getCompanySettings accepted `user.permissions.includes('read:companies')` as
 * an override, and `read:companies` is held by ALL NINE roles. Verified by
 * enumerating rolePermissions rather than reading the map by eye:
 *
 *   read:companies   9/9  super_admin admin founder accountant investor
 *                         manager employee service_provider client
 *   write:companies  4/9  super_admin admin founder manager
 *   admin:all        2/9  super_admin admin
 *
 * So `hasAccess` was always true for any authenticated caller and the 403 below
 * it was unreachable — any logged-in user could read any company's settings.
 * updateCompanySettings had the same shape with `write:companies`, which still
 * includes `founder` and `manager`: ordinary per-company roles, not platform
 * tiers.
 *
 * This is #1068's lesson one layer up. There a control referenced the right
 * value without enforcing it; here a control computes an access decision from
 * a permission every role holds. Both review as correct — a reader sees a
 * `hasAccess` computation and a 403, which is the most convincing possible
 * disguise for no check at all.
 *
 * SEPARATELY, `admin:all` was being used as "all tenants" when it means "all
 * permissions". That is exactly the confusion #1007/#1008 settled: admin is
 * company-scoped, only super_admin is platform-wide. Treating `admin:all` as
 * cross-tenant scope let any admin reset (delete) any company's settings. The
 * permission map is about WHAT a caller may do, never WHOSE data.
 *
 * Returns true only for a genuine platform role or a caller in the company.
 */
const mayAccessCompanySettings = (user, companyId, company) => {
    if (isPlatformRole(user?.role)) {
        return true;
    }

    const callerCompanyId = user?.companyId;
    if (!callerCompanyId) {
        return false;
    }

    // Equality asserted rather than trusted, and String()-normalised, matching
    // the shared helper. Both the requested id and the resolved company's own
    // id are compared because the lookup accepts either form.
    return (
        String(callerCompanyId) === String(companyId) ||
        (company?.companyId !== undefined &&
            String(callerCompanyId) === String(company.companyId))
    );
};

/**
 * Get current user's settings
 * @route GET /api/v1/users/settings
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getUserSettings = async (req, res) => {
    try {
        // Get userId from authenticated user
        const userId = req.user.userId;

        if (!userId) {
            return res.status(401).json({ error: 'User not authenticated' });
        }

        // Get settings from database
        let settings = await Settings.getUserSettings(userId);

        // If settings don't exist, create default settings
        if (!settings) {
            settings = await Settings.createUserSettings(userId);
        }

        res.status(200).json(settings);
    } catch (error) {
        console.error('Error fetching user settings:', error);
        res.status(500).json({
            error: 'Error fetching user settings',
            message: error.message
        });
    }
};

/**
 * Update current user's settings
 * @route PUT /api/v1/users/settings
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const updateUserSettings = async (req, res) => {
    try {
        // Get userId from authenticated user
        const userId = req.user.userId;

        if (!userId) {
            return res.status(401).json({ error: 'User not authenticated' });
        }

        // Issue #1541: `companyId` is stripped BEFORE the emptiness check, not
        // after, and that ordering is the whole fix.
        //
        // middleware/companyScope.js's enforceCompanyScope (app.js's third
        // global /api/v1 gate) unconditionally stamps `req.body.companyId` on
        // every POST/PUT/PATCH. So by the time this handler runs, the body is
        // NEVER empty for any caller who has a company — which made the 400
        // guard below unreachable in production, and silently persisted a
        // tenancy field into a record keyed by userId.
        //
        // Measured before fixing: `PUT /api/v1/users/settings` with `send({})`
        // returned 200 and called Settings.updateUserSettings(userId,
        // { companyId: 'company_123' }).
        //
        // Note the asymmetry this corrects: updateCompanySettings already does
        // `delete updates.companyId` (:250), so the company handler was immune
        // while the per-user handler — the one where a companyId is actually
        // meaningless — was not.
        const updates = { ...(req.body || {}) };
        delete updates.companyId;

        // Validate that we have updates
        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ error: 'No settings updates provided' });
        }

        // Don't allow updating settingsId, userId, or settingsType
        delete updates.settingsId;
        delete updates.userId;
        delete updates.settingsType;
        delete updates.createdAt;

        // Check if settings exist, if not create them first
        let settings = await Settings.getUserSettings(userId);
        if (!settings) {
            settings = await Settings.createUserSettings(userId);
        }

        // Update settings (supports partial updates)
        const updatedSettings = await Settings.updateUserSettings(userId, updates);

        res.status(200).json(updatedSettings);
    } catch (error) {
        console.error('Error updating user settings:', error);

        // Handle validation errors
        if (error.message.includes('Invalid settings')) {
            return res.status(400).json({
                error: 'Validation failed',
                message: error.message
            });
        }

        res.status(500).json({
            error: 'Error updating user settings',
            message: error.message
        });
    }
};

/**
 * Get company settings by company ID
 * @route GET /api/v1/companies/:id/settings
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const getCompanySettings = async (req, res) => {
    try {
        const { id: companyId } = req.params;

        // Verify company exists
        const company = await Company.findByCompanyId(companyId) || await Company.findById(companyId);
        if (!company) {
            return res.status(404).json({ error: 'Company not found' });
        }

        // Check if user has access to this company
        const userId = req.user.userId;
        const user = await User.findByUserId(userId) || await User.findById(userId);

        if (!user) {
            return res.status(401).json({ error: 'User not found' });
        }

        // Issue #1094: the `read:companies` override here made this true for
        // every authenticated caller (all 9 roles hold it), so the 403 was
        // unreachable. Now a platform role or membership of the company.
        if (!mayAccessCompanySettings(user, companyId, company)) {
            return res.status(403).json({ error: 'Access denied to company settings' });
        }

        // Get settings from database
        let settings = await Settings.getCompanySettings(companyId);

        // If settings don't exist, create default settings
        if (!settings) {
            settings = await Settings.createCompanySettings(companyId);
        }

        res.status(200).json(settings);
    } catch (error) {
        console.error('Error fetching company settings:', error);
        res.status(500).json({
            error: 'Error fetching company settings',
            message: error.message
        });
    }
};

/**
 * Update company settings by company ID
 * @route PUT /api/v1/companies/:id/settings
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const updateCompanySettings = async (req, res) => {
    try {
        const { id: companyId } = req.params;
        const updates = req.body;

        // Validate that we have updates
        if (!updates || Object.keys(updates).length === 0) {
            return res.status(400).json({ error: 'No settings updates provided' });
        }

        // Verify company exists
        const company = await Company.findByCompanyId(companyId) || await Company.findById(companyId);
        if (!company) {
            return res.status(404).json({ error: 'Company not found' });
        }

        // Check if user has access to modify this company's settings
        const userId = req.user.userId;
        const user = await User.findByUserId(userId) || await User.findById(userId);

        if (!user) {
            return res.status(401).json({ error: 'User not found' });
        }

        // Check if user has write access to company settings
        // Issue #1094: `write:companies` is held by founder and manager —
        // ordinary per-company roles — so this override let them write any
        // company's settings.
        if (!mayAccessCompanySettings(user, companyId, company)) {
            return res.status(403).json({ error: 'Access denied to modify company settings' });
        }

        // Don't allow updating settingsId, companyId, or settingsType
        delete updates.settingsId;
        delete updates.companyId;
        delete updates.settingsType;
        delete updates.createdAt;

        // Check if settings exist, if not create them first
        let settings = await Settings.getCompanySettings(companyId);
        if (!settings) {
            settings = await Settings.createCompanySettings(companyId);
        }

        // Update settings (supports partial updates)
        const updatedSettings = await Settings.updateCompanySettings(companyId, updates);

        res.status(200).json(updatedSettings);
    } catch (error) {
        console.error('Error updating company settings:', error);

        // Handle validation errors
        if (error.message.includes('Invalid settings')) {
            return res.status(400).json({
                error: 'Validation failed',
                message: error.message
            });
        }

        res.status(500).json({
            error: 'Error updating company settings',
            message: error.message
        });
    }
};

/**
 * Reset user settings to defaults
 * @route POST /api/v1/users/settings/reset
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const resetUserSettings = async (req, res) => {
    try {
        const userId = req.user.userId;

        if (!userId) {
            return res.status(401).json({ error: 'User not authenticated' });
        }

        // Delete existing settings if they exist
        const existingSettings = await Settings.getUserSettings(userId);
        if (existingSettings) {
            await Settings.userSettingsModel.deleteOne({ userId });
        }

        // Create new default settings
        const settings = await Settings.createUserSettings(userId);

        res.status(200).json({
            message: 'Settings reset to defaults',
            settings
        });
    } catch (error) {
        console.error('Error resetting user settings:', error);
        res.status(500).json({
            error: 'Error resetting user settings',
            message: error.message
        });
    }
};

/**
 * Reset company settings to defaults
 * @route POST /api/v1/companies/:id/settings/reset
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
const resetCompanySettings = async (req, res) => {
    try {
        const { id: companyId } = req.params;

        // Verify company exists
        const company = await Company.findByCompanyId(companyId) || await Company.findById(companyId);
        if (!company) {
            return res.status(404).json({ error: 'Company not found' });
        }

        // Check if user has admin access
        const userId = req.user.userId;
        const user = await User.findByUserId(userId) || await User.findById(userId);

        if (!user) {
            return res.status(401).json({ error: 'User not found' });
        }

        // Issue #1094 (third instance, not in the report — found by auditing
        // every handler rather than the two named). This one DID compare the
        // company, but `admin:all` short-circuited it, and `admin:all` means
        // "all permissions", not "all tenants" — the exact confusion #1007/
        // #1008 settled. So any admin could RESET, i.e. delete, any company's
        // settings. The destructive handler had the most permissive bypass.
        //
        // Reset additionally requires admin rights within the company, so the
        // role check is kept on top of the scope check rather than replaced by
        // it: scope answers "whose data", the role answers "may they destroy
        // it". Conflating those is what produced the bug above.
        const isCompanyAdmin = String(user.role || '').toLowerCase() === 'admin';
        if (!mayAccessCompanySettings(user, companyId, company) ||
            !(isPlatformRole(user.role) || isCompanyAdmin)) {
            return res.status(403).json({ error: 'Admin access required to reset company settings' });
        }

        // Delete existing settings if they exist
        const existingSettings = await Settings.getCompanySettings(companyId);
        if (existingSettings) {
            await Settings.companySettingsModel.deleteOne({ companyId });
        }

        // Create new default settings
        const settings = await Settings.createCompanySettings(companyId);

        res.status(200).json({
            message: 'Company settings reset to defaults',
            settings
        });
    } catch (error) {
        console.error('Error resetting company settings:', error);
        res.status(500).json({
            error: 'Error resetting company settings',
            message: error.message
        });
    }
};

module.exports = {
    getUserSettings,
    updateUserSettings,
    getCompanySettings,
    updateCompanySettings,
    resetUserSettings,
    resetCompanySettings
};
