'use strict';

/**
 * Company Claim Routes
 *
 * Human-facing half of the agent-provisioned claimable company flow.
 * Mounted at /api/v1/companies by app.js, BEFORE companyRoutes, so that these
 * public paths are not swallowed by that router's blanket authenticateToken.
 *
 * Both routes are deliberately public: the claim token is the credential, the
 * same arrangement as POST /api/v1/employees/accept-invite.
 *
 * Rate limiting is intentionally looser here than on provisioning. Provisioning
 * creates persistent rows and is capped at 5/hour/IP; claiming consumes a token
 * the caller already holds and creates at most one account per token, so the
 * limit here only needs to stop brute-force token guessing — which 256 bits of
 * entropy already makes infeasible — while still letting a human retry after a
 * rejected password.
 */

const express = require('express');
const router = express.Router();

const { createEndpointRateLimiter } = require('../../middleware/rateLimiter');
const { getClaimPreview, claimCompany } = require('../../controllers/companyClaimController');

// GET /api/v1/companies/claim/:token — preview the company being claimed
router.get(
  '/claim/:token',
  createEndpointRateLimiter('/api/v1/companies/claim-preview', {
    maxRequests: 60,
    windowMs: 60 * 60 * 1000,
  }),
  getClaimPreview
);

// POST /api/v1/companies/claim — redeem the token and take ownership
router.post(
  '/claim',
  createEndpointRateLimiter('/api/v1/companies/claim', {
    maxRequests: 30,
    windowMs: 60 * 60 * 1000,
  }),
  claimCompany
);

module.exports = router;
