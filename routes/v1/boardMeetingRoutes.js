/**
 * Board Meeting Routes
 *
 * API routes for board meeting management.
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

// GET /api/v1/board-meetings
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const companyId = req.user?.companyId || req.query.companyId;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }
    const meetings = await databaseAdapter.find('BoardMeeting', { companyId });
    res.status(200).json(meetings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/v1/board-meetings
router.post('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const companyId = req.user?.companyId || req.body.companyId;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }
    if (!req.body.title) {
      return res.status(400).json({ error: 'title is required' });
    }
    if (!req.body.date) {
      return res.status(400).json({ error: 'date is required' });
    }

    const meetingData = {
      ...req.body,
      companyId,
      status: req.body.status || 'scheduled',
      createdBy: req.user?.id || req.user?._id,
    };

    const saved = await databaseAdapter.create('BoardMeeting', meetingData);
    res.status(201).json(saved);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// GET /api/v1/board-meetings/:id
router.get('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const meeting = await databaseAdapter.findById('BoardMeeting', req.params.id);
    if (!meeting) {
      return res.status(404).json({ message: 'Board meeting not found' });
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
    if (!assertCompanyOwnership(req, res, meeting)) return;
    res.status(200).json(meeting);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/v1/board-meetings/:id
// Issue #1057: this updated ANY company's board meeting by id. Note this
// file's gate is one role WIDER than its two siblings' — it also admits
// `service_provider` — so the unguarded write was reachable by an outside
// party engaged by some other company, not merely by a peer tenant's staff.
router.put(
  '/:id',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  makeBoardUpdateHandler('BoardMeeting', 'Board meeting')
);

// DELETE /api/v1/board-meetings/:id
// Issue #1057: this deleted ANY company's board meeting by id, under the same
// wider gate as the PUT above.
router.delete(
  '/:id',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  makeBoardDeleteHandler('BoardMeeting', 'Board meeting')
);

module.exports = router;
