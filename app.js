// app.js
// Issue #2152: load .env BEFORE any other require. Modules read process.env
// at require time (zerodbService's client did, before #2152), so anything
// required ahead of this line sees the shell environment only, not .env.
require('dotenv').config();
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const zerodbService = require('./services/zerodbService');
const databaseAdapter = require('./services/databaseAdapter');
const { getBuildInfo } = require('./utils/buildInfo'); // #1767: deployed commit on /health
const { addVersionHeaders, createVersionedRoutes, validateApiVersion } = require('./middleware/apiVersioning');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const helmetMiddleware = require('./middleware/security/helmet');
const corsMiddleware = require('./middleware/security/cors');
const secureHeadersMiddleware = require('./middleware/secureHeadersMiddleware'); // OCAE-304: Import secure headers
const {
  rateLimiter,
  authRateLimiter,
  createRouteRateLimit,
  createTieredRateLimit,
  includeAdvancedHeaders
} = require('./middleware/security/rateLimit');
const getLoggingMiddleware = require('./middleware/logging');
const { securityLogger } = require('./middleware/securityAuditLogger'); // OCAE-306: Import security audit logging
const { verifyCompanyAccess } = require('./middleware/companyAuth');
const { enforceCompanyScope } = require('./middleware/companyScope');
const { authenticateToken } = require('./middleware/authMiddleware');
// Issue #1579: one source of truth for which /api/v1 paths bypass the global
// gates. Previously three hardcoded literals that had already drifted apart.
const {
  UNAUTHENTICATED_PATHS,
  COMPANY_SCOPE_EXEMPT_PATHS,
  matchesPublicPath,
} = require('./config/publicApiPaths');
// testEndpoints removed - no longer needed
const { setupSwagger } = require('./middleware/swaggerDocs'); // OCAE-210: Import Swagger middleware
const { databaseMonitor, metricsMiddleware } = require('./middleware/databaseMonitor'); // GitHub Issue #8: Database monitoring


// Validate environment variables before anything else
const { validateEnvironment } = require('./config/validateEnv');
try {
  validateEnvironment();
} catch (err) {
  console.error(err.message);
  if (process.env.NODE_ENV === 'production') {
    process.exit(1);
  }
}

// Initialize the Express app
const app = express();

// Trust first proxy (for rate limiting behind reverse proxy)
app.set('trust proxy', 1);

// Apply security middleware first
app.use(helmetMiddleware);

// ACP (Agentic Commerce Protocol) endpoints — issue #204.
//
// MOUNTED HERE, AHEAD OF corsMiddleware, AND THE ORDER IS LOAD-BEARING.
// middleware/security/cors.js answers OPTIONS itself and advertises only
// the authenticated API's six headers, so if this router were mounted
// after it, the ACP preflight would never reach this router's own cors()
// and would omit every ACP header (Idempotency-Key, API-Version,
// Request-Id, Signature, Timestamp, Accept-Language) — which is exactly
// the AX-audit finding this issue closes. Verified by observation: with
// this mounted after corsMiddleware the preflight returned only
// "Content-Type,Authorization,X-Requested-With,Accept,Origin,x-api-version".
// Do not move this below corsMiddleware.
//
// Mounting early is safe precisely because these two endpoints are
// powerless: public by design (ACP's premise is an agent with no prior
// relationship starting a checkout), they read no company data, write
// nothing to ZeroDB and grant no access. The router carries its own
// permissive CORS and its own per-IP rate limiter rather than inheriting
// or widening the authenticated API's policy. See
// routes/v1/agenticCommerceRoutes.js for the full invariants, and for
// why delegate_payment answers 501 rather than fabricating a settlement.
//
// Paths are at the root because the ACP spec fixes them absolutely:
// POST /checkout_sessions and POST /agentic_commerce/delegate_payment.
const agenticCommerceRoutes = require('./routes/v1/agenticCommerceRoutes');
app.use('/', agenticCommerceRoutes);

app.use(corsMiddleware);
app.use(secureHeadersMiddleware()); // OCAE-304: Apply secure headers middleware

// Apply compression middleware early in the pipeline
app.use(compression());

// Request logging middleware
const loggingMiddleware = getLoggingMiddleware();
if (Array.isArray(loggingMiddleware)) {
  loggingMiddleware.forEach(middleware => app.use(middleware));
} else {
  app.use(loggingMiddleware);
}

// GitHub Issue #8: Database monitoring metrics endpoint
app.use(metricsMiddleware);

// Stripe webhook needs raw body BEFORE json parser and auth middleware
// Mount the webhook handler directly here so it bypasses all auth
const billingController = require('./controllers/billingController');
const webhookRateLimiter = createRouteRateLimit('webhook', 100, 60 * 1000); // 100 requests per minute
app.post('/api/v1/billing/webhook', webhookRateLimiter, express.raw({ type: 'application/json' }), billingController.handleStripeWebhook);

// Issue #567: Stripe Connect webhook for accountant payouts (raw body required)
const stripeConnectWebhookController = require('./controllers/stripeConnectWebhookController');
app.post('/api/v1/webhooks/stripe-connect', webhookRateLimiter, express.raw({ type: 'application/json' }), stripeConnectWebhookController.handleStripeConnectWebhook);

// Issue #613: Clerk webhook — user sync (raw body required for Svix signature verification)
const clerkWebhookController = require('./controllers/clerkWebhookController');
app.post(
  '/api/v1/webhooks/clerk',
  webhookRateLimiter,
  express.raw({ type: 'application/json' }),
  (req, res, next) => {
    // Expose raw body string for signature verification
    if (Buffer.isBuffer(req.body)) {
      req.rawBody = req.body.toString('utf8');
      try { req.body = JSON.parse(req.rawBody); } catch { /* handled in controller */ }
    }
    next();
  },
  clerkWebhookController.handleClerkWebhook
);

// Issue #664: Clerky webhook — document signing events (raw body required for HMAC verification)
const clerkyWebhookController = require('./controllers/clerkyWebhookController');
app.post(
  '/api/v1/webhooks/clerky',
  webhookRateLimiter,
  express.raw({ type: '*/*' }),
  (req, res, next) => {
    // Expose raw body string for HMAC signature verification
    if (Buffer.isBuffer(req.body)) {
      req.rawBody = req.body.toString('utf8');
      try { req.body = JSON.parse(req.rawBody); } catch { /* handled in controller */ }
    }
    next();
  },
  clerkyWebhookController.handleWebhook
);

/**
 * Issue #1336 (point 2) / #947 / #1062: Mercury webhook — raw body required.
 *
 * This route was previously mounted with the rest of the versioned routers,
 * which happens AFTER `express.json()` below. By then `req.body` is a parsed
 * object and the original bytes are gone, so the controller fell back to
 * `JSON.stringify(req.body)` and computed its HMAC over a RE-SERIALISED
 * payload. That is not the string Mercury signed: key order, whitespace,
 * unicode escaping and number formatting are all free to differ, so a
 * genuinely valid signature can fail to verify — and, more to the point, the
 * bytes being authenticated are not the bytes that arrived.
 *
 * Mounted here, before the JSON parser, following exactly the pattern the Clerk
 * and Clerky webhooks above already use: take the raw buffer, expose it as
 * `req.rawBody` for signature verification, and still hand the controller a
 * parsed `req.body` so nothing downstream changes.
 *
 * NOTE: this does NOT change the fail-open behaviour when
 * `MERCURY_WEBHOOK_SECRET` is unset — that is point 1 of #1336, deliberately
 * left to an operator, because failing closed before the secret exists in
 * production would reject every real Mercury webhook. This change makes the
 * verification correct FOR WHEN that secret is set.
 */
const mercuryWebhookControllerRaw = require('./controllers/mercuryWebhookController');
app.post(
  '/api/v1/webhooks/mercury',
  webhookRateLimiter,
  express.raw({ type: '*/*' }),
  (req, res, next) => {
    if (Buffer.isBuffer(req.body)) {
      req.rawBody = req.body.toString('utf8');
      try { req.body = JSON.parse(req.rawBody); } catch { /* handled in controller */ }
    }
    next();
  },
  mercuryWebhookControllerRaw.handleWebhook
);

// Body parsers
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Cookie parser middleware
app.use(cookieParser());

// Apply advanced rate limiting headers
app.use(includeAdvancedHeaders());

// Create route-specific rate limiters
// Increased limits to support SPA with multiple concurrent API calls
const apiRateLimiter = createRouteRateLimit('api', 1000, 15 * 60 * 1000);
const adminRateLimiter = createRouteRateLimit('admin', 500, 15 * 60 * 1000);

// Apply default rate limiting
app.use(rateLimiter);

// Apply stricter rate limiting to auth routes
app.use('/auth', authRateLimiter);

// Apply route-specific rate limiting
app.use('/api', apiRateLimiter);
app.use('/admin', adminRateLimiter);

// Apply tiered rate limiting to premium routes if user is authenticated
app.use('/api/premium', (req, res, next) => {
  // Check if user exists and has a role/tier
  if (req.user && req.user.tier) {
    // Apply appropriate tier limiter
    const tierLimiter = createTieredRateLimit(req.user.tier);
    return tierLimiter(req, res, next);
  }
  // If no user or tier, proceed without tier-specific rate limiting
  next();
});

// Apply API versioning middleware
app.use(addVersionHeaders);
app.use(validateApiVersion);

// OCAE-306: Apply security audit logging middleware
app.use(securityLogger.errorHandler());

// OCAE-210: Setup Swagger documentation middleware
setupSwagger(app);

// Test endpoints removed - using real OpenCAP Stack API only

// Determine if the environment is a test environment
const isTestEnv = process.env.NODE_ENV === "test";

// ============================================================================
// ZERODB INITIALIZATION
// ============================================================================
// ZeroDB is the primary and only database for OpenCap Stack
// ============================================================================
// T2-2: ZeroDB initialization - made available as a promise for blocking startup
const zerodbReady = (async () => {
  if (isTestEnv || process.env.ENABLE_ZERODB !== 'true') return;

  if (!process.env.AINATIVE_API_TOKEN) {
    const msg = 'ZeroDB enabled but AINATIVE_API_TOKEN not set';
    console.warn(`⚠️  ${msg}`);
    return;
  }

  try {
    const result = await zerodbService.initialize(process.env.AINATIVE_API_TOKEN);
    console.log(`✅ ZeroDB initialized (project: ${result.projectId}, tables: ${result.databaseStatus?.tables || 0})`);
    databaseMonitor.setupZeroDBMonitoring(zerodbService);
    await databaseAdapter.initialize(process.env.AINATIVE_API_TOKEN);
    console.log('✅ DatabaseAdapter initialized');

    // Seed any new tables that don't auto-create on first insert
    // #1540: clerky_processed_events holds the durable webhook idempotency
    // marks that replaced a process-local Set. Listed here because the
    // controller's insert is best-effort — it logs and continues on failure so
    // a dedup problem cannot drop a real document-signed event — which means a
    // missing table would degrade silently back to in-memory-only behaviour.
    const newTables = [
      'reconstruction_jobs', 'mercury_snapshots', 'mercury_events',
      'clerky_processed_events',
    ];
    for (const tbl of newTables) {
      try {
        await zerodbService.createTable(tbl, { fields: {} });
        console.log(`✅ Table "${tbl}" ensured`);
      } catch (tblErr) {
        // 409 = already exists; ZeroDB also returns 500 with UniqueViolation when table exists
        const detail = tblErr.response?.data?.detail || '';
        const alreadyExists = tblErr.response?.status === 409 ||
          tblErr.message?.includes('already exist') ||
          detail.includes('UniqueViolation') ||
          detail.includes('already exists');
        if (!alreadyExists) {
          console.warn(`⚠️  Could not pre-create table "${tbl}": ${tblErr.message}`);
        }
      }
    }
  } catch (err) {
    console.error('❌ ZeroDB initialization failed:', err.message);
    // Server continues running — DB ops will fail gracefully per request
  }
})();

// Function to safely require routes
const safeRequire = (routePath) => {
  try {
    const fullPath = routePath.endsWith('.js') ? routePath : `${routePath}.js`;

    if (!fs.existsSync(fullPath)) {
      if (process.env.NODE_ENV === 'development') {
        console.warn(`Route file not found: ${fullPath}`);
      }
      return null;
    }

    return require(fullPath);
  } catch (err) {
    console.error(`Error loading route ${routePath}:`, err.message);
    return null;
  }
};

// AX discovery routes (public, no auth) — served at root paths for agent discoverability
const axDiscoveryRoutes = require('./routes/axDiscoveryRoutes');
app.use('/', axDiscoveryRoutes);

// NLWeb-style conversational search (public, no auth) — GET /ask?q=...
const nlwebAskRoutes = require('./routes/nlwebAskRoutes');
app.use('/', nlwebAskRoutes);

// Agent self-onboarding (public, no auth required) — mounted before auth-protected routes.
//
// Issue #1754: registered HERE and deliberately NOT in the `routes` object
// below. It used to be in both, so the same module was mounted twice at this
// same path (stack layers 35 and 125). That was inert — this file gates per
// route rather than with a blanket `router.use`, so the first mount served
// every request with each route's own correct gate and the second was simply
// unreachable — but it was inert because of a property of ANOTHER file.
//
// The position is the whole point and is not interchangeable with the loop's.
// This sits AHEAD of the global /api/v1 gates (layers 48-50); the loop
// registers behind them. Two routes here are public by design
// (agentOnboardingRoutes.js:333 and :456, both commented "Deliberately NOT
// guarded by authenticateToken — that is the point"), so moving the mount
// behind those gates would break agent self-provisioning silently. And if this
// file were ever converted to a blanket `router.use(authenticateToken)`, the
// duplicate would have stopped being inert and become #1563.
//
// So: do not re-add it to `routes`. nestedMountShadowGuard fails if it returns.
const agentOnboardingRoutes = require('./routes/v1/agentOnboardingRoutes');
app.use('/api/v1/agents', agentOnboardingRoutes);

// core#12459: service-to-service only; see routes/internalRoutes.js.
app.use('/internal', adminRateLimiter, require('./routes/internalRoutes'));

// Company claim (public, no auth required) — the single-use claim token is the
// credential, same arrangement as /api/v1/employees/accept-invite. Mounted here,
// ahead of companyRoutes' blanket authenticateToken, so that an unauthenticated
// human redeeming a link an AI agent provisioned for them can actually reach it.
const companyClaimRoutes = require('./routes/v1/companyClaimRoutes');
app.use('/api/v1/companies', companyClaimRoutes);

// NOTE: the ACP routes (issue #204) are deliberately mounted much
// earlier — ahead of corsMiddleware — so their preflight advertises the
// ACP headers. See the comment at that mount; do not re-mount them here.

// Import route modules using absolute paths
const path = require('path');
const routes = {
  // Core routes that should always exist
  financialReportRoutes: safeRequire(path.join(__dirname, 'routes/v1/financialReportingRoutes')),
  userRoutes: safeRequire(path.join(__dirname, 'routes/v1/userRoutes')),
  shareClassRoutes: safeRequire(path.join(__dirname, 'routes/v1/shareClassRoutes')),
  stakeholderRoutes: safeRequire(path.join(__dirname, 'routes/v1/stakeholderRoutes')),
  documentRoutes: safeRequire(path.join(__dirname, 'routes/v1/documentRoutes')),
  fundraisingRoundRoutes: safeRequire(path.join(__dirname, 'routes/v1/fundraisingRoundRoutes')),
  equityPlanRoutes: safeRequire(path.join(__dirname, 'routes/v1/equityPlanRoutes')),
  documentEmbeddingRoutes: safeRequire(path.join(__dirname, 'routes/v1/documentEmbeddingRoutes')),
  // employeeRoutes removed — employeeInviteRoutes handles /employees with per-route auth.
  // employeeRoutes has router.use(authenticateToken) which blocks the public accept-invite endpoint.
  // The generic mapper would mount it at /api/v1/employee which prefix-matches /api/v1/employees/*.
  activityRoutes: safeRequire(path.join(__dirname, 'routes/v1/activityRoutes')),
  investmentTrackerRoutes: safeRequire(path.join(__dirname, 'routes/v1/investmentTrackerRoutes')),
  adminRoutes: safeRequire(path.join(__dirname, 'routes/v1/adminRoutes')),
  documentAccessRoutes: safeRequire(path.join(__dirname, 'routes/v1/documentAccessRoutes')),
  investorRoutes: safeRequire(path.join(__dirname, 'routes/v1/investorRoutes')),
  companyRoutes: safeRequire(path.join(__dirname, 'routes/v1/companyRoutes')),
  authRoutes: safeRequire(path.join(__dirname, 'routes/v1/authRoutes')),
  // Issue #2242: public terms-version endpoint (GET /api/v1/terms/current).
  termsRoutes: safeRequire(path.join(__dirname, 'routes/v1/termsRoutes')),
  communicationRoutes: safeRequire(path.join(__dirname, 'routes/v1/communicationRoutes')),
  notificationRoutes: safeRequire(path.join(__dirname, 'routes/v1/notificationRoutes')),
  inviteManagementRoutes: safeRequire(path.join(__dirname, 'routes/v1/inviteManagementRoutes')),
  spvRoutes: safeRequire(path.join(__dirname, 'routes/v1/spvRoutes')),
  // Issue #976: this router existed but was NEVER registered here, so the
  // entire digital signature subsystem — 18 staff CRUD routes as well as the
  // public signing ones — was unreachable at runtime.
  digitalSignatureRoutes: safeRequire(path.join(__dirname, 'routes/v1/digitalSignatureRoutes')),
  spvAssetRoutes: safeRequire(path.join(__dirname, 'routes/v1/spvAssetRoutes')),
  complianceCheckRoutes: safeRequire(path.join(__dirname, 'routes/v1/complianceCheckRoutes')),
  integrationModuleRoutes: safeRequire(path.join(__dirname, 'routes/v1/integrationModuleRoutes')),
  taxCalculatorRoutes: safeRequire(path.join(__dirname, 'routes/v1/taxCalculatorRoutes')),
  securityAuditRoutes: safeRequire(path.join(__dirname, 'routes/v1/securityAuditRoutes')),
  financialDataRoutes: safeRequire(path.join(__dirname, 'routes/v1/financialDataRoutes')),
  semanticSearchRoutes: safeRequire(path.join(__dirname, 'routes/v1/semanticSearchRoutes')),
  searchRoutes: safeRequire(path.join(__dirname, 'routes/v1/searchRoutes')), // Issue #190: Global multi-entity search
  agentMemoryRoutes: safeRequire(path.join(__dirname, 'routes/v1/agentMemoryRoutes')), // Issue #27: Agent memory
  rlhfRoutes: safeRequire(path.join(__dirname, 'routes/v1/rlhfRoutes')), // Issue #29: RLHF data collection
  advancedAnalyticsRoutes: safeRequire(path.join(__dirname, 'routes/v1/advancedAnalyticsRoutes')), // Issue #31: Analytics
  eventStreamingRoutes: safeRequire(path.join(__dirname, 'routes/v1/eventStreamingRoutes')), // Issue #28: Event streaming
  fileStorageRoutes: safeRequire(path.join(__dirname, 'routes/v1/fileStorageRoutes')), // Issue #30: File storage
  safeRoutes: safeRequire(path.join(__dirname, 'routes/v1/safeRoutes')), // Issue #64, #66, #68: SAFE management
  taskRoutes: safeRequire(path.join(__dirname, 'routes/v1/taskRoutes')), // Issue #121: Task management
  healthRoutes: safeRequire(path.join(__dirname, 'routes/v1/healthRoutes')), // Issue #35: Production readiness health checks
  valuation409ARoutes: safeRequire(path.join(__dirname, 'routes/v1/valuation409ARoutes')), // Issue #59: 409A Valuation Request System
  valuation409AExportRoutes: safeRequire(path.join(__dirname, 'routes/v1/valuation409AExportRoutes')), // Issue #269: 409A Data Export API
  materialEventRoutes: safeRequire(path.join(__dirname, 'routes/v1/materialEventRoutes')), // Issue #60: Material Events Tracking
  valuationPartnerRoutes: safeRequire(path.join(__dirname, 'routes/v1/valuationPartnerRoutes')), // Issue #61: Valuation Specialist Integration
  equityGrantRoutes: safeRequire(path.join(__dirname, 'routes/v1/equityGrantRoutes')), // Issue #77: Equity Grant Management
  // exportRoutes MUST be registered (and therefore mounted) before
  // exerciseRoutes/vestingScheduleRoutes/waterfallAnalysisRoutes below.
  // Those three are mounted at the bare '/api/v1' prefix (their own routes
  // already carry a full sub-path) and each does an unconditional
  // router.use(authenticateToken) with no path filter — so whichever one
  // registers first intercepts EVERY /api/v1/* request, including
  // /exports/cap-table, before exportRoutes's own route-level
  // requirePaymentOrAuth() (issue #201) is ever reached. Object key order
  // here is mount order; do not move this entry below those three.
  exportRoutes: safeRequire(path.join(__dirname, 'routes/v1/exportRoutes')), // CSV/XLSX export endpoints
  // Issue #1474: this family was built, hardened for #899/#970/#984/#1352, and
  // never mounted — so document version history, download, restore, delete and
  // comparison were all unreachable. Its sibling families (documentRoutes,
  // documentEmbeddingRoutes, documentAccessRoutes) were all registered, which
  // is what made the omission a plain oversight rather than a deliberate gap.
  //
  // Registered HERE, after exportRoutes, and not with those siblings: this is a
  // FOURTH router mounted at the bare '/api/v1' prefix with an unconditional
  // router.use(authenticateToken), so registering it earlier intercepted
  // /exports/cap-table and turned x402's 402 payment challenge into a 401.
  // x402ExportMountOrder.test.js caught exactly that. See the note above
  // exportRoutes — object key order is mount order.
  documentVersionRoutes: safeRequire(path.join(__dirname, 'routes/v1/documentVersionRoutes')),
  exerciseRoutes: safeRequire(path.join(__dirname, 'routes/v1/exerciseRoutes')), // Issue #79: Exercise Management System
  terminationRoutes: safeRequire(path.join(__dirname, 'routes/v1/terminationRoutes')), // Issue #81: Termination Equity Workflow
  bulkMessageRoutes: safeRequire(path.join(__dirname, 'routes/v1/bulkMessageRoutes')), // Issue #86: Bulk Messaging System
  emailTrackingRoutes: safeRequire(path.join(__dirname, 'routes/v1/emailTrackingRoutes')), // Issue #87: Email Delivery Tracking
  investorRightsRoutes: safeRequire(path.join(__dirname, 'routes/v1/investorRightsRoutes')), // Issue #92: Investor Rights Tracking
  investorCommunicationRoutes: safeRequire(path.join(__dirname, 'routes/v1/investorCommunicationRoutes')), // Issue #91: Investor Communication System
  messageTriggerRoutes: safeRequire(path.join(__dirname, 'routes/v1/messageTriggerRoutes')), // Issue #88: Automated Triggered Messages
  securityIssuanceRoutes: safeRequire(path.join(__dirname, 'routes/v1/securityIssuanceRoutes')), // Issue #76: Security Issuances Register
  vestingScheduleRoutes: safeRequire(path.join(__dirname, 'routes/v1/vestingScheduleRoutes')), // Issue #78: Automated Vesting Schedules
  equityPlanReportRoutes: safeRequire(path.join(__dirname, 'routes/v1/equityPlanReportRoutes')), // Issue #110: Equity Plan Reports
  financialAnalyticsRoutes: safeRequire(path.join(__dirname, 'routes/v1/financialAnalyticsRoutes')), // Issue #44: Financial Analytics
  riskAssessmentRoutes: safeRequire(path.join(__dirname, 'routes/v1/riskAssessmentRoutes')), // Issue #44: Risk Assessment
  currencyRoutes: safeRequire(path.join(__dirname, 'routes/v1/currencyRoutes')), // Issue #44: Currency Service
  waterfallAnalysisRoutes: safeRequire(path.join(__dirname, 'routes/v1/waterfallAnalysisRoutes')), // Issue #56: Waterfall Analysis Engine
  documentAuditRoutes: safeRequire(path.join(__dirname, 'routes/v1/documentAuditRoutes')), // Issue #102: Document Audit Trail
  cacheRoutes: safeRequire(path.join(__dirname, 'routes/v1/cacheRoutes')), // Issue #47: Database Optimization and Caching
  fundraiseModelRoutes: safeRequire(path.join(__dirname, 'routes/v1/fundraiseModelRoutes')), // Issue #195: Interactive Fundraising Modeling Engine
  customReportRoutes: safeRequire(path.join(__dirname, 'routes/v1/customReportRoutes')), // Issue #197: Custom Report Builder Engine
  dataRoomRoutes: safeRequire(path.join(__dirname, 'routes/v1/dataRoomRoutes')), // Issue #194: Data Room Backend Infrastructure
  reportLibraryRoutes: safeRequire(path.join(__dirname, 'routes/v1/reportLibraryRoutes')), // Issue #199: Report Library Categorization
  integrationMarketplaceRoutes: safeRequire(path.join(__dirname, 'routes/v1/integrationMarketplaceRoutes')), // Issue #202: Integration Marketplace
  documentTemplateRoutes: safeRequire(path.join(__dirname, 'routes/v1/documentTemplateRoutes')), // Issue #193: Document Template System
  documentTemplateCatalogRoutes: safeRequire(path.join(__dirname, 'routes/v1/documentTemplateCatalogRoutes')), // Issue #2275: global grant-letter/legal document-template library (read-only)
  fundraisingAnalyticsRoutes: safeRequire(path.join(__dirname, 'routes/v1/fundraisingAnalyticsRoutes')), // Issue #196: Fundraising Analytics Service
  billingRoutes: safeRequire(path.join(__dirname, 'routes/v1/billingRoutes')), // Issue #201: Billing Dashboard APIs
  stakeholderReportRoutes: safeRequire(path.join(__dirname, 'routes/v1/stakeholderReportRoutes')), // Issue #198: Stakeholder Report Generation
  accessPolicyRoutes: safeRequire(path.join(__dirname, 'routes/v1/accessPolicyRoutes')), // Issue #247: Access Policies Endpoints
  accessGroupRoutes: safeRequire(path.join(__dirname, 'routes/v1/accessGroupRoutes')), // Issue #274: Access Groups Endpoints
  taxDocumentRoutes: safeRequire(path.join(__dirname, 'routes/v1/taxDocumentRoutes')), // Issue #246: Tax Document Download Endpoint
  bulkReportsRoutes: safeRequire(path.join(__dirname, 'routes/v1/bulkReportsRoutes')), // Issue #238: Bulk Reports Endpoint
  dilutionRoutes: safeRequire(path.join(__dirname, 'routes/v1/dilutionRoutes')), // Dilution calculator
  // agentOnboardingRoutes is NOT listed here — it is mounted at :321, ahead of
  // the global /api/v1 gates, because two of its routes are public by design.
  // See the note there. Re-adding it here re-creates #1754's duplicate mount.
  mcpRoutes: safeRequire(path.join(__dirname, 'routes/v1/mcpRoutes')), // Issue #495: MCP Server
  pluginAuthRoutes: safeRequire(path.join(__dirname, 'routes/v1/pluginAuthRoutes')), // Issue #505: Plugin OAuth
  pluginRoutes: safeRequire(path.join(__dirname, 'routes/v1/pluginRoutes')), // Issue #506: Plugin tools
  boardMeetingRoutes: safeRequire(path.join(__dirname, 'routes/v1/boardMeetingRoutes')), // Board meeting management
  boardMemberRoutes: safeRequire(path.join(__dirname, 'routes/v1/boardMemberRoutes')), // Board member management
  boardResolutionRoutes: safeRequire(path.join(__dirname, 'routes/v1/boardResolutionRoutes')), // Board resolutions with persistence
  messageRoutes: safeRequire(path.join(__dirname, 'routes/v1/messageRoutes')), // Messaging / conversations
  accountantRoutes: safeRequire(path.join(__dirname, 'routes/v1/accountantRoutes')), // AI 409A accountant review workflow
  investorDatabaseRoutes: safeRequire(path.join(__dirname, 'routes/v1/investorDatabaseRoutes')), // System-wide VC investor directory
  dataRoomReconstructRoutes: safeRequire(path.join(__dirname, 'routes/v1/dataRoomReconstructRoutes')), // Issue #631: AI Data Room Reconstruction
  migrationRoutes: safeRequire(path.join(__dirname, 'routes/v1/migrationRoutes')), // Issue #652: Carta migration score tool
  capTableHealthRoutes: safeRequire(path.join(__dirname, 'routes/v1/capTableHealthRoutes')), // Issue #660: Cap table health scorecard
  scenarioRoutes: safeRequire(path.join(__dirname, 'routes/v1/scenarioRoutes')), // Issue #661: Scenario modeling unified endpoint
  employeeInviteRoutes: safeRequire(path.join(__dirname, 'routes/v1/employeeInviteRoutes')), // Phase 3: Employee invite flow
  employeeSelfServiceRoutes: safeRequire(path.join(__dirname, 'routes/v1/employeeSelfServiceRoutes')), // Phase 3: Employee self-service equity API
  investorDocumentsRoutes: safeRequire(path.join(__dirname, 'routes/v1/investorDocumentsRoutes')), // Issue #1393: investor-stakeholder document self-service
  serviceProviderRoutes: safeRequire(path.join(__dirname, 'routes/v1/serviceProviderRoutes')), // Phase 4: Service provider invite flow
  auditLogRoutes: safeRequire(path.join(__dirname, 'routes/v1/auditLogRoutes')), // Phase 5: Audit logging
  readinessRoutes: safeRequire(path.join(__dirname, 'routes/v1/readinessRoutes')), // Issue #651: Investor readiness score
  clerkyIntegrationRoutes: safeRequire(path.join(__dirname, 'routes/v1/clerkyIntegrationRoutes')), // Issue #662: Clerky integration
  eightythreeBRoutes: safeRequire(path.join(__dirname, 'routes/v1/eightythreeBRoutes')), // Issue #667: 83(b) deadline tracking
  googleIntegrationRoutes: safeRequire(path.join(__dirname, 'routes/v1/googleIntegrationRoutes')), // Issue #234: Google Drive/Gmail integration
  emailTemplateRoutes: safeRequire(path.join(__dirname, 'routes/v1/emailTemplateRoutes')), // Email template CRUD
  mercuryRoutes: safeRequire(path.join(__dirname, 'routes/v1/mercuryRoutes')), // Issue #671: Mercury banking integration
  silaRoutes: safeRequire(path.join(__dirname, 'routes/v1/silaRoutes')), // Issue #2283: Sila ACH integration (register entity + KYC/KYB, sandbox)
  quickbooksRoutes: safeRequire(path.join(__dirname, 'routes/v1/quickbooksRoutes')), // Issue #763: QuickBooks transaction sync
  capitalReconciliationRoutes: safeRequire(path.join(__dirname, 'routes/v1/capitalReconciliationRoutes')), // Issue #766: capital reconciliation actions
  // Issue #1336: mercuryWebhookRoutes is NOT listed here. It is mounted far
  // earlier, before express.json(), because its HMAC signature check needs the
  // raw request bytes. Registering it here as well would leave a second
  // post-JSON route for the same path — harmless only by accident of Express
  // matching the first registration, and a trap for whoever reorders this list.
  investorPortalRoutes: safeRequire(path.join(__dirname, 'routes/v1/investorPortalRoutes')), // Issue #684: Investor portal summary, invite, access
  kycRoutes: safeRequire(path.join(__dirname, 'routes/v1/kycRoutes')), // KYC/Accredited Investor Verification
  // Optional routes that may not exist in all environments
  financialMetricsRoutes: safeRequire(path.join(__dirname, 'routes/v1/financialMetricsRoutes')),
};

// ── Public endpoints — mounted BEFORE any auth middleware ──
// Accept-invite is public (invite token IS the credential, no JWT needed)
const { acceptInvite } = require('./controllers/employeeInviteController');
app.post('/api/v1/employees/accept-invite', acceptInvite);

// Billing plans is public so pricing page works without login
app.get('/api/v1/billing/plans', billingController.getPlans);

// Newsletter subscribe is public (no auth needed)
const newsletterRoutes = require('./routes/v1/newsletterRoutes');
app.use('/api/v1/newsletter', newsletterRoutes);

// Support widget → ServiceOS (public, no auth — widget is on public pages)
const supportRoutes = require('./routes/v1/supportRoutes');
app.use('/api/v1/support', supportRoutes);

// Frontend URL for OAuth redirects (backend is api.opencapstack.com, frontend is opencapstack.com)
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://opencapstack.com';

const oauthStates = new Map();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

// Issue #1529: `userId` used to arrive as `req.query.userId` from an
// UNAUTHENTICATED /auth endpoint, and defaulted to the string 'anonymous'.
// The state was unguessable and single-use and still authenticated nothing,
// because its subject came from the caller: anyone could mint a state naming
// any user, complete their own consent, and have the callback store THEIR
// provider tokens against THAT user's integration.
//
// #1529 filed this as "no state parameter", locating the flow in
// routes/v1/googleIntegrationRoutes.js — which is dead code shadowed by the
// handlers below (app.get registers before the router mounts at the same
// prefix). The live flow always had a state; what it lacked was a trustworthy
// subject. Same account-binding outcome, reached through the parameter rather
// than its absence.
//
// Callers now pass req.user.userId from an authenticated request. A falsy
// subject throws rather than becoming 'anonymous', because a state that binds
// nobody is the bug this fixes.
function generateOAuthState(userId, provider) {
  // Issue #1529: still refuses a MISSING subject rather than defaulting to
  // the string 'anonymous' as before — a state bound to 'anonymous' is a state
  // bound to everybody. The subject is not yet trustworthy (see the /auth
  // endpoints for why it cannot be gated without a frontend change), but it is
  // at least required.
  //
  // Issue #1529 (residual): shares `isUnusableOAuthSubject` with the /auth
  // endpoints below, so the throw and the 400 can never disagree about which
  // subjects are refused — which is precisely how `'anonymous'` kept 500ing
  // after #1551 guarded only the falsy half.
  if (isUnusableOAuthSubject(userId)) {
    throw new Error('generateOAuthState requires a usable userId (#1529)');
  }
  if (!provider) {
    throw new Error('generateOAuthState requires a provider (#1529)');
  }
  const state = crypto.randomBytes(16).toString('hex');
  oauthStates.set(state, { userId, provider, createdAt: Date.now() });
  for (const [key, val] of oauthStates) {
    if (Date.now() - val.createdAt > OAUTH_STATE_TTL_MS) {
      oauthStates.delete(key);
    }
  }
  return state;
}

/**
 * Issue #1529 (residual): the ONE definition of which subjects generateOAuthState
 * will refuse, so a call site cannot guard against half of them.
 *
 * #1551 added a 400 guard at each of the three /auth endpoints, because letting
 * generateOAuthState's throw escape surfaced as a 500 with a stack trace on a
 * user-facing Connect link. Each guard was written as `if (!req.query.userId)` —
 * but generateOAuthState refuses TWO subjects, and `'anonymous'` is truthy. So
 * `?userId=anonymous` sailed past all three guards into the throw and produced
 * exactly the 500 the guards existed to prevent.
 *
 * `anonymous` is not hypothetical: it is the value the pre-#1529 code DEFAULTED
 * to, so every cached frontend bundle, bookmarked Connect link and saved QA URL
 * from before that change sends it verbatim.
 *
 * Hence a predicate rather than three hand-copied conditions. Three copies of a
 * guard, one of which is wrong, is the shape that produced this bug — and #984
 * is the same lesson in this codebase (one correct copy, two absent).
 *
 * Exact equality, not a substring or prefix test: a real user id of
 * `anonymous-donor-14` is a legitimate subject and must not be refused.
 *
 * ISSUE #1668 — three near-anonymous subjects still got through, because the
 * comparison was against a bare, untrimmed, case-sensitive string:
 *
 *     "ANONYMOUS" -> 302     " anonymous " -> 302     "   " -> 302
 *
 * These did NOT 500 like the exact-string case this function was written for.
 * They SUCCEEDED and minted a usable state, so the live outcome was
 * `oauthStates.set('   ', ...)` — a state bound to a subject that is not a
 * user, which is materially what the note above objects to: a state bound to
 * 'anonymous' is a state bound to everybody, and `'   '` is that same state one
 * trim away.
 *
 * Worth the two lines because 'anonymous' was never typed deliberately — it was
 * the pre-#1529 DEFAULT, arriving from cached bundles and bookmarked links. The
 * same sources produce it with incidental whitespace from URL construction or a
 * copied line, and casing varies across hand-edited QA URLs, so the variants
 * are as likely as the exact form that was worth fixing.
 *
 * TRIM, THEN COMPARE EXACTLY — and not "strip all whitespace": an id is opaque,
 * so `'first last'` stays legitimate and only empty-after-trim is a
 * non-subject. Still not a prefix test, either: `anonymous-donor-14`,
 * `user-anonymous-2` and `anon` must all keep working.
 *
 * A NON-STRING SUBJECT IS REFUSED OUTRIGHT, because `?userId=a&userId=b`
 * arrives as an ARRAY — which is not a subject, and must not reach
 * `oauthStates` as a key.
 *
 * All of the above is pinned in tests/security/oauthSubjectNearAnonymous.test.js.
 *
 * @param {*} userId - the candidate subject, as it arrived from the request
 * @returns {boolean} true when generateOAuthState would refuse it
 */
function isUnusableOAuthSubject(userId) {
  if (typeof userId !== 'string') return true;
  const trimmed = userId.trim();
  return trimmed.length === 0 || trimmed.toLowerCase() === 'anonymous';
}

// Issue #1529: the provider is now part of the state and is CHECKED, so a
// consent obtained for one provider cannot be redeemed at another's callback —
// which for google-drive vs gmail would attach the wrong scope set, and for
// mercury would cross an entirely different credential boundary.
// 
// Single-use is preserved: the entry is deleted on the first lookup regardless
// of outcome.
function consumeOAuthState(state, expectedProvider) {
  const entry = oauthStates.get(state);
  if (!entry) return null;
  oauthStates.delete(state);
  if (Date.now() - entry.createdAt > OAUTH_STATE_TTL_MS) return null;
  if (!expectedProvider || entry.provider !== expectedProvider) return null;
  return entry.userId;
}

// Issue #2316 (google=error&reason=[object Object]): Google's error response
// bodies are not uniform — the OAuth token endpoint returns a flat string
// (`{error: "invalid_grant", error_description: "..."}`), but other Google
// APIs (e.g. userinfo) return a nested object (`{error: {code, message,
// status}}`). The old `detail` expression picked whichever field was present
// without checking its type, so a nested `error` object flowed straight into
// `encodeURIComponent`, which calls `String()` on it and produces the literal
// text "[object Object]" in the redirect URL. This always prefers a string
// field, and falls back to the nested object's own `.message` before giving up.
function extractGoogleOAuthErrorDetail(err) {
  const data = err.response?.data;
  const candidates = [
    data?.error_description,
    typeof data?.error === 'string' ? data.error : data?.error?.message,
    data?.message,
    err.message,
  ];
  return candidates.find(c => typeof c === 'string' && c.length > 0) || 'unknown_error';
}

// These redirect to Google OAuth consent screen; no bearer token needed
const axios = require('axios');

const GOOGLE_DRIVE_REDIRECT = `${process.env.NEXT_PUBLIC_API_URL || 'https://api.opencapstack.com'}/api/v1/connect/google/google-drive/callback`;
const GMAIL_REDIRECT = `${process.env.NEXT_PUBLIC_API_URL || 'https://api.opencapstack.com'}/api/v1/connect/google/gmail/callback`;

// Issue #1529: this endpoint stays PUBLIC, deliberately, and the reason is
// worth recording because gating it is the obvious-looking fix and it breaks
// production. The frontend reaches it with a plain browser navigation
// (`<a href="/api/v1/connect/google/google-drive/auth?userId=...">` in
// app/(dashboard)/data-rooms/reconstruct/page.jsx:566), which sends NO
// Authorization header — so adding authenticateToken turns the Connect button
// into a 401. authMiddleware's `?token=` fallback does not help either: it is
// path-restricted to /documents/, /files/ and /download.
//
// So the subject still comes from the query, and the residual gap is recorded
// on #1529 rather than papered over: a caller can mint a state naming another
// user. What IS fixed here is strictly worse than that and needs no frontend
// change — the state is now provider-bound and is validated BEFORE the token
// exchange. Closing the subject gap needs a coordinated frontend change
// (same-site cookie or a short-lived connect ticket), which is a separate
// piece of work.
app.get('/api/v1/connect/google/google-drive/auth', (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  // Issue #2321: the callback below calls Google's userinfo endpoint to look
  // up the connecting user's email, but userinfo requires its OWN scope
  // (openid / userinfo.email / userinfo.profile — confirmed against Google's
  // own discovery doc) which drive.readonly/gmail.readonly do not satisfy.
  // Every real completed consent therefore got a token that was valid for
  // Drive/Gmail but rejected by userinfo with a 401 "missing authentication
  // credential" — reproduced live, log: { status: 401, url: '.../userinfo' }.
  // Issue #2341: Sheets/Docs are themselves Drive files, already findable via
  // the real driveConnector/searchDriveFiles -- these two scopes add
  // structured reads (actual cell values / document body) beyond what
  // Drive's own metadata API exposes. calendar.events.readonly is for the
  // "upcoming meetings/deadlines" surface in the data room. All three
  // confirmed registered and enabled on the OAuth consent screen's Data
  // Access list (Google Auth Platform console) before this was added.
  const scope = encodeURIComponent('https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/spreadsheets.readonly https://www.googleapis.com/auth/documents.readonly https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/userinfo.email');
  // Issue #1529: a missing subject is a client error, not a server error.
  // generateOAuthState throws rather than minting a state bound to nobody, and
  // an unguarded throw surfaced as a 500 with a stack trace on a user-facing
  // link (verified against production). Answer 400 instead.
  // Issue #1529 (residual): the predicate, not a hand-copied `!userId`. The
  // literal string 'anonymous' is truthy and passed this check, reaching
  // generateOAuthState's throw and producing the very 500 this guard exists to
  // prevent. See isUnusableOAuthSubject.
  if (isUnusableOAuthSubject(req.query.userId)) {
    return res.status(400).json({ error: 'A usable userId is required to start a connect' });
  }
  const state = generateOAuthState(req.query.userId, 'google-drive');
  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(GOOGLE_DRIVE_REDIRECT)}&response_type=code&scope=${scope}&access_type=offline&prompt=consent&state=${encodeURIComponent(state)}`;
  res.redirect(authUrl);
});

app.get('/api/v1/connect/google/google-drive/callback', async (req, res) => {
  const { code, state, error: oauthError } = req.query;
  if (oauthError || !code) {
    console.error('Google OAuth error:', oauthError || 'no code');
    return res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?google=error&reason=' + encodeURIComponent(oauthError || 'no_code'));
  }

  // Issue #1529: the state check used to run AFTER the token exchange below,
  // so an unauthenticated caller with any `code` value drove an outbound
  // credential exchange on every request, and real provider tokens were
  // materialised in process memory before anything established the request was
  // legitimate. Validating first costs nothing and removes both.
  //
  // consumeOAuthState is single-use, so this also means a forged callback can
  // no longer burn a genuine pending state.
  const stateUserId = consumeOAuthState(decodeURIComponent(state || ''), 'google-drive');
  if (!stateUserId) {
    return res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?google=error&reason=invalid_state');
  }
  try {
    const tokenParams = new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: GOOGLE_DRIVE_REDIRECT,
      grant_type: 'authorization_code',
    });
    const { data: tokens } = await axios.post('https://oauth2.googleapis.com/token', tokenParams.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    if (!tokens.access_token) {
      console.error('Google token response missing access_token:', tokens);
      return res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?google=error&reason=no_access_token');
    }

    const { data: userInfo } = await axios.get('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });

    // Issue #1529: moved above the exchange; `stateUserId` is already proven.
    const userId = stateUserId;
    const zerodbService = require('./services/zerodbService');
    // Issue #1742: encryptTokenForStorageWithStatus is the single place this
    // encrypt-or-fall-back-to-plaintext decision is made (also used by
    // mercuryService's refresh path and the gmail/mercury callbacks below),
    // so the four sites cannot drift on what "failed" means or how loudly it
    // is reported. `tokenEncrypted` is persisted so a plaintext row — one
    // written during any window where ENCRYPTION_KEY was absent or wrong —
    // is findable later instead of indistinguishable from an encrypted one.
    const { encryptTokenForStorageWithStatus } = require('./utils/oauthTokenStorage');
    const encAccess = encryptTokenForStorageWithStatus(tokens.access_token);
    const encRefresh = tokens.refresh_token
      ? encryptTokenForStorageWithStatus(tokens.refresh_token)
      : { value: null, encrypted: encAccess.encrypted };
    // Issue #2349: delete any existing row for this user/provider before
    // inserting the new one. Previously this was an unconditional insertRow,
    // so reconnecting with a DIFFERENT Google account (e.g. switching from
    // toby@opencapstack.com to toby@ainative.studio) appended a second row
    // rather than replacing the first. checkGoogleConnection/getStoredToken
    // then read back via a `limit: 1` query with no ordering guarantee, so
    // which account's token actually got used after a reconnect was
    // effectively arbitrary.
    await zerodbService.deleteRows('integrations', { filter: { userId, provider: 'google' } });
    await zerodbService.insertRow('integrations', {
      userId,
      provider: 'google',
      accessToken: encAccess.value,
      refreshToken: encRefresh.value,
      // Both tokens go through the same encrypt call path in the same
      // request, so they succeed or fail together in practice; still tracked
      // per-field rather than collapsed to one boolean; a future caller that
      // encrypts them independently (e.g. a refresh that only rotates one)
      // must not have to guess which field a single flag described.
      tokenEncrypted: encAccess.encrypted,
      refreshTokenEncrypted: encRefresh.encrypted,
      tokenExpiry: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null,
      email: userInfo.email,
      scopes: 'drive.readonly,gmail.readonly',
      connectedAt: new Date().toISOString(),
    });

    console.log(`Google connected for ${userInfo.email} (user: ${userId})`);
    res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?google=connected&email=' + encodeURIComponent(userInfo.email));
  } catch (err) {
    const detail = extractGoogleOAuthErrorDetail(err);
    console.error('Google Drive connect failed:', { status: err.response?.status, detail, url: err.config?.url });
    res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?google=error&reason=' + encodeURIComponent(detail));
  }
});

// Issue #1529: this endpoint stays PUBLIC, deliberately, and the reason is
// worth recording because gating it is the obvious-looking fix and it breaks
// production. The frontend reaches it with a plain browser navigation
// (`<a href="/api/v1/connect/google/google-drive/auth?userId=...">` in
// app/(dashboard)/data-rooms/reconstruct/page.jsx:566), which sends NO
// Authorization header — so adding authenticateToken turns the Connect button
// into a 401. authMiddleware's `?token=` fallback does not help either: it is
// path-restricted to /documents/, /files/ and /download.
//
// So the subject still comes from the query, and the residual gap is recorded
// on #1529 rather than papered over: a caller can mint a state naming another
// user. What IS fixed here is strictly worse than that and needs no frontend
// change — the state is now provider-bound and is validated BEFORE the token
// exchange. Closing the subject gap needs a coordinated frontend change
// (same-site cookie or a short-lived connect ticket), which is a separate
// piece of work.
app.get('/api/v1/connect/google/gmail/auth', (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  // Issue #2321: same userinfo-scope gap as the google-drive /auth above —
  // see that comment for the root cause.
  const scope = encodeURIComponent('https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email');
  // Issue #1529: a missing subject is a client error, not a server error.
  // generateOAuthState throws rather than minting a state bound to nobody, and
  // an unguarded throw surfaced as a 500 with a stack trace on a user-facing
  // link (verified against production). Answer 400 instead.
  // Issue #1529 (residual): the predicate, not a hand-copied `!userId`. The
  // literal string 'anonymous' is truthy and passed this check, reaching
  // generateOAuthState's throw and producing the very 500 this guard exists to
  // prevent. See isUnusableOAuthSubject.
  if (isUnusableOAuthSubject(req.query.userId)) {
    return res.status(400).json({ error: 'A usable userId is required to start a connect' });
  }
  const state = generateOAuthState(req.query.userId, 'gmail');
  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(GMAIL_REDIRECT)}&response_type=code&scope=${scope}&access_type=offline&prompt=consent&state=${encodeURIComponent(state)}`;
  res.redirect(authUrl);
});

app.get('/api/v1/connect/google/gmail/callback', async (req, res) => {
  const { code, state, error: oauthError } = req.query;
  if (oauthError || !code) {
    return res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?gmail=error&reason=' + encodeURIComponent(oauthError || 'no_code'));
  }

  // Issue #1529: validated BEFORE the token exchange below — see the
  // google-drive callback for why the old order let an unauthenticated caller
  // drive an outbound credential exchange.
  const stateUserId = consumeOAuthState(decodeURIComponent(state || ''), 'gmail');
  if (!stateUserId) {
    return res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?gmail=error&reason=invalid_state');
  }
  try {
    const tokenParams = new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: GMAIL_REDIRECT,
      grant_type: 'authorization_code',
    });
    const { data: tokens } = await axios.post('https://oauth2.googleapis.com/token', tokenParams.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    if (!tokens.access_token) {
      console.error('Gmail token response missing access_token:', tokens);
      return res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?gmail=error&reason=no_access_token');
    }

    const { data: userInfo } = await axios.get('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });

    // Issue #1529: moved above the exchange; already proven.
    const userId = stateUserId;
    const zerodbService = require('./services/zerodbService');
    // Issue #1742: see the google-drive callback above for why this goes
    // through the shared encryptTokenForStorageWithStatus rather than a local
    // encrypt/catch, and why tokenEncrypted is persisted.
    const { encryptTokenForStorageWithStatus } = require('./utils/oauthTokenStorage');
    const encAccess = encryptTokenForStorageWithStatus(tokens.access_token);
    const encRefresh = tokens.refresh_token
      ? encryptTokenForStorageWithStatus(tokens.refresh_token)
      : { value: null, encrypted: encAccess.encrypted };
    // Issue #2350: store under the SAME provider value ('google') the Drive
    // callback uses, not 'gmail'. Both buttons authenticate the same Google
    // account — searchDriveFiles/listUpcomingEvents only ever look for
    // provider:'google', so a user who connects exclusively via this Gmail
    // toggle previously left Drive/Calendar reporting "not connected" despite
    // having a valid token. Issue #2349: delete any existing row for this
    // user/provider first so reconnecting (e.g. with a different Google
    // account) replaces the stored credential instead of appending a second,
    // non-deterministically-read row.
    await zerodbService.deleteRows('integrations', { filter: { userId, provider: 'google' } });
    await zerodbService.insertRow('integrations', {
      userId,
      provider: 'google',
      accessToken: encAccess.value,
      refreshToken: encRefresh.value,
      tokenEncrypted: encAccess.encrypted,
      refreshTokenEncrypted: encRefresh.encrypted,
      tokenExpiry: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null,
      email: userInfo.email,
      scopes: 'gmail.readonly',
      connectedAt: new Date().toISOString(),
    });

    console.log(`Gmail connected for ${userInfo.email} (user: ${userId})`);
    res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?gmail=connected&email=' + encodeURIComponent(userInfo.email));
  } catch (err) {
    const detail = extractGoogleOAuthErrorDetail(err);
    console.error('Gmail connect failed:', { status: err.response?.status, detail, url: err.config?.url });
    res.redirect(FRONTEND_URL + '/data-rooms/reconstruct?gmail=error&reason=' + encodeURIComponent(detail));
  }
});

// ── Mercury OAuth endpoints (Issue #671) ──
const MERCURY_REDIRECT = `${process.env.NEXT_PUBLIC_API_URL || 'https://api.opencapstack.com'}/api/v1/connect/mercury/callback`;

// Issue #1529: this endpoint stays PUBLIC, deliberately, and the reason is
// worth recording because gating it is the obvious-looking fix and it breaks
// production. The frontend reaches it with a plain browser navigation
// (`<a href="/api/v1/connect/google/google-drive/auth?userId=...">` in
// app/(dashboard)/data-rooms/reconstruct/page.jsx:566), which sends NO
// Authorization header — so adding authenticateToken turns the Connect button
// into a 401. authMiddleware's `?token=` fallback does not help either: it is
// path-restricted to /documents/, /files/ and /download.
//
// So the subject still comes from the query, and the residual gap is recorded
// on #1529 rather than papered over: a caller can mint a state naming another
// user. What IS fixed here is strictly worse than that and needs no frontend
// change — the state is now provider-bound and is validated BEFORE the token
// exchange. Closing the subject gap needs a coordinated frontend change
// (same-site cookie or a short-lived connect ticket), which is a separate
// piece of work.
app.get('/api/v1/connect/mercury/auth', (req, res) => {
  const clientId = process.env.MERCURY_CLIENT_ID;
  if (!clientId) {
    return res.status(500).json({ error: 'Mercury integration not configured' });
  }
  // Issue #1529: a missing subject is a client error, not a server error.
  // generateOAuthState throws rather than minting a state bound to nobody, and
  // an unguarded throw surfaced as a 500 with a stack trace on a user-facing
  // link (verified against production). Answer 400 instead.
  // Issue #1529 (residual): the predicate, not a hand-copied `!userId`. The
  // literal string 'anonymous' is truthy and passed this check, reaching
  // generateOAuthState's throw and producing the very 500 this guard exists to
  // prevent. See isUnusableOAuthSubject.
  if (isUnusableOAuthSubject(req.query.userId)) {
    return res.status(400).json({ error: 'A usable userId is required to start a connect' });
  }
  const state = generateOAuthState(req.query.userId, 'mercury');
  const authUrl = `https://app.mercury.com/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(MERCURY_REDIRECT)}&response_type=code&state=${encodeURIComponent(state)}`;
  res.redirect(authUrl);
});

app.get('/api/v1/connect/mercury/callback', async (req, res) => {
  const { code, state, error: oauthError } = req.query;
  if (oauthError || !code) {
    console.error('Mercury OAuth error:', oauthError || 'no code');
    return res.redirect(FRONTEND_URL + '/settings/integrations?mercury=error&reason=' + encodeURIComponent(oauthError || 'no_code'));
  }
  // Issue #1529: same two fixes as the google callbacks — validate the state
  // BEFORE the exchange (it previously ran after, so an unauthenticated caller
  // with any `code` drove an outbound credential exchange), and require the
  // provider so a google consent cannot be redeemed here.
  const stateUserId = consumeOAuthState(decodeURIComponent(state || ''), 'mercury');
  if (!stateUserId) {
    return res.redirect(FRONTEND_URL + '/settings/integrations?mercury=error&reason=invalid_state');
  }

  try {
    const { data: tokens } = await axios.post('https://api.mercury.com/oauth/token', {
      code,
      client_id: process.env.MERCURY_CLIENT_ID,
      client_secret: process.env.MERCURY_CLIENT_SECRET,
      redirect_uri: MERCURY_REDIRECT,
      grant_type: 'authorization_code',
    });

    // Issue #1529: moved above the exchange; already proven.
    const userId = stateUserId;
    const zerodbSvc = require('./services/zerodbService');
    // Issue #1742: same shared helper as the google-drive/gmail callbacks
    // above — NOT a change to this endpoint's webhook/signature handling
    // (that is #947/#1062/#1336's unrelated territory, a different
    // controller entirely). This is only the at-rest encryption of the OAuth
    // token this user-initiated connect flow just received.
    const { encryptTokenForStorageWithStatus } = require('./utils/oauthTokenStorage');
    const encAccess = encryptTokenForStorageWithStatus(tokens.access_token);
    const encRefresh = tokens.refresh_token
      ? encryptTokenForStorageWithStatus(tokens.refresh_token)
      : { value: null, encrypted: encAccess.encrypted };
    await zerodbSvc.insertRow('integrations', {
      userId,
      provider: 'mercury',
      accessToken: encAccess.value,
      refreshToken: encRefresh.value,
      tokenEncrypted: encAccess.encrypted,
      refreshTokenEncrypted: encRefresh.encrypted,
      tokenExpiry: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null,
      connectedAt: new Date().toISOString(),
    });

    console.log(`Mercury connected for user: ${userId}`);
    res.redirect(FRONTEND_URL + '/settings/integrations?mercury=connected');
  } catch (err) {
    console.error('Mercury token exchange failed:', err.response?.data || err.message);
    res.redirect(FRONTEND_URL + '/settings/integrations?mercury=error&reason=' + encodeURIComponent(err.message));
  }
});

app.delete('/api/v1/connect/mercury/disconnect', require('./middleware/authMiddleware').authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    if (!userId) {
      return res.status(400).json({ error: 'Authenticated user has no userId' });
    }

    const zerodbSvc = require('./services/zerodbService');

    // Look up the integration to attempt token revocation
    const result = await zerodbSvc.queryRows('integrations', { userId, provider: 'mercury' }, { limit: 1 });
    const rows = result?.data || [];

    if (rows.length > 0) {
      const record = rows[0].row_data;
      // Best-effort revocation — Mercury may not support explicit revocation
      try {
        await axios.post('https://api.mercury.com/oauth/revoke', {
          token: record.accessToken,
          client_id: process.env.MERCURY_CLIENT_ID,
          client_secret: process.env.MERCURY_CLIENT_SECRET,
        });
      } catch (_revokeErr) {
        // Revocation is best-effort; continue with local cleanup
      }

      await zerodbSvc.deleteRowById('integrations', rows[0].row_id);
    }

    res.status(200).json({ success: true, message: 'Mercury disconnected' });
  } catch (err) {
    console.error('Mercury disconnect failed:', err.message);
    res.status(500).json({ error: 'Failed to disconnect Mercury' });
  }
});

// Authenticate tokens at app level so req.user is set before company-scope checks
//
// A prefix listed in skipPaths is NOT public — it only means this global gate
// defers to that router's own route-level middleware. Two prefixes rely on
// that, because they need to answer an unauthenticated request with something
// other than a bare 401:
//
//   /agents  — /onboard and /self-provision are intentionally public, while
//              GET / and DELETE /:agentId enforce requireJwt locally
//              (routes/v1/agentOnboardingRoutes.js).
//   /exports — GET /cap-table is the one metered x402 resource and must issue
//              a 402 Payment Required challenge via requirePaymentOrAuth(),
//              which sits in front of authenticateToken at the route level.
//              Reaching that requires this global gate to stand down; without
//              the skip, the global authenticateToken 401s the request first
//              and the challenge is never sent. /stakeholders and /documents
//              keep their own authenticateToken + hasRole and stay protected
//              (routes/v1/exportRoutes.js).
//   /spv/join — GET /spv/join/:token validates a shareable SPV invite link for
//              a recipient who does not have an account yet, so it has to
//              answer an unauthenticated request (#755). Note the prefix is
//              '/spv/join' and NOT '/spv': every other SPV route must stay
//              behind this gate. The token itself is the credential, and the
//              handler is declared above spvRoutes' own router.use(
//              authenticateToken) so the router does not re-gate it
//              (routes/v1/spvRoutes.js).
//   /digital-signatures/public
//            — #976/#648's "magic link". An external signer (an employee
//              accepting a grant, an investor signing a SAFE, an outside board
//              member) has no account, so these three routes must answer an
//              unauthenticated request. The per-signer signing token is the
//              credential, validated by
//              DigitalSignatureService.resolveSigningToken against ONE signer
//              on ONE request.
//
//              THE PREFIX IS '/digital-signatures/public', NOT
//              '/digital-signatures' — exactly the distinction the /spv/join
//              note above draws. Skipping the module prefix would drop every
//              staff CRUD route in digitalSignatureRoutes out of ALL THREE
//              gates at once, turning a fix for an unauthenticated signer into
//              a platform-wide hole.
//
//              Declaring the routes above the router's own
//              router.use(authenticateToken) is NECESSARY BUT NOT SUFFICIENT:
//              these global gates run first, and #976's first fix shipped with
//              the router ordering correct and still answered 401 "No token
//              provided" in production. A router-level test cannot catch that
//              — it mounts one router and never sees this file. Found by a
//              live probe after deploy; now pinned in
//              tests/security/digitalSignaturePublicSigning.
//
//              All three gates need the skip, not only the auth one: an
//              unauthenticated signer has no companyId, so verifyCompanyAccess
//              and enforceCompanyScope would refuse the request even once
//              authentication stood down.
app.use('/api/v1', (req, res, next) => {
  // Issue #1579: one source of truth, not a literal per gate. These were three
  // copies that had already DRIFTED — none listed
  // '/service-providers/accept-invite', which #1563 found 401ing in production.
  // #1572 fixed that omission in all three; this removes the duplication that
  // allowed it, so a route author no longer has to know to edit three arrays
  // in a file they are not touching.
  if (matchesPublicPath(req.path, UNAUTHENTICATED_PATHS)) {
    return next();
  }
  return authenticateToken(req, res, next);
});

// Apply company-scope authorization to all API routes (after auth above)
//
// ISSUE #1050 — WHAT THIS GATE DOES AND DOES NOT COVER. Read before treating
// a route as company-scoped because it sits behind this line.
//
// It compares a REQUEST-SUPPLIED companyId against the caller's. It covers
// `req.body` and `req.query` (under every COMPANY_ID_ALIASES spelling, since
// #1050). It does NOT cover `req.params`:
//
//   An app.use(path, mw) callback runs BEFORE Express has matched the specific
//   route, so req.params is empty here for any `:companyId` declared in a
//   nested sub-router. Measured:
//       req.params AT THIS MIDDLEWARE : {}
//       req.params AT ROUTE HANDLER   : {"companyId":"VICTIM-CO"}
//
// This cannot be fixed from here — it is how Express works. A `:companyId`
// route is protected only by what its own controller does, and per-route or
// per-router placement is required if middleware protection is wanted.
//
// Two agents read this mount as a blanket company-scope gate and nearly had
// #1016/#1019 de-prioritised on that basis. Note especially that a 401 on an
// unauthenticated probe proves nothing here: that is authenticateToken above,
// which runs before param matching either way.
//
// Boundary pinned in tests/security/verifyCompanyAccessCoverage.test.js.
app.use('/api/v1', (req, res, next) => {
  // Issue #1579: COMPANY_SCOPE_EXEMPT_PATHS, not UNAUTHENTICATED_PATHS — the
  // two genuinely differ. '/companies' must pass authentication but skip
  // company scope, because a user creating their first company has no
  // companyId yet (commit eef2ffc8). Collapsing them into one list would make
  // POST /api/v1/companies either unauthenticated or unusable.
  if (matchesPublicPath(req.path, COMPANY_SCOPE_EXEMPT_PATHS)) {
    return next();
  }
  return verifyCompanyAccess()(req, res, next);
});

app.use('/api/v1', (req, res, next) => {
  // Issue #1579: COMPANY_SCOPE_EXEMPT_PATHS, not UNAUTHENTICATED_PATHS — the
  // two genuinely differ. '/companies' must pass authentication but skip
  // company scope, because a user creating their first company has no
  // companyId yet (commit eef2ffc8). Collapsing them into one list would make
  // POST /api/v1/companies either unauthenticated or unusable.
  if (matchesPublicPath(req.path, COMPANY_SCOPE_EXEMPT_PATHS)) {
    return next();
  }
  return enforceCompanyScope(req, res, next);
});

// Mount routes with correct paths.
//
// Issue #1713: mounts are COLLECTED here and registered below in
// most-specific-prefix-first order, NOT in `routes` declaration order.
//
// Express matches layers in registration order, so when one router is mounted
// at a prefix of another's — `/api/v1/integrations` and
// `/api/v1/integrations/quickbooks` — whichever registers first wins any URL
// they both match. Declaration order put the PARENT first, so the parent's
// `DELETE /:id` swallowed the child's `DELETE /` and QuickBooks disconnect was
// unreachable for every role: `founder`/`admin` got 403 from the parent's
// stricter `super_admin` gate, `super_admin` got "Integration not found".
// Two more routes were lost the same way under `/api/v1/documents`.
//
// Only a router's BARE-ROOT and param-shaped routes are at risk; a child route
// with more segments than the parent's pattern can never collide, which is why
// `/quickbooks/status` and `/quickbooks/sync` always worked and this stayed
// invisible. #1683 checked exactly that case for the route it was adding,
// correctly found it safe, and the bare-root `DELETE /` was simply not in
// scope — the narrow-probe problem, not a wrong fix.
//
// Sorting by depth fixes every instance at once and, more importantly, makes
// the next sibling mounted under a shared prefix safe by construction instead
// of by luck. `mercuryRoutes` and `clerkyIntegrationRoutes` sit under the same
// `/api/v1/integrations` prefix and are unaffected today only because neither
// declares a bare-root route.
//
// Ordering among EQUAL-depth prefixes is left exactly as declared: siblings at
// the same depth cannot shadow each other, so re-ordering them would be churn
// with its own risk. tests/security/nestedMountShadowGuard.test.js enumerates
// every mount pair and fails on any shadowed route.
const pendingMounts = [];
Object.entries(routes).forEach(([key, route]) => {
  // Skip if route is null or undefined
  if (!route) {
    return;
  }
  if (route) {
    let path;
    // Special case for auth routes
    if (key === 'authRoutes') {
      path = '/api/v1/auth';
    } else if (key === 'termsRoutes') {
      // #2242: public — GET /api/v1/terms/current. '/terms' is in
      // UNAUTHENTICATED_PATHS so the global auth/company gates stand down.
      path = '/api/v1/terms';
    } else if (key === 'investmentTrackerRoutes') {
      path = '/api/v1/investments';
    } else if (key === 'financialReportRoutes') {
      path = '/api/v1/financial-reports';
    } else if (key === 'documentEmbeddingRoutes') {
      path = '/api/v1/document-embeddings';
    } else if (key === 'documentAccessRoutes') {
      path = '/api/v1/document-accesses';
    } else if (key === 'documentVersionRoutes') {
      // Issue #1474: '/api/v1', NOT '/api/v1/document-versions'. The route file
      // declares full paths of its own — '/document-versions/:versionId' AND
      // '/documents/:documentId/versions' — so a sub-prefix here would serve
      // them at /document-versions/document-versions/... and every live URL
      // would keep 404ing with the router technically mounted. That is the
      // #976 failure mode, which is why digitalSignatureRoutes carries the
      // same note.
      path = '/api/v1';
    } else if (key === 'fundraisingRoundRoutes') {
      path = '/api/v1/fundraising-rounds';
    } else if (key === 'equityPlanRoutes') {
      path = '/api/v1/equity-plans';
    } else if (key === 'shareClassRoutes') {
      path = '/api/v1/share-classes';
    } else if (key === 'stakeholderRoutes') {
      path = '/api/v1/stakeholders';
    } else if (key === 'documentRoutes') {
      path = '/api/v1/documents';
    } else if (key === 'spvAssetRoutes') {
      path = '/api/v1/spv-assets';
    } else if (key === 'spvRoutes') {
      path = '/api/v1/spvs';
    } else if (key === 'complianceCheckRoutes') {
      path = '/api/v1/compliance-checks';
    } else if (key === 'integrationModuleRoutes') {
      path = '/api/v1/integration-modules';
    } else if (key === 'financialMetricsRoutes') {
      path = '/api/v1/metrics';
    } else if (key === 'taxCalculatorRoutes') {
      path = '/api/v1/tax-calculations';
    } else if (key === 'inviteManagementRoutes') {
      path = '/api/v1/invites';
    } else if (key === 'securityAuditRoutes') {
      path = '/api/v1/security-audits';
    } else if (key === 'financialDataRoutes') {
      path = '/api/v1/financial-data';
    } else if (key === 'semanticSearchRoutes') {
      path = '/api/v1/documents/search';
    } else if (key === 'searchRoutes') {
      path = '/api/v1/search';
    } else if (key === 'agentMemoryRoutes') {
      path = '/api/v1/agent-memory';
    } else if (key === 'rlhfRoutes') {
      path = '/api/v1/rlhf';
    } else if (key === 'advancedAnalyticsRoutes') {
      path = '/api/v1/analytics';
    } else if (key === 'eventStreamingRoutes') {
      path = '/api/v1/events';
    } else if (key === 'fileStorageRoutes') {
      path = '/api/v1/files';
    } else if (key === 'safeRoutes') {
      path = '/api/v1/safes';
    } else if (key === 'taskRoutes') {
      path = '/api/v1/tasks';
    } else if (key === 'healthRoutes') {
      path = '/api/v1/health';
    } else if (key === 'valuation409ARoutes') {
      path = '/api/v1/valuations';
    } else if (key === 'valuation409AExportRoutes') {
      path = '/api/v1/valuations/export';
    } else if (key === 'materialEventRoutes') {
      path = '/api/v1/material-events';
    } else if (key === 'valuationPartnerRoutes') {
      path = '/api/v1/valuation-partners';
    } else if (key === 'equityGrantRoutes') {
      path = '/api/v1/equity-grants';
    } else if (key === 'exerciseRoutes') {
      path = '/api/v1'; // Routes already have /exercise-requests prefix
    } else if (key === 'terminationRoutes') {
      path = '/api/v1/terminations';
    } else if (key === 'investorRightsRoutes') {
      path = '/api/v1/investor-rights';
    } else if (key === 'emailTrackingRoutes') {
      path = '/api/v1/email-tracking';
    } else if (key === 'bulkMessageRoutes') {
      path = '/api/v1/bulk-messages';
    } else if (key === 'investorCommunicationRoutes') {
      path = '/api/v1/investor-communications';
    } else if (key === 'messageTriggerRoutes') {
      path = '/api/v1/message-triggers';
    } else if (key === 'securityIssuanceRoutes') {
      path = '/api/v1/security-issuances';
    } else if (key === 'vestingScheduleRoutes') {
      path = '/api/v1';
    } else if (key === 'digitalSignatureRoutes') {
      // '/api/v1', NOT '/api/v1/digital-signatures': every route in the file
      // already declares its own /digital-signatures prefix, so repeating it
      // here would serve them at /digital-signatures/digital-signatures/... and
      // the live URLs would keep 404ing with the router technically mounted.
      // Same reason vestingScheduleRoutes and waterfallAnalysisRoutes mount here.
      path = '/api/v1';
    } else if (key === 'equityPlanReportRoutes') {
      path = '/api/v1/equity-plan-reports';
    } else if (key === 'financialAnalyticsRoutes') {
      path = '/api/v1/financial-analytics';
    } else if (key === 'riskAssessmentRoutes') {
      path = '/api/v1/risk-assessment';
    } else if (key === 'currencyRoutes') {
      path = '/api/v1/currency';
    } else if (key === 'waterfallAnalysisRoutes') {
      path = '/api/v1'; // Routes already have /waterfall-analyses prefix
    } else if (key === 'documentAuditRoutes') {
      path = '/api/v1/audit'; // Issue #102: Document Audit Trail
    } else if (key === 'cacheRoutes') {
      path = '/api/v1/cache'; // Issue #47: Database Optimization and Caching
    } else if (key === 'customReportRoutes') {
      path = '/api/v1/reports/custom'; // Issue #197: Custom Report Builder Engine
    } else if (key === 'dataRoomRoutes') {
      path = '/api/v1/data-rooms'; // Issue #194: Data Room Backend Infrastructure
    } else if (key === 'reportLibraryRoutes') {
      path = '/api/v1/reports'; // Issue #199: Report Library Categorization
    } else if (key === 'integrationMarketplaceRoutes') {
      path = '/api/v1/integrations'; // Issue #202: Integration Marketplace
    } else if (key === 'documentTemplateRoutes') {
      path = '/api/v1/templates'; // Issue #193: Document Template System
    } else if (key === 'documentTemplateCatalogRoutes') {
      // Issue #2275: the global grant-letter/legal document-template LIBRARY,
      // read-only. Distinct from documentTemplateRoutes (/templates, the
      // per-company CRUD store) and from /equity-grants/templates
      // (grant-config/vesting presets). The generic fallback would mount this
      // at /documenttemplatecatalog, so it needs its own explicit path.
      path = '/api/v1/document-templates';
    } else if (key === 'fundraisingAnalyticsRoutes') {
      path = '/api/v1/fundraising'; // Issue #196: Fundraising Analytics Service
    } else if (key === 'billingRoutes') {
      path = '/api/v1/billing'; // Issue #201: Billing Dashboard APIs
    } else if (key === 'stakeholderReportRoutes') {
      path = '/api/v1/stakeholders'; // Issue #198: Stakeholder Report Generation
    } else if (key === 'userRoutes') {
      path = '/api/v1/users';
    } else if (key === 'accessPolicyRoutes') {
      path = '/api/v1/access-policies'; // Issue #247: Access Policies Endpoints
    } else if (key === 'accessGroupRoutes') {
      path = '/api/v1/access-groups'; // Issue #274: Access Groups Endpoints
    } else if (key === 'taxDocumentRoutes') {
      path = '/api/v1/tax-documents'; // Issue #246: Tax Document Download Endpoint
    } else if (key === 'bulkReportsRoutes') {
      path = '/api/v1/reports/bulk'; // Issue #238: Bulk Reports Endpoint
    } else if (key === 'notificationRoutes') {
      path = '/api/v1/notifications';
    } else if (key === 'companyRoutes') {
      path = '/api/v1/companies';
    } else if (key === 'fundraiseModelRoutes') {
      path = '/api/v1/fundraise-models'; // Issue #195: Fundraising Modeling Engine
    } else if (key === 'mcpRoutes') {
      path = '/api/v1/mcp'; // Issue #495: MCP Server — accessible at /api/v1/mcp and /api/v1/mcp/sse
    } else if (key === 'pluginAuthRoutes') {
      path = '/api/v1/auth/plugin'; // Issue #505: Plugin OAuth
    } else if (key === 'pluginRoutes') {
      path = '/api/v1/plugin'; // Issue #506: Plugin tools
    } else if (key === 'activityRoutes') {
      path = '/api/v1/activities';
    } else if (key === 'boardMeetingRoutes') {
      path = '/api/v1/board-meetings';
    } else if (key === 'boardMemberRoutes') {
      path = '/api/v1/board-members';
    } else if (key === 'boardResolutionRoutes') {
      path = '/api/v1/board-resolutions';
    } else if (key === 'messageRoutes') {
      path = '/api/v1/messages';
    } else if (key === 'accountantRoutes') {
      path = '/api/v1/accountant';
    } else if (key === 'investorDatabaseRoutes') {
      path = '/api/v1/investor-database';
    } else if (key === 'dataRoomReconstructRoutes') {
      path = '/api/v1/reconstruct'; // Issue #631: AI Data Room Reconstruction
    } else if (key === 'migrationRoutes') {
      path = '/api/v1/migration'; // Issue #652: Carta migration score tool
    } else if (key === 'exportRoutes') {
      path = '/api/v1/exports'; // CSV/XLSX export endpoints
    } else if (key === 'capTableHealthRoutes') {
      path = '/api/v1/cap-table'; // Issue #660: Cap table health scorecard
    } else if (key === 'scenarioRoutes') {
      path = '/api/v1/scenarios'; // Issue #661: Scenario modeling unified endpoint
    } else if (key === 'employeeInviteRoutes') {
      path = '/api/v1/employees'; // Phase 3: Employee invite flow
    } else if (key === 'employeeSelfServiceRoutes') {
      path = '/api/v1/me'; // Phase 3: Employee self-service equity API
    } else if (key === 'investorDocumentsRoutes') {
      // Issue #1393: investor-STAKEHOLDER documents, distinct from SPV LP
      // documents (/spv/:id/documents). Mounted under /investors/me rather
      // than /me because /me's SELF_SERVICE_ROLES deliberately excludes
      // `investor`, and widening that allowlist would hand investors the
      // employee equity and valuation endpoints alongside it.
      path = '/api/v1/investors/me';
    } else if (key === 'serviceProviderRoutes') {
      path = '/api/v1/service-providers'; // Phase 4: Service provider invite flow
    } else if (key === 'auditLogRoutes') {
      path = '/api/v1/audit-logs'; // Phase 5: Audit logging
    } else if (key === 'readinessRoutes') {
      path = '/api/v1/readiness'; // Issue #651: Investor readiness score
    } else if (key === 'clerkyIntegrationRoutes') {
      path = '/api/v1/integrations/clerky'; // Issue #662: Clerky integration
    } else if (key === 'eightythreeBRoutes') {
      path = '/api/v1/compliance'; // Issue #667: 83(b) deadline tracking
    } else if (key === 'googleIntegrationRoutes') {
      path = '/api/v1/connect/google'; // Issue #234: Google Drive/Gmail integration (separate from /integrations to avoid auth conflict)
    } else if (key === 'emailTemplateRoutes') {
      path = '/api/v1/email-templates'; // Email template CRUD
    } else if (key === 'mercuryRoutes') {
      path = '/api/v1/integrations/mercury'; // Issue #671: Mercury banking integration
    } else if (key === 'silaRoutes') {
      // Issue #2283: Sila ACH integration (register entity + KYC/KYB, sandbox).
      // The acceptance criteria pin the exact paths /api/v1/sila/status,
      // /api/v1/sila/entities and /api/v1/sila/entities/:handle/kyc, so this is
      // mounted at /api/v1/sila rather than under /integrations like Mercury.
      path = '/api/v1/sila';
    } else if (key === 'quickbooksRoutes') {
      path = '/api/v1/integrations/quickbooks'; // Issue #763: QuickBooks transaction sync
        } else if (key === 'capitalReconciliationRoutes') {
      // Issue #766: confirm/reject/ignore/link on #764's suggested matches.
      path = '/api/v1/capital-reconciliation';
    } else if (key === 'investorPortalRoutes') {
      path = '/api/v1/investor-portal'; // Issue #684: Investor portal summary, invite, access
    } else if (key === 'kycRoutes') {
      path = '/api/v1/kyc'; // KYC/Accredited Investor Verification
    } else {
      path = `/api/v1/${key.replace('Routes', '').toLowerCase()}`;
    }
    
    // Ensure the route is a function before mounting
    if (typeof route === 'function') {
      pendingMounts.push({ key, path, route });
    } else {
      console.error(`Route ${key} is not a valid middleware function`);
    }
  }
});

// Register deepest prefix first (see the note above #1713). `sort` is stable in
// Node >= 11, so equal-depth mounts keep their declaration order.
pendingMounts
  .slice()
  .sort((a, b) => b.path.split('/').filter(Boolean).length - a.path.split('/').filter(Boolean).length)
  .forEach(({ path: mountPath, route }) => {
    app.use(mountPath, route);
  });

// Route aliases for frontend compatibility
// These map alternative path names the frontend uses to the actual backend routes
const stakeholderRouteModule = safeRequire(path.join(__dirname, 'routes/v1/stakeholderRoutes'));
const securityIssuanceRouteModule = safeRequire(path.join(__dirname, 'routes/v1/securityIssuanceRoutes'));
const safeRouteModule = safeRequire(path.join(__dirname, 'routes/v1/safeRoutes'));
if (stakeholderRouteModule) app.use('/api/v1/shareholders', stakeholderRouteModule);
if (securityIssuanceRouteModule) app.use('/api/v1/securities', securityIssuanceRouteModule);
if (safeRouteModule) app.use('/api/v1/safe-agreements', safeRouteModule);
// employees — employeeInviteRoutes (registered above as employeeInviteRoutes at /api/v1/employees)
// handles all employee endpoints including the public accept-invite route.
// Do NOT mount employeeRoutes here — it has router.use(authenticateToken) which
// blocks the public accept-invite endpoint with a 401.
// spv — frontend calls /spv but backend registered at /spvs; alias /spv → /spvs
const spvRouteModule = safeRequire(path.join(__dirname, 'routes/v1/spvRoutes'));
if (spvRouteModule) app.use('/api/v1/spv', spvRouteModule);
// investors (plural) — alias for investor route (singular registered by generic mapper)
const investorRouteModuleAlias = safeRequire(path.join(__dirname, 'routes/v1/investorRoutes'));
if (investorRouteModuleAlias) app.use('/api/v1/investors', investorRouteModuleAlias);
// Scenarios — no persistent backend yet; return empty list so the frontend uses localStorage
app.get('/api/v1/scenarios', (req, res) => res.json([]));
app.post('/api/v1/scenarios', (req, res) => res.status(201).json({ ...req.body, id: req.body.id || Date.now().toString() }));
app.put('/api/v1/scenarios/:id', (req, res) => res.json({ ...req.body, id: req.params.id }));
app.delete('/api/v1/scenarios/:id', (req, res) => res.json({ success: true }));

// Stub routes for frontend pages that have no backend implementation yet
// Returns empty arrays so pages load gracefully without errors
const _stub = (req, res) => res.json([]);
const _stubObj = (req, res) => res.json({});
app.get('/api/v1/assets', _stub);
app.post('/api/v1/assets', (req, res) => res.status(201).json({ ...req.body, id: Date.now().toString() }));
// board-resolutions stubs removed — now served by boardResolutionRoutes
app.get('/api/v1/email-templates/history', _stub);
app.get('/api/v1/exports', _stub);
app.post('/api/v1/exports', (req, res) => res.status(202).json({ status: 'queued', id: Date.now().toString() }));
// document-access (frontend) → document-accesses (backend)
const documentAccessRouteModule = safeRequire(path.join(__dirname, 'routes/v1/documentAccessRoutes'));
if (documentAccessRouteModule) app.use('/api/v1/document-access', documentAccessRouteModule);

const apiKeyRouteModule = safeRequire(path.join(__dirname, 'routes/v1/apiKeyRoutes'));
if (apiKeyRouteModule) app.use('/api/v1/api-keys', apiKeyRouteModule);
// billing sub-routes — frontend calls /billing/current but backend has /billing/current-plan
const { requireUserNotAgent } = require('./middleware/rbacMiddleware');
app.get('/api/v1/billing/current', authenticateToken, requireUserNotAgent, billingController.getCurrentPlan);
// integrations connect/disconnect — now served by integrationMarketplaceRoutes (#582)
// fundraising-analytics — alias → /api/v1/fundraising
const fundraisingAnalyticsRouteModule = safeRequire(path.join(__dirname, 'routes/v1/fundraisingAnalyticsRoutes'));
if (fundraisingAnalyticsRouteModule) app.use('/api/v1/fundraising-analytics', fundraisingAnalyticsRouteModule);
// advanced-analytics summary (Issue #2228): replaces the former `_stubObj`
// (`res.json({})`) that made the frontend /analytics "Analytics Summary" tile
// always read 0 stakeholders / $0 equity / 0 documents. The frontend calls
// this exact `/advanced-analytics/summary` path, whereas advancedAnalyticsRoutes
// is mounted at `/api/v1/analytics`, so the real handler is wired here directly
// with the same auth the router's own `/summary` route uses (authenticateToken
// + hasRole). The handler resolves the caller's company from the JWT
// (resolveTargetCompanyId) and returns real company aggregates.
{
  const advancedAnalyticsController = require('./controllers/advancedAnalyticsController');
  const { hasRole } = require('./middleware/rbacMiddleware');
  app.get(
    '/api/v1/advanced-analytics/summary',
    authenticateToken,
    hasRole(['super_admin', 'admin', 'founder', 'accountant', 'manager', 'service_provider', 'investor', 'employee', 'client']),
    advancedAnalyticsController.getAnalyticsSummary
  );
}
// fundraising-scenarios stub (used by fundraise model page)
app.get('/api/v1/fundraising-scenarios', _stub);
app.post('/api/v1/fundraising-scenarios', (req, res) => res.status(201).json({ ...req.body, id: Date.now().toString() }));

// Health check endpoint - must be before error handlers
//
// Issue #1767: `commit` makes deploy verification readable from the service
// itself, so it no longer depends on Railway CLI/MCP access. `commit` is a real
// git SHA or `null` — never a placeholder, because the pre-existing `build`
// field below is the hand-set label `v3-requirejwt` (unchanged since May 2026)
// and treating that as the deployed commit is what made this endpoint useless
// for verification. See utils/buildInfo.js.
//
// `build` is retained verbatim for backward compatibility: Railway's configured
// healthcheckPath is `/health`, and anything already parsing this response must
// keep working.
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    message: 'Server is running',
    build: process.env.BUILD_SHA || 'unknown',
    ...getBuildInfo(),
  });
});

// ZeroDB health check endpoint
app.get('/health/zerodb', async (req, res) => {
  try {
    if (!zerodbService.projectId) {
      return res.status(503).json({
        status: 'error',
        message: 'ZeroDB not initialized',
        enabled: process.env.ENABLE_ZERODB === 'true'
      });
    }
    const dbStatus = await zerodbService.getDatabaseStatus();
    res.status(200).json({
      status: 'ok',
      projectId: zerodbService.projectId,
      zerodb: dbStatus
    });
  } catch (error) {
    res.status(503).json({
      status: 'error',
      message: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

/**
 * Email health check endpoint (Issue #1923)
 *
 * Answers "is email actually working?" without registering a throwaway account
 * and watching an inbox — which is how #1900 was eventually diagnosed, after
 * the sender domain was unverified at Resend and mail was accepted and then
 * silently dropped across multiple real registrations.
 *
 * OPERATOR-GATED, unlike /health and /health/zerodb. The body names the sender
 * address and transport host, which is configuration detail rather than
 * liveness, so it is restricted to platform/company admins the way
 * routes/v1/monitoringRoutes.js:36 does. No credential appears in the body
 * (asserted in tests/security/emailPreflight.test.js) — a nodemailer auth
 * error can embed the exchange, so the transport result carries a sanitised
 * message and an error CODE only.
 *
 * 503 when unhealthy, mirroring /health/zerodb, so an uptime check can key on
 * the status rather than parsing the body.
 */
app.get(
  '/health/email',
  authenticateToken,
  require('./middleware/rbacMiddleware').hasRole(['super_admin', 'admin']),
  async (req, res) => {
    try {
      const health = await require('./services/emailPreflight').checkEmailHealth();
      return res.status(health.ok ? 200 : 503).json({
        status: health.ok ? 'ok' : 'error',
        ...health,
      });
    } catch (error) {
      // The preflight is documented never to throw; this is belt-and-braces so
      // a health endpoint can never be the thing that 500s.
      return res.status(503).json({
        status: 'error',
        message: 'Email preflight could not run',
        details: process.env.NODE_ENV === 'development' ? error.message : undefined,
      });
    }
  }
);

// Global error handler - must be after all routes (Issue #357)
const { errorResponse } = require('./middleware/errorResponse');
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  const status = err.status || err.statusCode || 500;
  const message = err.message || 'Internal server error';
  errorResponse(res, status, message, err);
});

// Domain-based routing:
//   api.opencapstack.com  → Express API only (returns 404 for non-API routes)
//   opencapstack.com      → Proxy all non-API requests to Next.js (port 5173)
//
// Both domains point to the same Railway container. The Host header determines
// whether a request is for the API or the UI.
const NEXT_PORT = process.env.NEXT_PORT || 5173;
const API_HOST = process.env.API_HOST || 'api.opencapstack.com';
const http = require('http');

app.use('*', (req, res) => {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();

  // If request is coming to the API domain, don't proxy — it's a real 404
  if (host === API_HOST || host === 'localhost' || host === '127.0.0.1') {
    return errorResponse(res, 404, 'Route not found');
  }

  // Frontend domain (opencapstack.com) — proxy GET/HEAD to Next.js
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return errorResponse(res, 404, 'Route not found');
  }

  const options = {
    hostname: '127.0.0.1',
    port: NEXT_PORT,
    path: req.originalUrl,
    method: req.method,
    headers: { ...req.headers, host: `localhost:${NEXT_PORT}` },
  };

  const proxy = http.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });

  proxy.on('error', () => {
    errorResponse(res, 404, 'Route not found');
  });

  req.pipe(proxy, { end: true });
});

// Set up server and start listening
if (process.env.NODE_ENV !== 'test') {
  const PORT = process.env.PORT || 3000;
  // Start HTTP server immediately so healthcheck responds during DB init
  const startServer = async () => {
    const srv = app.listen(PORT, () => {
      console.log(`🚀 Server running on port ${PORT}`);
      console.log(`📚 API Documentation available at http://localhost:${PORT}/api-docs`);
    });
    // ZeroDB initializes in background — startup failure is logged but not fatal
    zerodbReady.catch(err => {
      console.error('⚠️  ZeroDB initialization failed (server still running):', err.message);
    });

    /**
     * Email preflight (Issue #1923) — announced AFTER listen(), never awaited.
     *
     * #1900's sender-domain misconfiguration was invisible to every in-process
     * signal, so this logs the two causes separately at boot. It deliberately
     * follows the ZeroDB pattern directly above: background, non-fatal, and
     * unable to delay the port opening.
     *
     * It opens a real SMTP socket and does a DNS lookup, so it is bounded
     * internally (measured: nodemailer's verify honours an explicit timeout and
     * rejects in ~2s against an unroutable host, whereas its defaults are
     * minutes). The principle is #1488's: refusing to boot a running revenue
     * system over a messaging gap is a worse trade than the gap, so this can
     * only ever warn.
     */
    require('./services/emailPreflight')
      .announceEmailHealthAtBoot()
      .catch(err => {
        console.warn('[#1923] Email preflight failed to run (server still running):', err.message);
      });

    return srv;
  };
  const server = startServer().catch(err => {
    console.error('Server startup failed:', err);
    process.exit(1);
  });

  // Issue #388: Use enhanced graceful shutdown utility
  const { setupGracefulShutdown, registerCleanupHandler } = require('./utils/gracefulShutdown');

  // Register ZeroDB cleanup (if needed in future for persistent connections)
  registerCleanupHandler(
    async () => {
      console.log('ZeroDB cleanup (stateless HTTP API, no persistent connections)');
    },
    'ZeroDB Cleanup'
  );

  // Issue #1742, option 3: a bad ENCRYPTION_KEY is an availability/startup
  // error (config/validateEnv.js), but that only guards the moment of boot —
  // a key that becomes wrong AFTER boot (a bad secrets deploy, a rotation
  // that updated one of several places it is read from but not all) is
  // otherwise invisible until an operator notices a plaintext OAuth token
  // row. This makes it a loud, periodic `console.error` instead.
  const { startSelfTestSchedule } = require('./utils/encryptionSelfTest');
  const encryptionSelfTestHandle = startSelfTestSchedule({ intervalMs: 3600000, runImmediately: true });
  registerCleanupHandler(
    async () => { encryptionSelfTestHandle.stop(); },
    'Encryption Self-Test Schedule'
  );

  // Setup graceful shutdown after server starts
  server.then(srv => {
    if (srv) setupGracefulShutdown(srv);
  });

  // Catch unhandled promise rejections and uncaught exceptions
  process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Promise Rejection:', reason);
    // Don't crash — log and continue
  });

  process.on('uncaughtException', (error) => {
    console.error('Uncaught Exception:', error);
    // Give time for logging, then exit
    setTimeout(() => process.exit(1), 1000);
  });
}

module.exports = app;
// Issue #1668: exported so the refusal boundary can be asserted in ONE readable
// place rather than inferred from ~40 HTTP cases across three endpoints.
// Attached to the app export rather than replacing it, since `require('app')`
// must keep returning the Express app for every suite that drives it with
// supertest.
module.exports.isUnusableOAuthSubject = isUnusableOAuthSubject;
