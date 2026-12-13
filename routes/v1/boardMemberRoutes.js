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
const emailService = require('../../services/emailService');
const Company = require('../../models/Company');

router.use(authenticateToken);

const BOARD_ROLES = ['super_admin', 'admin', 'founder', 'manager'];

// One address only: a comma or space would let a single invite mail a list.
const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

async function companyNameFor(companyId) {
  try {
    const company = await Company.findByCompanyId(companyId) || await Company.findById(companyId);
    return company?.CompanyName || company?.name || null;
  } catch (error) {
    console.error('[boardMemberRoutes] company lookup failed:', error.message);
    return null;
  }
}

// GET /api/v1/board-members
router.get('/', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    // Issue #1203: was `req.user?.companyId || req.query.companyId`, so a
    // scopeless token could name any company in the query and read its
    // governance records. See middleware/boardRouteGuards.js for the
    // reproduction. #847's comment claiming the list path was already scoped
    // was false.
    const companyId = requireBoardScope(req, res);
    if (!companyId) return undefined;
    const members = await databaseAdapter.find('BoardMember', { companyId });
    res.status(200).json(members);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/v1/board-members
router.post('/', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    // Issue #1203: was `req.user?.companyId || req.body.companyId`, so a
    // scopeless token could plant a record inside any company it named.
    const companyId = requireBoardScope(req, res);
    if (!companyId) return undefined;
    if (!req.body.firstName || !req.body.lastName) {
      return res.status(400).json({ error: 'firstName and lastName are required' });
    }

    const memberData = {
      // Issue #1203: was a bare `...req.body`. The explicit `companyId` below
      // wins by key order, so `companyId` itself was correct — but a body
      // carrying any of the five OTHER spellings resourceCompanyId reads
      // (company_id, ownerCompany, ownerCompanyId, ParentCompanyID,
      // parentCompanyId) left a second tenancy field on the row that the read
      // side honours. Stripping all six means correctness no longer depends on
      // where a key sits in an object literal.
      ...stripTenancyFields(req.body, req.user),
      companyId,
      name: `${req.body.firstName} ${req.body.lastName}`.trim(),
      role: req.body.role || 'Director',
      status: 'active',
      addedBy: req.user?.userId || req.user?.id,
      createdAt: new Date().toISOString(),
    };

    const saved = await databaseAdapter.create('BoardMember', memberData);
    // Issue #2229: log AFTER the write, on the success path only.
    await logActivityFromReq(req, {
      activityType: 'BoardMemberUpdate',
      changesMade: `Added board member ${saved?.name || memberData.name || ''}`.trim(),
      relatedObjects: [saved && (saved._id || saved.id)].filter(Boolean),
    });
    res.status(201).json(saved);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// POST /api/v1/board-members/invite
// Adds a director or observer and emails them. It grants no login or data
// access. `emailSent` tells the caller whether the message actually went out.
router.post('/invite', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    const companyId = requireBoardScope(req, res);
    if (!companyId) return undefined;

    const [firstName, lastName, email] = ['firstName', 'lastName', 'email']
      .map((key) => String(req.body[key] || '').trim());
    if (!firstName || !lastName) {
      return res.status(400).json({ error: 'firstName and lastName are required' });
    }
    if (!EMAIL_PATTERN.test(email)) {
      return res.status(400).json({ error: 'A valid email is required' });
    }
    const normalizedEmail = email.toLowerCase();

    const members = await databaseAdapter.find('BoardMember', { companyId });
    if (members.some((m) => String(m.email || '').toLowerCase() === normalizedEmail)) {
      return res.status(409).json({ error: 'That person is already on your board' });
    }

    // Built field by field so the body cannot set tenancy or account links.
    const role = req.body.role || 'Director';
    const saved = await databaseAdapter.create('BoardMember', {
      firstName,
      lastName,
      name: `${firstName} ${lastName}`,
      email: normalizedEmail,
      role,
      appointedDate: req.body.appointedDate || null,
      companyId,
      status: 'active',
      addedBy: req.user?.userId || req.user?.id,
      createdAt: new Date().toISOString(),
    });
    await logActivityFromReq(req, {
      activityType: 'BoardMemberUpdate',
      changesMade: `Added board member ${saved.name}`,
      relatedObjects: [saved._id || saved.id].filter(Boolean),
    });

    let emailSent = true;
    try {
      await emailService.sendBoardMemberAdded({
        to: normalizedEmail,
        firstName,
        companyName: await companyNameFor(companyId),
        boardRole: role,
      });
    } catch (error) {
      emailSent = false;
      console.error('[boardMemberRoutes] board email failed:', error.message);
    }

    return res.status(201).json({ ...saved, emailSent });
  } catch (error) {
    return res.status(500).json({ error: error.message });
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
// Issue #2229: log the update as a BoardMemberUpdate activity.
router.put('/:id', hasRole(BOARD_ROLES), makeBoardUpdateHandler('BoardMember', 'Board member', { type: 'BoardMemberUpdate', updatedVerb: 'Updated' }));

// DELETE /api/v1/board-members/:id
// Issue #1057: this removed ANY company's board member by id.
router.delete(
  '/:id',
  hasRole(BOARD_ROLES),
  // Issue #2229: log the removal as a BoardMemberUpdate activity.
  makeBoardDeleteHandler('BoardMember', 'Board member', 'removed', { type: 'BoardMemberUpdate', deletedVerb: 'Removed' })
);

module.exports = router;
