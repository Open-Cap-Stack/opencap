/**
 * ZeroDB Sync API Routes
 *
 * Provides REST endpoints for managing and monitoring bidirectional sync
 * between ZeroDB and MongoDB
 */

const express = require('express');
const router = express.Router();
const zerodbSyncService = require('../services/zerodbSyncService');
const { authenticateToken } = require('../middleware/authMiddleware');
const { hasRole } = require('../middleware/rbacMiddleware');

// T0-5: Protect all sync routes with authentication
router.use(authenticateToken);

// Issue #1830: this router is NOT mounted in app.js, and until now
// authenticateToken above was its only guard — no role check anywhere in the
// file — in front of endpoints that stop data synchronisation for the whole
// platform. Mounting it in that state, a one-line change, would have let any
// authenticated caller of ANY role (employee included) halt every active sync.
//
// It is kept secured anyway so that mounting it later is safe by default, the
// same discipline #843 applied to routes/transactionRoutes.js.
//
// The @access JSDoc below used to disagree with the code in BOTH directions and
// has been normalised to the one gate that now exists: five handlers claimed
// "Admin only" (/start's read "Admin only (should be protected)") with nothing
// enforcing it, while three — including GET /status — claimed "Public" on a
// router that has required a token since T0-5. Documenting a gate reads to a
// reviewer exactly like having one, which is why the stale text mattered.
//
// super_admin rather than admin: sync operates on whole tables, so it is
// platform-scoped and cross-tenant by construction, and `admin` is
// company-scoped, not platform-wide (#1229). This matches #1191's gating of
// the destructive dataProcessingRoutes ETL endpoints.
const SYNC_ROLES = ['super_admin'];
router.use(hasRole(SYNC_ROLES));

/**
 * @route   GET /api/sync/health
 * @desc    Get comprehensive health status of all active syncs
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.get('/health', async (req, res) => {
  try {
    const health = await zerodbSyncService.getHealthStatus();

    // Determine overall health
    const overallHealthy = health.tables.every(table => table.isHealthy);
    const statusCode = overallHealthy ? 200 : 503;

    res.status(statusCode).json({
      success: true,
      healthy: overallHealthy,
      data: health
    });
  } catch (error) {
    console.error('Error getting sync health:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve sync health status',
      message: error.message
    });
  }
});

/**
 * @route   GET /api/sync/metrics
 * @desc    Get current sync metrics
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.get('/metrics', async (req, res) => {
  try {
    const metrics = zerodbSyncService.getMetrics();

    res.status(200).json({
      success: true,
      data: metrics
    });
  } catch (error) {
    console.error('Error getting sync metrics:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve sync metrics',
      message: error.message
    });
  }
});

/**
 * @route   GET /api/sync/audit/:tableName
 * @desc    Get audit logs for a specific table
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.get('/audit/:tableName', async (req, res) => {
  try {
    const { tableName } = req.params;
    const {
      status,
      startDate,
      endDate,
      limit = 100,
      skip = 0
    } = req.query;

    const options = {
      status,
      startDate,
      endDate,
      limit: parseInt(limit),
      skip: parseInt(skip)
    };

    const result = await zerodbSyncService.getAuditLogs(tableName, options);

    res.status(200).json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error('Error getting audit logs:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve audit logs',
      message: error.message
    });
  }
});

/**
 * @route   POST /api/sync/start
 * @desc    Start syncing a ZeroDB table to MongoDB
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.post('/start', async (req, res) => {
  try {
    const { tableName, modelName, options } = req.body;

    if (!tableName || !modelName) {
      return res.status(400).json({
        success: false,
        error: 'tableName and modelName are required'
      });
    }

    await zerodbSyncService.startSync(tableName, modelName, options || {});

    res.status(200).json({
      success: true,
      message: `Started sync for table: ${tableName} -> model: ${modelName}`,
      tableName,
      modelName
    });
  } catch (error) {
    console.error('Error starting sync:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to start sync',
      message: error.message
    });
  }
});

/**
 * @route   POST /api/sync/stop
 * @desc    Stop syncing a specific table
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.post('/stop', async (req, res) => {
  try {
    const { tableName } = req.body;

    if (!tableName) {
      return res.status(400).json({
        success: false,
        error: 'tableName is required'
      });
    }

    await zerodbSyncService.stopSync(tableName);

    res.status(200).json({
      success: true,
      message: `Stopped sync for table: ${tableName}`
    });
  } catch (error) {
    console.error('Error stopping sync:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to stop sync',
      message: error.message
    });
  }
});

/**
 * @route   POST /api/sync/stop-all
 * @desc    Stop all active syncs
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.post('/stop-all', async (req, res) => {
  try {
    await zerodbSyncService.stopAllSyncs();

    res.status(200).json({
      success: true,
      message: 'Stopped all active syncs'
    });
  } catch (error) {
    console.error('Error stopping all syncs:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to stop all syncs',
      message: error.message
    });
  }
});

/**
 * @route   POST /api/sync/metrics/reset
 * @desc    Reset sync metrics to zero
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.post('/metrics/reset', async (req, res) => {
  try {
    zerodbSyncService.resetMetrics();

    res.status(200).json({
      success: true,
      message: 'Metrics reset successfully'
    });
  } catch (error) {
    console.error('Error resetting metrics:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to reset metrics',
      message: error.message
    });
  }
});

/**
 * @route   POST /api/sync/custom-strategy
 * @desc    Register a custom merge strategy for a model
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 * @note    This is typically done in code, not via API
 */
router.post('/custom-strategy', async (req, res) => {
  try {
    const { modelName, strategyName } = req.body;

    if (!modelName || !strategyName) {
      return res.status(400).json({
        success: false,
        error: 'modelName and strategyName are required'
      });
    }

    // Note: Custom strategies are typically registered in code
    // This endpoint is for documentation purposes
    res.status(200).json({
      success: true,
      message: 'Custom strategy registration should be done in application code',
      example: `
        zerodbSyncService.registerCustomMergeStrategy('${modelName}', async (mongoData, zerodbData) => {
          return { ...mongoData, ...zerodbData };
        });
      `
    });
  } catch (error) {
    console.error('Error with custom strategy:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to process custom strategy request',
      message: error.message
    });
  }
});

/**
 * @route   GET /api/sync/status
 * @desc    Get simple sync status (lightweight health check)
 * @access  super_admin (router-level authenticateToken + hasRole; #1830)
 */
router.get('/status', async (req, res) => {
  try {
    res.status(200).json({
      success: true,
      data: {
        enabled: zerodbSyncService.enabled,
        initialized: zerodbSyncService.initialized,
        activeSyncs: zerodbSyncService.syncIntervals.size,
        pollInterval: zerodbSyncService.pollInterval,
        conflictStrategy: zerodbSyncService.conflictStrategy
      }
    });
  } catch (error) {
    console.error('Error getting sync status:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve sync status',
      message: error.message
    });
  }
});

module.exports = router;
