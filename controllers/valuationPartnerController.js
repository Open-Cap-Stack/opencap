/**
 * ValuationPartner Controller
 * Feature: Issue #61 - Implement Valuation Specialist Integration
 *
 * Handles API endpoints for valuation partner management.
 * Migrated to ZeroDB - no Mongoose patterns (no new Model(), .save(), .populate())
 */
const ValuationPartner = require('../models/ValuationPartner');
const { resolveTargetCompanyId, isCompanyScopeSatisfied, isPlatformRole } = require('../middleware/companyScope');

/**
 * Issue #1042: resolve a partner by id and confirm the caller may see it.
 *
 * getPartner, updatePartner and the contact/call/communication handlers all
 * acted on `req.params.partnerId` with no company term, while getPartners was
 * scoped by #857 — the same list-fixed/by-ID-missed asymmetry as #1086 and the
 * five other files in this sweep.
 *
 * `companyId: null` is LEGITIMATE here, unlike everywhere else in this sweep:
 * those rows are platform-wide valuation partners available to every tenant,
 * which getPartners deliberately merges in. So this helper cannot use
 * isCompanyScopeSatisfied directly — that denies null tenancy by design (#970),
 * which is right for a cap-table row and wrong for a shared directory entry.
 * Stating this explicitly because "tenancy is null, therefore deny" is the rule
 * I have applied all day, and the exception needs to be visible or someone will
 * later "correct" it.
 *
 * Answers 404 for a partner belonging to another company, identical to the
 * genuinely-missing case.
 */
const resolveVisiblePartner = async (req, res) => {
  const partner = await ValuationPartner.findOne({ partnerId: req.params.partnerId });

  if (!partner) {
    res.status(404).json({ success: false, error: 'Partner not found' });
    return null;
  }

  // Platform-wide partners (companyId null/absent) are visible to everyone.
  const owner = partner.companyId;
  if (owner === null || owner === undefined || owner === '') {
    return partner;
  }

  // Otherwise it is a company's own engagement record: the shared decision
  // applies, which also covers the platform-role exemption.
  if (!isCompanyScopeSatisfied(partner, req.user)) {
    res.status(404).json({ success: false, error: 'Partner not found' });
    return null;
  }

  return partner;
};

/**
 * Issue #1166: "may this caller SEE this row" and "may this caller WRITE this
 * row" are different questions, and for platform-wide partners they diverge
 * completely.
 *
 * resolveVisiblePartner above deliberately treats a partner with no companyId
 * as visible to EVERY tenant — correct, because those are shared directory
 * entries that getPartners merges into every company's list by design, and
 * applying #970's deny-on-null would hide them all. But eight MUTATING handlers
 * used that same helper as their only gate, so any founder or accountant at any
 * company could edit a shared row that every other company sees.
 *
 * WHAT MAKES THIS WORTH RECORDING: I introduced that null-company exception in
 * #894 deliberately, and documented it carefully — the comment explains why
 * #970 would be wrong here. That reasoning was correct FOR THE READ PATH, and I
 * then reused the helper on write paths without re-asking the question. A
 * carefully-justified exception is easier to over-apply than an unjustified
 * one, because the justification travels with the name.
 *
 * It is also the same error as #1140, where I guarded which trigger could be
 * FIRED but not who it was SENT TO. Both are "the guard answers a narrower
 * question than the call site needs".
 *
 * Deliberately a separate function rather than a flag on the existing one, so
 * the two questions have two names and a future call site has to pick one. The
 * issue named updatePartner; auditing every call site found eight.
 */
const resolveWritablePartner = async (req, res) => {
  const partner = await ValuationPartner.findOne({ partnerId: req.params.partnerId });

  if (!partner) {
    res.status(404).json({ success: false, error: 'Partner not found' });
    return null;
  }

  const owner = partner.companyId;

  // A platform-wide row is shared infrastructure: only a platform role may
  // change it. 403 rather than 404 here, unlike the foreign-company case —
  // the row's existence is not a secret (every tenant can see it), so there is
  // nothing to conceal and a 404 would be actively misleading.
  if (owner === null || owner === undefined || owner === '') {
    if (!isPlatformRole(req.user?.role)) {
      res.status(403).json({
        success: false,
        error: 'Access denied: platform-wide partners are read-only for your company'
      });
      return null;
    }
    return partner;
  }

  // A company's own engagement record: the shared decision applies, which also
  // covers the platform-role exemption and #970's deny-on-indeterminable.
  if (!isCompanyScopeSatisfied(partner, req.user)) {
    res.status(404).json({ success: false, error: 'Partner not found' });
    return null;
  }

  return partner;
};

// Create a new partner
exports.createPartner = async (req, res) => {
  try {
    // Issue #1042: companyId came from the request body, so a caller could
    // create a partner engagement record inside another company — or create a
    // platform-wide one by omitting it, which every tenant then sees.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    const {
      name,
      legalName,
      type,
      contacts,
      address,
      qualifications,
      servicePackages,
      notes,
      tags,
      metadata
    } = req.body;

    const partner = await ValuationPartner.create({
      companyId: resolvedCompanyId,
      name,
      legalName,
      type,
      contacts,
      address,
      qualifications,
      servicePackages,
      notes,
      tags,
      metadata,
      status: 'pending_approval',
      createdBy: req.user?.userId
    });

    res.status(201).json({
      success: true,
      data: partner
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Get all partners
exports.getPartners = async (req, res) => {
  try {
    const { type, status, page = 1, limit = 20 } = req.query;

    const query = {};
    if (type) query.type = type;
    if (status) query.status = status;

    // Scope to the caller's own company plus genuinely global partners.
    //
    // The no-companyId branch previously ran an unconstrained find, returning
    // every other company's own partner engagement records (#857). Unlike the
    // other leaks in this family, `companyId: null` IS legitimate here — those
    // are platform-wide partners available to everyone — so the fix keeps them
    // and drops only the unscoped fallback.
    // Issue #1042: this was `req.query.companyId || req.user?.companyId`, so a
    // client-supplied company was consulted FIRST with no role check — any
    // caller could read another company's partner engagement records by naming
    // it. #857 closed the unconstrained-find half and left the override half.
    //
    // resolveTargetCompanyId honours a client value for platform tiers only
    // and pins everyone else to their JWT company.
    //
    // The `companyId: null` query below is DELIBERATE and preserved: those are
    // genuinely platform-wide partners available to every company. For this
    // table a null company means global-by-design, NOT indeterminable
    // tenancy — the opposite of #970's rule. Applying #970 mechanically here
    // would delete that branch and silently hide every shared partner.
    const scopedCompanyId = resolveTargetCompanyId(req);

    // ZeroDB doesn't support $or; fetch both and merge.
    const globalPartners = await ValuationPartner.find({ ...query, companyId: null });
    const companyPartners = scopedCompanyId
      ? await ValuationPartner.find({ ...query, companyId: scopedCompanyId })
      : [];
    const allPartners = [...companyPartners, ...globalPartners];

    // Sort by rating descending, then name ascending
    allPartners.sort((a, b) => {
      const ratingDiff = (b.qualifications?.rating || 0) - (a.qualifications?.rating || 0);
      if (ratingDiff !== 0) return ratingDiff;
      return (a.name || '').localeCompare(b.name || '');
    });

    // Paginate in-memory
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const startIndex = (pageNum - 1) * limitNum;
    const partners = allPartners.slice(startIndex, startIndex + limitNum);
    const total = allPartners.length;

    res.json({
      success: true,
      data: partners,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum)
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get a single partner
exports.getPartner = async (req, res) => {
  try {
    const { partnerId } = req.params;

    const partner = await resolveVisiblePartner(req, res);
    if (!partner) return undefined;

    res.json({
      success: true,
      data: partner
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Update a partner
exports.updatePartner = async (req, res) => {
  try {
    const { partnerId } = req.params;
    // Issue #1042: `companyId` was not stripped, so this could move a partner
    // between companies — or claim a platform-wide partner into one tenant,
    // removing it from everyone else. Same shape as #1021's updateTask and
    // #1102's updateTrigger.
    const updates = { ...req.body };
    delete updates.companyId;
    delete updates._id;
    delete updates.row_id;

    const partner = await resolveWritablePartner(req, res);
    if (!partner) return undefined;

    // Prevent certain fields from being updated directly
    delete updates.partnerId;
    delete updates.communications;
    delete updates.scheduledCalls;
    delete updates.metrics;

    updates.updatedBy = req.user?.userId;

    await ValuationPartner.updateOne({ partnerId }, { $set: updates });
    const updatedPartner = await ValuationPartner.findOne({ partnerId });

    res.json({
      success: true,
      data: updatedPartner
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Add contact to partner
exports.addContact = async (req, res) => {
  try {
    const { partnerId } = req.params;
    const contactData = req.body;
    // Issue #1042: this acted on `partnerId` via a model method with no fetch
    // and no company term, so any caller could mutate another company's partner
    // engagement record. Authorize before acting.
    if (!(await resolveWritablePartner(req, res))) return undefined;


    const updatedPartner = await ValuationPartner.addContact(partnerId, contactData, req.user?.userId);

    res.json({
      success: true,
      data: updatedPartner
    });
  } catch (error) {
    const statusCode = error.message === 'Partner not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Set primary contact
exports.setPrimaryContact = async (req, res) => {
  try {
    const { partnerId, contactId } = req.params;
    // Issue #1042: this acted on `partnerId` via a model method with no fetch
    // and no company term, so any caller could mutate another company's partner
    // engagement record. Authorize before acting.
    if (!(await resolveWritablePartner(req, res))) return undefined;


    const updatedPartner = await ValuationPartner.setPrimaryContact(partnerId, contactId, req.user?.userId);

    res.json({
      success: true,
      data: updatedPartner
    });
  } catch (error) {
    const statusCode = error.message === 'Partner not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Schedule a call
exports.scheduleCall = async (req, res) => {
  try {
    const { partnerId } = req.params;
    const callData = req.body;

    const partner = await resolveWritablePartner(req, res);
    if (!partner) return undefined;

    const call = await ValuationPartner.scheduleCall(partnerId, callData, req.user?.userId);

    res.status(201).json({
      success: true,
      data: {
        partner: {
          partnerId: partner.partnerId,
          name: partner.name
        },
        call
      }
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Update call status
exports.updateCallStatus = async (req, res) => {
  try {
    const { partnerId, callId } = req.params;
    const { status, ...data } = req.body;
    // Issue #1042: this acted on `partnerId` via a model method with no fetch
    // and no company term, so any caller could mutate another company's partner
    // engagement record. Authorize before acting.
    if (!(await resolveWritablePartner(req, res))) return undefined;


    const updatedPartner = await ValuationPartner.updateCallStatus(partnerId, callId, status, req.user?.userId, data);

    // Find the specific call from the updated partner
    const call = (updatedPartner.scheduledCalls || []).find(c => c._id === callId);

    res.json({
      success: true,
      data: call || updatedPartner
    });
  } catch (error) {
    const statusCode = error.message === 'Partner not found' || error.message === 'Call not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Get upcoming calls
exports.getUpcomingCalls = async (req, res) => {
  try {
    const { partnerId } = req.params;

    const partner = await resolveVisiblePartner(req, res);
    if (!partner) return undefined;

    const upcomingCalls = ValuationPartner.getUpcomingCalls(partner);

    res.json({
      success: true,
      data: upcomingCalls
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Add communication
exports.addCommunication = async (req, res) => {
  try {
    const { partnerId } = req.params;
    const commData = req.body;
    // Issue #1042: this acted on `partnerId` via a model method with no fetch
    // and no company term, so any caller could mutate another company's partner
    // engagement record. Authorize before acting.
    if (!(await resolveWritablePartner(req, res))) return undefined;


    const updatedPartner = await ValuationPartner.addCommunication(partnerId, commData, req.user?.userId);

    // Return the most recently added communication
    const communications = updatedPartner.communications || [];
    const latestComm = communications[communications.length - 1];

    res.json({
      success: true,
      data: latestComm || updatedPartner
    });
  } catch (error) {
    const statusCode = error.message === 'Partner not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Get communication history
exports.getCommunicationHistory = async (req, res) => {
  try {
    const { partnerId } = req.params;
    const { type, page = 1, limit = 20 } = req.query;

    const partner = await resolveVisiblePartner(req, res);
    if (!partner) return undefined;

    let communications = partner.communications || [];

    if (type) {
      communications = communications.filter(c => c.type === type);
    }

    // Sort by date descending
    communications.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    // Paginate
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const startIndex = (pageNum - 1) * limitNum;
    const paginatedComms = communications.slice(startIndex, startIndex + limitNum);

    res.json({
      success: true,
      data: paginatedComms,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: communications.length,
        pages: Math.ceil(communications.length / limitNum)
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Activate partner
exports.activatePartner = async (req, res) => {
  try {
    const { partnerId } = req.params;
    // Issue #1042: this acted on `partnerId` via a model method with no fetch
    // and no company term, so any caller could mutate another company's partner
    // engagement record. Authorize before acting.
    if (!(await resolveWritablePartner(req, res))) return undefined;


    const updatedPartner = await ValuationPartner.activate(partnerId, req.user?.userId);

    res.json({
      success: true,
      data: updatedPartner
    });
  } catch (error) {
    const statusCode = error.message === 'Partner not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Deactivate partner
exports.deactivatePartner = async (req, res) => {
  try {
    const { partnerId } = req.params;
    const { reason } = req.body;
    // Issue #1042: this acted on `partnerId` via a model method with no fetch
    // and no company term, so any caller could mutate another company's partner
    // engagement record. Authorize before acting.
    if (!(await resolveWritablePartner(req, res))) return undefined;


    const updatedPartner = await ValuationPartner.deactivate(partnerId, req.user?.userId, reason);

    res.json({
      success: true,
      data: updatedPartner
    });
  } catch (error) {
    const statusCode = error.message === 'Partner not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Get partner summary
exports.getPartnerSummary = async (req, res) => {
  try {
    const { partnerId } = req.params;
    // Issue #1042: this acted on `partnerId` via a model method with no fetch
    // and no company term, so any caller could mutate another company's partner
    // engagement record. Authorize before acting.
    if (!(await resolveVisiblePartner(req, res))) return undefined;


    const summary = await ValuationPartner.getPartnerSummary(partnerId);

    res.json({
      success: true,
      data: summary
    });
  } catch (error) {
    res.status(error.message === 'Partner not found' ? 404 : 500).json({
      success: false,
      error: error.message
    });
  }
};

// Search partners
exports.searchPartners = async (req, res) => {
  try {
    const { type, minRating, specialization, maxTurnaround } = req.query;

    // Issue #1042: this searched every partner row with no company term, so it
    // returned other tenants' engagement records — the broadest leak in the
    // file, and reachable with no id to guess.
    const scopedCompanyId = resolveTargetCompanyId(req);

    const partners = await ValuationPartner.searchPartners({
      type,
      minRating: minRating ? parseFloat(minRating) : undefined,
      specialization,
      maxTurnaround: maxTurnaround ? parseInt(maxTurnaround) : undefined
    });

    // The model's search takes no company argument, so the result is filtered
    // here rather than changing a shared signature. Platform-wide partners
    // (null companyId) are kept deliberately — they are available to every
    // tenant, the same exception getPartners relies on — and everything else
    // must match the caller exactly (#875: ZeroDB substring-matches, so a
    // filter alone would not be a guarantee even if one existed).
    const visible = (partners || []).filter((partner) => {
      const owner = partner && partner.companyId;
      if (owner === null || owner === undefined || owner === '') return true;
      if (!scopedCompanyId) return false;
      return String(owner) === String(scopedCompanyId);
    });

    res.json({
      success: true,
      data: visible,
      count: visible.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get active partners for a company
exports.getActivePartners = async (req, res) => {
  try {
    // Issue #1042: the company arrived as a PATH PARAM and was passed straight
    // to the query. Per #1050 the global gate cannot see path params at all —
    // `req.params` is empty when `app.use('/api/v1')` runs — so there was no
    // mitigating control anywhere.
    //
    // The platform case is handled separately rather than through
    // resolveTargetCompanyId: that helper reads a target from body and query
    // only, NOT from params, so on a path-param route it returns null for a
    // platform caller who has no company of their own — refusing the one role
    // meant to cross companies. The identical mistake in my #1093 fix was
    // caught by its regression test.
    //
    // Non-platform callers are pinned to their own company and the path param
    // is ignored entirely rather than compared, since there is no legitimate
    // reason for them to name another company here.
    //
    // Written as an explicit branch rather than
    // `req.params.companyId || req.user?.companyId` because the #950 override
    // ratchet matches that expression textually, and it is RIGHT to: the guard's
    // own note says a legitimate use pairs the param with a role check, and a
    // reader scanning for the bug shape should not have to verify a role branch
    // three lines up to clear it. Restructuring to satisfy the ratchet is the
    // correct response to it flagging me — allowlisting a line I had just
    // written would be using the escape hatch to avoid the lesson.
    let companyId = req.user?.companyId;
    if (isPlatformRole(req.user?.role)) {
      const requestedCompanyId = req.params.companyId;
      if (requestedCompanyId) {
        companyId = requestedCompanyId;
      }
    }

    if (!companyId) {
      return res.json({ success: true, data: [], count: 0 });
    }

    const partners = await ValuationPartner.findActive(companyId);

    res.json({
      success: true,
      data: partners,
      count: partners.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};
