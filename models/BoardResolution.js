/**
 * BoardResolution Model
 *
 * Issue #1539: a vote cast on a board resolution is silently lost when two
 * directors vote at once.
 *
 * ## Why this model file exists at all
 *
 * `routes/v1/boardResolutionRoutes.js` has always gone straight to
 * `databaseAdapter.create('BoardResolution', ...)` with no model file behind
 * the name. That is fine for whole-record CRUD and NOT fine for a vote, which
 * needs `ZeroDBModel`'s optimistic locking (`__v` / `expectedVersion`) — the
 * adapter has no version mechanism at all and never writes `__v`.
 *
 * ## THE TABLE NAME IS DELIBERATELY SINGULAR — DO NOT "FIX" IT
 *
 * `databaseAdapter._modelToTableName` has no map entry for `BoardResolution`,
 * so it falls through to a conversion algorithm that inserts underscores but
 * DOES NOT PLURALISE, yielding `board_resolution`. That is #1023's bug, and
 * every board resolution ever written by this platform lives in that singular
 * table because the routes write exclusively through the adapter.
 *
 * So declaring this model against the PLURAL spelling — the one that looks
 * correct next to `board_approvals`, `share_classes` and every other table
 * here — would point at a DIFFERENT, EMPTY table. The vote endpoint would
 * appear to work perfectly on rows it created itself and return "Resolution
 * not found" for every resolution a real company actually has. That failure is
 * invisible in any test that creates its own fixture, which is why
 * `tests/unit/models/boardResolutionVoteRace.test.js` asserts the adapter's
 * resolved name and this model's name are the same string.
 *
 * DO NOT WRITE A SECOND MODEL-DECLARATION CALL IN THIS FILE, not even inside a
 * comment as a cautionary example. TWO separate guards —
 * `tests/security/modelTableNameConsistency.test.js` and
 * `tests/unit/services/tableNameDriftGuard.test.js` — recover each model's
 * table by regex-matching the FIRST such call in the source, and the second
 * one's capture class accepts any character. So a quoted example in prose is
 * read as the real declaration and reported as drift.
 *
 * Both guards did exactly that while this file was being written, and both were
 * right to complain: the file genuinely did contain a declaration-shaped string
 * that disagreed with the real one. That is why the table name appears exactly
 * once below, and why this paragraph describes the hazard instead of
 * demonstrating it.
 *
 * Correcting the plural belongs to #1023's table-name work together with a
 * migration of the existing rows. Changing it here alone would strand the data.
 *
 * ## Why votes are stored per voter and the tallies are derived
 *
 * The live race is a read-then-write of absolute counters: the client reads
 * `votesFor: 3`, computes 4, and PUTs 4. Two directors both PUT 4 and one vote
 * is gone, with both callers told they succeeded.
 *
 * Version-guarding that PUT is not sufficient, and this is the step the sibling
 * issues keep re-deriving:
 *
 *   - `guardedTransition` (refuse the loser) is WRONG here. It is right for a
 *     state machine where exactly one caller should win — executing a SAFE
 *     conversion. When two directors vote, both votes are legitimate and both
 *     must survive, so refusing one is a politer bug, not a fix (#1361).
 *
 *   - `guardedMerge` (loser re-reads and re-applies) is right — but only if
 *     replaying the change against newer data is MEANINGFUL. `votesFor + 1` is
 *     a blind delta: replaying it against a row that already includes the
 *     winner's increment double-counts. `set this director's vote` is keyed on
 *     the voter and therefore idempotent and order-independent, so replaying it
 *     is exactly correct.
 *
 * Hence `votes[]` keyed on `voterId`, with the three tallies recomputed from
 * that array on every attempt. Deriving tallies from an array that itself
 * raced would be strictly worse than the honest race — the counters would
 * faithfully summarise a list that had already lost an entry, giving a record
 * that is internally consistent and externally wrong (#1361's exact note).
 *
 * ## Known residual: the very first vote on a never-voted resolution
 *
 * #1550 made `updateOne`'s locking fail CLOSED on versionless rows, but it
 * heals a row on its FIRST guarded write rather than retroactively. Every
 * existing `board_resolution` row is versionless (the adapter never sets
 * `__v`), so for each resolution the first-ever pair of simultaneous votes can
 * still collide; every vote after that on the same resolution is protected.
 * That window is #1550's documented limit and only a backfill migration closes
 * it. It is recorded here rather than left for the next reader to discover,
 * because a comment claiming full protection would be the #847/#1002 shape this
 * codebase has paid for repeatedly.
 */

const { createModel } = require('./base/ZeroDBModel');
const { guardedMerge } = require('./base/guardedTransition');
const { v4: uuidv4 } = require('uuid');

const VOTE_TYPES = ['for', 'against', 'abstain'];

const RESOLUTION_STATUS = ['pending', 'passed', 'failed', 'withdrawn'];

const boardResolutionSchema = {
  _id: { type: 'string' },
  resolutionId: { type: 'string' },
  companyId: { type: 'string', required: true },

  title: { type: 'string', required: true },
  description: { type: 'string' },
  resolutionType: { type: 'string' },
  resolutionDate: { type: 'date' },
  status: { type: 'string', enum: RESOLUTION_STATUS, default: 'pending' },

  // The authoritative record of who voted and how. The tallies below are
  // DERIVED from this array and must never be written independently of it.
  votes: { type: 'array', default: [] },

  votesFor: { type: 'number', default: 0, min: 0 },
  votesAgainst: { type: 'number', default: 0, min: 0 },

  // Both spellings are maintained on purpose. The backend's POST handler has
  // always written `votesAbstained`; opencap-frontend (PR #421) reads and
  // writes `votesAbstain`. So an abstention currently never round-trips —
  // recorded under one name, read under the other, displayed as zero. Writing
  // both means the existing UI shows abstentions without needing a coordinated
  // frontend release, and neither name silently becomes stale.
  votesAbstained: { type: 'number', default: 0, min: 0 },
  votesAbstain: { type: 'number', default: 0, min: 0 },

  createdBy: { type: 'string' },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' }
};

// See the header: `board_resolution` is SINGULAR deliberately. It is the table
// the adapter's #1023 fallback already resolves to, and therefore the table
// every existing resolution is in.
const baseModel = createModel('board_resolution', boardResolutionSchema);

/**
 * Recompute the three tallies from the authoritative votes array.
 *
 * Kept as one function so there is a single definition of how a tally relates
 * to the array it summarises — the drift this codebase keeps paying for is the
 * same derivation written out at several call sites and then corrected at only
 * some of them.
 */
const tallyVotes = (votes = []) => {
  const count = (kind) => votes.filter((v) => v && v.vote === kind).length;
  const abstained = count('abstain');
  return {
    votesFor: count('for'),
    votesAgainst: count('against'),
    votesAbstained: abstained,
    votesAbstain: abstained
  };
};

const BoardResolution = {
  ...baseModel,

  VOTE_TYPES,
  RESOLUTION_STATUS,
  tallyVotes,

  async create(data = {}) {
    const resolutionId = data.resolutionId || `RES-${uuidv4().split('-')[0].toUpperCase()}`;
    const votes = Array.isArray(data.votes) ? data.votes : [];

    return baseModel.create({
      ...data,
      _id: data._id || uuidv4(),
      resolutionId,
      status: data.status || 'pending',
      votes,
      ...tallyVotes(votes),
      createdAt: data.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  },

  /**
   * Record one director's vote on a resolution without losing concurrent votes.
   *
   * The whole point is that this is an UPSERT KEYED ON THE VOTER, not an
   * increment — see the header for why that distinction is what makes the
   * retry sound. A director who votes twice replaces their own entry; a
   * director voting at the same time as another director does not touch theirs.
   *
   * @param {string} resolutionId - business id of the resolution
   * @param {Object} voteData
   * @param {string} voteData.voterId - who is voting (required; the merge key)
   * @param {string} voteData.vote    - one of VOTE_TYPES
   * @param {string} [voteData.voterName]
   * @param {Object} [scope] - extra exact-key constraints ANDed into the write
   *   filter. Issue #2173: the route passes the resolved row's tenancy field,
   *   because `{ resolutionId }` alone is not tenant-scoped — POST honours a
   *   client-supplied resolutionId and ZeroDB substring-matches string
   *   filters, so `RES-1` also matches another company's `RES-1ABCDEF0`.
   * @returns {Promise<Object>} the resolution after the vote
   */
  async recordResolutionVote(resolutionId, voteData = {}, scope = {}) {
    // Validated before touching the row: a malformed vote is the caller's
    // error regardless of what the record looks like.
    if (!voteData.voterId) {
      throw new Error('voterId is required to record a vote');
    }
    if (!VOTE_TYPES.includes(voteData.vote)) {
      throw new Error(`Invalid vote. Must be one of: ${VOTE_TYPES.join(', ')}`);
    }

    return guardedMerge({
      model: baseModel,
      filter: { ...scope, resolutionId },
      notFoundMessage: 'Resolution not found',

      // Re-checked on every attempt, so a resolution withdrawn by a concurrent
      // caller mid-retry is refused rather than written.
      precondition: (resolution) => (
        resolution.status === 'withdrawn'
          ? 'Cannot vote on a withdrawn resolution'
          : null
      ),

      // Everything written is recomputed from the FRESHLY READ row, never from
      // a snapshot captured before the call. That is the `guardedMerge`
      // contract and it is what keeps the tallies consistent with the array
      // they summarise even on a second or third attempt.
      merge: (resolution) => {
        const votes = [...(resolution.votes || [])];
        const i = votes.findIndex((v) => v && v.voterId === voteData.voterId);

        const entry = {
          voterId: voteData.voterId,
          vote: voteData.vote,
          ...(voteData.voterName ? { voterName: voteData.voterName } : {}),
          votedAt: new Date().toISOString()
        };

        if (i >= 0) {
          votes[i] = { ...votes[i], ...entry };
        } else {
          votes.push(entry);
        }

        return {
          votes,
          ...tallyVotes(votes),
          updatedAt: new Date().toISOString()
        };
      }
    });
  }
};

module.exports = BoardResolution;
module.exports.VOTE_TYPES = VOTE_TYPES;
module.exports.RESOLUTION_STATUS = RESOLUTION_STATUS;
