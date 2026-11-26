/**
 * Cap Table Health Routes
 * Issue #660: Cap table health scorecard engine
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const capTableHealthService = require('../../services/capTableHealthService');
const { resolveTargetCompanyId } = require('../../middleware/companyScope');

router.use(authenticateToken);

/**
 * GET /api/v1/cap-table/health-score
 * Issue #660: Compute cap table health scorecard for a company
 * Query: companyId (required), and optionally lastValuationDate
 * Body can also contain full data payload for richer scoring
 */
router.get('/health-score', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee']), async (req, res) => {
  try {
    const { companyId: requestedCompanyId, lastValuationDate } = req.query;

    if (!requestedCompanyId) {
      return res.status(400).json({ message: 'companyId query parameter is required' });
    }

    // Issue #1132: this used the query param without ever comparing it to
    // req.user.companyId.
    //
    // THE SEVERITY IS LOWER THAN FILED, and I established that by reproduction
    // rather than by reading — mis-reading this same middleware is how I got
    // four issues wrong earlier in this sweep. Two reasons, both verified:
    //
    //   1. `/cap-table` is NOT on app.js's skip-list, so the global
    //      verifyCompanyAccess gate runs AND sees this parameter — it reads
    //      req.query.companyId by that exact key. Live reproduction as an
    //      `employee` at COMP-ATTACKER:
    //        ?companyId=COMP-VICTIM   -> 403 at the gate
    //        ?companyId=COMP-ATTACKER -> 200
    //      Unlike the path-param routes in #1093/#1042, where the gate is
    //      structurally blind (#1050), here it is effective.
    //
    //   2. capTableHealthService.computeHealthScore reads NO database at all
    //      (zero references to zerodbService/databaseAdapter/find in the
    //      file) — it scores the arrays the CALLER supplies in the request
    //      body. So even past the gate there is nothing of another tenant's to
    //      return: an attacker would be scoring their own payload and getting
    //      their own number back.
    //
    // So this is hardening, not a live cross-tenant read, and the comment says
    // so rather than letting a 403 imply a hole was closed. It is still worth
    // doing: the gate is one app.js skip-list entry away from vanishing, and
    // every other controller in this sweep had the same gate in front of it
    // while still needing its own check.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    // Accept richer data from request body or fall back to query params only
    const data = {
      companyId,
      lastValuationDate: lastValuationDate || null,
      documents: req.body?.documents || [],
      stakeholders: req.body?.stakeholders || [],
      shareClasses: req.body?.shareClasses || [],
      equityGrants: req.body?.equityGrants || [],
      safes: req.body?.safes || []
    };

    const result = capTableHealthService.computeHealthScore(data);
    res.status(200).json(result);
  } catch (error) {
    console.error('Cap table health score failed:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
