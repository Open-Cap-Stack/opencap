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
 * Query: companyId (required)
 *
 * Issue #1220: the request body is no longer read. The scoring inputs —
 * documents, stakeholders, share classes, equity grants, SAFEs and the latest
 * approved 409A date — are fetched server-side, scoped to the resolved company.
 * `lastValuationDate` is no longer accepted as a query parameter either; it is
 * derived from the company's own approved valuations.
 */
router.get('/health-score', hasRole(['super_admin', 'admin', 'founder', 'manager', 'employee']), async (req, res) => {
  try {
    const { companyId: requestedCompanyId } = req.query;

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
    //   2. capTableHealthService.computeHealthScore read NO database at all —
    //      it scored the arrays the CALLER supplied in the request body. So
    //      even past the gate there was nothing of another tenant's to return:
    //      an attacker would be scoring their own payload and getting their own
    //      number back.
    //
    // So this was hardening, not a live cross-tenant read, and the comment said
    // so rather than letting a 403 imply a hole was closed. It was still worth
    // doing: the gate is one app.js skip-list entry away from vanishing, and
    // every other controller in that sweep had the same gate in front of it
    // while still needing its own check.
    //
    // ISSUE #1220 CHANGES THE SECOND POINT, and the resolution below is now
    // the only thing standing between a caller and another tenant's rows. The
    // service reads the database now — documents, stakeholders, share classes,
    // equity grants, SAFEs and 409A valuations, all filtered by the companyId
    // resolved here. #1132's reasoning was "there is nothing to leak"; that is
    // no longer true, so this check has gone from defence-in-depth to
    // load-bearing. Anyone tempted to simplify it should read this twice.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    // Issue #1220: the score is computed from the company's OWN stored data,
    // fetched server-side and scoped to `companyId`.
    //
    // This handler used to build its input from `req.body`:
    //
    //     documents:    req.body?.documents    || [],
    //     stakeholders: req.body?.stakeholders || [],   ...and three more
    //
    // on a route that is a plain GET. The dashboard calls it as a bodyless GET
    // (`GET /api/v1/cap-table/health-score?companyId=...`), and a GET carries
    // no body in browser fetch, so all five arrays fell back to `[]` for every
    // real caller. Four of the six weighted dimensions score 0 on an empty
    // array, so this endpoint could not return a healthy score to anyone, on
    // any company, no matter how complete their cap table was — and this is the
    // first and most prominent widget on the dashboard, rendered in alarming
    // red. It misinformed every customer about their own cap table.
    //
    // The caller-supplied payload is now ignored rather than merely
    // deprioritised. This number is presented to customers as fact about their
    // company, so it must not be something a request body can inflate or
    // deflate; and keeping the body as a fallback would leave the next reader
    // believing callers are expected to send one.
    //
    // `lastValuationDate` is likewise derived from the company's own approved
    // 409A records rather than taken from the query string, for the same
    // reason: a caller could otherwise report their valuation as current by
    // passing today's date.
    const result = await capTableHealthService.computeHealthScoreForCompany(companyId);
    res.status(200).json(result);
  } catch (error) {
    console.error('Cap table health score failed:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
