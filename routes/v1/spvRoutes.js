/**
 * SPV Management API Routes
 * Feature: OCAE-211: Implement SPV Management API
 * 
 * These routes handle CRUD operations for Special Purpose Vehicles (SPVs),
 * including creation, retrieval, update, and deletion of SPV records.
 * They also provide specialized endpoints for filtering SPVs by various criteria.
 */
const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const SPVController = require('../../controllers/SPV');
const SPVNestedController = require('../../controllers/SPVNested');
const SPVInvestorController = require('../../controllers/SPVInvestor');
const SPVDocumentController = require('../../controllers/SPVDocument');
const SPVWireController = require('../../controllers/SPVWire');
const SPVTimelineController = require('../../controllers/SPVTimeline');
const fundingAccountController = require('../../controllers/spvFundingAccount');
const { requireAccreditation, requireSPVRoleEligibility } = require('../../middleware/kycVerification');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { documentFileFilter } = require('../../middleware/documentUploadFilter');

// Configure multer for SPV document uploads
const isRailway = process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_SERVICE_NAME;
const spvUploadDir = isRailway ? '/tmp/uploads/spv-docs' : path.join(__dirname, '../../uploads/spv-docs');
const spvDocStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    if (!fs.existsSync(spvUploadDir)) {
      fs.mkdirSync(spvUploadDir, { recursive: true });
    }
    cb(null, spvUploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});
// Issue #1195: a FOURTH unfiltered multer config, not named in the issue —
// found by the derived ratchet in tests/security/documentUploadFileType.test.js
// rather than by the issue's own list of three. Same shape as documentRoutes:
// live (POST /api/v1/spv/:id/documents), diskStorage, and `filename:` above
// writes the caller's own extension to disk verbatim.
const spvDocUpload = multer({
  storage: spvDocStorage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: documentFileFilter
});
const { requireLPMembership } = require('../../middleware/spvAccessMiddleware');

/**
 * @route GET /api/v1/spv/join/:token
 * @desc  Validate a shareable invite token and return join-page SPV detail
 * @access Public — intentionally unauthenticated
 *
 * Declared BEFORE router.use(authenticateToken) on purpose, and that ordering
 * is load-bearing twice over:
 *
 *   1. The recipient of an invite link has no account yet. Behind the auth
 *      gate the link would 401 for exactly the people it is sent to.
 *   2. It must also precede the catch-all `GET /:id`, which would otherwise
 *      match the literal string "join" as an SPV id.
 *
 * The 32-byte token is the credential. The handler returns only the headline
 * SPV fields a prospective LP needs, never the investor list, and answers
 * 404 identically for an unknown and a revoked token so the endpoint cannot
 * be used to probe which tokens exist.
 */
router.get('/join/:token', SPVInvestorController.validateInviteToken);

// Apply authentication middleware to all routes below this point
router.use(authenticateToken);

/**
 * @route POST /api/spvs
 * @desc Create a new SPV
 * @access Private
 */
router.post('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), requireSPVRoleEligibility, SPVController.createSPV);

/**
 * @route GET /api/spvs
 * @desc Get all SPVs
 * @access Private
 */
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), SPVController.getSPVs);

/**
 * Special handler for trailing slash requests to return 404
 * This handles the test case for empty ID parameter
 */
router.get('///', (req, res) => {
  return res.status(404).json({ message: 'SPV ID is required' });
});

/**
 * @route GET /api/spvs/analytics
 * @desc Get SPV analytics and summary data
 * @access Private
 */
router.get('/analytics', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVController.getSPVAnalytics);

/**
 * @route GET /api/spvs/status/:status
 * @desc Get SPVs by lifecycle status (draft, in_review, raising, closing, wired,
 *       wound_up, canceled)
 * @access Private
 */
router.get('/status/:status', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVController.getSPVsByStatus);

/**
 * @route GET /api/spvs/compliance/:status
 * @desc Get SPVs by compliance status (Compliant, NonCompliant, PendingReview)
 * @access Private
 */
router.get('/compliance/:status', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVController.getSPVsByComplianceStatus);

/**
 * @route GET /api/spvs/parent/:id
 * @desc Get SPVs by parent company ID
 * @access Private
 */
router.get('/parent/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVController.getSPVsByParentCompany);

/**
 * SPV LP Investor Endpoints (Issue #590)
 * These routes must be defined BEFORE the generic /:id route
 */

/**
 * @route GET /api/v1/spv/:id/investors
 * @desc List all LP investors for an SPV (supports ?status= filter)
 * @access Private (investors see only SPVs they are an LP in)
 */
router.get('/:id/investors', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVInvestorController.listInvestors);

/**
 * @route PATCH /api/v1/spv/:id/investors/me
 * @desc Investor self-service: update own LP record (status, committedAmount)
 * @access Private (investor only — LP membership required)
 */
router.patch('/:id/investors/me', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVInvestorController.updateMyInvestorRecord);

/**
 * @route GET /api/v1/spv/:id/investors/me
 * @desc  Investor self-service: read own LP record (status, committedAmount,
 *        wiredAmount, lifecycle timestamps) — Issue #885
 * @access Private (LP membership required for the investor role)
 *
 * MUST stay above GET /:id/investors/:investorId-shaped routes and above the
 * generic /:id — Express matches in declaration order, so a parameterised
 * sibling declared first would capture the literal "me" as an investor id.
 */
router.get('/:id/investors/me', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVInvestorController.getMyInvestorRecord);

/**
 * @route POST /api/v1/spv/:id/investors/me/commit
 * @desc  Investor self-service: submit/revise own commitment and accept the
 *        LP terms — Issue #748
 * @access Private (LP membership required for the investor role)
 */
router.post('/:id/investors/me/commit', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVInvestorController.submitCommitment);

/**
 * @route GET /api/v1/spv/:id/public
 * @desc  Investor-scoped SPV detail: terms, memo, allocation and the caller's
 *        own commitment, with admin-only fields (carry splits, GP commitment,
 *        statusHistory, internal notes) withheld — Issue #748
 * @access Private (LP membership required for the investor role)
 *
 * "public" is the frontend's name for "not the admin view"; this route is
 * authenticated. The genuinely unauthenticated surface for someone with no
 * account yet is GET /spv/join/:token above, which returns strictly less.
 */
router.get('/:id/public', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVInvestorController.getInvestorSPVDetail);

/**
 * SPV Wire Instructions & Payment Tracking (Issue #749)
 * Declared before the generic /:id routes.
 */

/**
 * @route PUT /api/v1/spv/:id/wire-instructions
 * @desc  Store/replace the SPV's wire details and notify committed LPs
 * @access Private (staff only — an LP must not set where funds go)
 */
router.put('/:id/wire-instructions', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVWireController.setWireInstructions);

/**
 * @route GET /api/v1/spv/:id/wire-instructions
 * @desc  Read the SPV's wire details plus the caller's own outstanding amount
 * @access Private (investor: LP membership AND a committed/wired status)
 */
router.get('/:id/wire-instructions', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVWireController.getWireInstructions);

/**
 * @route POST /api/v1/spv/:id/investors/:investorId/confirm-wire
 * @desc  Record funds received for one LP (cumulative; sets status=wired once
 *        the commitment is fully funded)
 * @access Private (staff only — an LP must not assert their own funds landed,
 *         which is why SELF_SERVICE_STATUSES excludes 'wired')
 */
router.post('/:id/investors/:investorId/confirm-wire', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVWireController.confirmWireReceived);

/**
 * @route POST /api/v1/spv/:id/invite
 * @desc Invite LPs to an SPV by email
 * @access Private
 */
router.post('/:id/invite', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), requireAccreditation('spv'), SPVInvestorController.inviteInvestors);

/**
 * @route GET /api/v1/spv/:id/invite-link
 * @desc Get a shareable invite link for an SPV
 * @access Private
 */
router.get('/:id/invite-link', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVInvestorController.getInviteLink);

/**
 * @route PATCH /api/v1/spv/:id/investors/:investorId
 * @desc Update an LP investor record (status, committedAmount, tags, notes)
 * @access Private
 */
router.patch('/:id/investors/:investorId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVInvestorController.updateInvestor);

/**
 * @route DELETE /api/v1/spv/:id/investors/:investorId
 * @desc Remove an LP investor from an SPV
 * @access Private
 */
router.delete('/:id/investors/:investorId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVInvestorController.deleteInvestor);

/**
 * SPV Nested Endpoints (Issue #123)
 * These routes must be defined BEFORE the generic /:id route
 */

/**
 * @route GET /api/spvs/:id/investments
 * @desc Get all investments for an SPV
 * @access Private (investors see only SPVs they are an LP in)
 */
router.get('/:id/investments', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVNestedController.getSPVInvestments);

/**
 * @route GET /api/spvs/:id/performance
 * @desc Get performance metrics for an SPV (NAV, ROI, IRR)
 * @access Private (investors see only SPVs they are an LP in)
 */
router.get('/:id/performance', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVNestedController.getSPVPerformance);

/**
 * @route GET /api/spvs/:id/reports/:type
 * @desc Generate report for an SPV (summary, detailed, tax)
 * @access Private (investors see only SPVs they are an LP in)
 */
router.get('/:id/reports/:type', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVNestedController.getSPVReport);

/**
 * @route PUT /api/spvs/:id/status
 * @desc Transition SPV status with lifecycle guards (Issue #580)
 * @access Private
 */
router.put('/:id/status', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVController.transitionStatus);

/**
 * @route POST /api/spvs/:id/submit
 * @desc Submit SPV for review (transitions draft → in_review)
 * @access Private
 */
router.post('/:id/submit', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), (req, res, next) => {
  req.body = { ...req.body, status: 'in_review' };
  next();
}, SPVController.transitionStatus);

/**
 * @route POST /api/spvs/:id/close
 * @desc Wind up a wired SPV (wired -> wound_up, terminal). Refuses with 409
 *       SPV_ALREADY_WOUND_UP on a second close and 409 SPV_CLOSE_NOT_ALLOWED
 *       for any state other than wired (#2066)
 * @access Private
 */
router.post('/:id/close', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVNestedController.closeSPV);

/**
 * @route POST /api/spvs/:id/liquidate
 * @desc Liquidate an SPV and distribute assets
 * @access Private
 */
router.post('/:id/liquidate', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVNestedController.liquidateSPV);

/**
 * SPV Document Endpoints (Issue #269)
 * These routes must be defined BEFORE the generic /:id route
 */

/**
 * @route GET /api/v1/spv/:id/documents
 * @desc List all documents for an SPV
 * @access Private
 */
router.get('/:id/documents', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVDocumentController.listDocuments);

/**
 * @route POST /api/v1/spv/:id/documents
 * @desc Upload a document for an SPV (multipart FormData with fields: name, category, file)
 * @access Private
 */
router.post('/:id/documents', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), spvDocUpload.single('file'), SPVDocumentController.uploadDocument);

/**
 * @route GET /api/v1/spv/:id/documents/:docId/download
 * @desc  View or download an SPV document's file — Issue #902
 * @access Private (LP membership required for the investor role; LP-facing
 *         categories only for investors)
 *
 * No `authenticateToken`-only assumption: the handler also accepts a ?token=
 * query param, because an inline viewer is an <iframe src> and a browser
 * cannot set an Authorization header on one. Same contract as
 * GET /api/v1/documents/:id/download, so the frontend's existing viewer works
 * here unchanged.
 */
router.get('/:id/documents/:docId/download', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVDocumentController.downloadDocument);

/**
 * @route DELETE /api/v1/spv/:id/documents/:docId
 * @desc Remove a document from an SPV
 * @access Private
 */
router.delete('/:id/documents/:docId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVDocumentController.deleteDocument);

/**
 * @route POST /api/v1/spv/:id/documents/:docId/remind
 * @desc Send a signature reminder for a document
 * @access Private
 */
router.post('/:id/documents/:docId/remind', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), SPVDocumentController.sendReminder);

/**
 * @route POST /api/v1/spv/:id/documents/:docId/sign
 * @desc Record the CALLER'S OWN signature on an SPV document. Issue #886.
 * @access Private (investor primarily — the first investor-role signing path
 *         in the codebase; staff may also sign where they are a signatory)
 *
 * `requireLPMembership` is load-bearing, not decoration: the handler resolves
 * WHICH signatory entry to sign from `req.lpRecord` and the caller's own token
 * identity, never from the request body. Removing this middleware would remove
 * the precondition that self-scoping rests on, so
 * tests/security/spvInvestorSelfSign.test.js asserts it is still here.
 */
router.post('/:id/documents/:docId/sign', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVDocumentController.signDocument);

/**
 * SPV Timeline Endpoints (Issue #269)
 * These routes must be defined BEFORE the generic /:id route
 */

/**
 * @route GET /api/v1/spv/:id/timeline
 * @desc List timeline events for an SPV (supports ?limit=N)
 * @access Private
 */
router.get('/:id/timeline', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, SPVTimelineController.listEvents);

/**
 * @route GET /api/spvs/:id
 * @desc Get SPV by ID (either MongoDB ID or custom SPVID)
 * @access Private (investors see only SPVs they are an LP in)
 */
router.get('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider', 'investor']), requireLPMembership, (req, res, next) => {
  // Check for empty ID parameter and handle it directly
  if (!req.params.id || req.params.id.trim() === '') {
    return res.status(404).json({ message: 'SPV ID is required' });
  }
  next();
}, SPVController.getSPVById);

/**
 * @route PUT/PATCH /api/spvs/:id
 * @desc Update an SPV by ID (both PUT and PATCH supported for partial updates)
 * @access Private
 */
router.patch('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), (req, res, next) => {
  if (!req.params.id || req.params.id.trim() === '') {
    return res.status(404).json({ message: 'SPV ID is required' });
  }
  next();
}, SPVController.updateSPV);

router.put('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), (req, res, next) => {
  // Check for empty ID parameter and handle it directly
  if (!req.params.id || req.params.id.trim() === '') {
    return res.status(404).json({ message: 'SPV ID is required' });
  }
  next();
}, SPVController.updateSPV);

/**
 * @route DELETE /api/spvs/:id
 * @desc Delete an SPV by ID
 * @access Private
 */
router.delete('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), (req, res, next) => {
  // Check for empty ID parameter and handle it directly
  if (!req.params.id || req.params.id.trim() === '') {
    return res.status(404).json({ message: 'SPV ID is required' });
  }
  next();
}, SPVController.deleteSPV);

// Issue #2288: the bank account that funds an SPV (Sila sandbox).
router.post('/:id/funding-account', hasRole(['super_admin', 'admin', 'founder']), fundingAccountController.attachFundingAccount);
router.get('/:id/funding-account', hasRole(['super_admin', 'admin', 'founder']), fundingAccountController.getFundingAccount);

module.exports = router;
