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
 */

const databaseAdapter = require('../services/databaseAdapter');
const {
  assertCompanyOwnership,
  stripTenancyFields,
} = require('./companyScope');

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
const makeBoardUpdateHandler = (modelName, noun) => async (req, res) => {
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
const makeBoardDeleteHandler = (modelName, noun, pastTense = 'deleted') => async (req, res) => {
  try {
    const existing = await resolveOwnedBoardRecord(req, res, modelName, noun);
    if (!existing) return;

    const deleted = await databaseAdapter.findByIdAndDelete(modelName, req.params.id);

    if (!deleted) {
      return res.status(404).json({ message: `${noun} not found` });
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
};
