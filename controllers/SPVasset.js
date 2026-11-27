/**
 * SPV Asset Management API Controller
 * Feature: OCAE-212: Implement SPV Asset Management API
 * Updated: ZeroDB Migration - Uses SPVAsset model directly
 */
const SPVAsset = require('../models/SPVasset');
const SPV = require('../models/SPV');
// Issue #1805: ZeroDB returns numeric fields as STRINGS for real rows (#1220),
// so `+` CONCATENATES asset values. Shared helper, not a private copy — see
// utils/numericField.js's docblock and #1799's ratchet.
const { numericField } = require('../utils/numericField');
const {
  assertCompanyOwnership,
  resolveTargetCompanyId,
  stripTenancyFields,
  // Issue #912: getAssetTypeValuation aggregates across many rows owned by many
  // tenants, so there is no single resource to hand assertCompanyOwnership. It
  // scopes its query instead, and needs the platform-tier predicate directly to
  // decide who still gets the cross-company view.
  isPlatformRole
} = require('../middleware/companyScope');

/**
 * Helper function to validate ID format (UUID or row_id)
 * @param {string} id - The ID to validate
 * @returns {boolean} - True if the ID is valid, false otherwise
 */
const isValidId = (id) => {
  if (!id || typeof id !== 'string') return false;
  // UUID format or numeric row_id
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(id) || /^\d+$/.test(id) || /^[A-Za-z0-9\-_]+$/.test(id);
};

/**
 * Create a new SPV Asset
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createSPVAsset = async (req, res) => {
  try {
    const { AssetID, SPVID, Type, Value, Description, AcquisitionDate } = req.body;

    if (!SPVID || !Type || !Value || !Description || !AcquisitionDate) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    // Issue #912's secondary finding: this read
    // `req.user?.companyId || req.body.companyId` — a client-supplied fallback
    // on a create path, the #834/#950/#988/#989 shape. Here it is worse than a
    // plain override: the three protected endpoints in this file check this
    // very field via assertCompanyOwnership, so an asset written with an
    // attacker-named companyId then SATISFIES that check. The row legitimises
    // itself and no later refusal ever fires.
    //
    // resolveTargetCompanyId is the shared answer: platform roles may name a
    // target company (how an operator legitimately creates on a tenant's
    // behalf), every other role is pinned to their JWT. Matches getSPVAssets
    // directly above, which already used it after #858.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    const assetData = {
      AssetID, // Will be auto-generated if not provided
      SPVID,
      Type,
      Value,
      Description,
      AcquisitionDate,
      companyId,
    };

    const savedAsset = await SPVAsset.create(assetData);
    res.status(201).json(savedAsset);
  } catch (error) {
    console.error('Error creating SPV Asset:', error);
    res.status(500).json({ message: 'Failed to create SPVAsset', error: error.message });
  }
};

/**
 * Get all SPV Assets
 * @route GET /api/spvassets
 * @access Private (requires valid JWT)
 */
exports.getSPVAssets = async (req, res) => {
  try {
    const query = {};
    // A falsy companyId must mean "return nothing" — leaving it off the query
    // returned every company's SPV assets (#858).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json([]);
    query.companyId = companyId;
    const assets = await SPVAsset.find(query);
    res.status(200).json({ spvassets: assets || [] });
  } catch (error) {
    console.error('Error retrieving SPV Assets:', error);
    res.status(500).json({ message: 'Failed to retrieve SPVAssets', error: error.message });
  }
};

/**
 * Get a specific SPV Asset by ID
 * @route GET /api/spvassets/:id
 * @access Private (requires valid JWT)
 */
exports.getSPVAssetById = async (req, res) => {
  try {
    const assetId = req.params.id;

    if (!isValidId(assetId)) {
      return res.status(400).json({ message: 'Invalid SPV Asset ID format' });
    }

    // Try finding by AssetID first, then by row_id
    let asset = await SPVAsset.findByAssetID(assetId);
    if (!asset) {
      asset = await SPVAsset.findById(assetId);
    }

    if (!assertCompanyOwnership(req, res, asset)) return;

    return res.status(200).json(asset);
  } catch (error) {
    console.error('Error in getSPVAssetById:', error);
    res.status(500).json({ message: 'Failed to retrieve SPV Asset', error: error.message });
  }
};

/**
 * Get assets by SPV ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAssetsBySPVId = async (req, res) => {
  try {
    // Format spvId to uppercase for consistent querying
    const spvId = req.params.spvId ? req.params.spvId.trim().toUpperCase() : null;

    if (!spvId) {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // Issue #912: the SPV was fetched only to confirm it EXISTS; nothing asked
    // whether it belongs to the caller's company, so every asset of any SPVID
    // named was returned. The lookup was already here — only the check was
    // missing, which is why this reads as a one-line fix.
    //
    // Checked against the SPV rather than the assets: the SPV is the thing the
    // caller named, and refusing before SPVAsset.findBySPVID means the assets
    // are never read at all. Filtering them afterwards would have fetched
    // another tenant's rows first. assertCompanyOwnership reads the SPV's
    // ParentCompanyID via COMPANY_ID_ALIASES, denies indeterminable tenancy
    // (#970), and lets the platform tier through.
    const spv = await SPV.findOne({ SPVID: spvId });
    if (!assertCompanyOwnership(req, res, spv)) return;

    // Get all assets for this SPV
    const assets = await SPVAsset.findBySPVID(spvId);

    if (!assets || assets.length === 0) {
      return res.status(404).json({ message: 'No assets found for this SPV' });
    }

    res.status(200).json({ assets });
  } catch (error) {
    console.error('Error retrieving assets by SPV ID:', error);
    res.status(500).json({ message: 'Failed to retrieve assets', error: error.message });
  }
};

/**
 * Calculate total valuation for a specific SPV
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getSPVValuation = async (req, res) => {
  try {
    // Format spvId to uppercase for consistent querying
    const spvId = req.params.spvId ? req.params.spvId.trim().toUpperCase() : null;

    if (!spvId) {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // Issue #912: same gap as getAssetsBySPVId above — existence was confirmed,
    // ownership never was, so the total valuation of any SPVID could be read.
    // The refusal lands before getTotalValueBySPVID because the response here
    // is a DERIVED number: computing the aggregate and then withholding it has
    // still read every one of the victim's asset rows.
    const spv = await SPV.findOne({ SPVID: spvId });
    if (!assertCompanyOwnership(req, res, spv)) return;

    // Get total value using model method
    const totalValuation = await SPVAsset.getTotalValueBySPVID(spvId);
    const assets = await SPVAsset.findBySPVID(spvId);

    if (!assets || assets.length === 0) {
      return res.status(404).json({ message: 'No assets found for this SPV' });
    }

    res.status(200).json({
      spvId: spvId,
      totalValuation: totalValuation,
      assetCount: assets.length
    });
  } catch (error) {
    console.error('Error calculating SPV valuation:', error);
    res.status(500).json({ message: 'Failed to calculate SPV valuation', error: error.message });
  }
};

/**
 * Calculate total valuation by asset type
 * @route GET /api/spvassets/valuation/type/:type
 * @access Private (requires valid JWT)
 */
exports.getAssetTypeValuation = async (req, res) => {
  try {
    const type = req.params.type || req.query.type;

    if (!type) {
      return res.status(400).json({ message: 'Asset type is required' });
    }

    // Issue #912, the headline finding. This endpoint is not keyed by an SPV at
    // all, so unlike its two siblings it required no targeting, enumeration or
    // guessing: any authenticated caller got a financial aggregate spanning
    // EVERY company's assets of a type, broken down per spvId. A cross-tenant
    // leak by default rather than by mistake.
    //
    // There is no resource to hand assertCompanyOwnership here — the result is
    // an aggregate over many rows owned by many tenants — so the fix is to
    // scope the QUERY. SPVAsset.findByType takes no company filter, so this
    // goes through the base find with an explicit companyId, mirroring
    // getSPVAssets's post-#858 shape in this same file.
    //
    // Scoped at the query and not by filtering the result: a cross-tenant read
    // that is narrowed afterwards has still read every company's rows, and for
    // an aggregate the response is a derived number, so a filtered result and a
    // scoped query are indistinguishable from the response alone.
    //
    // A scopeless caller is refused rather than passed through: an undefined
    // filter value serialises away and matches every tenant (#1033), which
    // would reinstate exactly the leak being closed.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // A platform role keeps the cross-company aggregate — inspecting the whole
    // platform is a legitimate operator action, and narrowing it would remove a
    // path that tier relies on. Every other role gets the scoped query.
    const assets = isPlatformRole(req.user?.role)
      ? await SPVAsset.findByType(type)
      : await SPVAsset.find({ Type: type, companyId });

    if (!assets || assets.length === 0) {
      return res.status(404).json({ message: `No assets found for type: ${type}` });
    }

    // Group by SPV and calculate totals
    const spvGroups = {};
    for (const asset of assets) {
      const spvId = asset.SPVID;
      if (!spvGroups[spvId]) {
        spvGroups[spvId] = { totalValue: 0, count: 0 };
      }
      // Issue #1805: `+` on a string Value concatenates — "1000000" +
      // "4000000" gave "010000004000000" rather than 5000000. The per-SPV
      // group total is the more directly visible half of this: it is what an
      // LP sees for their own vehicle.
      spvGroups[spvId].totalValue += numericField(asset.Value);
      spvGroups[spvId].count += 1;
    }

    // Create response data
    const responseData = {
      assetType: type,
      totalValuation: assets.reduce((sum, asset) => sum + numericField(asset.Value), 0),
      assetCount: assets.length,
      assetBreakdown: Object.entries(spvGroups).map(([spvId, data]) => ({
        spvId,
        totalValue: data.totalValue
      }))
    };

    res.status(200).json(responseData);
  } catch (error) {
    console.error('Error calculating asset type valuation:', error);
    res.status(500).json({ message: 'Failed to calculate asset type valuation', error: error.message });
  }
};

/**
 * Update an existing SPV Asset
 * @route PUT /api/spvassets/:id
 * @access Private (requires valid JWT)
 */
exports.updateSPVAsset = async (req, res) => {
  try {
    const assetId = req.params.id;

    if (!isValidId(assetId)) {
      return res.status(400).json({ message: 'Invalid SPV Asset ID format' });
    }

    // Issue #1202: unconditional. This was
    // `if (precheck && !assertCompanyOwnership(...)) return;` — the same
    // conditional-guard bug as deleteSPVAsset below, and a SIXTH site that
    // #1202's write-up did not list, because it spells the variable `precheck`
    // rather than `existing`. That is the whole argument for the structural
    // test in tests/security/conditionalOwnershipGuard.test.js matching the
    // SHAPE (`if (<anything> && !assertCompanyOwnership`) instead of the
    // identifier: #1081 learned the same lesson when a name-based search for
    // ADMIN_ROLES missed the bare `role === 'admin'` comparisons.
    //
    // As below, the read and the write use different lookups that can
    // disagree (findByAssetID vs findOneAndUpdate on an uppercased AssetID),
    // so a miss-then-hit reached the write with no check at all — here on a
    // PUT that can rewrite an asset's Value.
    let precheck = await SPVAsset.findByAssetID(assetId);
    if (!precheck) precheck = await SPVAsset.findById(assetId);
    if (!precheck) {
      return res.status(404).json({ message: 'SPVAsset not found' });
    }
    if (!assertCompanyOwnership(req, res, precheck)) return;

    // Issue #1209: `companyId` was not in the immutable list below, so the
    // ownership check above correctly refused a FOREIGN asset and then let the
    // caller reassign one they legitimately own to another company. The guard
    // answers "may you edit this record", never "may you change which tenant
    // it belongs to". Starker here than elsewhere, because an immutable-field
    // list already existed and companyId simply was not on it.
    //
    // Uses the shared stripTenancyFields rather than `delete updates.companyId`
    // — my first version of this fix did the latter, which is the exact drift
    // the helper exists to prevent (#1148/#984). The helper strips the whole
    // COMPANY_ID_ALIASES list, because resourceCompanyId READS any of those
    // spellings, so writing any one of them is enough to retenant a row; an
    // inline `companyId` delete would have left ownerCompany and
    // ParentCompanyID writable. It also preserves the platform-role ability to
    // move a record deliberately, which an inline delete would have removed.
    const updates = stripTenancyFields(req.body, req.user);

    // Prevent updates to immutable fields
    delete updates.AssetID;
    delete updates.SPVID;
    delete updates._id;
    delete updates.row_id;

    // Validate data types
    if (updates.Value !== undefined && isNaN(Number(updates.Value))) {
      return res.status(400).json({ message: 'Invalid SPV Asset data: Value must be a number' });
    }

    // Try to find and update by AssetID first, then by row_id
    let updatedAsset = await SPVAsset.findOneAndUpdate(
      { AssetID: assetId.toUpperCase() },
      { $set: updates },
      { new: true }
    );

    if (!updatedAsset) {
      updatedAsset = await SPVAsset.findByIdAndUpdate(
        assetId,
        { $set: updates },
        { new: true }
      );
    }

    if (!updatedAsset) {
      return res.status(404).json({ message: 'SPV Asset not found' });
    }

    res.status(200).json(updatedAsset);
  } catch (error) {
    console.error('Error updating SPV Asset:', error);
    res.status(500).json({ message: 'Failed to update SPV Asset', error: error.message });
  }
};

/**
 * Delete an SPV Asset
 * @route DELETE /api/spvassets/:id
 * @access Private (requires valid JWT)
 */
exports.deleteSPVAsset = async (req, res) => {
  try {
    const assetId = req.params.id;

    if (!isValidId(assetId)) {
      return res.status(400).json({ message: 'Invalid SPV Asset ID format' });
    }

    // Issue #1202: the ownership check is now UNCONDITIONAL. It used to read
    // `if (existing && !assertCompanyOwnership(...)) return;`, which made the
    // check conditional on the pre-fetch succeeding while the delete below ran
    // regardless. Read it as a truth table rather than as English: the guard
    // fired only on `existing && NOT-owned`, so "could not find the record"
    // silently became "no authorization required" — and the delete was then
    // attempted anyway.
    //
    // That is reachable here rather than theoretical, because the read and the
    // write use DIFFERENT lookups which can disagree: the pre-fetch is
    // `findByAssetID` -> `findOne({ AssetID })`, while the delete is
    // `findOneAndDelete({ AssetID: assetId.toUpperCase() })` — a different
    // predicate AND different casing. Per #979, ZeroDB `findOne`/`find` do
    // SUBSTRING matching with no exact-match post-filter; per #978, `_id` vs
    // `row_id` mismatches make `find()` lookups miss rows other accessors
    // reach; and per #818 an unresolved id reaching a ZeroDB delete can read as
    // "match every row", which was a real data-loss incident in
    // shareClassController.
    //
    // Refusing an unresolvable id is what #970 already requires (tenancy that
    // cannot be established is denied, not assumed) and what this file's own
    // READ handlers already do. 404 rather than 403 keeps anti-enumeration
    // intact: another company's id stays indistinguishable from a nonexistent
    // one, and it is the same status this handler already returned when the
    // delete found nothing.
    let existing = await SPVAsset.findByAssetID(assetId);
    if (!existing) existing = await SPVAsset.findById(assetId);
    if (!existing) {
      return res.status(404).json({ message: 'SPVAsset not found' });
    }
    if (!assertCompanyOwnership(req, res, existing)) return;

    // Try to delete by AssetID first, then by row_id
    let deletedAsset = await SPVAsset.findOneAndDelete({ AssetID: assetId.toUpperCase() });

    if (!deletedAsset) {
      deletedAsset = await SPVAsset.findByIdAndDelete(assetId);
    }

    if (!deletedAsset) {
      return res.status(404).json({ message: 'SPVAsset not found' });
    }

    res.status(200).json({ message: 'SPVAsset deleted successfully' });
  } catch (error) {
    console.error('Error deleting SPV Asset:', error);
    res.status(500).json({ message: 'Failed to delete SPVAsset', error: error.message });
  }
};
