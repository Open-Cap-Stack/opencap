'use strict';

/**
 * Terms routes — Issue #2242.
 *
 * Mounted at /api/v1/terms. This router is PUBLIC: `/terms` is listed in
 * config/publicApiPaths.js UNAUTHENTICATED_PATHS so the global
 * authenticateToken / company-scope gates in app.js stand down for it, and no
 * route here applies authenticateToken. Any legal document's current version
 * must be readable before a user has (or accepts) anything.
 */

const express = require('express');
const router = express.Router();
const termsController = require('../../controllers/termsController');

// GET /api/v1/terms/current — PUBLIC. Current terms_version + per-document detail.
router.get('/current', termsController.getCurrentTerms);

module.exports = router;
