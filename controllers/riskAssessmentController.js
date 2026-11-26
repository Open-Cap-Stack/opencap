/**
 * Risk Assessment Controller
 *
 * [Feature] Issue #44: Implement Enhanced Financial Services
 * REST API endpoints for risk assessment features
 */

const riskAssessmentService = require('../services/riskAssessmentService');
// Issue #1060: imported from companyScope, NOT off the service. A service
// re-export is invisible to any test that mocks the service module, which
// yields `undefined` — and `undefined` is exactly what the new guard refuses.
// companyScope is the single source of truth for the sentinel.
const { PLATFORM_SCOPE } = require('../middleware/companyScope');


const PLATFORM_ROLES = new Set(['superadmin', 'super_admin']);
const isPlatformCaller = (req) =>
  PLATFORM_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Confirm the caller may act for the company named in the request.
 *
 * Context, so this is not mistaken for the only protection: these routes sit
 * behind a global `app.use('/api/v1', verifyCompanyAccess())` (app.js:719)
 * which reads req.params/body/query `companyId` and 403s on mismatch. For the
 * handlers taking a singular `companyId`, that gate is what blocks cross-tenant
 * access today and this is defence in depth — the global protection is one
 * `app.use` or skip-list entry away from vanishing, with nothing here to catch
 * it, and `extractRequestCompanyId` reads only that one key name.
 *
 * `admin` is deliberately NOT platform-wide, per #1007/#1008: rbacMiddleware
 * reserves platform:manage_tenants to super_admin alone.
 *
 * @returns {boolean} true if allowed; false once a 403 was sent
 */
const assertCompanyParam = (req, res, companyId) => {
  if (isPlatformCaller(req)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }
  if (companyId !== callerCompanyId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another company' });
    return false;
  }
  return true;
};
/**
 * Calculate risk score for a company
 * GET /api/v1/risk-assessment/score/:companyId
 */
const getRiskScore = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await riskAssessmentService.calculateRiskScore(companyId);

    res.status(200).json(result);
  } catch (error) {
    console.error('Risk score error:', error);

    if (error.message === 'Financial data not found') {
      return res.status(404).json({ error: error.message });
    }

    res.status(500).json({
      error: 'Failed to calculate risk score',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Calculate risk score with options
 * POST /api/v1/risk-assessment/score
 */
const calculateRiskScore = async (req, res) => {
  try {
    const { companyId, options } = req.body;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await riskAssessmentService.calculateRiskScore(companyId, options || {});

    res.status(200).json(result);
  } catch (error) {
    console.error('Calculate risk score error:', error);

    if (error.message === 'Financial data not found') {
      return res.status(404).json({ error: error.message });
    }

    res.status(500).json({
      error: 'Failed to calculate risk score',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Detect anomalies in transactions
 * GET /api/v1/risk-assessment/anomalies/:companyId
 */
const getAnomalies = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { period, detectionType } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {
      period,
      detectionType: detectionType || 'all'
    };

    const result = await riskAssessmentService.detectAnomalies(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Detect anomalies error:', error);
    res.status(500).json({
      error: 'Failed to detect anomalies',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Detect anomalies with custom options
 * POST /api/v1/risk-assessment/anomalies
 */
const detectAnomalies = async (req, res) => {
  try {
    const { companyId, period, detectionType, thresholds } = req.body;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {
      period,
      detectionType: detectionType || 'all',
      thresholds
    };

    const result = await riskAssessmentService.detectAnomalies(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Detect anomalies error:', error);
    res.status(500).json({
      error: 'Failed to detect anomalies',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Create a risk alert
 * POST /api/v1/risk-assessment/alerts
 */
const createAlert = async (req, res) => {
  try {
    const { companyId, type, threshold, currentValue, message, severity } = req.body;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    if (!type) {
      return res.status(400).json({ error: 'Alert type is required' });
    }

    const alertData = {
      type,
      threshold,
      currentValue,
      message,
      severity
    };

    const result = await riskAssessmentService.createAlert(companyId, alertData);

    if (result.duplicate) {
      return res.status(409).json({
        message: 'Active alert of this type already exists',
        existingAlertId: result.existingAlertId
      });
    }

    res.status(201).json(result);
  } catch (error) {
    console.error('Create alert error:', error);
    res.status(500).json({
      error: 'Failed to create alert',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get alerts for a company
 * GET /api/v1/risk-assessment/alerts/:companyId
 */
const getAlerts = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { status, severity, type } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const options = {
      status: status || 'active',
      severity,
      type
    };

    const result = await riskAssessmentService.getAlerts(companyId, options);

    res.status(200).json(result);
  } catch (error) {
    console.error('Get alerts error:', error);
    res.status(500).json({
      error: 'Failed to get alerts',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Resolve an alert
 * PUT /api/v1/risk-assessment/alerts/:alertId/resolve
 */
const resolveAlert = async (req, res) => {
  try {
    const { alertId } = req.params;
    const { resolvedBy, notes } = req.body;

    if (!alertId) {
      return res.status(400).json({ error: 'Alert ID is required' });
    }

    // A non-platform caller with no company of their own would otherwise pass
    // undefined downstream, and the service only enforces when it receives a
    // concrete company — so the check would silently not happen. Refuse here.
    // (Same "pinning is not refusing" distinction as #1030.)
    if (!isPlatformCaller(req) && !req.user?.companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    const resolution = {
      resolvedBy: resolvedBy || req.user?.userId,
      notes
    };

    // Issue #1011: resolveAlert is the one handler here with NO company in the
    // request at all, so the global verifyCompanyAccess() gate had nothing to
    // check and this cross-tenant WRITE was reachable. The company is passed
    // down and enforced in the service (the enforcement point — a
    // controller-only guard would be bypassed by any other caller, which is
    // #973's lesson).
    const result = await riskAssessmentService.resolveAlert(
      alertId,
      resolution,
      // Issue #1060: an EXPLICIT platform sentinel, not null. The service used
      // to guard with `if (companyId)`, so passing null here skipped the
      // ownership check — which read as "platform caller bypasses scope" but
      // also meant any caller omitting the argument bypassed it. The sentinel
      // keeps platform access working while making omission refusable.
      isPlatformCaller(req) ? PLATFORM_SCOPE : req.user?.companyId
    );

    res.status(200).json(result);
  } catch (error) {
    console.error('Resolve alert error:', error);

    if (error.message === 'Alert not found') {
      return res.status(404).json({ error: error.message });
    }

    res.status(500).json({
      error: 'Failed to resolve alert',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Get comprehensive risk summary
 * GET /api/v1/risk-assessment/summary/:companyId
 */
const getRiskSummary = async (req, res) => {
  try {
    const { companyId } = req.params;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Defence in depth (#1011/#1017) — see assertCompanyParam above.
    if (!assertCompanyParam(req, res, companyId)) return;

    const result = await riskAssessmentService.getRiskSummary(companyId);

    res.status(200).json(result);
  } catch (error) {
    console.error('Risk summary error:', error);
    res.status(500).json({
      error: 'Failed to get risk summary',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

module.exports = {
  getRiskScore,
  calculateRiskScore,
  getAnomalies,
  detectAnomalies,
  createAlert,
  getAlerts,
  resolveAlert,
  getRiskSummary
};
