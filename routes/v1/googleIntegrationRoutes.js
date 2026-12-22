/**
 * Google Integration Routes - v1
 * Issue #234: Google Drive and Gmail integration for data room reconstruction
 *
 * Mounted at /api/v1/integrations/google
 *
 * Endpoints:
 *   GET  /status                  — Integration connection status
 *   GET  /google-drive/files      — Search Google Drive files
 *   POST /google-drive/import     — Import a Drive file into a data room
 *   GET  /gmail/attachments       — Search Gmail attachments
 *   POST /gmail/import            — Import a Gmail attachment into a data room
 *   GET  /calendar/events         — List upcoming Calendar events (issue #2341)
 *   DELETE /disconnect            — Disconnect the Google account (issue #2349)
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const googleIntegrationController = require('../../controllers/googleIntegrationController');

/**
 * Issue #1553: the four public OAuth handlers that lived here are DELETED.
 *
 * They declared GET /google-drive/auth, /google-drive/callback, /gmail/auth and
 * /gmail/callback — paths `app.js` ALSO registers directly, at lines 560-690,
 * hundreds of lines before this router is mounted by the dynamic loading loop.
 * Express serves the first registration for a method+path, so these four never
 * executed. The endpoint list in this file's own header never mentioned them.
 *
 * THE COST OF LEAVING THEM WAS NOT COSMETIC
 *
 * #1529 was FILED against this dead code: its author grepped here, found no
 * `state` parameter, and reported a CSRF vulnerability in handlers that cannot
 * run — while the real, differently-shaped bug sat unexamined in `app.js`.
 * PR #1548 then nearly repeated it ("I had patched the route file before
 * noticing, and reverted it. That patch would have changed nothing in
 * production while looking like a fix.").
 *
 * They were also visibly diverged, which is the tell: the deleted handlers
 * redirected to `/api/v1/integrations/google-drive/callback`, a path this
 * router is not even mounted at, and the callback carried a permanent
 * `// TODO: exchange code via Google token endpoint` — i.e. it stored nothing.
 * The live `app.js` handlers do the real exchange and now carry #1529's state
 * binding.
 *
 * THE LIVE OAUTH FLOW IS IN app.js. Do not re-add handlers for those paths
 * here; `tests/security/deadRouteShadowGuard.test.js` fails the build if any
 * router declares a path `app.js` already owns.
 *
 * Everything below `router.use(authenticateToken)` IS live — /status,
 * /google-drive/files, /google-drive/import, /gmail/attachments and
 * /gmail/import have no app.js equivalent.
 */

router.use(authenticateToken);

// Roles that can use integration features
const ALLOWED_ROLES = ['super_admin', 'admin', 'founder', 'manager', 'service_provider'];

// Integration status
router.get('/status', hasRole(ALLOWED_ROLES), googleIntegrationController.getStatus);

// Disconnect (issue #2349)
router.delete('/disconnect', hasRole(ALLOWED_ROLES), googleIntegrationController.disconnect);

// Google Drive
router.get('/google-drive/files', hasRole(ALLOWED_ROLES), googleIntegrationController.searchDriveFiles);
router.post('/google-drive/import', hasRole(ALLOWED_ROLES), googleIntegrationController.importDriveFile);

// Gmail
router.get('/gmail/attachments', hasRole(ALLOWED_ROLES), googleIntegrationController.searchGmailAttachments);
router.post('/gmail/import', hasRole(ALLOWED_ROLES), googleIntegrationController.importGmailAttachment);

// Calendar (issue #2341) — Sheets/Docs have no dedicated endpoints: they are
// Drive files, already covered by /google-drive/files and /google-drive/import.
router.get('/calendar/events', hasRole(ALLOWED_ROLES), googleIntegrationController.listUpcomingEvents);

module.exports = router;
