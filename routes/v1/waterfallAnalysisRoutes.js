/**
 * Waterfall Analysis Routes
 * Issue #56: Create waterfall analysis engine
 *
 * API routes for waterfall analysis management
 */
const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const waterfallAnalysisController = require('../../controllers/waterfallAnalysisController');

// Authentication for this router's own routes only.
//
// This router is mounted at the bare '/api/v1' prefix (its routes carry their
// own full sub-path), so an unscoped `router.use(authenticateToken)` here
// intercepted EVERY /api/v1/* request that reached it — not just /waterfall-analyses* —
// and 401'd public endpoints owned by entirely different routers before they
// were ever consulted. That shadowed the x402 402 challenge on
// /exports/cap-table (#201/#204) and the public SPV invite-link endpoint
// /spv/join/:token (#755); both were previously worked around by juggling
// mount order in app.js, which is fragile and silently breaks the next
// public route someone adds.
//
// Path-scoping the gate makes the interception impossible rather than
// merely unlikely. Every route in this file still requires a token.
router.use('/waterfall-analyses', authenticateToken);

// CRUD operations
router.post('/waterfall-analyses', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.createAnalysis);
router.get('/waterfall-analyses', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.getAnalyses);
router.get('/waterfall-analyses/:id', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.getAnalysis);
router.put('/waterfall-analyses/:id', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.updateAnalysis);
router.delete('/waterfall-analyses/:id', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.deleteAnalysis);

// Calculation and analysis
router.post('/waterfall-analyses/:id/run', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.runAnalysis);
router.post('/waterfall-analyses/compare', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.compareScenarios);

// Visualization and export
router.get('/waterfall-analyses/:id/visualization', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.getVisualizationData);
router.get('/waterfall-analyses/:id/export', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.exportResults);

// Clone and status management
router.post('/waterfall-analyses/:id/clone', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.cloneAnalysis);
router.post('/waterfall-analyses/:id/finalize', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.finalizeAnalysis);
router.post('/waterfall-analyses/:id/archive', hasRole(['super_admin', 'admin', 'founder', 'manager']), waterfallAnalysisController.archiveAnalysis);

module.exports = router;
