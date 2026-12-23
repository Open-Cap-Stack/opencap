// routes/Company.js
/**
 * Company Routes
 * [Feature] OCAE-302: Implement role-based access control
 * [Feature] Issue #189: Add Settings Management Endpoints
 */

const express = require('express');
const multer = require('multer');
const companyController = require('../../controllers/Company');
const settingsController = require('../../controllers/settingsController');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole, hasPermission } = require('../../middleware/rbacMiddleware');
const { allowCompanySetup } = require('../../middleware/companySetupMiddleware');
const { logoFileFilter, MAX_LOGO_SIZE_BYTES } = require('../../middleware/logoUploadFilter');

const router = express.Router();

// Company-logo upload (issue #2298): memory storage so the buffer goes straight
// to fileStorageService.uploadFile (no temp file), an image-only filter, and a
// 2MB cap. multer rejects an oversize file with a LIMIT_FILE_SIZE error the
// handler below normalises to 400.
const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_SIZE_BYTES },
  fileFilter: logoFileFilter,
});

/**
 * Normalise multer upload errors (bad type, oversize) to 400 JSON instead of
 * letting them bubble to the global 500 handler. Mirrors the pattern the other
 * upload routes use for their own multer instances.
 */
const handleLogoUpload = (req, res, next) => {
  logoUpload.single('logo')(req, res, (err) => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'Logo exceeds the maximum size of 2MB'
          : err.message || 'Logo upload failed';
      return res.status(err.status || 400).json({ error: message });
    }
    return next();
  });
};

// POST /api/companies - Create a new company
// Allows first-time setup for users without a company; otherwise requires write:companies
router.post('/',
  authenticateToken,
  allowCompanySetup('write:companies'),
  companyController.createCompany
);

// GET /api/companies - Get all companies
// Requires: read:companies permission
router.get('/',
  authenticateToken,
  hasPermission('read:companies'),
  companyController.getAllCompanies
);

// GET /api/companies/by-company-id/:companyId - Get company by companyId (business identifier)
// Requires: read:companies permission
router.get('/by-company-id/:companyId',
  authenticateToken,
  hasPermission('read:companies'),
  companyController.getCompanyByCompanyId
);

// GET /api/companies/me/data-wallet - Issue #541: EIN/formation/registered-agent
// facts for the caller's own company. Mounted BEFORE /:id so the literal
// 'me' segment is never swallowed by the :id param route below. Role-gated
// inside the controller itself (admin/founder/super_admin only) -- deliberately
// tighter than hasPermission('read:companies'), which also reaches investor/
// accountant/manager/employee/client (see controllers/Company.js's
// DATA_WALLET_ROLES comment).
router.get('/me/data-wallet',
  authenticateToken,
  companyController.getDataWallet
);

// GET /api/companies/:id - Get company by ID
// Requires: read:companies permission
router.get('/:id',
  authenticateToken,
  hasPermission('read:companies'),
  companyController.getCompanyById
);

// GET /api/companies/:id/settings - Get company settings
// Requires: read:companies permission
router.get('/:id/settings',
  authenticateToken,
  hasPermission('read:companies'),
  settingsController.getCompanySettings
);

// PUT /api/companies/:id - Update company by ID
// Requires: write:companies permission
router.put('/:id',
  authenticateToken,
  hasPermission('write:companies'),
  companyController.updateCompanyById
);

// PUT /api/companies/:id/settings - Update company settings
// Requires: write:companies permission
router.put('/:id/settings',
  authenticateToken,
  hasPermission('write:companies'),
  settingsController.updateCompanySettings
);

// GET /api/companies/:id/logo - Get the company's current logo (fileId + URL)
// Issue #2298. Company-scoped (handler enforces membership / platform role).
router.get('/:id/logo',
  authenticateToken,
  hasRole(['super_admin', 'admin', 'founder']),
  settingsController.getCompanyLogo
);

// POST /api/companies/:id/logo - Upload/replace the company logo (PNG/JPG/SVG, <=2MB)
// Issue #2298. Reuses fileStorageService; stores the fileId in
// Settings.branding.logo. Restricted to company admins/founders.
router.post('/:id/logo',
  authenticateToken,
  hasRole(['super_admin', 'admin', 'founder']),
  handleLogoUpload,
  settingsController.uploadCompanyLogo
);

// POST /api/companies/:id/settings/reset - Reset company settings
// Requires: admin:all permission or company admin role
router.post('/:id/settings/reset',
  authenticateToken,
  hasPermission(['admin:all', 'write:companies']),
  settingsController.resetCompanySettings
);

// DELETE /api/companies/:id - Delete company by ID
// Requires: delete:companies permission or admin role
router.delete('/:id',
  authenticateToken,
  hasPermission(['delete:companies', 'admin:all']),
  companyController.deleteCompanyById
);

module.exports = router;
