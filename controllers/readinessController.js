'use strict';

/**
 * Investor Readiness Score Controller
 * Issue #651: Public API + lead magnet
 *
 * Endpoints:
 *   POST /api/v1/readiness/score       — public, rate-limited (3/day per IP)
 *   POST /api/v1/readiness/score/full  — authenticated, full gap report
 *   GET  /api/v1/readiness/score/:companyId — admin/founder, scores from ZeroDB
 */

const readinessScoreService = require('../services/readinessScoreService');
const zerodbService = require('../services/zerodbService');
const { isPlatformRole } = require('../middleware/companyScope');

/**
 * POST /api/v1/readiness/score
 * Public endpoint: accepts documents array, returns limited score.
 */
async function scorePublic(req, res) {
  try {
    const { documents } = req.body;

    if (!Array.isArray(documents)) {
      return res.status(400).json({ message: 'documents array is required' });
    }

    const result = readinessScoreService.scoreDocuments(documents);

    // Public response: limited gaps, no allGaps or full breakdown details
    return res.status(200).json({
      score: result.score,
      criticalGaps: result.criticalGaps,
      upgradePrompt: result.upgradePrompt,
    });
  } catch (err) {
    console.error('[ReadinessController] scorePublic error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

/**
 * POST /api/v1/readiness/score/full
 * Authenticated endpoint: returns full gap analysis + recommendations.
 */
async function scoreFull(req, res) {
  try {
    const { documents } = req.body;

    if (!Array.isArray(documents)) {
      return res.status(400).json({ message: 'documents array is required' });
    }

    const result = readinessScoreService.scoreDocuments(documents);

    return res.status(200).json({
      score: result.score,
      criticalGaps: result.criticalGaps,
      allGaps: result.allGaps,
      topRecommendations: result.topRecommendations,
      upgradePrompt: result.upgradePrompt,
      breakdown: result.breakdown,
    });
  } catch (err) {
    console.error('[ReadinessController] scoreFull error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

/**
 * GET /api/v1/readiness/score/:companyId
 * Admin/founder: scores existing company documents from ZeroDB.
 */
async function scoreCompany(req, res) {
  try {
    const { companyId: requestedCompanyId } = req.params;

    if (!requestedCompanyId) {
      return res.status(400).json({ message: 'companyId is required' });
    }

    // Issue #1093: the path param went straight into four ZeroDB queries —
    // documents, share_classes, equity_grants and safes — with no company
    // check, so any founder could pull another company's entire cap-table
    // picture by substituting the id in the URL.
    //
    // There was no mitigating control anywhere, for TWO independent reasons,
    // and I confirmed both rather than assuming one:
    //   1. `/readiness` is on app.js's skip-list for BOTH global gates
    //      (:711 authenticateToken, :720 verifyCompanyAccess), so the router's
    //      own authenticateToken is all that runs in front of this.
    //   2. Even if it were not skip-listed, the global gate cannot read path
    //      params at all — req.params is empty when `app.use('/api/v1')`
    //      executes (#1050).
    // The route's hasRole(['super_admin','admin','founder']) proves the caller
    // holds a privileged role at SOME company, never at THIS one.
    //
    // 404 rather than 403, so a foreign company id is indistinguishable from a
    // nonexistent one.
    //
    // The platform case is checked FIRST and separately, rather than going
    // through resolveTargetCompanyId. That helper reads a target from body and
    // query only — NOT from params — so for a path-param route it returns null
    // for a super_admin who has no company of their own, and my first version
    // of this fix refused a legitimate platform caller. The regression test
    // caught it. Worth recording: "it fails closed so it must be safe" is how
    // #1007 broke SPV lifecycle transitions, and a fix that locks out the one
    // role meant to cross companies is a real regression, not a conservative
    // default.
    if (!isPlatformRole(req.user?.role)) {
      const callerCompanyId = req.user?.companyId;
      if (!callerCompanyId) {
        return res.status(403).json({ message: 'Access denied: no company scope' });
      }
      // Equality asserted and String()-normalised, matching the shared helper.
      if (String(requestedCompanyId) !== String(callerCompanyId)) {
        return res.status(404).json({ message: 'Company not found' });
      }
    }

    const companyId = requestedCompanyId;

    // Fetch company data from ZeroDB in parallel
    const [documentsRes, shareClassesRes, equityGrantsRes, safesRes] = await Promise.all([
      zerodbService.query('documents', { filter: { companyId } }).catch(() => ({ results: [] })),
      zerodbService.query('share_classes', { filter: { companyId } }).catch(() => ({ results: [] })),
      zerodbService.query('equity_grants', { filter: { companyId } }).catch(() => ({ results: [] })),
      zerodbService.query('safes', { filter: { companyId } }).catch(() => ({ results: [] })),
    ]);

    const companyData = {
      documents: documentsRes.results || [],
      shareClasses: shareClassesRes.results || [],
      equityGrants: equityGrantsRes.results || [],
      safes: safesRes.results || [],
    };

    const result = readinessScoreService.scoreFromCompanyData(companyData);

    return res.status(200).json({
      score: result.score,
      criticalGaps: result.criticalGaps,
      allGaps: result.allGaps,
      topRecommendations: result.topRecommendations,
      upgradePrompt: result.upgradePrompt,
      breakdown: result.breakdown,
    });
  } catch (err) {
    console.error('[ReadinessController] scoreCompany error:', err.message);
    return res.status(500).json({ message: 'Internal server error' });
  }
}

module.exports = {
  scorePublic,
  scoreFull,
  scoreCompany,
};
