/**
 * Shared ownership guards for the three board route files.
 *
 * Issue #1057: #847 added `assertCompanyOwnership` to the `GET /:id` handler in
 * boardResolutionRoutes, boardMemberRoutes and boardMeetingRoutes. The sibling
 * `PUT /:id` and `DELETE /:id` handlers in the SAME files were never touched,
 * so any caller holding a board-eligible role at company A could update or
 * delete company B's governance records — resolutions, directors, meetings — by
 * naming an id.
 *
 * WHY THESE LIVE IN ONE FILE RATHER THAN SIX COPIES
 *
 * The gap is six handlers across three files that are near-identical by
 * construction. Writing the same resolve-then-authorize block six times is the
 * #1148/#984 drift this codebase has repeatedly paid for: when #970 corrected
 * the ownership rule centrally, eight inline copies did not inherit it, and
 * several carried the corrected COMMENT above stale logic. #847 itself is an
 * instance — it reached three GET handlers and not their six siblings.
 *
 * So there is one definition per operation, parameterised by model name and
 * the noun used in the 404 message.
 *
 * A NOTE ON THE COMMENT #847 LEFT BEHIND
 *
 * The GET handlers carry: "The list and write paths were already scoped; only
 * these single-record reads were not." The second clause was false when it was
 * written — the write paths had no ownership check at all. That is #1002's
 * pattern exactly (a comment asserting a fix the adjacent code does not
 * implement), and it is worse than no comment: it tells the next reader the
 * question has been settled. Those comments are corrected in place by this
 * change rather than left to mislead again.
 *
 * ISSUE #1203 UPDATE — THAT COMMENT WAS WRONG ABOUT THE LIST PATH TOO
 *
 * #1057 corrected the "write paths were already scoped" half of #847's comment.
 * Its FIRST clause — "the list path was already scoped" — was also false, and
 * went uncorrected because #1057 was only looking at writes. Reproduced: with a
 * token carrying no companyId, `GET /board-resolutions?companyId=<victim>`
 * queried the victim's company. See requireBoardScope below.
 *
 * So one sentence left by #847 contained two false claims, each disproved by a
 * separate later issue, eleven and now twelve months on. The lesson is not
 * about board routes: a comment that asserts adjacent code is already correct
 * costs more than it saves, because each reader who trusts it stops looking.
 */

const databaseAdapter = require('../services/databaseAdapter');
const {
  assertCompanyOwnership,
  stripTenancyFields,
  resolveTargetCompanyId,
} = require('./companyScope');
// Issue #2229: emit an activity-log record after a successful board PUT/DELETE
// so the GET /activities audit trail populates. logActivityFromReq never throws
// and returns null on failure, so it cannot break the mutation it records. The
// activity details are supplied by each route file (which knows its model's
// activityType) via the factory's `activity` option; when none is supplied the
// handlers behave exactly as before.
const { logActivityFromReq } = require('../services/activityLogService');

// A human-readable label for the record being mutated, under the spellings the
// three board models use (meeting/resolution title, member name), falling back
// to a business/row id.
const boardRecordLabel = (record) =>
  (record && (record.title || record.name || record.resolutionId))
  || (record && (record._id || record.id))
  || '';

/**
 * Issue #1203: the LIST and CREATE handlers in these same three files read
 *
 *     const companyId = req.user?.companyId || req.query.companyId;   // GET
 *     const companyId = req.user?.companyId || req.body.companyId;    // POST
 *
 * which is the expression #1203 tracks, and which had already been fixed six
 * times under six issue numbers (#894, #1065, #1043, #1138, taskController, the
 * #950 sweep). #1203's own table lists seven CONTROLLER sites and misses these
 * six, because it grepped `controllers/` — these live in `routes/v1/`. Same
 * bug, in a directory the sweep did not look at, which is a large part of why
 * this expression keeps resurfacing under new numbers.
 *
 * WHY `||` IS NOT A SENSIBLE DEFAULT
 *
 * It reads as "prefer the token, fall back to the body", which sounds safe. It
 * is not: `||` hands the decision to the CLIENT whenever the JWT carries no
 * companyId — and this platform really issues scopeless tokens (#996, #1033).
 * So a scopeless caller holding a board role names the tenant it acts in.
 *
 * Reproduced against the pre-fix routers before changing them, with a
 * `{ userId, role: 'manager' }` token carrying no companyId:
 *
 *   GET  /board-resolutions?companyId=spacetime-industries
 *        -> find('BoardResolution', { companyId: 'spacetime-industries' })
 *   GET  /board-members?companyId=…    -> find('BoardMember',  { … })
 *   GET  /board-meetings?companyId=…   -> find('BoardMeeting', { … })
 *   POST /board-resolutions { companyId: 'spacetime-industries', title: … }
 *        -> create('BoardResolution', { companyId: 'spacetime-industries' })
 *   POST /board-members     -> same
 *   POST /board-meetings    -> same
 *
 * So: read another company's governance records, and plant a director, a
 * meeting, or a resolution inside it. The write half is the serious one — a
 * planted BoardMember is a fabricated director of record, and a planted
 * BoardResolution is a fabricated governance decision. Neither is a data leak;
 * both are forgery of corporate records.
 *
 * THE POSTs HAD A LATENT SECOND BUG ON THE SAME LINE
 *
 * All three did `{ ...req.body, companyId }`. The spread is evaluated first, so
 * the explicit key wins and `companyId` itself ended up correct — by key order
 * alone. Any reordering, or a body carrying one of the five OTHER spellings
 * resourceCompanyId reads (`company_id`, `ownerCompany`, `ownerCompanyId`,
 * `ParentCompanyID`, `parentCompanyId`), left a second tenancy field on the row
 * that the read side honours. stripTenancyFields removes all six, so
 * correctness stops depending on where a key sits in an object literal.
 */

/**
 * Resolve the caller's company scope for a list or create, or send a 403.
 *
 * REFUSES rather than falling back — the behavioural change from the old
 * `if (!companyId) return 400`. It must be a refusal, not a 400, because:
 *
 *   - 400 says "your request was malformed". It was not: it was well-formed and
 *     unauthorised. A client told to supply a companyId will supply one, which
 *     is precisely how the override gets exercised.
 *   - resolveTargetCompanyId returns null only when the caller genuinely has no
 *     usable scope, so there is nothing left to be malformed about.
 *
 * @returns {string|null} the company to act in, or null once a 403 was sent
 */
const requireBoardScope = (req, res) => {
  const companyId = resolveTargetCompanyId(req);
  if (!companyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return null;
  }
  return companyId;
};

/**
 * Resolve a record by id and confirm the caller's company owns it.
 *
 * The pre-fetch and the subsequent write cannot disagree about which row they
 * mean: `findById`, `findByIdAndUpdate` and `findByIdAndDelete` all route
 * through `databaseAdapter._resolveById`, which tries `_id`, then `row_id`,
 * then the model's business-id field in that order. So a null here genuinely
 * means the write would also have found nothing — the miss-then-hit hazard
 * #1202 explored does not apply to this adapter path.
 *
 * Returns the record when access is allowed, or null once a 403/404 has
 * already been sent.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {string} modelName - the databaseAdapter model name
 * @param {string} noun - how to name the record in a 404 ('Resolution', ...)
 * @returns {Promise<Object|null>}
 */
const resolveOwnedBoardRecord = async (req, res, modelName, noun) => {
  const record = await databaseAdapter.findById(modelName, req.params.id);

  if (!record) {
    res.status(404).json({ message: `${noun} not found` });
    return null;
  }

  // Platform roles pass; everyone else must match the record's company, and a
  // record whose tenancy cannot be determined under any #970 alias is denied
  // rather than allowed. assertCompanyOwnership sends its own 403.
  if (!assertCompanyOwnership(req, res, record)) {
    return null;
  }

  return record;
};

/**
 * Build a `PUT /:id` handler that authorises before writing and refuses to
 * retenant the record.
 *
 * Two separate problems, fixed together because they sit on the same line:
 *
 *   1. #1057's gap — no ownership check at all before findByIdAndUpdate.
 *   2. `req.body` was spread into the update unscrubbed, so even a caller who
 *      legitimately owns the record could rewrite its `companyId` and MOVE it
 *      into their own company. Fixing only (1) would leave (2) live, and (2)
 *      is the worse of the two: reassignment is self-legitimising, because
 *      afterwards every ownership comparison agrees the attacker owns it.
 *      That is the #1161/#1162/#1168/#1140/#1145/#894/#1021/#1102/#1207 shape,
 *      and it recurs precisely because an ownership check added immediately
 *      above the write makes the handler read as finished.
 *
 * stripTenancyFields removes the whole COMPANY_ID_ALIASES list rather than just
 * `companyId`, because resourceCompanyId READS any of those spellings — so
 * writing any one of them is enough to retenant a row. Platform roles keep the
 * ability to move a record deliberately.
 */
const makeBoardUpdateHandler = (modelName, noun, activity) => async (req, res) => {
  try {
    const existing = await resolveOwnedBoardRecord(req, res, modelName, noun);
    if (!existing) return;

    const updated = await databaseAdapter.findByIdAndUpdate(
      modelName,
      req.params.id,
      stripTenancyFields(req.body, req.user),
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ message: `${noun} not found` });
    }

    // Issue #2229: log AFTER a successful update, on the success path only.
    // `activity` is optional so callers that do not opt in are unaffected.
    if (activity && activity.type) {
      const label = boardRecordLabel(updated) || boardRecordLabel(existing);
      await logActivityFromReq(req, {
        activityType: activity.type,
        changesMade: `${activity.updatedVerb || 'Updated'} ${noun.toLowerCase()} ${label}`.trim(),
        relatedObjects: [updated._id || updated.id || existing._id || existing.id].filter(Boolean),
      });
    }

    res.status(200).json(updated);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Build a `DELETE /:id` handler that authorises before deleting.
 *
 * Destructive and unrecoverable: a board resolution is the record of a
 * governance decision, so a cross-tenant delete destroys the audit trail of a
 * decision that legally happened. Worth stating because an ownership gap on a
 * DELETE reads as the same severity as one on a GET in an issue list, and is
 * not.
 */
const makeBoardDeleteHandler = (modelName, noun, pastTense = 'deleted', activity) => async (req, res) => {
  try {
    const existing = await resolveOwnedBoardRecord(req, res, modelName, noun);
    if (!existing) return;

    const deleted = await databaseAdapter.findByIdAndDelete(modelName, req.params.id);

    if (!deleted) {
      return res.status(404).json({ message: `${noun} not found` });
    }

    // Issue #2229: log AFTER a successful delete, on the success path only. The
    // label comes from the record resolved above (known shape), since the
    // delete result shape varies. `activity` is optional.
    if (activity && activity.type) {
      await logActivityFromReq(req, {
        activityType: activity.type,
        changesMade: `${activity.deletedVerb || 'Deleted'} ${noun.toLowerCase()} ${boardRecordLabel(existing)}`.trim(),
        relatedObjects: [existing._id || existing.id].filter(Boolean),
      });
    }

    // `pastTense` exists only to preserve each route's existing success string
    // verbatim — board members answered "removed successfully" while the other
    // two said "deleted successfully". A security fix should not quietly change
    // a response body a client may be matching on; that is how an ownership fix
    // acquires a bug report that has nothing to do with ownership.
    res.status(200).json({ message: `${noun} ${pastTense} successfully` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  resolveOwnedBoardRecord,
  makeBoardUpdateHandler,
  makeBoardDeleteHandler,
  // Issue #1203: exported so the three routers' GET / and POST / handlers
  // share one definition of "which company am I acting in", the same way
  // #1057 made their PUT and DELETE share one. The six copies of
  // `req.user?.companyId || req.query.companyId` were the drift; one helper is
  // the fix.
  requireBoardScope,
};
