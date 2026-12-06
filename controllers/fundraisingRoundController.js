/**
 * FundraisingRound Controller
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 *
 * Handles CRUD operations for fundraising rounds using DatabaseAdapter
 * for ZeroDB migration support
 */

const databaseAdapter = require('../services/databaseAdapter');

const {
  resolveTargetCompanyId,
  assertCompanyOwnership,
  stripTenancyFields,
} = require('../middleware/companyScope');
// Issue #2229: emit an activity-log record after each successful mutation so
// the GET /activities audit trail populates. logActivityFromReq never throws
// and returns null on failure, so it cannot break the mutation it records.
const { logActivityFromReq } = require('../services/activityLogService');

// Round name under any of the spellings the API has accepted over time, for a
// human-readable changesMade string. Falls back to the record id.
const roundLabel = (round) =>
  (round && (round.RoundName || round.roundName || round.name))
  || (round && (round._id || round.id))
  || '';
/**
 * Create a new fundraising round
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
/**
 * Issue #939: resolve a round and confirm it belongs to the caller's company.
 *
 * getFundraisingRoundById/updateFundraisingRound/deleteFundraisingRound had no
 * tenancy check, and the update and delete did not even FETCH the round — they
 * went straight to findByIdAndUpdate/findByIdAndDelete on the route param. A
 * fundraising round carries the raise amount, valuation and close date, so a
 * cross-tenant write rewrites the terms of another company's round.
 *
 * Returns the round when access is allowed; otherwise the response has already
 * been sent (404 absent, 403 cross-company) and the caller must return.
 */
const resolveOwnedRound = async (req, res) => {
  const round = await databaseAdapter.findById('FundraisingRound', req.params.id);
  if (!round) {
    res.status(404).json({ message: 'Fundraising round not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, round)) return null;
  return round;
};

exports.createFundraisingRound = async (req, res) => {
  try {
    // Issue #1203: `req.user?.companyId || req.body.companyId` let a caller
    // with no company scope NAME one, planting a round on another company's
    // books. The same expression has been fixed under #894/#1065/#1043/#1138.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    req.body.companyId = companyId;
    const savedRound = await databaseAdapter.create('FundraisingRound', req.body);
    // Issue #2229: log AFTER the write, on the success path only.
    await logActivityFromReq(req, {
      activityType: 'FundraisingRoundUpdate',
      changesMade: `Created fundraising round ${roundLabel(savedRound)}`.trim(),
      relatedObjects: [savedRound && (savedRound._id || savedRound.id)].filter(Boolean),
    });
    res.status(201).json(savedRound);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get all fundraising rounds
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getFundraisingRounds = async (req, res) => {
  try {
    const query = {};
    // Scope by companyId: prefer explicit query param, fall back to the
    // authenticated user's companyId so users only see their own data.
    // A falsy companyId must mean "return nothing" — leaving it off the query
    // produced an unconstrained read across every company (see #834).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json([]);
    query.companyId = companyId;
    const rounds = await databaseAdapter.find('FundraisingRound', query, {});
    res.status(200).json(rounds);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get fundraising round by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getFundraisingRoundById = async (req, res) => {
  try {
    const round = await resolveOwnedRound(req, res);
    if (!round) return undefined;
    res.status(200).json(round);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update fundraising round by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateFundraisingRound = async (req, res) => {
  try {
    // Issue #939: authorize before writing — this previously wrote by raw
    // route param with no fetch at all.
    if (!(await resolveOwnedRound(req, res))) return undefined;

    // #1170's shape: the ownership check answers "may this caller edit this
    // round?", not "may they change which company owns it?".
    const round = await databaseAdapter.findByIdAndUpdate(
      'FundraisingRound',
      req.params.id,
      stripTenancyFields(req.body, req.user),
      { new: true }
    );
    if (!round) {
      return res.status(404).json({ message: 'Fundraising round not found' });
    }
    // Issue #2229: log AFTER the write, on the success path only.
    await logActivityFromReq(req, {
      activityType: 'FundraisingRoundUpdate',
      changesMade: `Updated fundraising round ${roundLabel(round)}`.trim(),
      relatedObjects: [round && (round._id || round.id)].filter(Boolean),
    });
    res.status(200).json(round);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete fundraising round by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteFundraisingRound = async (req, res) => {
  try {
    // Issue #939: authorize before an irreversible delete.
    const owned = await resolveOwnedRound(req, res);
    if (!owned) return undefined;

    const round = await databaseAdapter.findByIdAndDelete('FundraisingRound', req.params.id);
    if (!round) {
      return res.status(404).json({ message: 'Fundraising round not found' });
    }
    // Issue #2229: log AFTER the delete, on the success path only. The deleted
    // round's label is taken from the record resolved above, whose shape is
    // known, rather than from the delete result.
    await logActivityFromReq(req, {
      activityType: 'FundraisingRoundUpdate',
      changesMade: `Deleted fundraising round ${roundLabel(owned)}`.trim(),
      relatedObjects: [owned && (owned._id || owned.id)].filter(Boolean),
    });
    res.status(200).json({ message: 'Fundraising round deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
