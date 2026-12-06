/**
 * Stakeholder Controller
 *
 * Migrated to use ZeroDB instead of MongoDB
 * Uses Stakeholder model for database operations
 * Issue #17: Migrate Stakeholder controller to ZeroDB
 */

const Stakeholder = require('../models/Stakeholder');
const { parsePagination } = require('../middleware/pagination');
const { resolveTargetCompanyId, assertCompanyOwnership } = require('../middleware/companyScope');
const logger = require('../utils/logger');
const { refuseNonScalarQueryParams } = require('../utils/queryScalars');
// Issue #2229: emit an activity-log record on each successful cap-table
// mutation so the GET /activities audit feed actually populates. The service
// never throws (returns null on failure), so a logging failure cannot break
// the mutation it records.
const { logActivityFromReq } = require('../services/activityLogService');
// Issue #1064 part 2: the delete guard. Imported as a module rather than
// inlined so the audit that FINDS orphans (#1429) and the guard that PREVENTS
// them share one definition of what references a stakeholder — if they
// disagree, the guard permits exactly the orphans the audit then reports.
const stakeholderReferenceGuard = require('../services/stakeholderReferenceGuard');
// Issue #1989: the shared answer to "how many shares does this row hold?",
// introduced by #1942 after three readers had each invented their own — one of
// which invented a field name (`equityHoldings`) that no schema declares and no
// write path sets, so every analytic it fed was structurally 0.
const { sharesHeld } = require('../utils/stakeholderShares');

// Roles permitted on GET /api/v1/stakeholders (see routes/v1/stakeholderRoutes.js)
// whose permission set is scoped to their OWN data only, per rbacMiddleware's
// rolePermissions map (role: employee -> read:own_equity, read:own_documents, ...).
// These roles must not receive the full company stakeholder roster.
const OWN_RECORD_ONLY_ROLES = new Set(['employee']);

/**
 * Capitalize the first letter of a string
 */
function capitalize(str) {
  if (!str || typeof str !== 'string') return str;
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/**
 * Convert underscore_case to Title Case (e.g., 'co_founder' -> 'Co Founder')
 */
function toTitleCase(str) {
  if (!str || typeof str !== 'string') return str;
  return str.split('_').map(word => capitalize(word)).join(' ');
}

/**
 * Normalize stakeholder display fields (capitalize type, role, status)
 */
function normalizeForDisplay(stakeholder) {
  if (!stakeholder) return stakeholder;
  const obj = typeof stakeholder.toObject === 'function' ? stakeholder.toObject() : { ...stakeholder };
  if (obj.type) obj.type = capitalize(obj.type);
  if (obj.role) obj.role = toTitleCase(obj.role);
  if (obj.status) obj.status = capitalize(obj.status);
  // Cap-table page compatibility: expose share count under legacy field names used by
  // the frontend (sharesHeld, shares, sharesOwned) alongside the canonical names.
  //
  // Issue #1989: this was `obj.totalGrantedShares || 0`, and that is a defect,
  // not merely a duplicate of the alias logic — it never had the aliases.
  // `exportController` has read four spellings since #1942, and kept them
  // deliberately because an importer or sync path may write a row carrying the
  // legacy name (#1189: the base model enforces no declared schema, so such a
  // row is storable). Measured against the shared helper:
  //
  //   { sharesHeld: 250000 }                      ->  0  (should be 250000)
  //   { currentSharesHeld: 90000 }                ->  0  (should be  90000)
  //   { shares: 1000 }                            ->  0  (should be   1000)
  //   { totalGrantedShares: '', sharesHeld: 4242 } ->  0  (should be   4242)
  //   { totalGrantedShares: 'abc' }               -> "abc" (should be 0)
  //
  // So a stakeholder carrying only a legacy spelling reported ZERO shares in
  // all four of the fields this function exists to populate — the #1942/#1533
  // information-loss shape, on the four endpoints the cap table page reads
  // (create, list, get, update). And a non-numeric value came back as the
  // literal string, because `'abc' || 0` is `'abc'`.
  //
  // `sharesHeld()` also keeps the two distinctions a naive alias chain loses: a
  // legitimately stored 0 stops the search rather than falling through to the
  // next alias ("holds zero shares" and "field absent" are different facts on a
  // cap table), and a string numeric is coerced (#1220: ZeroDB returns declared
  // numerics as strings, so `'500000'` must not be compared or summed as text).
  const issuedShares = sharesHeld(obj);
  obj.sharesHeld = issuedShares;
  obj.sharesOwned = issuedShares;
  obj.shares = issuedShares;
  obj.issuedShares = issuedShares;
  return obj;
}

/**
 * Create a new stakeholder
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createStakeholder = async (req, res) => {
  try {
    const { name, email, role } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (!email || typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ error: 'Email is required' });
    }
    if (!role || typeof role !== 'string' || !role.trim()) {
      return res.status(400).json({ error: 'Role is required' });
    }

    // Normalize enum fields for backend model validation.
    // `type` is NOT lowercased: STAKEHOLDER_TYPES mixes case-sensitive values
    // ('Individual', 'Institution') with legacy lowercase ones ('common',
    // 'preferred', ...), so forcing lowercase here made every real
    // 'Individual'/'Institution' submission fail model validation (issue
    // #822) even after #811 added those values to the enum.
    const data = { ...req.body };
    if (data.role) data.role = data.role.toLowerCase().replace(/[\s-]+/g, '_');
    if (data.status) data.status = data.status.toLowerCase();

    // Resolve target companyId: admins can specify in body, regular users get JWT enforced
    data.companyId = resolveTargetCompanyId(req);
    if (!data.companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    const stakeholder = await Stakeholder.create(data);

    // Issue #2229: record the create on the success path only.
    const createdName = stakeholder?.name || data.name;
    const createdId = stakeholder?.stakeholderId || stakeholder?.row_id || stakeholder?._id;
    await logActivityFromReq(req, {
      activityType: 'StakeholderCreated',
      changesMade: `Created stakeholder ${createdName || createdId || ''}`.trim(),
      relatedObjects: createdId ? [createdId] : [],
    });

    res.status(201).json(normalizeForDisplay(stakeholder));
  } catch (error) {
    logger.error('Error creating stakeholder', { error: error.message });
    const isValidation = error.message && (
      error.message.includes('Invalid') ||
      error.message.includes('required') ||
      error.message.includes('must be')
    );
    return res.status(isValidation ? 400 : 500).json({
      message: error.message || 'Error creating stakeholder',
      error: error.message
    });
  }
};

/**
 * Get all stakeholders
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAllStakeholders = async (req, res) => {
  try {
    // Build filter from query params
    const filter = {};

    // Issue #948: this previously read
    //     req.query.companyId || req.user?.companyId
    // and the comment claimed it stopped cross-company leaks. It did the
    // opposite: the CLIENT-SUPPLIED value took precedence with no role check,
    // so any caller the route gate admits — including `employee` and
    // `service_provider`, the lowest-privilege roles on this route — could read
    // another tenant's entire stakeholder roster (names, roles, status,
    // founders, employees, advisors, board members) by passing
    // ?companyId=<other company>. One of the most sensitive datasets here,
    // reachable by the least privileged accounts.
    //
    // resolveTargetCompanyId honours a caller-supplied companyId for admin
    // tiers only and pins everyone else to their JWT companyId. Same fix #795
    // applied to documentController and dataRoomController, and already used
    // elsewhere in this very file (see createStakeholder).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json([]);
    filter.companyId = companyId;

    // Issue #1442: Express parses `?status[$ne]=x` into an OBJECT, and these
    // filters forward req.query straight into the query. Refuse non-scalars
    // rather than stripping the operator — stripping leaves an empty object
    // behind, which constrains nothing and WIDENS the result set (#1033).
    if (refuseNonScalarQueryParams(req, res, ['projectId', 'role', 'status'])) return;

    if (req.query.projectId) {
      filter.projectId = req.query.projectId;
    }
    if (req.query.role) {
      filter.role = req.query.role.toLowerCase().replace(/[\s-]+/g, '_');
    }
    if (req.query.status) {
      filter.status = req.query.status.toLowerCase();
    }

    const { limit, skip } = parsePagination(req.query);

    // By default, exclude bulk-imported VC investor records from the cap table.
    // These are served via /investor-database instead. Use ?includeInvestors=true
    // to override (e.g. for admin views that need the full list).
    const excludeInvestors = req.query.includeInvestors !== 'true';
    let stakeholders;

    if (excludeInvestors && !filter.role) {
      // ZeroDB doesn't support $ne, and the table has ~13K investor rows that
      // bury non-investor stakeholders in pagination. Query each non-investor
      // role separately and merge results.
      const NON_INVESTOR_ROLES = ['founder', 'employee', 'advisor', 'other', 'co_founder', 'board_member', 'stakeholder'];
      const results = await Promise.all(
        NON_INVESTOR_ROLES.map(role =>
          Stakeholder.find({ ...filter, role }, { limit, skip: 0 }).catch(() => [])
        )
      );
      stakeholders = results.flat();
    } else {
      stakeholders = await Stakeholder.find(filter, { limit, skip });
      if (excludeInvestors) {
        stakeholders = stakeholders.filter(sh => {
          const role = (sh.role || '').toLowerCase();
          return role !== 'investor';
        });
      }
    }

    // Support ?excludeRole= (comma-separated) for additional filtering.
    // Filtering is done in JS because ZeroDB's $nin support is unreliable.
    if (req.query.excludeRole) {
      const excludedRoles = req.query.excludeRole
        .toLowerCase()
        .split(',')
        .map(r => r.trim().replace(/[\s-]+/g, '_'));
      stakeholders = stakeholders.filter(sh => !excludedRoles.includes(sh.role));
    }

    // Support ?search= for client-side text search across name, email, and notes.
    // Done in JS after DB fetch since ZeroDB may not support native text search.
    const search = req.query.search;
    if (search && typeof search === 'string' && search.trim()) {
      const term = search.trim().toLowerCase();
      stakeholders = stakeholders.filter(sh => {
        const name = (sh.name || '').toLowerCase();
        const email = (sh.email || '').toLowerCase();
        const notes = (sh.notes || '').toLowerCase();
        return name.includes(term) || email.includes(term) || notes.includes(term);
      });
    }

    // Row-level scoping: roles whose permissions are limited to their own data
    // (e.g. role: employee, which only grants read:own_equity) must not see
    // the full cap table — restrict to their own stakeholder record(s).
    if (OWN_RECORD_ONLY_ROLES.has(req.user?.role)) {
      const callerEmail = (req.user?.email || '').toLowerCase();
      stakeholders = callerEmail
        ? stakeholders.filter(sh => (sh.email || '').toLowerCase() === callerEmail)
        : [];
    }

    res.status(200).json(stakeholders.map(normalizeForDisplay));
  } catch (error) {
    logger.error('Error fetching stakeholders', { error: error.message });
    res.status(500).json({ error: 'Error fetching stakeholders' });
  }
};

/**
 * Get stakeholder by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getStakeholderById = async (req, res) => {
  try {
    let stakeholder = await Stakeholder.findById(req.params.id);
    if (!stakeholder) {
      stakeholder = await Stakeholder.findOne({ stakeholderId: req.params.id });
    }

    if (!stakeholder) {
      return res.status(404).json({ error: 'Stakeholder not found' });
    }

    if (!assertCompanyOwnership(req, res, stakeholder)) return;

    // Row-level scoping: roles whose permissions are limited to their own data
    // (e.g. role: employee) must not be able to fetch another stakeholder's
    // record by ID — the list endpoint already restricts these roles to their
    // own record by email; apply the same check here for the single-record read.
    if (OWN_RECORD_ONLY_ROLES.has(req.user?.role)) {
      const callerEmail = (req.user?.email || '').toLowerCase();
      const recordEmail = (stakeholder.email || '').toLowerCase();
      if (!callerEmail || recordEmail !== callerEmail) {
        return res.status(403).json({ error: 'Access denied: resource belongs to another user' });
      }
    }

    res.status(200).json({ stakeholder: normalizeForDisplay(stakeholder) });
  } catch (error) {
    logger.error('Error fetching stakeholder', { error: error.message });
    res.status(500).json({ error: 'Error fetching stakeholder' });
  }
};

/**
 * Update stakeholder by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateStakeholderById = async (req, res) => {
  try {
    // Normalize enum fields to match create path.
    // `type` is NOT lowercased — see createStakeholder's matching comment
    // (issue #822): STAKEHOLDER_TYPES mixes case-sensitive values
    // ('Individual', 'Institution') with legacy lowercase ones.
    if (req.body.role) req.body.role = req.body.role.toLowerCase().replace(/[\s-]+/g, '_');
    if (req.body.status) req.body.status = req.body.status.toLowerCase();

    // Verify ownership before update
    let existing = await Stakeholder.findById(req.params.id);
    if (!existing) {
      existing = await Stakeholder.findOne({ stakeholderId: req.params.id });
    }
    if (!existing) {
      return res.status(404).json({ error: 'Stakeholder not found' });
    }
    if (!assertCompanyOwnership(req, res, existing)) return;

    // Issue #1145: the ownership check above correctly refuses a FOREIGN
    // stakeholder, but `req.body` then went through raw — so a caller could
    // take a stakeholder they legitimately own and REASSIGN it to another
    // company, or claim one into theirs. The guard answers "may you edit this
    // record", never "may you change which tenant it belongs to", and those are
    // different questions.
    //
    // This is the same shape as #1021's updateTask, #1102's updateTrigger and
    // #894's updateEquityPlan — four occurrences today, always alongside a
    // correct ownership check, which is exactly why it survives review: the
    // visible guard stops the reader.
    //
    // Note BOTH update paths needed it. The fallback by stakeholderId is not a
    // duplicate of the first — it runs when findByIdAndUpdate misses — so
    // stripping only the first would leave the hole reachable by the same
    // request. Same two-path trap as #1086's investorId/stakeholderId lookups.
    //
    // Stripped rather than validated: there is no legitimate reason for this
    // endpoint to move a stakeholder between companies, and a field that cannot
    // be set cannot be set wrongly.
    const updates = { ...req.body };
    delete updates.companyId;
    delete updates._id;
    delete updates.row_id;
    delete updates.stakeholderId;
    // Server-owned discriminator of the shared `stakeholders` table: setting
    // `_type: 'investor'` would turn this row into an investor for both models.
    delete updates._type;

    let stakeholder = await Stakeholder.findByIdAndUpdate(
      req.params.id,
      updates,
      { new: true }
    );
    if (!stakeholder) {
      stakeholder = await Stakeholder.findOneAndUpdate(
        { stakeholderId: req.params.id },
        updates,
        { new: true }
      );
    }

    if (!stakeholder) {
      return res.status(404).json({ error: 'Stakeholder not found' });
    }

    // Issue #2229: record the update on the success path only.
    const updatedName = stakeholder?.name || existing?.name;
    const updatedId = stakeholder?.stakeholderId || stakeholder?.row_id || req.params.id;
    await logActivityFromReq(req, {
      activityType: 'StakeholderUpdate',
      changesMade: `Updated stakeholder ${updatedName || updatedId || ''}`.trim(),
      relatedObjects: updatedId ? [updatedId] : [],
    });

    res.status(200).json({ stakeholder: normalizeForDisplay(stakeholder) });
  } catch (error) {
    logger.error('Error updating stakeholder', { error: error.message });
    res.status(500).json({ error: 'Error updating stakeholder' });
  }
};

/**
 * Delete stakeholder by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteStakeholderById = async (req, res) => {
  try {
    // Look up by _id, stakeholderId, or row_id
    let existing = await Stakeholder.findById(req.params.id);
    if (!existing) {
      existing = await Stakeholder.findOne({ stakeholderId: req.params.id });
    }
    if (!existing) {
      existing = await Stakeholder.findOne({ row_id: req.params.id });
    }
    if (!existing) {
      return res.status(404).json({ error: 'Stakeholder not found' });
    }

    if (!assertCompanyOwnership(req, res, existing)) return;

    /**
     * Issue #1064 part 2: refuse the delete while live equity still points at
     * this person.
     *
     * #1064 reports equity grant `GRANT-MQ0ERXAR-4ABE6A70` — 25,000 shares,
     * active, still vesting — whose `employeeId` resolves to no stakeholder the
     * cap table can see. This endpoint is how that state is created: it deleted
     * the row and never looked at what referenced it, so one delete silently
     * orphaned every grant, vesting schedule, security, exercise request and
     * tender submission belonging to that person.
     *
     * REFUSE, NOT CASCADE. Cascading would delete someone's equity grants
     * because their contact record was removed — and that is the company's own
     * issuance history, what a 409A, a waterfall and an OCF export are computed
     * from. A refusal is visible and reversible; a cascade is neither, and an
     * operator tidying a duplicate contact would have silently rewritten the
     * cap table.
     *
     * 409 rather than 400: the request is well formed and authorised, and the
     * obstacle is the state of OTHER records. Retrying after detaching the
     * equity is the correct next step, which is what 409 tells a client.
     *
     * Placed AFTER the ownership check deliberately — the reference list names
     * real grant ids, so it must not be readable by a caller who has not
     * already proved they own this record, or the refusal becomes an
     * enumeration oracle. And before the delete, because afterwards there is
     * nothing left to refuse.
     */
    const refs = await stakeholderReferenceGuard.findReferences(existing);
    if (refs.blocked) {
      logger.warn('Stakeholder delete refused: live references remain', {
        id: req.params.id,
        row_id: existing.row_id,
        referenceCount: refs.references.length,
        unreadable: refs.unreadable,
      });
      return res.status(409).json({
        error: 'Cannot delete this stakeholder while equity records still reference them',
        code: 'STAKEHOLDER_HAS_REFERENCES',
        // Named so the operator can act: these are the records to reassign or
        // remove first. #1064 had to be diagnosed by hand against the live API
        // because the old audit output named neither the grant nor what it
        // pointed at; a refusal that does not say what is in the way is a dead
        // end.
        references: refs.references,
        // A read that did not succeed blocks too, and says so. Reporting an
        // unreadable table as "nothing references this" is the #1082/#1326
        // mistake, and HERE that mistake deletes data rather than merely
        // miscounting it.
        unreadable: refs.unreadable,
      });
    }

    /**
     * Issue #1142: delete by the RESOLVED row's own keys, not by re-resolving
     * the request param.
     *
     * The lookup above tries three tiers (`_id`, then `stakeholderId`, then
     * `row_id`) and `assertCompanyOwnership` then authorises whichever record
     * it found. But the delete only tried the first two, so a record reachable
     * ONLY by `row_id` passed authorisation and then fell through to a 404 —
     * after a real, authorised record had just been located.
     *
     * That is the worst shape for a destructive endpoint: the caller is told
     * "not found" about a record that exists and that they own, and a retry
     * produces the same answer forever. Equally, had the final guard been
     * removed instead, it would have reported success while deleting nothing.
     *
     * Using `existing`'s own identifiers rather than adding a third
     * `req.params.id` attempt also closes the resolve/delete divergence at the
     * root: the row authorised is by construction the row deleted. #1202 is
     * this repo's cautionary case for a read and a write that re-resolve
     * independently and can disagree about which row they mean.
     */
    let stakeholder = null;

    // Prefer the ZeroDB primary key when the resolved row carries one.
    if (existing.row_id) {
      stakeholder = await Stakeholder.findOneAndDelete({ row_id: existing.row_id });
    }
    if (!stakeholder && existing._id) {
      stakeholder = await Stakeholder.findByIdAndDelete(existing._id);
    }
    if (!stakeholder && existing.stakeholderId) {
      stakeholder = await Stakeholder.findOneAndDelete({ stakeholderId: existing.stakeholderId });
    }

    if (!stakeholder) {
      // A genuine failure now: the record was found and authorised, but the
      // delete did not take. Reported as a server-side failure rather than a
      // 404, because "not found" is demonstrably false at this point and would
      // send the caller looking in the wrong place.
      logger.error('Stakeholder delete resolved a record but deleted nothing', {
        id: req.params.id,
        row_id: existing.row_id,
        stakeholderId: existing.stakeholderId,
      });
      return res.status(500).json({ error: 'Error deleting stakeholder' });
    }

    // Issue #2229: record the delete on the success path only, after the row
    // was actually removed.
    const deletedName = stakeholder?.name || existing?.name;
    const deletedId = existing?.stakeholderId || existing?.row_id || req.params.id;
    await logActivityFromReq(req, {
      activityType: 'StakeholderDeleted',
      changesMade: `Deleted stakeholder ${deletedName || deletedId || ''}`.trim(),
      relatedObjects: deletedId ? [deletedId] : [],
    });

    res.status(200).json({ message: 'Stakeholder deleted' });
  } catch (error) {
    logger.error('Error deleting stakeholder', { error: error.message });
    res.status(500).json({ error: 'Error deleting stakeholder' });
  }
};
