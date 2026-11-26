/**
 * Board Member Routes
 *
 * CRUD routes for board members — separate from cap table stakeholders.
 * Board members are chosen by founders and have governance roles
 * (Chairman, Director, Observer, Independent Director, Lead Director).
 */

const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const databaseAdapter = require('../../services/databaseAdapter');
const { assertCompanyOwnership } = require('../../middleware/companyScope');
// Issue #1057: shared PUT/DELETE guards — see middleware/boardRouteGuards.js.
const {
  makeBoardUpdateHandler,
  makeBoardDeleteHandler,
} = require('../../middleware/boardRouteGuards');

router.use(authenticateToken);

const BOARD_ROLES = ['super_admin', 'admin', 'founder', 'manager'];

// GET /api/v1/board-members
router.get('/', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    const companyId = req.user?.companyId || req.query.companyId;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }
    const members = await databaseAdapter.find('BoardMember', { companyId });
    res.status(200).json(members);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/v1/board-members
router.post('/', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    const companyId = req.user?.companyId || req.body.companyId;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }
    if (!req.body.firstName || !req.body.lastName) {
      return res.status(400).json({ error: 'firstName and lastName are required' });
    }

    const memberData = {
      ...req.body,
      companyId,
      name: `${req.body.firstName} ${req.body.lastName}`.trim(),
      role: req.body.role || 'Director',
      status: 'active',
      addedBy: req.user?.userId || req.user?.id,
      createdAt: new Date().toISOString(),
    };

    const saved = await databaseAdapter.create('BoardMember', memberData);
    res.status(201).json(saved);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// GET /api/v1/board-members/:id
router.get('/:id', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    const member = await databaseAdapter.findById('BoardMember', req.params.id);
    if (!member) {
      return res.status(404).json({ message: 'Board member not found' });
    }
    // Scope the read to the caller's company. This handler returned any
    // record by id regardless of owner — an IDOR letting any authenticated
    // user read another tenant's board records (#847).
    //
    // Issue #1057 corrects what this comment used to claim. It read "The list
    // and write paths were already scoped; only these single-record reads were
    // not" — and the write half was false: PUT /:id and DELETE /:id had no
    // ownership check at all. #1002's pattern, and worse than no comment,
    // because it told the next reader the question was settled.
    if (!assertCompanyOwnership(req, res, member)) return;
    res.status(200).json(member);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/v1/board-members/:id
// Issue #1057: this updated ANY company's board member by id. Also strips
// tenancy fields from the body, so a legitimate owner cannot move a director
// into another company's board.
router.put('/:id', hasRole(BOARD_ROLES), makeBoardUpdateHandler('BoardMember', 'Board member'));

// DELETE /api/v1/board-members/:id
// Issue #1057: this removed ANY company's board member by id.
router.delete(
  '/:id',
  hasRole(BOARD_ROLES),
  makeBoardDeleteHandler('BoardMember', 'Board member', 'removed')
);

module.exports = router;
