'use strict';

/**
 * Sila Money Integration Routes — SANDBOX ONLY (Issue #2283)
 *
 * Base path: /api/v1/sila  (wired in app.js)
 *
 * Admin/founder gated (JWT + hasRole), mirroring Mercury's route-level auth.
 * Every endpoint is a thin pass-through to controllers/silaController, which in
 * turn calls services/silaService — whose #2281 guard hard-refuses anything but
 * the Sila sandbox. No key material is ever returned.
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const silaController = require('../../controllers/silaController');

// The issue scopes these to admin/founder. 'super_admin' is admitted by the
// hasRole platform-tier widening; 'admin' and 'founder' are the product-tier
// operators who manage an SPV's banking setup.
const ALLOWED_ROLES = ['super_admin', 'admin', 'founder'];

// All Sila routes require authentication.
router.use(authenticateToken);

// GET  /status                 — real signed SANDBOX connectivity check (#2283).
// The key verification that ECDSA signing/auth works against Sila sandbox live.
router.get('/status', hasRole(ALLOWED_ROLES), silaController.getStatus);

// POST /entities               — register an individual or business/SPV + wallet.
router.post('/entities', hasRole(ALLOWED_ROLES), silaController.registerEntity);

// GET  /entities/:handle/kyc   — poll KYC/KYB status for a persisted entity.
router.get('/entities/:handle/kyc', hasRole(ALLOWED_ROLES), silaController.getKycStatus);

// POST /accounts               — link a bank account to an entity (#2288).
router.post('/accounts', hasRole(ALLOWED_ROLES), silaController.linkAccount);

// GET  /accounts/:handle       — list an entity's linked accounts (#2288).
router.get('/accounts/:handle', hasRole(ALLOWED_ROLES), silaController.listAccounts);

module.exports = router;
