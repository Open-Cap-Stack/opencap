/**
 * Digital Signature Routes
 * Issue #100: Build Digital Signature Workflow
 *
 * API routes for digital signature management
 */
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const digitalSignatureController = require('../../controllers/digitalSignatureController');

router.post('/digital-signatures/webhook', (req, res, next) => {
  const signature = req.headers['x-signature'];
  const webhookSecret = process.env.DIGITAL_SIGNATURE_WEBHOOK_SECRET;
  if (webhookSecret) {
    if (!signature) {
      return res.status(401).json({ error: 'Missing X-Signature header' });
    }
    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
  }
  next();
}, digitalSignatureController.handleProviderCallback);

/**
 * Issue #976: PUBLIC magic-link signing — #648's unmet acceptance criterion.
 *
 * @route GET  /api/v1/digital-signatures/public/:signatureId/:token
 * @route POST /api/v1/digital-signatures/public/:signatureId/:token/sign
 * @route POST /api/v1/digital-signatures/public/:signatureId/:token/decline
 * @access Public — intentionally unauthenticated
 *
 * #648 closed claiming "Employee signs in-platform without a full account
 * (magic link)". It was never built: every route in this file except the
 * provider webhook sat behind `authenticateToken` plus
 * `hasRole(['super_admin','admin','founder','manager','service_provider'])` —
 * a list holding no role an external signer (an employee accepting a grant,
 * an investor signing a SAFE, an outside board member) would ever have. So
 * `generateSigningLink`'s emailed URL had nowhere to land, and its token was
 * never even persisted.
 *
 * DECLARED BEFORE router.use(authenticateToken), and that ordering is
 * load-bearing twice over — the same two traps #755's SPV invite route
 * documents:
 *
 *   1. The recipient has no account. Behind the auth gate these routes would
 *      401 exactly the people the link is sent to, which is #976 again with
 *      the route present and therefore harder to spot.
 *   2. It must precede `GET /digital-signatures/:id`, which would otherwise
 *      match "public" as a signature id. The extra path segments mean no
 *      collision is possible either way, but position settles it.
 *
 * NO hasRole ON THESE ROUTES, deliberately. `hasRole` reads `req.user`, which
 * is absent here, so attaching it would refuse every caller — again
 * reproducing the bug with the route in place.
 *
 * The token is the credential. `resolveSigningToken` matches it against ONE
 * signer on ONE request, pinned to both ids so a token cannot be replayed
 * across requests, and reuses #981's actionability rule so a completed,
 * cancelled or voided request stays closed. The handlers take the signer's
 * email from the resolved token and never from the body.
 */
router.get(
  '/digital-signatures/public/:signatureId/:token',
  digitalSignatureController.getPublicSigningRequest
);
router.post(
  '/digital-signatures/public/:signatureId/:token/sign',
  digitalSignatureController.recordPublicSignature
);
router.post(
  '/digital-signatures/public/:signatureId/:token/decline',
  digitalSignatureController.recordPublicDecline
);

// Apply authentication middleware to all routes below
router.use(authenticateToken);

// CRUD operations
router.post('/digital-signatures', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.createSignatureRequest);
router.get('/digital-signatures', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.getSignatureRequests);
router.get('/digital-signatures/expiring', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.getExpiringRequests);
router.get('/digital-signatures/by-signer', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.getRequestsBySignerEmail);
router.get('/digital-signatures/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.getSignatureRequestById);
router.put('/digital-signatures/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.updateSignatureRequest);
router.delete('/digital-signatures/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.deleteSignatureRequest);

// Status and audit
router.get('/digital-signatures/:id/status', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.getSignatureStatus);
router.get('/digital-signatures/:id/audit-trail', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.getAuditTrail);

// Signing operations
router.post('/digital-signatures/:id/send', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.sendSignatureRequest);
router.post('/digital-signatures/:id/view', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.recordView);
router.post('/digital-signatures/:id/sign', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.recordSignature);
router.post('/digital-signatures/:id/decline', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.recordDecline);
router.post('/digital-signatures/:id/cancel', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.cancelSignatureRequest);
router.post('/digital-signatures/:id/void', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.voidSignatureRequest);
router.post('/digital-signatures/:id/reminder', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.sendReminder);

// Signing link
router.get('/digital-signatures/:id/signing-link', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.getSigningLink);

// Document download
router.get('/digital-signatures/:id/download', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.downloadSignedDocument);

// Admin operations
router.post('/digital-signatures/process-expired', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), digitalSignatureController.processExpiredRequests);

module.exports = router;
