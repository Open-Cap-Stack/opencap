/**
 * SPV Timeline Controller
 * Issue #269: SPV Document & Timeline Backend Endpoints
 *
 * Endpoint for listing timeline events for a specific SPV.
 */

const SPVTimeline = require('../models/SPVTimeline');
const SPV = require('../models/SPV');

// Issue #915: verifySPVOwnership is imported from middleware/spvAccessMiddleware
// rather than defined here. This file carried its own copy whose company
// comparison was skipped entirely for `role === 'admin'` — and `admin` is
// company-scoped since #1007/#1008, so any company's own admin reached every
// other company's SPVs. Three controllers each had a copy (two byte-identical),
// which is the #984 shape: one definition now, so the next correction reaches
// all three.
const { verifySPVOwnership } = require('../middleware/spvAccessMiddleware');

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

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    // Parse and clamp limit
    let limit = parseInt(req.query.limit, 10);
    if (isNaN(limit) || limit < 1) limit = 50;
    if (limit > 200) limit = 200;

    const companyId = req.user?.companyId;
    const filter = companyId ? { companyId } : {};

    const events = await SPVTimeline.findBySPV(spvId, { limit });

    // Apply companyId filter if present
    const filtered = companyId
      ? events.filter(e => e.companyId === companyId)
      : events;

    res.status(200).json({ events: filtered });
  } catch (error) {
    res.status(500).json({ message: 'Failed to list timeline events', error: error.message });
  }
};
