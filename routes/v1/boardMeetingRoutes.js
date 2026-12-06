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
const { assertCompanyOwnership, stripTenancyFields } = require('../../middleware/companyScope');
// Issue #1057: shared PUT/DELETE guards — see middleware/boardRouteGuards.js.
const {
  makeBoardUpdateHandler,
  makeBoardDeleteHandler,
  requireBoardScope,
} = require('../../middleware/boardRouteGuards');
// Issue #2229: emit an activity-log record after each successful mutation so
// the GET /activities audit trail populates. Never throws; returns null on
// failure, so it cannot break the mutation it records.
const { logActivityFromReq } = require('../../services/activityLogService');

router.use(authenticateToken);

// GET /api/v1/board-meetings
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Issue #1203: was `req.user?.companyId || req.query.companyId`, so a
    // scopeless token could name any company in the query and read its
    // governance records. See middleware/boardRouteGuards.js for the
    // reproduction. #847's comment claiming the list path was already scoped
    // was false.
    const companyId = requireBoardScope(req, res);
    if (!companyId) return undefined;
    const meetings = await databaseAdapter.find('BoardMeeting', { companyId });
    res.status(200).json(meetings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/v1/board-meetings
router.post('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Issue #1203: was `req.user?.companyId || req.body.companyId`, so a
    // scopeless token could plant a record inside any company it named.
    const companyId = requireBoardScope(req, res);
    if (!companyId) return undefined;
    if (!req.body.title) {
      return res.status(400).json({ error: 'title is required' });
    }
    if (!req.body.date) {
      return res.status(400).json({ error: 'date is required' });
    }

    const meetingData = {
      // Issue #1203: was a bare `...req.body`. The explicit `companyId` below
      // wins by key order, so `companyId` itself was correct — but a body
      // carrying any of the five OTHER spellings resourceCompanyId reads
      // (company_id, ownerCompany, ownerCompanyId, ParentCompanyID,
      // parentCompanyId) left a second tenancy field on the row that the read
      // side honours. Stripping all six means correctness no longer depends on
      // where a key sits in an object literal.
      ...stripTenancyFields(req.body, req.user),
      companyId,
      status: req.body.status || 'scheduled',
      createdBy: req.user?.id || req.user?._id,
    };

    const saved = await databaseAdapter.create('BoardMeeting', meetingData);
    // Issue #2229: log AFTER the write, on the success path only.
    await logActivityFromReq(req, {
      activityType: 'BoardMeetingUpdate',
      changesMade: `Scheduled board meeting ${saved?.title || req.body.title || ''}`.trim(),
      relatedObjects: [saved && (saved._id || saved.id)].filter(Boolean),
    });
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
  // Issue #2229: log the update as a BoardMeetingUpdate activity.
  makeBoardUpdateHandler('BoardMeeting', 'Board meeting', { type: 'BoardMeetingUpdate', updatedVerb: 'Updated' })
);

// DELETE /api/v1/board-meetings/:id
// Issue #1057: this deleted ANY company's board meeting by id, under the same
// wider gate as the PUT above.
router.delete(
  '/:id',
  hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']),
  // Issue #2229: log the delete as a BoardMeetingUpdate activity.
  makeBoardDeleteHandler('BoardMeeting', 'Board meeting', 'deleted', { type: 'BoardMeetingUpdate', deletedVerb: 'Deleted' })
);

module.exports = router;
