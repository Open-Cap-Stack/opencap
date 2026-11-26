/**
 * MaterialEvent Controller
 * Feature: Issue #60 - Build Material Events Tracking
 *
 * Handles API endpoints for material event detection and management.
 * Migrated to ZeroDB - no Mongoose patterns (no new Model(), .save(), .populate())
 */
const MaterialEvent = require('../models/MaterialEvent');
const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
  ADMIN_ROLES,
} = require('../middleware/companyScope');

const isAdminRole = (role) => ADMIN_ROLES.has(String(role || '').toLowerCase());

/**
 * Issue #942: this controller had NO company-ownership check anywhere — a grep
 * for every ownership primitive returned zero. FOUR distinct gaps, two of them
 * not in the original report:
 *
 * 1. `/company/:companyId` endpoints (events, summary, compliance-dashboard)
 *    took the company straight from the URL and never compared it to the
 *    caller, so any admitted role — including `service_provider` — could read
 *    another company's material-event feed, event summary and compliance
 *    dashboard by swapping the path param.
 *
 * 2. All 8 `:eventId` handlers plus the action-item handler resolved an event
 *    by id alone, with no company comparison.
 *
 * 3. NOT REPORTED: `createEvent` and BOTH `detectFrom*` endpoints wrote a
 *    client-supplied companyId (the detectors via
 *    `companyId: roundData.companyId` / `employeeData.companyId` inside the
 *    model statics). So a caller could PLANT material events in another
 *    company. Material events drive 409A valuation triggers and compliance
 *    deadlines, so a fabricated event manufactures a compliance obligation for
 *    a tenant the caller has no relationship with, and resolving or dismissing
 *    a real one can suppress a genuine trigger.
 *
 * 4. NOT REPORTED, and the worst of the four: `getActionRequired` and
 *    `getValuationTriggers` read companyId from the QUERY STRING and passed
 *    `companyId || null` into model statics that do
 *    `if (companyId) query.companyId = companyId`
 *    (models/MaterialEvent.js:714). So OMITTING the parameter returned EVERY
 *    company's action-required events and 409A valuation triggers. No id
 *    guessing and no path manipulation — just leave the parameter off.
 *
 * Tenancy here is unambiguous: models/MaterialEvent.js declares
 * `companyId: { required: true }`, so unlike the data_rooms/spvs cases in #970
 * there is no alias to resolve. isCompanyScopeSatisfied is still used for the
 * row-side decision so this file inherits the shared rule (including the
 * deny-on-indeterminable behaviour) rather than reimplementing the comparison
 * — which is the #984 drift this codebase has already paid for once.
 *
 * Response shapes follow this file's existing `{ success, data }` envelope:
 * by-ID access answers 404 on a cross-company record, so event ids cannot be
 * enumerated (they are guessable, and the existence of a company's material
 * event is itself a signal); an explicitly-supplied company the caller does not
 * own answers 403, since nothing is being concealed in that case.
 */

/**
 * Resolve the company a request may act on, for the `/company/:companyId`
 * endpoints. Admin tiers may target another company; everyone else is pinned to
 * their own; a scopeless caller is refused rather than silently matching
 * nothing.
 *
 * Returns the company id, or null after sending the response.
 */
const resolveRequestedCompany = (req, res) => {
  const requested = req.params.companyId;
  const callerCompanyId = req.user?.companyId;

  if (isAdminRole(req.user?.role)) {
    return requested || callerCompanyId || null;
  }

  if (!callerCompanyId) {
    res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    return null;
  }

  if (requested && String(requested) !== String(callerCompanyId)) {
    res.status(403).json({ success: false, error: 'Access denied: resource belongs to another company' });
    return null;
  }

  return callerCompanyId;
};

/**
 * Three-state resolution for the cross-company LIST endpoints
 * (getActionRequired, getValuationTriggers), which accept an optional
 * `?companyId=` and whose model statics treat a falsy company as "all
 * companies" (models/MaterialEvent.js:714, :7xx — `if (companyId) query...`).
 *
 * That default is why those two endpoints leaked the whole platform to anyone
 * who simply omitted the parameter, so the three states must stay distinct:
 *
 *   concrete id -> confine to that company
 *   undefined   -> deliberately platform-wide (admin tiers only)
 *   null        -> refused; the response has already been sent
 *
 * Returning `undefined` for the admin case is load-bearing: it is what the
 * model statics interpret as "no company filter". Collapsing undefined and
 * null together would either refuse admins or re-open the leak. Same contract
 * as #916's report aggregation.
 */
const resolveScopedCompanyForList = (req, res) => {
  const requested = req.query.companyId;
  const callerCompanyId = req.user?.companyId;

  if (isAdminRole(req.user?.role)) {
    // Admin with no explicit company: platform-wide, intentionally.
    return requested || undefined;
  }

  if (!callerCompanyId) {
    res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    return null;
  }

  if (requested && String(requested) !== String(callerCompanyId)) {
    res.status(403).json({ success: false, error: 'Access denied: resource belongs to another company' });
    return null;
  }

  return callerCompanyId;
};

/**
 * Resolve an event by id and authorize it against the caller's company.
 * Returns the event, or null after sending the response.
 */
const resolveOwnedEvent = async (req, res, eventId) => {
  let event;
  try {
    event = await MaterialEvent.findOne({ eventId });
  } catch (err) {
    res.status(404).json({ success: false, error: 'Material event not found' });
    return null;
  }

  if (!event) {
    res.status(404).json({ success: false, error: 'Material event not found' });
    return null;
  }

  if (!isCompanyScopeSatisfied(event, req.user)) {
    // 404 rather than 403: see the note above on id enumeration.
    res.status(404).json({ success: false, error: 'Material event not found' });
    return null;
  }

  return event;
};

// Create a new material event
exports.createEvent = async (req, res) => {
  try {
    const {
      eventType,
      eventDate,
      description,
      triggersValuation,
      impactSeverity,
      valuationImpactReason,
      relatedEntities,
      notes,
      tags,
      metadata
    } = req.body;

    // Issue #942 gap 3: companyId used to be destructured from the body and
    // written verbatim, so any admitted role could PLANT a material event in
    // another company. Material events drive 409A valuation triggers and
    // compliance deadlines, so a fabricated event manufactures a compliance
    // obligation for a tenant the caller has no relationship with.
    //
    // resolveTargetCompanyId honours a client-supplied company for admin tiers
    // only and pins everyone else to their JWT company. The model declares
    // companyId as required, so refusing here is correct rather than deferring
    // to a validation error that would not say why.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    const event = await MaterialEvent.create({
      companyId,
      eventType,
      eventDate: eventDate || new Date().toISOString(),
      description,
      triggersValuation,
      severity: impactSeverity,
      valuationImpactReason,
      relatedEntities,
      notes,
      tags,
      metadata,
      detectionSource: 'manual',
      detectedBy: req.user?.userId,
      createdBy: req.user?.userId,
      statusHistory: [{
        status: 'detected',
        changedAt: new Date().toISOString(),
        changedBy: req.user?.userId,
        reason: 'Event created manually'
      }]
    });

    res.status(201).json({
      success: true,
      data: event
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Get all events for a company
exports.getCompanyEvents = async (req, res) => {
  try {
    // Issue #942 gap 1: companyId came straight from the URL.
    const companyId = resolveRequestedCompany(req, res);
    if (!companyId) return undefined;
    const { status, eventType, triggersValuation, page = 1, limit = 20 } = req.query;

    const query = { companyId };
    if (status) query.status = status;
    if (eventType) query.eventType = eventType;
    if (triggersValuation !== undefined) {
      query.triggersValuation = triggersValuation === 'true';
    }

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);

    const events = await MaterialEvent.find(query, {
      sort: { eventDate: -1 },
      skip: (pageNum - 1) * limitNum,
      limit: limitNum
    });

    const total = await MaterialEvent.countDocuments(query);

    res.json({
      success: true,
      data: events,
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

// Get a single event
exports.getEvent = async (req, res) => {
  try {
    const { eventId } = req.params;

    // Issue #942 gap 2: resolved by id alone, no company comparison.
    const event = await resolveOwnedEvent(req, res, eventId);
    if (!event) return undefined;

    res.json({
      success: true,
      data: event
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Update an event
exports.updateEvent = async (req, res) => {
  try {
    const { eventId } = req.params;
    const updates = { ...req.body };

    // Issue #942: resolve and authorize before mutating.
    const event = await resolveOwnedEvent(req, res, eventId);
    if (!event) return undefined;

    // Prevent status changes through this endpoint
    delete updates.status;
    delete updates.statusHistory;

    // Issue #942: `updates` is a spread of the raw body, so a client could
    // previously reassign the event's companyId and move it into another
    // tenant — a scoping fix on the read path alone would not have stopped
    // that. Non-admins may never change tenancy; admins must go through a
    // deliberate path rather than an incidental field in an update body.
    if (!isAdminRole(req.user?.role)) {
      delete updates.companyId;
    }

    updates.updatedBy = req.user?.userId;

    await MaterialEvent.updateOne({ eventId }, { $set: updates });
    const updatedEvent = await MaterialEvent.findOne({ eventId });

    res.json({
      success: true,
      data: updatedEvent
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Acknowledge an event
exports.acknowledgeEvent = async (req, res) => {
  try {
    const { eventId } = req.params;

    // Issue #942: authorize BEFORE the state change, not after.
    if (!(await resolveOwnedEvent(req, res, eventId))) return undefined;
    const { notes } = req.body;

    const updatedEvent = await MaterialEvent.acknowledge(eventId, req.user?.userId, notes);

    res.json({
      success: true,
      data: updatedEvent
    });
  } catch (error) {
    const statusCode = error.message === 'Event not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Mark event as action required
exports.markActionRequired = async (req, res) => {
  try {
    const { eventId } = req.params;

    // Issue #942: authorize BEFORE the state change, not after.
    if (!(await resolveOwnedEvent(req, res, eventId))) return undefined;
    const { actionItems, notes } = req.body;

    const updatedEvent = await MaterialEvent.markActionRequired(eventId, req.user?.userId, actionItems || [], notes);

    res.json({
      success: true,
      data: updatedEvent
    });
  } catch (error) {
    const statusCode = error.message === 'Event not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Resolve an event
exports.resolveEvent = async (req, res) => {
  try {
    const { eventId } = req.params;

    // Issue #942: authorize BEFORE the state change, not after.
    if (!(await resolveOwnedEvent(req, res, eventId))) return undefined;
    const { notes, valuationRequestId } = req.body;

    const updatedEvent = await MaterialEvent.resolve(eventId, req.user?.userId, { notes, valuationRequestId });

    res.json({
      success: true,
      data: updatedEvent
    });
  } catch (error) {
    const statusCode = error.message === 'Event not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Dismiss an event
exports.dismissEvent = async (req, res) => {
  try {
    const { eventId } = req.params;

    // Issue #942: authorize BEFORE the state change, not after.
    if (!(await resolveOwnedEvent(req, res, eventId))) return undefined;
    const { reason } = req.body;

    if (!reason) {
      return res.status(400).json({
        success: false,
        error: 'Dismissal reason is required'
      });
    }

    const updatedEvent = await MaterialEvent.dismiss(eventId, req.user?.userId, reason);

    res.json({
      success: true,
      data: updatedEvent
    });
  } catch (error) {
    const statusCode = error.message === 'Event not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Add action item to event
exports.addActionItem = async (req, res) => {
  try {
    const { eventId } = req.params;

    // Issue #942: authorize BEFORE the state change, not after.
    if (!(await resolveOwnedEvent(req, res, eventId))) return undefined;
    const { action, assignedTo, dueDate } = req.body;

    const updatedEvent = await MaterialEvent.addActionItem(eventId, { action, assignedTo, dueDate }, req.user?.userId);

    res.json({
      success: true,
      data: updatedEvent
    });
  } catch (error) {
    const statusCode = error.message === 'Event not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Complete action item
exports.completeActionItem = async (req, res) => {
  try {
    const { eventId, actionItemId } = req.params;
    const { notes } = req.body;

    // Issue #942: authorize through the parent event BEFORE the state change.
    // Action items carry no companyId of their own.
    if (!(await resolveOwnedEvent(req, res, eventId))) return undefined;

    const updatedEvent = await MaterialEvent.completeActionItem(eventId, actionItemId, req.user?.userId, notes);

    res.json({
      success: true,
      data: updatedEvent
    });
  } catch (error) {
    const statusCode = error.message === 'Event not found' || error.message === 'Action item not found' ? 404 : 400;
    res.status(statusCode).json({
      success: false,
      error: error.message
    });
  }
};

// Get events requiring action
exports.getActionRequired = async (req, res) => {
  try {
    // Issue #942, and the most severe gap in this file: companyId came from
    // the QUERY STRING and was passed through as `companyId || null`.
    // MaterialEvent.findActionRequired does `if (companyId) query.companyId =`
    // (models/MaterialEvent.js:714), so OMITTING the param returned every
    // company's action-required events. No id guessing required — just leave
    // the parameter off. Non-admins are now pinned to their own company and a
    // scopeless caller is refused rather than receiving the platform.
    const companyId = resolveScopedCompanyForList(req, res);
    if (companyId === null) return undefined;

    const events = await MaterialEvent.findActionRequired(companyId);

    res.json({
      success: true,
      data: events,
      count: events.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get events that trigger valuation
exports.getValuationTriggers = async (req, res) => {
  try {
    // Issue #942: same query-string leak as getActionRequired above — omitting
    // ?companyId returned every company's 409A valuation triggers.
    const companyId = resolveScopedCompanyForList(req, res);
    if (companyId === null) return undefined;

    const events = await MaterialEvent.findValuationTriggers(companyId);

    res.json({
      success: true,
      data: events,
      count: events.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get company summary
exports.getCompanySummary = async (req, res) => {
  try {
    // Issue #942 gap 1: companyId came straight from the URL.
    const companyId = resolveRequestedCompany(req, res);
    if (!companyId) return undefined;

    const summary = await MaterialEvent.getCompanySummary(companyId);

    res.json({
      success: true,
      data: summary
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Detect event from fundraising round (webhook/internal use)
exports.detectFromFundraisingRound = async (req, res) => {
  try {
    // Issue #942: the whole body was forwarded to the detector, which writes
    // `companyId: roundData.companyId` (models/MaterialEvent.js:813). So this
    // was a second plant vector alongside createEvent — pin the company to the
    // resolved scope rather than trusting the payload.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }
    const roundData = { ...req.body, companyId };

    const event = await MaterialEvent.detectFromFinancingRound(roundData, req.user?.userId);

    res.status(201).json({
      success: true,
      data: event
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Detect event from employee change (webhook/internal use)
exports.detectFromEmployeeChange = async (req, res) => {
  try {
    const { employeeData, changeType } = req.body;

    if (!['departure', 'hire'].includes(changeType)) {
      return res.status(400).json({
        success: false,
        error: 'changeType must be "departure" or "hire"'
      });
    }

    // Issue #942: third plant vector — the detector writes
    // `companyId: employeeData.companyId` (models/MaterialEvent.js:857).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: no company scope'
      });
    }

    const event = await MaterialEvent.detectFromEmployeeChange(
      { ...employeeData, companyId },
      changeType,
      req.user?.userId
    );

    res.status(201).json({
      success: true,
      data: event
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Get compliance dashboard data
exports.getComplianceDashboard = async (req, res) => {
  try {
    // Issue #942 gap 1: companyId came straight from the URL. This is the
    // broadest read in the file — it fans out to action-required events,
    // 409A valuation triggers, the company summary and the full event list.
    const companyId = resolveRequestedCompany(req, res);
    if (!companyId) return undefined;

    const [
      actionRequired,
      valuationTriggers,
      summary,
      allEvents
    ] = await Promise.all([
      MaterialEvent.findActionRequired(companyId),
      MaterialEvent.findValuationTriggers(companyId),
      MaterialEvent.getCompanySummary(companyId),
      MaterialEvent.find({ companyId })
    ]);

    // Sort and limit recent events in-memory
    const recentEvents = allEvents
      .sort((a, b) => new Date(b.eventDate) - new Date(a.eventDate))
      .slice(0, 10)
      .map(e => ({
        eventId: e.eventId,
        eventType: e.eventType,
        eventDate: e.eventDate,
        status: e.status,
        triggersValuation: e.triggersValuation,
        impactSeverity: e.severity
      }));

    res.json({
      success: true,
      data: {
        actionRequiredCount: actionRequired.length,
        valuationTriggersCount: valuationTriggers.length,
        summary,
        actionRequired: actionRequired.slice(0, 5),
        valuationTriggers: valuationTriggers.slice(0, 5),
        recentEvents
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};
