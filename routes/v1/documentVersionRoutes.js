/**
 * DocumentVersion Routes
 * Issue #98: Implement Document Version Control
 *
 * API routes for document version management
 */
const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const multer = require('multer');
const { documentFileFilter } = require('../../middleware/documentUploadFilter');
const documentVersionController = require('../../controllers/documentVersionController');

/**
 * Issue #1563: PATH-SCOPED, not a bare `router.use(authenticateToken)`.
 *
 * This router mounts at the bare '/api/v1' prefix, because its routes already
 * declare full sub-paths of their own ('/document-versions/:versionId' AND
 * '/documents/:documentId/versions'). An unscoped `router.use(authenticateToken)`
 * therefore runs for EVERY /api/v1/* request that reaches this layer — not just
 * this router's own routes — and 401s paths that belong to routers mounted
 * later and to endpoints app.js deliberately exempts.
 *
 * That is exactly what happened: mounting this router under #1474 took
 * POST /api/v1/service-providers/accept-invite from working to a hard 401,
 * breaking the entire service-provider onboarding flow in production. The
 * endpoint is declared public in its own router and listed in all three of
 * app.js's skipPaths arrays; none of that matters once an earlier layer
 * authenticates unconditionally.
 *
 * Scoping to the two prefixes this router actually owns is the convention
 * every sibling bare-mounted router already follows — exerciseRoutes,
 * vestingScheduleRoutes and digitalSignatureRoutes each carry the same note,
 * digitalSignatureRoutes' dating from #976. #1474 missed it.
 */
router.use('/document-versions', authenticateToken);
router.use('/documents', authenticateToken);

// Configure multer for file uploads (memory storage)
// Issue #1195: this config had no fileFilter at all. These routes are not
// currently mounted in app.js, so the gap was latent rather than live — fixed
// here anyway, so it cannot become live-by-accident the day someone mounts it.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 100 * 1024 * 1024 // 100MB limit
  },
  fileFilter: documentFileFilter
});

// Create a new version (with file upload)
router.post(
  '/document-versions',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  upload.single('file'),
  documentVersionController.createVersion
);

// Get version history for a document
router.get(
  '/documents/:documentId/versions',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.getVersionHistory
);

// Get latest version for a document
router.get(
  '/documents/:documentId/versions/latest',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.getLatestVersion
);

// Get specific version by document ID and version number
router.get(
  '/documents/:documentId/versions/number/:versionNumber',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.getVersionByNumber
);

// Archive old versions for a document
router.post(
  '/documents/:documentId/versions/archive-old',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.archiveOldVersions
);

// Get a specific version by ID
router.get(
  '/document-versions/:versionId',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.getVersionById
);

// Compare two versions
router.get(
  '/document-versions/:versionId1/compare/:versionId2',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.compareVersions
);

// Restore a previous version
router.post(
  '/document-versions/:versionId/restore',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.restoreVersion
);

// Archive a specific version
router.post(
  '/document-versions/:versionId/archive',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.archiveVersion
);

// Publish a version
router.post(
  '/document-versions/:versionId/publish',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.publishVersion
);

// Update version metadata
router.patch(
  '/document-versions/:versionId/metadata',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.updateVersionMetadata
);

// Download version content
router.get(
  '/document-versions/:versionId/download',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.downloadVersion
);

// Delete a version
router.delete(
  '/document-versions/:versionId',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  documentVersionController.deleteVersion
);

module.exports = router;
