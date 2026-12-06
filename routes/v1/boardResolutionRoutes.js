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
const { v4: uuidv4 } = require('uuid');
const {
  assertCompanyOwnership,
  stripTenancyFields,
  COMPANY_ID_ALIASES,
} = require('../../middleware/companyScope');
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
  resolveOwnedBoardRecord,
} = require('../../middleware/boardRouteGuards');
// Issue #1539: the vote endpoint goes through the MODEL rather than the
// adapter, because only ZeroDBModel carries the optimistic locking (`__v` /
// expectedVersion) that makes a concurrent vote safe — databaseAdapter has no
// version mechanism at all and never writes `__v`. See models/BoardResolution.js
// for why the model's table name is deliberately SINGULAR.
const BoardResolution = require('../../models/BoardResolution');
// Issue #2229: emit an activity-log record after each successful mutation so
// the GET /activities audit trail populates. Never throws; returns null on
// failure, so it cannot break the mutation it records.
const { logActivityFromReq } = require('../../services/activityLogService');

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
      // Issue #1539: a resolution needs a stable business id to be voteable —
      // POST /:id/vote filters the model on `resolutionId`. This handler never
      // set one, so without it every newly created resolution would hit the
      // RESOLUTION_NOT_VOTEABLE path. Client-supplied ids are honoured so an
      // import can keep its own, same as the model's own create().
      resolutionId: req.body.resolutionId
        || `RES-${uuidv4().split('-')[0].toUpperCase()}`,
      status: req.body.status || 'pending',
      votesFor: parseInt(req.body.votesFor) || 0,
      votesAgainst: parseInt(req.body.votesAgainst) || 0,
      // Issue #1539: opencap-frontend reads and writes `votesAbstain` while
      // this handler has only ever written `votesAbstained`, so an abstention
      // never round-tripped — recorded under one name, displayed from the
      // other as zero. Both are accepted on input and both are written, so
      // neither side silently drops them and no coordinated frontend release
      // is needed.
      votesAbstained: parseInt(req.body.votesAbstained ?? req.body.votesAbstain) || 0,
      votesAbstain: parseInt(req.body.votesAbstained ?? req.body.votesAbstain) || 0,
      createdBy: req.user?.userId || req.user?.id,
      createdAt: new Date().toISOString(),
    };

    const saved = await databaseAdapter.create('BoardResolution', resolutionData);
    // Issue #2229: log AFTER the write, on the success path only.
    await logActivityFromReq(req, {
      activityType: 'ResolutionUpdate',
      changesMade: `Recorded resolution ${saved?.title || req.body.title || ''}`.trim(),
      relatedObjects: [saved && (saved._id || saved.id || saved.resolutionId)].filter(Boolean),
    });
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

// POST /api/v1/board-resolutions/:id/vote
//
// Issue #1539: casting a vote through the generic PUT below is a read-then-write
// of absolute tallies and loses concurrent votes. opencap-frontend PR #421
// (merged) ships exactly that shape — a "Record vote" modal pre-filled with the
// resolution's current counts whose Save PUTs the recomputed numbers — so two
// directors voting at once silently drop one vote from a permanent governance
// record, and both are told they succeeded.
//
// WHY A NEW ENDPOINT RATHER THAN VERSION-GUARDING THE PUT
//
//   1. Blast radius. `makeBoardUpdateHandler` is shared by all three board
//      routers (resolutions, members, meetings), so guarding it would change
//      behaviour for every board PUT at once.
//   2. The PUT stays working. PR #421 already ships against it; breaking the
//      live frontend to fix a race would be the wrong trade. This endpoint is
//      additive and the UI can move to it when convenient.
//   3. It is the honest API shape regardless of the race. A vote is an
//      increment, not a whole-record overwrite. Asking the client to read the
//      current tally and send a new one guarantees a read-then-write race no
//      matter how well the server behaves — so fixing only the server would
//      leave the design defect that causes it.
//
// Ownership is enforced with the SAME shared guard the PUT and DELETE use
// (`resolveOwnedBoardRecord`), not a local reimplementation — the six-copy
// drift in this exact file is what #1057 and #1203 were both about.
router.post('/:id/vote', hasRole(BOARD_ROLES), async (req, res) => {
  try {
    // Authorise BEFORE writing: 404 for a missing resolution, 403 for another
    // company's. Returns null once it has sent its own response.
    const existing = await resolveOwnedBoardRecord(req, res, 'BoardResolution', 'Resolution');
    if (!existing) return undefined;

    // The voter is taken from the TOKEN, never from the body. A board-eligible
    // caller must not be able to cast a vote attributed to another director —
    // that would be forgery of a governance record, the same class of harm
    // #1203 described for a planted resolution. `voterName` is cosmetic and so
    // may come from the body.
    const voterId = req.user?.userId || req.user?.id;
    if (!voterId) {
      return res.status(403).json({ error: 'Access denied: no voter identity on token' });
    }

    // `resolveOwnedBoardRecord` accepts an `_id`, a `row_id` or the business id
    // (the last only since #2173 added BoardResolution to databaseAdapter's
    // `_businessIdField` map — before that this comment was false and every
    // vote by resolutionId 404'd in production);
    // the model's filter is keyed on `resolutionId`, so pass the resolved
    // record's business id rather than the raw URL parameter. This is #1560's
    // lesson (six SAFE handlers passed the raw URL id straight to the write and
    // every row_id-addressed edit silently matched nothing).
    const resolutionId = existing.resolutionId;
    if (!resolutionId) {
      // A legacy row written before this model existed may carry no
      // resolutionId. Say so rather than writing to a filter that matches
      // nothing and reporting success.
      return res.status(409).json({
        error: 'This resolution predates vote tracking and has no resolutionId; '
          + 'it cannot be voted on until it is migrated.',
        code: 'RESOLUTION_NOT_VOTEABLE',
      });
    }

    // Issue #2173: the ownership check above passed on THIS row, but the write
    // re-selects by `{ resolutionId }`, which is not tenant-scoped: POST
    // honours a client-supplied resolutionId and ZeroDB substring-matches, so
    // `RES-1` also selects another company's `RES-1ABCDEF0`. Pin the write to
    // the tenancy field the authorised row actually carries.
    const tenancyKey = COMPANY_ID_ALIASES.find(
      (k) => existing[k] !== undefined && existing[k] !== null && existing[k] !== ''
    );
    const scope = tenancyKey ? { [tenancyKey]: existing[tenancyKey] } : {};

    const updated = await BoardResolution.recordResolutionVote(resolutionId, {
      voterId,
      vote: req.body?.vote,
      voterName: req.body?.voterName,
    }, scope);

    return res.status(200).json(updated);
  } catch (error) {
    // 409 for a genuine concurrency conflict, matching the convention in
    // controllers/vestingScheduleController.js and controllers/SPVDocument.js.
    // The caller is TOLD it lost rather than being told it won — the whole
    // point of the guard.
    if (error && error.code === 'TRANSITION_CONFLICT') {
      return res.status(409).json({
        error: 'Concurrent modification detected. Please retry.',
        code: 'TRANSITION_CONFLICT',
      });
    }
    if (/not found/i.test(error?.message || '')) {
      return res.status(404).json({ message: 'Resolution not found' });
    }
    // Validation refusals from the model (bad vote value, missing voter,
    // withdrawn resolution) are the caller's error.
    return res.status(400).json({ error: error.message });
  }
});

// PUT /api/v1/board-resolutions/:id
// Issue #1057: this updated ANY company's resolution by id — #847 reached the
// GET above and not its two siblings. The shared handler resolves the record,
// authorises it, and strips tenancy fields from the body so even a legitimate
// owner cannot retenant the resolution. See middleware/boardRouteGuards.js.
//
// Issue #1539 NOTE: this remains the unguarded read-then-write path for vote
// tallies. It is left working deliberately (PR #421 ships against it), but new
// clients should cast votes through POST /:id/vote above, which cannot lose a
// concurrent vote. Guarding this handler would change behaviour for all three
// board routers at once.
// Issue #2229: log the update as a ResolutionUpdate activity.
router.put('/:id', hasRole(BOARD_ROLES), makeBoardUpdateHandler('BoardResolution', 'Resolution', { type: 'ResolutionUpdate', updatedVerb: 'Updated' }));

// DELETE /api/v1/board-resolutions/:id
// Issue #1057: this deleted ANY company's resolution by id. Destroying a board
// resolution destroys the record of a governance decision that legally
// happened, which makes this the most damaging of the six handlers.
// Issue #2229: log the delete as a ResolutionUpdate activity.
router.delete('/:id', hasRole(BOARD_ROLES), makeBoardDeleteHandler('BoardResolution', 'Resolution', 'deleted', { type: 'ResolutionUpdate', deletedVerb: 'Deleted' }));

module.exports = router;
