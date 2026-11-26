/**
 * SPV Timeline Controller
 * Issue #269: SPV Document & Timeline Backend Endpoints
 *
 * Endpoint for listing timeline events for a specific SPV.
 */

const SPVTimeline = require('../models/SPVTimeline');
const SPV = require('../models/SPV');

// Issue #915: the SPV access rules live in middleware/spvAccessMiddleware
// rather than here. This file carried its own `verifySPVOwnership` whose
// company comparison was skipped entirely for `role === 'admin'` — and `admin`
// is company-scoped since #1007/#1008, so any company's own admin reached every
// other company's SPVs. Three controllers each had a copy (two byte-identical),
// which is the #984 shape: one definition now, so the next correction reaches
// all three.
//
// Issue #892: this handler now calls resolveSPVForLPOrStaff, which wraps
// verifySPVOwnership for staff and takes the LP-membership path for a proved
// LP. It also returns the row filter, so the access decision and the row
// narrowing cannot drift apart — they were two separate bugs here.
const {
  resolveSPVForLPOrStaff,
  applyCompanyFilter,
} = require('../middleware/spvAccessMiddleware');

/**
 * GET /api/v1/spv/:id/timeline
 * List timeline events for a given SPV, sorted by createdAt desc.
 * Supports ?limit=N query param (default 50, max 200).
 */
exports.listEvents = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // Issue #892: an LP proved by requireLPMembership is authorised by that
    // membership, not by a company match against the SPONSOR's company — which
    // no LP has.
    const { filter, error } = await resolveSPVForLPOrStaff(req, res, spvId);
    if (error) return;

    // Parse and clamp limit
    let limit = parseInt(req.query.limit, 10);
    if (isNaN(limit) || limit < 1) limit = 50;
    if (limit > 200) limit = 200;

    const events = await SPVTimeline.findBySPV(spvId, { limit });

    // Issue #892: this post-filter is why fixing the 403 alone was not enough.
    // It previously compared each row to `req.user.companyId`, so an LP (no
    // companyId) and a super_admin (a DIFFERENT companyId from the sponsor's)
    // both had every event dropped — a 200 with an empty array, reading as
    // "nothing has happened in this SPV". applyCompanyFilter treats an empty
    // filter as "no further narrowing", never as "match companyId === undefined".
    const filtered = applyCompanyFilter(events, filter);

    res.status(200).json({ events: filtered });
  } catch (error) {
    res.status(500).json({ message: 'Failed to list timeline events', error: error.message });
  }
};
