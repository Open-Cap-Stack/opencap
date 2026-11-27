/**
 * InvestorCommunication Controller
 * Issue #91: Build Investor Communication System
 *
 * API endpoints for investor communications:
 * - CRUD operations for communications
 * - Send and schedule communications
 * - Investor segmentation
 * - Delivery tracking
 * - Template management
 * - Preference management
 */
const databaseAdapter = require('../services/databaseAdapter');
const investorCommunicationService = require('../services/investorCommunicationService');
const {
  assertCompanyOwnership,
  resolveTargetCompanyId,
  stripTenancyFields,
  isPlatformRole,
} = require('../middleware/companyScope');

/**
 * Issue #1004: this file had NO company-ownership check anywhere — the route
 * gate (routes/v1/investorCommunicationRoutes.js) is role-only, and after
 * #1007/#1008 narrowed the cross-company tier to `super_admin`, every other
 * role on that allow-list (`admin`, `founder`, `manager`, `service_provider`)
 * is a per-company role. So the gate proved the caller held a role, never that
 * they held it AT THE COMPANY THEY WERE NAMING.
 *
 * Two distinct gaps lived here and they need different fixes:
 *
 *   A. Handlers that read a client-supplied `companyId` (body/query) and
 *      validated it only for PRESENCE. Fixed by routing tenancy through
 *      resolveTargetCompanyId, which returns the JWT company for every
 *      non-platform role and ignores all six alias spellings in the request.
 *
 *   B. Handlers that did a plain `findById` on a caller-named id with no
 *      companyId involvement at all. Fixed by assertCompanyOwnership on the
 *      fetched row before any read, mutate, send or schedule proceeds.
 *
 * A third, narrower variant needed its own handling: the three
 * /preferences/:investorId/:companyId routes carry the tenancy in the PATH.
 * resolveTargetCompanyId deliberately reads only body and query
 * (requestedCompanyId in middleware/companyScope.js), so it cannot see a path
 * param — a fix that merely called the helper would have silently acted on the
 * caller's own company while the attacker-named one in the URL went unchecked,
 * i.e. wrong-but-quiet rather than refused. Those three therefore compare the
 * param against the resolved scope explicitly, via assertPathCompany below.
 */

/**
 * Resolve the caller's company scope, or send a 403 and return null.
 *
 * Returning null rather than a bare falsy value matters: the handlers below
 * previously guarded on `if (!companyId) return 400`, and a fix that dropped
 * that guard while letting an unresolved scope through would send the query out
 * with NO company filter — every tenant's rows, the #845/#846/#848/#849
 * "absent filter means all tenants" shape. Refusing here keeps that impossible.
 */
const requireScope = (req, res) => {
  const companyId = resolveTargetCompanyId(req);
  if (!companyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return null;
  }
  return companyId;
};

/**
 * Validate a companyId taken from the URL path against the caller's scope.
 *
 * Platform roles may name any company. Everyone else may name only their own,
 * and naming another is refused rather than silently rewritten — rewriting
 * would make an unsubscribe aimed at a victim's investor quietly hit the
 * caller's own investor instead, which is a data-integrity bug wearing a
 * security fix's clothes.
 */
const assertPathCompany = (req, res, pathCompanyId) => {
  if (isPlatformRole(req.user?.role)) {
    return !!pathCompanyId;
  }

  const scope = req.user?.companyId;
  if (!scope || typeof scope !== 'string') {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }

  if (pathCompanyId !== scope) {
    res.status(403).json({ error: 'Access denied: resource belongs to another company' });
    return false;
  }

  return true;
};

/**
 * Create a new investor communication
 */
exports.createCommunication = async (req, res) => {
  const {
    communicationId,
    communicationType,
    subject,
    content,
    htmlContent,
    deliveryChannel,
    segmentation,
    attachments,
    templateId,
    createdBy
  } = req.body;

  // Issue #1004: tenancy comes from the JWT, never the body. A non-platform
  // caller's `companyId` (under any of the six alias spellings) is now ignored
  // rather than merely required-to-be-present.
  const companyId = requireScope(req, res);
  if (!companyId) return undefined;

  // Validate required fields. companyId is no longer client-supplied, so it is
  // no longer listed as a required BODY field — a client that sends none now
  // succeeds against its own company instead of being made to name itself back
  // to the server.
  if (!communicationType || !subject || !content || !createdBy) {
    return res.status(400).json({
      message: 'Missing required fields: communicationType, subject, content, and createdBy are required'
    });
  }

  try {
    const communicationData = {
      communicationId: communicationId || `INVCOM-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 8)}`.toUpperCase(),
      companyId,
      communicationType,
      subject,
      content,
      htmlContent,
      deliveryChannel: deliveryChannel || 'email',
      segmentation: segmentation || {},
      attachments: attachments || [],
      templateId,
      status: 'draft',
      createdBy
    };

    const savedCommunication = await databaseAdapter.create('InvestorCommunication', communicationData);
    return res.status(201).json(savedCommunication);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Get all communications for a company
 */
exports.getCommunications = async (req, res) => {
  const { communicationType, status, limit, offset } = req.query;

  // Issue #1004: was `req.query.companyId`, presence-checked only — so
  // `?companyId=<victim>` listed the victim's communications for any caller
  // holding one of the gate's five roles.
  const companyId = requireScope(req, res);
  if (!companyId) return undefined;

  try {
    const query = { companyId };

    if (communicationType) {
      query.communicationType = communicationType;
    }

    if (status) {
      query.status = status;
    }

    const options = {
      sort: { createdAt: -1 }
    };

    if (limit) {
      options.limit = parseInt(limit, 10);
    }

    if (offset) {
      options.skip = parseInt(offset, 10);
    }

    const communications = await databaseAdapter.find('InvestorCommunication', query, options);

    if (communications.length === 0) {
      return res.status(404).json({ message: 'No communications found' });
    }

    return res.status(200).json(communications);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Get a communication by ID
 */
exports.getCommunicationById = async (req, res) => {
  const { id } = req.params;

  try {
    const communication = await databaseAdapter.findById('InvestorCommunication', id);

    if (!communication) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    // Issue #1004: there was NOTHING here. Naming the id was sufficient.
    if (!assertCompanyOwnership(req, res, communication)) return undefined;

    return res.status(200).json(communication);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Update a communication
 */
exports.updateCommunication = async (req, res) => {
  const { id } = req.params;
  // Issue #1004 / #1161 class: the raw body was spread straight into the
  // update, so even a caller who legitimately owned the row could rewrite its
  // companyId and MOVE it into their own company. Reassignment is worse than
  // the read leak and self-legitimising — afterwards every ownership
  // comparison agrees the attacker owns it, so no later refusal fires for
  // anyone to notice. stripTenancyFields removes all six alias spellings,
  // because resourceCompanyId READS all six.
  const updateData = stripTenancyFields(req.body, req.user);

  try {
    // Check if communication exists and is not already sent
    const existing = await databaseAdapter.findById('InvestorCommunication', id);

    if (!existing) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    // Issue #1004: there was NOTHING here — findById then findByIdAndUpdate on
    // a caller-named id, no companyId involved on either call.
    if (!assertCompanyOwnership(req, res, existing)) return undefined;

    if (existing.status === 'sent' || existing.status === 'delivered') {
      return res.status(400).json({ message: 'Cannot update a communication that has already been sent' });
    }

    const updatedCommunication = await databaseAdapter.findByIdAndUpdate(
      'InvestorCommunication',
      id,
      updateData,
      { new: true, runValidators: true }
    );

    return res.status(200).json(updatedCommunication);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Delete a communication
 */
exports.deleteCommunication = async (req, res) => {
  const { id } = req.params;

  try {
    // Check if communication exists and is not already sent
    const existing = await databaseAdapter.findById('InvestorCommunication', id);

    if (!existing) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    // Issue #1004: destructive, and previously unguarded. The pre-fetch is a
    // trustworthy proxy for the delete's own lookup because findById and
    // findByIdAndDelete both route through databaseAdapter._resolveById — same
    // input, same resolver — so a null pre-fetch genuinely means the delete
    // would have found nothing (#1202's miss-then-hit hazard does not apply).
    if (!assertCompanyOwnership(req, res, existing)) return undefined;

    if (existing.status === 'sent' || existing.status === 'delivered') {
      return res.status(400).json({ message: 'Cannot delete a communication that has already been sent' });
    }

    await databaseAdapter.findByIdAndDelete('InvestorCommunication', id);

    return res.status(200).json({ message: 'Communication deleted successfully' });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Send a communication to targeted investors
 */
exports.sendCommunication = async (req, res) => {
  const { id } = req.params;

  try {
    const communication = await databaseAdapter.findById('InvestorCommunication', id);

    if (!communication) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    // Issue #1004: the worst of the six unguarded by-id handlers. The others
    // leak or corrupt data inside the platform; this one DISPATCHES REAL
    // INVESTOR-FACING MESSAGES. Chained with the (equally unguarded)
    // updateCommunication, a cross-tenant caller could rewrite another
    // company's draft and then have the platform deliver it to that company's
    // investors under that company's name.
    if (!assertCompanyOwnership(req, res, communication)) return undefined;

    if (communication.status === 'sent' || communication.status === 'delivered') {
      return res.status(400).json({ message: 'Communication has already been sent' });
    }

    // Get targeted investors based on segmentation
    const investors = await investorCommunicationService.segmentInvestors({
      companyId: communication.companyId,
      ...communication.segmentation,
      respectPreferences: true,
      communicationType: communication.communicationType
    });

    if (investors.length === 0) {
      return res.status(400).json({ message: 'No investors match the segmentation criteria' });
    }

    // Initialize delivery tracking
    //
    // Issue #1618: was `investor._id`, which is ALWAYS undefined here — these
    // rows come from `segmentInvestors` → `databaseAdapter.find('Investor')`,
    // and the adapter's unwrap attaches `row_id`, never `_id` (#1178). So
    // every `deliveryTracking` entry on every send carried
    // `investorId: undefined`, and the persisted audit trail could never say
    // which investor a pending/sent/failed status belonged to — "did investor
    // X receive this" and "retry only the failures" were both unanswerable.
    //
    // Resolved through the service's own `investorKey()` helper rather than
    // reaching for `row_id` here, so there is one definition of "the id an
    // investor row is addressed by". That helper already existed, already
    // documented this exact hazard for #1302, and was already used for
    // segmentation filtering — it was simply skipped at the write sites, which
    // is the drift this repo keeps paying for.
    const deliveryTracking = investors.map(investor => ({
      investorId: investorCommunicationService.investorKey(investor),
      status: 'pending',
      channel: communication.deliveryChannel
    }));

    await databaseAdapter.findByIdAndUpdate(
      'InvestorCommunication',
      id,
      { deliveryTracking },
      { new: true }
    );

    // Send the communication
    const result = await investorCommunicationService.sendCommunication(communication, investors);

    // Update status
    await databaseAdapter.findByIdAndUpdate(
      'InvestorCommunication',
      id,
      {
        status: result.failed === 0 ? 'sent' : 'sent',
        sentAt: new Date()
      },
      { new: true }
    );

    return res.status(200).json({
      success: result.success,
      sent: result.sent,
      failed: result.failed,
      recipientCount: investors.length
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Schedule a communication for future delivery
 */
exports.scheduleCommunication = async (req, res) => {
  const { id } = req.params;
  const { scheduledFor } = req.body;

  if (!scheduledFor) {
    return res.status(400).json({ message: 'scheduledFor is required' });
  }

  const scheduledDate = new Date(scheduledFor);
  if (scheduledDate <= new Date()) {
    return res.status(400).json({ message: 'Scheduled time must be in the future' });
  }

  try {
    const communication = await databaseAdapter.findById('InvestorCommunication', id);

    if (!communication) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    // Issue #1004: unguarded. Queueing another company's draft for future
    // delivery is the same investor-facing dispatch as /send, merely deferred.
    if (!assertCompanyOwnership(req, res, communication)) return undefined;

    if (communication.status === 'sent' || communication.status === 'delivered') {
      return res.status(400).json({ message: 'Cannot schedule a communication that has already been sent' });
    }

    const result = await investorCommunicationService.scheduleCommunication(id, scheduledFor);

    return res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Segment investors based on criteria
 */
exports.segmentInvestors = async (req, res) => {
  const { investorTypes, minInvestmentAmount, maxInvestmentAmount, investmentDateFrom, investmentDateTo, investorIds } = req.body;

  // Issue #1004: was the body's companyId, presence-checked only.
  //
  // NOTE for whoever picks up the service layer: scoping the CONTROLLER is
  // necessary but not sufficient here. investorCommunicationService
  // .segmentInvestors receives criteria.companyId and then does
  // `query.relatedFundraisingRound = { $exists: true }` instead of filtering on
  // the company at all (services/investorCommunicationService.js:24-26), so the
  // Investor query it builds is not company-scoped even with a correct
  // companyId passed in. That is a separate defect from #1004's controller gap
  // and is filed as #1302 rather than widened into this fix — so the ownership
  // check above must NOT be read as having scoped the investor set.
  const companyId = requireScope(req, res);
  if (!companyId) return undefined;

  try {
    const investors = await investorCommunicationService.segmentInvestors({
      companyId,
      investorTypes,
      minInvestmentAmount,
      maxInvestmentAmount,
      investmentDateFrom,
      investmentDateTo,
      investorIds
    });

    return res.status(200).json({
      count: investors.length,
      investors
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Get delivery status for a communication
 */
exports.getDeliveryStatus = async (req, res) => {
  const { id } = req.params;

  try {
    const communication = await databaseAdapter.findById('InvestorCommunication', id);

    if (!communication) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    // Issue #1004: unguarded. Delivery tracking names which of another
    // company's investors were reached and when.
    if (!assertCompanyOwnership(req, res, communication)) return undefined;

    const status = await investorCommunicationService.getDeliveryStatus(id);

    return res.status(200).json(status);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Create a communication template
 */
exports.createTemplate = async (req, res) => {
  const {
    templateId,
    name,
    description,
    communicationType,
    subject,
    content,
    htmlContent,
    variables,
    createdBy
  } = req.body;

  // Issue #1004: tenancy from the JWT, not the body.
  const companyId = requireScope(req, res);
  if (!companyId) return undefined;

  // Validate required fields (companyId is no longer a client-supplied field).
  if (!name || !communicationType || !subject || !content || !createdBy) {
    return res.status(400).json({
      message: 'Missing required fields: name, communicationType, subject, content, and createdBy are required'
    });
  }

  try {
    const templateData = {
      templateId: templateId || `TPL-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 8)}`.toUpperCase(),
      companyId,
      name,
      description,
      communicationType,
      subject,
      content,
      htmlContent,
      variables: variables || [],
      isActive: true,
      createdBy
    };

    const savedTemplate = await databaseAdapter.create('InvestorCommunicationTemplate', templateData);
    return res.status(201).json(savedTemplate);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Get all templates for a company
 */
exports.getTemplates = async (req, res) => {
  const { communicationType, isActive } = req.query;

  // Issue #1004: was the query's companyId, presence-checked only — templates
  // carry another company's drafted investor messaging verbatim.
  const companyId = requireScope(req, res);
  if (!companyId) return undefined;

  try {
    const query = { companyId };

    if (communicationType) {
      query.communicationType = communicationType;
    }

    if (isActive !== undefined) {
      query.isActive = isActive === 'true';
    }

    const templates = await databaseAdapter.find('InvestorCommunicationTemplate', query, {
      sort: { createdAt: -1 }
    });

    return res.status(200).json({
      count: templates.length,
      templates
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Get investor preferences
 */
exports.getPreferences = async (req, res) => {
  const { investorId, companyId } = req.params;

  if (!investorId || !companyId) {
    return res.status(400).json({ message: 'investorId and companyId are required' });
  }

  // Issue #1004: the companyId here is a PATH param, which
  // resolveTargetCompanyId cannot see (it reads body and query only). Compared
  // explicitly, and refused rather than rewritten, so a caller cannot read
  // another company's investor preferences by naming it in the URL.
  if (!assertPathCompany(req, res, companyId)) return undefined;

  try {
    const preferences = await investorCommunicationService.getInvestorPreferences(investorId, companyId);
    return res.status(200).json(preferences);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Update investor preferences
 */
exports.updatePreferences = async (req, res) => {
  const { investorId, companyId } = req.params;
  const preferences = req.body;

  if (!investorId || !companyId) {
    return res.status(400).json({ message: 'investorId and companyId are required' });
  }

  // Issue #1004: path-param tenancy, see getPreferences above.
  if (!assertPathCompany(req, res, companyId)) return undefined;

  try {
    const updatedPreferences = await investorCommunicationService.updateInvestorPreferences(
      investorId,
      companyId,
      preferences
    );
    return res.status(200).json(updatedPreferences);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Unsubscribe investor from communications
 */
exports.unsubscribe = async (req, res) => {
  const { investorId, companyId } = req.params;
  const { communicationType } = req.body;

  if (!investorId || !companyId) {
    return res.status(400).json({ message: 'investorId and companyId are required' });
  }

  // Issue #1004: path-param tenancy. This one is a WRITE against another
  // company's investor relationship — forcing an unsubscribe silently cuts
  // that company off from an investor it is legally obliged to keep informed,
  // and nothing in the product surfaces who did it.
  if (!assertPathCompany(req, res, companyId)) return undefined;

  try {
    const result = await investorCommunicationService.unsubscribe(investorId, companyId, communicationType);
    return res.status(200).json({
      message: communicationType
        ? `Unsubscribed from ${communicationType} communications`
        : 'Unsubscribed from all communications',
      preferences: result
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
