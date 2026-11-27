/**
 * MessageTrigger Controller
 *
 * Issue #88: Build Automated Triggered Messages
 *
 * Handles API endpoints for message trigger management including
 * CRUD operations, trigger testing, and manual firing.
 */

const databaseAdapter = require('../services/databaseAdapter');
const TriggerEngineService = require('../services/triggerEngineService');


// Issues #988 / #989: companyId arrived from the client and was never compared
// against req.user.companyId. The route gate only proves the caller holds a
// privileged role at SOME company. resolveTargetCompanyId honours an override
// only for admin/super_admin; everyone else is pinned to their JWT company,
// and a non-admin with no resolvable company gets nothing rather than
// everything (the #834 falsy-fallback shape).
const { resolveTargetCompanyId,
  PLATFORM_ROLES,
  isCompanyScopeSatisfied,
} = require('../middleware/companyScope');
// Issue #1007/#1008: this file used to define its own
// `SCOPE_ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const SCOPE_ADMIN_ROLES = PLATFORM_ROLES;
const isScopeAdmin = (req) =>
  SCOPE_ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Issue #1102: resolve a trigger by id and confirm the caller's company owns it.
 *
 * NINE handlers in this file fetched or mutated by `req.params.id` with no
 * company check — while the list and create paths in this same file were
 * correctly hardened by #988/#989/#1030. That is the third file today with
 * exactly that asymmetry (#1021, #1015, #1022), and it is dangerous precisely
 * because the file carries recent security commits and correct
 * resolveTargetCompanyId calls: it reviews as done.
 *
 * The send side is the serious half. fireManualTrigger and testTrigger cause a
 * message to be DISPATCHED, so cross-tenant reach here is the ability to
 * transmit under another tenant's name — the same shape as #1022's
 * sendBulkMessage — while activateTrigger/deactivateTrigger are the withholding
 * direction: silencing another company's automation without their knowledge.
 *
 * Four handlers were worse than unguarded: updateTrigger, deleteTrigger,
 * activateTrigger and deactivateTrigger MUTATED FIRST and then inspected the
 * return value for existence. That could never express ownership — by the time
 * there was anything to check, the write had happened — and the check itself was
 * dead code, because databaseAdapter's findByIdAndUpdate/Delete return the raw
 * ZeroDB result (a count object), which is always truthy. So a delete of a
 * nonexistent id reported success. Same trap as #940/#975/#1022; note
 * models/Task's equivalent DOES return the document, so the two layers differ
 * and each needs checking rather than inferring one from the other.
 *
 * Answers 404 rather than 403 for a foreign trigger, identical to the not-found
 * these handlers already return, so trigger ids cannot be enumerated.
 */
const resolveOwnedTrigger = async (req, res) => {
  const trigger = await databaseAdapter.findById('MessageTrigger', req.params.id);

  if (!trigger) {
    res.status(404).json({ message: 'Trigger not found' });
    return null;
  }

  // One shared decision (#984): reads the #970 tenancy aliases, denies when
  // tenancy is indeterminable, and already reflects #1007's narrowing of
  // `admin` with no local role list here to go stale.
  if (!isCompanyScopeSatisfied(trigger, req.user)) {
    res.status(404).json({ message: 'Trigger not found' });
    return null;
  }

  return trigger;
};


/**
 * Issue #1194: strip any caller-supplied company from a trigger's stored
 * recipient config.
 *
 * STORED CONFIG IS A DEFERRED PARAMETER. `createTrigger`/`updateTrigger`
 * accepted `req.body.recipients` verbatim, so a cross-tenant target could be
 * written once and would then fire repeatedly on every matching business
 * event — worse than a single unauthorized read, and invisible at fire time
 * because by then it looks like the trigger's own configuration rather than
 * something a request supplied.
 *
 * The engine now derives the company from the TRIGGER and ignores
 * recipientConfig.companyId entirely, so this is defence in depth rather than
 * the only control. It is still worth doing: validating only at resolve leaves
 * misleading rows in the table, and a future caller of resolveRecipients that
 * passed recipientConfig.companyId through would silently re-open the hole.
 * Removing the field means there is nothing to pass.
 *
 * Only the company is stripped. `roles`, `specificUsers` and
 * `dynamicRecipient` are kept: the engine scopes each of them to the trigger's
 * company at resolve time, so a foreign user id in the list resolves to
 * nothing rather than needing to be rejected here — and rejecting the whole
 * trigger because one id looks foreign would break legitimate configuration
 * against users who simply do not exist yet.
 */
const sanitizeRecipientConfig = (recipients) => {
  if (!recipients || typeof recipients !== 'object' || Array.isArray(recipients)) {
    return recipients;
  }
  const clean = { ...recipients };
  delete clean.companyId;
  return clean;
};

// Initialize trigger engine
const triggerEngine = new TriggerEngineService();

/**
 * Supported event types for validation
 */
const VALID_EVENT_TYPES = [
  'vesting',
  'document_signing',
  'compliance_deadline',
  'equity_grant',
  'share_transfer',
  'company_update',
  'custom'
];

/**
 * Supported trigger types for validation
 */
const VALID_TRIGGER_TYPES = [
  'immediate',
  'scheduled',
  'delayed',
  'recurring'
];

/**
 * Build filter query from request parameters
 * @param {Object} query - Request query parameters
 * @returns {Object} Database filter
 */
const buildTriggerFilter = (query) => {
  const filter = {};

  if (query.eventType) {
    filter.eventType = query.eventType;
  }

  if (query.companyId) {
    filter.companyId = query.companyId;
  }

  if (query.isActive !== undefined) {
    filter.isActive = query.isActive === 'true';
  }

  if (query.triggerType) {
    filter.triggerType = query.triggerType;
  }

  if (query.search) {
    filter.$or = [
      { name: { $regex: query.search, $options: 'i' } },
      { triggerId: { $regex: query.search, $options: 'i' } }
    ];
  }

  return filter;
};

/**
 * Validate required fields for trigger creation
 * @param {Object} data - Request body
 * @returns {Object} Validation result
 */
const validateTriggerData = (data) => {
  const errors = [];

  if (!data.triggerId) {
    errors.push('triggerId is required');
  }

  if (!data.name) {
    errors.push('name is required');
  }

  if (!data.eventType) {
    errors.push('eventType is required');
  } else if (!VALID_EVENT_TYPES.includes(data.eventType)) {
    errors.push(`Invalid eventType. Must be one of: ${VALID_EVENT_TYPES.join(', ')}`);
  }

  if (!data.triggerType) {
    errors.push('triggerType is required');
  } else if (!VALID_TRIGGER_TYPES.includes(data.triggerType)) {
    errors.push(`Invalid triggerType. Must be one of: ${VALID_TRIGGER_TYPES.join(', ')}`);
  }

  if (!data.messageTemplate) {
    errors.push('messageTemplate is required');
  } else {
    if (!data.messageTemplate.subject) {
      errors.push('messageTemplate.subject is required');
    }
    if (!data.messageTemplate.body) {
      errors.push('messageTemplate.body is required');
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
};

/**
 * Create a new message trigger
 * POST /api/v1/message-triggers
 */
exports.createTrigger = async (req, res) => {
  try {
    const validation = validateTriggerData(req.body);

    if (!validation.valid) {
      return res.status(400).json({
        message: `Validation failed: ${validation.errors.join(', ')}`
      });
    }
    // Issue #1030: a null company must not be written onto a new trigger —
    // it would create a row no tenant owns, which the list path then can
    // only surface to an unscoped reader.
    const triggerCompanyId = resolveTargetCompanyId(req);
    if (!triggerCompanyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }


    const triggerData = {
      triggerId: req.body.triggerId,
      name: req.body.name,
      description: req.body.description,
      eventType: req.body.eventType,
      triggerType: req.body.triggerType,
      messageTemplate: req.body.messageTemplate,
      triggerRules: req.body.triggerRules,
      schedule: req.body.schedule,
      recipients: sanitizeRecipientConfig(req.body.recipients),
      deliveryChannels: req.body.deliveryChannels || ['in_app'],
      isActive: req.body.isActive !== undefined ? req.body.isActive : true,
      // Issue #988: write-side — companyId came from the body, so a trigger
      // could be created under another tenant.
      companyId: triggerCompanyId,
      priority: req.body.priority || 'normal',
      metadata: req.body.metadata,
      createdBy: req.user?._id
    };

    const savedTrigger = await databaseAdapter.create('MessageTrigger', triggerData);
    res.status(201).json(savedTrigger);

  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        message: 'A trigger with this triggerId already exists'
      });
    }
    res.status(500).json({
      message: 'Failed to create trigger',
      error: error.message
    });
  }
};

/**
 * Get all triggers with optional filtering
 * GET /api/v1/message-triggers
 */
exports.getTriggers = async (req, res) => {
  try {
    // Issue #1030: buildTriggerFilter read companyId straight from req.query
    // with `if (query.companyId)`, so naming another tenant read theirs and
    // OMITTING it read every tenant's triggers. My #988 fix pinned the CREATE
    // path in this file and left the list path entirely unscoped.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId && !isScopeAdmin(req)) {
      return res.status(200).json({ triggers: [], total: 0, page: 1, limit: 0 });
    }

    const filter = buildTriggerFilter({ ...req.query, companyId: scopedCompanyId });

    // Pagination
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const options = {
      skip,
      limit,
      sort: { createdAt: -1 }
    };

    const [triggers, total] = await Promise.all([
      databaseAdapter.find('MessageTrigger', filter, options),
      databaseAdapter.count ? databaseAdapter.count('MessageTrigger', filter) : 0
    ]);

    res.status(200).json({
      triggers,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + triggers.length < total
      }
    });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to retrieve triggers',
      error: error.message
    });
  }
};

/**
 * Get a trigger by ID
 * GET /api/v1/message-triggers/:id
 */
exports.getTriggerById = async (req, res) => {
  try {
    const trigger = await resolveOwnedTrigger(req, res);
    if (!trigger) return undefined;

    res.status(200).json({ trigger });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to retrieve trigger',
      error: error.message
    });
  }
};

/**
 * Update a trigger
 * PUT /api/v1/message-triggers/:id
 */
exports.updateTrigger = async (req, res) => {
  try {
    // Issue #1102: `companyId` was NOT stripped, so this was a tenancy
    // reassignment primitive as well as an unguarded edit — the same shape as
    // #1021's updateTask. The global gate blocks a body naming the VICTIM's
    // company (the one request an attacker has no reason to send) but ALLOWS
    // one naming the attacker's own, since that matches the caller. So the
    // theft direction was the one left open. Stripped rather than validated:
    // this endpoint has no legitimate reason to move a trigger between
    // companies, and a field that cannot be set cannot be set wrongly.
    const updateData = { ...req.body };
    delete updateData.triggerId;
    delete updateData._id;
    delete updateData.row_id;
    delete updateData.companyId;

    // Issue #1194: the same deferred-parameter problem on the update path —
    // a trigger's recipient config could be rewritten to target another tenant.
    if (updateData.recipients !== undefined) {
      updateData.recipients = sanitizeRecipientConfig(updateData.recipients);
    }

    // Validate eventType if provided
    if (updateData.eventType && !VALID_EVENT_TYPES.includes(updateData.eventType)) {
      return res.status(400).json({
        message: `Invalid eventType. Must be one of: ${VALID_EVENT_TYPES.join(', ')}`
      });
    }

    // Validate triggerType if provided
    if (updateData.triggerType && !VALID_TRIGGER_TYPES.includes(updateData.triggerType)) {
      return res.status(400).json({
        message: `Invalid triggerType. Must be one of: ${VALID_TRIGGER_TYPES.join(', ')}`
      });
    }

    // Validation above runs FIRST, so a malformed eventType/triggerType still
    // answers 400 rather than having the scope check turn it into a 404.
    const existing = await resolveOwnedTrigger(req, res);
    if (!existing) return undefined;

    const updatedTrigger = await databaseAdapter.findByIdAndUpdate(
      'MessageTrigger',
      req.params.id,
      updateData,
      { new: true }
    );

    res.status(200).json({ trigger: updatedTrigger });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to update trigger',
      error: error.message
    });
  }
};

/**
 * Delete a trigger
 * DELETE /api/v1/message-triggers/:id
 */
exports.deleteTrigger = async (req, res) => {
  try {
    // Authorize before destroying. Inspecting the delete's return value, as
    // this did, is both too late to deny AND dead code: the adapter returns a
    // count object, always truthy, so deleting a nonexistent id reported
    // success. The 404 is now reachable for the first time.
    const existing = await resolveOwnedTrigger(req, res);
    if (!existing) return undefined;

    await databaseAdapter.findByIdAndDelete('MessageTrigger', req.params.id);

    res.status(200).json({ message: 'Trigger deleted successfully' });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to delete trigger',
      error: error.message
    });
  }
};

/**
 * Activate a trigger
 * POST /api/v1/message-triggers/:id/activate
 */
exports.activateTrigger = async (req, res) => {
  try {
    // Silencing or enabling another company's automation without their
    // knowledge — the withholding half of this controller's exposure.
    const existing = await resolveOwnedTrigger(req, res);
    if (!existing) return undefined;

    const updatedTrigger = await databaseAdapter.findByIdAndUpdate(
      'MessageTrigger',
      req.params.id,
      { isActive: true },
      { new: true }
    );

    res.status(200).json({
      message: 'Trigger activated',
      trigger: updatedTrigger
    });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to activate trigger',
      error: error.message
    });
  }
};

/**
 * Deactivate a trigger
 * POST /api/v1/message-triggers/:id/deactivate
 */
exports.deactivateTrigger = async (req, res) => {
  try {
    // Silencing or enabling another company's automation without their
    // knowledge — the withholding half of this controller's exposure.
    const existing = await resolveOwnedTrigger(req, res);
    if (!existing) return undefined;

    const updatedTrigger = await databaseAdapter.findByIdAndUpdate(
      'MessageTrigger',
      req.params.id,
      { isActive: false },
      { new: true }
    );

    res.status(200).json({
      message: 'Trigger deactivated',
      trigger: updatedTrigger
    });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to deactivate trigger',
      error: error.message
    });
  }
};

/**
 * Test a trigger with sample payload
 * POST /api/v1/message-triggers/:id/test
 */
exports.testTrigger = async (req, res) => {
  try {
    const trigger = await resolveOwnedTrigger(req, res);
    if (!trigger) return undefined;

    const testPayload = req.body.testPayload || {};

    // Evaluate rules
    const rulesPassed = triggerEngine.evaluateRules(trigger.triggerRules, testPayload);

    // Generate preview message
    const preview = {
      subject: triggerEngine.substituteVariables(
        trigger.messageTemplate.subject,
        testPayload
      ),
      body: triggerEngine.substituteVariables(
        trigger.messageTemplate.body,
        testPayload
      ),
      channels: trigger.deliveryChannels || ['in_app']
    };

    res.status(200).json({
      triggerId: trigger.triggerId,
      rulesPassed,
      preview,
      missingVariables: findMissingVariables(trigger.messageTemplate, testPayload)
    });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to test trigger',
      error: error.message
    });
  }
};

/**
 * Get trigger execution history
 * GET /api/v1/message-triggers/:id/history
 */
exports.getTriggerHistory = async (req, res) => {
  try {
    const trigger = await resolveOwnedTrigger(req, res);
    if (!trigger) return undefined;

    const limit = Math.min(parseInt(req.query.limit) || 50, 100);
    const skip = parseInt(req.query.offset) || 0;

    const history = await databaseAdapter.find(
      'TriggerHistory',
      { triggerId: trigger.triggerId },
      {
        limit,
        skip,
        sort: { executedAt: -1 }
      }
    );

    res.status(200).json({
      triggerId: trigger.triggerId,
      history,
      stats: {
        totalExecutions: trigger.fireCount || 0,
        lastFiredAt: trigger.lastFiredAt
      }
    });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to retrieve trigger history',
      error: error.message
    });
  }
};

/**
 * Manually fire a trigger
 * POST /api/v1/message-triggers/:id/fire
 */
exports.fireManualTrigger = async (req, res) => {
  try {
    const trigger = await resolveOwnedTrigger(req, res);
    if (!trigger) return undefined;

    const payload = req.body.payload || {};
    const recipientIds = req.body.recipientIds;

    // Generate message
    const message = await triggerEngine.generateMessage(trigger, payload);

    // Get recipients
    //
    // Issue #1140: a gap in my own #1102 fix, and the shape is worth stating.
    // #1102 guarded WHICH TRIGGER may be fired and not WHO IT IS SENT TO —
    // `recipientIds` went straight into an unscoped `User` lookup. So a caller
    // could fire a trigger they legitimately own and have its content
    // dispatched to arbitrary users at other companies by naming their ids.
    //
    // That is the inverse of every other finding in this sweep: not "read a
    // record you don't own", but "use a record you DO own as a delivery
    // mechanism aimed at people you don't". Guarding the subject of an action
    // is not the same as guarding its object — and #1102's own text named this
    // second vector explicitly. I fixed the one I had reproduced and failed to
    // carry the other forward, which is the real lesson here: an issue that
    // names two vectors needs both closed or the remainder re-filed, not left
    // implicit in a closing comment.
    //
    // Recipients are confined to the TRIGGER's company rather than the
    // caller's. Those are the same thing for a non-platform caller after
    // resolveOwnedTrigger, but a platform caller legitimately firing another
    // company's trigger must reach that company's users, not their own.
    let recipients = [];
    if (recipientIds && recipientIds.length > 0) {
      const requested = await databaseAdapter.find(
        'User',
        { _id: { $in: recipientIds } },
        {}
      );

      // Equality asserted on the way out rather than trusted from a filter:
      // ZeroDB substring-matches string fields (#875), and tenancy that cannot
      // be established is denied rather than assumed (#970).
      const triggerCompanyId = trigger.companyId;
      recipients = (requested || []).filter(
        (u) => u && u.companyId && String(u.companyId) === String(triggerCompanyId)
      );

      // Refuse the whole dispatch if ANY named recipient was foreign, rather
      // than silently delivering to the subset that passed. A partial send
      // reported as success hides the attempt, and the caller gets no signal
      // that their recipient list was altered.
      if (recipients.length !== (requested || []).length) {
        return res.status(403).json({
          message: 'Access denied: one or more recipients belong to another company'
        });
      }
    } else if (trigger.recipients) {
      // Issue #1194: this branch — the one I asserted still WORKED in #1140's
      // tests without asking whether it was SAFE — resolved the trigger's
      // stored recipient config with no company term. Passing the trigger's
      // company makes the manual and automatic paths agree; the engine refuses
      // outright when it is null.
      recipients = await triggerEngine.resolveRecipients(
        trigger.recipients,
        payload,
        trigger.companyId
      );
    }

    // Dispatch message
    await triggerEngine.dispatchMessage(message, recipients, trigger);

    // Log execution
    await triggerEngine.logTriggerExecution(trigger, message, recipients, 'success');

    // Update trigger stats.
    //
    // Issue #1657: this passed `trigger._id`, which is ALWAYS undefined.
    // `trigger` comes from resolveOwnedTrigger → databaseAdapter.findById, and
    // the adapter's unwrap attaches only `row_id`, never `_id` (#1178). So
    // `findByIdAndUpdate` hit the #818 falsy-id guard and threw — AFTER the
    // message had already dispatched and the success execution log had already
    // been written.
    //
    // The caller therefore got a 500 for a trigger that genuinely fired. That
    // is the worst ordering in this bug family (#1618, #1629, #1642, #1650):
    // the response actively misreports what happened, and a client that
    // retries on the 500 sends the message a second time.
    //
    // `triggerId` is the business id — models/MessageTrigger.js declares it,
    // the response below already returns it, and databaseAdapter._resolveById
    // can look it up. `row_id` is the fallback for a row written before the
    // business id existed.
    //
    // Wrapped so a stats failure can no longer rewrite the outcome of a send.
    // Bookkeeping here is derived data; it is not worth telling a caller their
    // message failed when it did not. The failure is logged instead — the same
    // choice the webhook delivery path makes (#1642).
    const triggerKey = trigger.triggerId ?? trigger.row_id ?? trigger._id ?? null;
    if (triggerKey) {
      try {
        await databaseAdapter.findByIdAndUpdate(
          'MessageTrigger',
          triggerKey,
          {
            lastFiredAt: new Date(),
            $inc: { fireCount: 1 }
          },
          { new: true }
        );
      } catch (statsError) {
        console.error(
          `[messageTrigger] fired ${triggerKey} but could not update its stats:`,
          statsError.message
        );
      }
    } else {
      console.error('[messageTrigger] fired a trigger with no resolvable id; stats not updated');
    }

    res.status(200).json({
      message: 'Trigger fired successfully',
      triggerId: trigger.triggerId,
      recipientCount: recipients.length
    });

  } catch (error) {
    res.status(500).json({
      message: 'Failed to fire trigger',
      error: error.message
    });
  }
};

/**
 * Get supported event types
 * GET /api/v1/message-triggers/event-types
 */
exports.getEventTypes = async (req, res) => {
  res.status(200).json({
    eventTypes: VALID_EVENT_TYPES,
    descriptions: {
      vesting: 'Equity vesting events',
      document_signing: 'Document signature requests and completions',
      compliance_deadline: 'Compliance and regulatory deadlines',
      equity_grant: 'New equity grants',
      share_transfer: 'Share transfer events',
      company_update: 'Company-wide updates and announcements',
      custom: 'Custom event types'
    }
  });
};

/**
 * Get supported trigger types
 * GET /api/v1/message-triggers/trigger-types
 */
exports.getTriggerTypes = async (req, res) => {
  res.status(200).json({
    triggerTypes: VALID_TRIGGER_TYPES,
    descriptions: {
      immediate: 'Fire immediately when event occurs',
      scheduled: 'Fire at a specific scheduled time',
      delayed: 'Fire after a delay from the event',
      recurring: 'Fire on a recurring schedule (cron)'
    }
  });
};

/**
 * Helper: Find missing variables in template
 * @param {Object} template - Message template
 * @param {Object} payload - Test payload
 * @returns {Array} List of missing variables
 */
function findMissingVariables(template, payload) {
  const missing = [];
  const variablePattern = /\{\{(\w+(?:\.\w+)*)\}\}/g;

  const checkTemplate = (text) => {
    if (!text) return;
    let match;
    while ((match = variablePattern.exec(text)) !== null) {
      const varName = match[1];
      const value = getNestedValue(payload, varName);
      if (value === undefined) {
        if (!missing.includes(varName)) {
          missing.push(varName);
        }
      }
    }
  };

  checkTemplate(template.subject);
  checkTemplate(template.body);
  checkTemplate(template.htmlBody);

  return missing;
}

/**
 * Helper: Get nested object value
 */
function getNestedValue(obj, path) {
  if (!obj || !path) return undefined;
  const keys = path.split('.');
  let value = obj;
  for (const key of keys) {
    if (value === undefined || value === null) return undefined;
    value = value[key];
  }
  return value;
}
