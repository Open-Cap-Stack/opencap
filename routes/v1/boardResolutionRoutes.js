/**
 * Board Resolution Routes
 *
 * CRUD routes for board resolutions with real ZeroDB persistence.
 * Replaces the stubs in app.js.
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const databaseAdapter = require('../../services/databaseAdapter');
const { assertCompanyOwnership, stripTenancyFields } = require('../../middleware/companyScope');
// Issue #1057: the PUT and DELETE guards are shared across the three board
// route files rather than written out six times. See
// middleware/boardRouteGuards.js for why, and for the misleading comment #847
// left on the GET handler below.
//
// It lives in middleware/ rather than beside these routers because
// tests/security/companyScopingRouteGuard.test.js enumerates every file in
// routes/v1/ and requires each to export a router — correctly refusing to let
// a non-router sit in there unaudited. Adding it to that test's exception list
// would have been the wrong fix: the guard was right, the file was misplaced.
const {
  makeBoardUpdateHandler,
  makeBoardDeleteHandler,
  requireBoardScope,
} = require('../../middleware/boardRouteGuards');

router.use(authenticateToken);

const BOARD_ROLES = ['super_admin', 'admin', 'founder', 'manager'];

// GET /api/v1/board-resolutions
router.get('/', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    // Issue #1203: was `req.user?.companyId || req.query.companyId`, so a
    // scopeless token could name any company in the query and read its
    // governance records. See middleware/boardRouteGuards.js for the
    // reproduction. #847's comment claiming the list path was already scoped
    // was false.
    const companyId = requireBoardScope(req, res);
    if (!companyId) return undefined;
    const resolutions = await databaseAdapter.find('BoardResolution', { companyId });
    res.status(200).json(resolutions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/v1/board-resolutions
router.post('/', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    // Issue #1203: was `req.user?.companyId || req.body.companyId`, so a
    // scopeless token could plant a record inside any company it named.
    const companyId = requireBoardScope(req, res);
    if (!companyId) return undefined;
    if (!req.body.title) {
      return res.status(400).json({ error: 'title is required' });
    }

    const resolutionData = {
      // Issue #1203: was a bare `...req.body`. The explicit `companyId` below
      // wins by key order, so `companyId` itself was correct — but a body
      // carrying any of the five OTHER spellings resourceCompanyId reads
      // (company_id, ownerCompany, ownerCompanyId, ParentCompanyID,
      // parentCompanyId) left a second tenancy field on the row that the read
      // side honours. Stripping all six means correctness no longer depends on
      // where a key sits in an object literal.
      ...stripTenancyFields(req.body, req.user),
      companyId,
      status: req.body.status || 'pending',
      votesFor: parseInt(req.body.votesFor) || 0,
      votesAgainst: parseInt(req.body.votesAgainst) || 0,
      votesAbstained: parseInt(req.body.votesAbstained) || 0,
      createdBy: req.user?.userId || req.user?.id,
      createdAt: new Date().toISOString(),
    };

    const saved = await databaseAdapter.create('BoardResolution', resolutionData);
    res.status(201).json(saved);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// GET /api/v1/board-resolutions/:id
router.get('/:id', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    const resolution = await databaseAdapter.findById('BoardResolution', req.params.id);
    if (!resolution) {
      return res.status(404).json({ message: 'Resolution not found' });
    }
    // Scope the read to the caller's company. This handler returned any
    // record by id regardless of owner — an IDOR letting any authenticated
    // user read another tenant's board records (#847).
    //
    // Issue #1057 corrects what this comment used to claim. It read "The list
    // and write paths were already scoped; only these single-record reads were
    // not" — and the write half was simply false: PUT /:id and DELETE /:id had
    // no ownership check at all. #1002's pattern, and worse than no comment,
    // because it told the next reader the question was already settled. The
    // write paths are scoped now, in boardRouteGuards.js.
    if (!assertCompanyOwnership(req, res, resolution)) return;
    res.status(200).json(resolution);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/v1/board-resolutions/:id
// Issue #1057: this updated ANY company's resolution by id — #847 reached the
// GET above and not its two siblings. The shared handler resolves the record,
// authorises it, and strips tenancy fields from the body so even a legitimate
// owner cannot retenant the resolution. See middleware/boardRouteGuards.js.
router.put('/:id', hasRole(BOARD_ROLES), makeBoardUpdateHandler('BoardResolution', 'Resolution'));

// DELETE /api/v1/board-resolutions/:id
// Issue #1057: this deleted ANY company's resolution by id. Destroying a board
// resolution destroys the record of a governance decision that legally
// happened, which makes this the most damaging of the six handlers.
router.delete('/:id', hasRole(BOARD_ROLES), makeBoardDeleteHandler('BoardResolution', 'Resolution'));

module.exports = router;
