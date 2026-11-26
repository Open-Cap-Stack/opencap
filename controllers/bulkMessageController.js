/**
 * BulkMessage Controller
 * Issue #86: Create Bulk Messaging System
 *
 * API controller for bulk messaging operations including
 * CRUD, sending, scheduling, and delivery tracking.
 */
const databaseAdapter = require('../services/databaseAdapter');
const bulkMessageService = require('../services/bulkMessageService');
const { sanitizeString, isValidObjectId } = require('../utils/inputSanitizer');

const { resolveTargetCompanyId, isCompanyScopeSatisfied } = require('../middleware/companyScope');

const VALID_MESSAGE_TYPES = ['email', 'sms', 'notification', 'in-app'];
const VALID_STATUSES = ['draft', 'scheduled', 'processing', 'sent', 'partially_sent', 'failed', 'cancelled'];

/**
 * Issue #1022: resolve a bulk message by id and confirm the caller's company
 * owns it.
 *
 * NINE handlers in this file fetched by `req.params.id` with no company check:
 * getBulkMessageById, updateBulkMessage, deleteBulkMessage, sendBulkMessage,
 * scheduleBulkMessage, cancelScheduledMessage, previewRecipients,
 * getDeliveryStatus and retryFailedRecipients. The issue named the file rather
 * than the handlers; auditing every `exports.*` is what produced that count.
 *
 * The write side is the serious half, because this controller SENDS MESSAGES.
 * sendBulkMessage and retryFailedRecipients dispatch another company's drafted
 * communication to its recipient list; cancelScheduledMessage suppresses a send
 * they were relying on. So this is not only a cross-tenant read of recipient
 * lists and message bodies — it is the ability to transmit or withhold mail on
 * another tenant's behalf, under their name.
 *
 * Answers 404 rather than 403 for a foreign message, identical to the
 * not-found these handlers already return, so ids cannot be enumerated.
 */
const resolveOwnedMessage = async (req, res) => {
  const message = await databaseAdapter.findById('BulkMessage', req.params.id);

  if (!message) {
    res.status(404).json({ message: 'Bulk message not found' });
    return null;
  }

  // One shared decision (#984), which reads the #970 tenancy aliases, denies
  // when tenancy is indeterminable, and already reflects #1007's narrowing of
  // `admin` — with no local role list here to go stale.
  if (!isCompanyScopeSatisfied(message, req.user)) {
    res.status(404).json({ message: 'Bulk message not found' });
    return null;
  }

  return message;
};

/**
 * Sanitize bulk message input to prevent XSS and injection attacks
 * Issue #387
 */
const sanitizeBulkMessageInput = (data) => {
  const sanitized = { ...data };

  // Sanitize string fields
  if (sanitized.subject) {
    sanitized.subject = sanitizeString(sanitized.subject);
  }
  if (sanitized.content) {
    sanitized.content = sanitizeString(sanitized.content);
  }

  // Validate IDs
  if (sanitized.bulkMessageId && !isValidObjectId(sanitized.bulkMessageId)) {
    throw new Error('Invalid bulkMessageId format');
  }
  if (sanitized.companyId && !isValidObjectId(sanitized.companyId)) {
    throw new Error('Invalid companyId format');
  }
  if (sanitized.senderId && !isValidObjectId(sanitized.senderId)) {
    throw new Error('Invalid senderId format');
  }

  return sanitized;
};

/**
 * Build query filter from request query parameters
 * @param {Object} query - Request query parameters
 * @returns {Object} MongoDB-style query filter
 */
const buildBulkMessageFilter = (query, scopedCompanyId) => {
  const filter = {};

  // Issue #1022: the filter used to take `query.companyId` and apply it only
  // when the CALLER supplied one — so the ordinary request (no query params)
  // built an unconstrained `{}` and listed every tenant's bulk messages. The
  // company is now resolved server-side and always applied; an absent value is
  // a refusal at the call site rather than a missing filter key, because an
  // undefined value in a ZeroDB filter matches everything (#1033).
  filter.companyId = scopedCompanyId;

  if (query.status) {
    const statuses = query.status.split(',').map(s => s.trim());
    if (statuses.length === 1) {
      filter.status = statuses[0];
    } else {
      filter.status = { $in: statuses };
    }
  }

  if (query.messageType) {
    filter.messageType = query.messageType;
  }

  if (query.senderId) {
    filter.senderId = query.senderId;
  }

  return filter;
};

/**
 * Create a new bulk message
 * POST /api/v1/bulk-messages
 */
exports.createBulkMessage = async (req, res) => {
  try {
    // Issue #387: Sanitize input to prevent XSS and injection attacks
    let sanitizedData;
    try {
      sanitizedData = sanitizeBulkMessageInput(req.body);
    } catch (sanitizeError) {
      return res.status(400).json({ message: sanitizeError.message });
    }

    // Issue #1022: companyId came from the request body, so a caller could
    // create a bulk message inside another company — which then becomes a
    // sendable message attributed to that tenant. Resolved server-side.
    const resolvedCompanyId = resolveTargetCompanyId(req);

    const {
      bulkMessageId,
      senderId,
      subject,
      content,
      messageType,
      recipientFilter,
      templateVariables,
      rateLimiting,
      metadata,
      tags
    } = sanitizedData;

    // Validate required fields
    if (!bulkMessageId || !senderId || !subject || !content || !messageType || !recipientFilter) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    // Validation above runs first, so a malformed body still answers 400
    // rather than being reported as an authorization failure.
    if (!resolvedCompanyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    // Validate messageType
    if (!VALID_MESSAGE_TYPES.includes(messageType)) {
      return res.status(400).json({
        message: `Invalid messageType. Must be one of: ${VALID_MESSAGE_TYPES.join(', ')}`
      });
    }

    const bulkMessageData = {
      bulkMessageId,
      companyId: resolvedCompanyId,
      senderId,
      subject,
      content,
      messageType,
      recipientFilter,
      templateVariables,
      rateLimiting,
      metadata,
      tags,
      status: 'draft'
    };

    const savedMessage = await databaseAdapter.create('BulkMessage', bulkMessageData);
    res.status(201).json({ bulkMessage: savedMessage });
  } catch (error) {
    console.error('Error creating bulk message:', error);
    res.status(500).json({ message: 'Failed to create bulk message', error: error.message });
  }
};

/**
 * Get all bulk messages with optional filtering and pagination
 * GET /api/v1/bulk-messages
 */
exports.getBulkMessages = async (req, res) => {
  try {
    // A falsy company must mean "return nothing", not "return everything"
    // (#850/#1033). Answered as an empty page rather than an error, matching
    // the convention the other list endpoints in this codebase settled on.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId) {
      return res.status(200).json({ bulkMessages: [], total: 0, hasMore: false });
    }

    const filter = buildBulkMessageFilter(req.query, scopedCompanyId);
    const limit = Math.max(parseInt(req.query.limit) || 50, 1);
    const skip = Math.max(parseInt(req.query.offset) || 0, 0);

    const found = await databaseAdapter.find('BulkMessage', filter, {
      skip,
      limit,
      sort: { createdAt: -1 }
    });

    // ZeroDB substring-matches string fields, so a companyId filter alone is
    // not a guarantee of an exact match: 'ainative-studio' also matches
    // 'ainative-studio-team' rows, and those are real neighbouring tenants in
    // production (#875). Assert equality on the way out.
    const bulkMessages = (found || []).filter(
      (m) => m && String(m.companyId) === String(scopedCompanyId)
    );

    let total = 0;
    if (databaseAdapter.count) {
      total = await databaseAdapter.count('BulkMessage', filter);
    } else {
      total = bulkMessages.length;
    }

    const hasMore = skip + bulkMessages.length < total;

    res.status(200).json({
      bulkMessages,
      total,
      hasMore
    });
  } catch (error) {
    console.error('Error retrieving bulk messages:', error);
    res.status(500).json({ message: 'Failed to retrieve bulk messages', error: error.message });
  }
};

/**
 * Get a bulk message by ID
 * GET /api/v1/bulk-messages/:id
 */
exports.getBulkMessageById = async (req, res) => {
  try {
    const bulkMessage = await resolveOwnedMessage(req, res);
    if (!bulkMessage) return undefined;

    res.status(200).json({ bulkMessage });
  } catch (error) {
    console.error('Error retrieving bulk message:', error);
    res.status(500).json({ message: 'Failed to retrieve bulk message', error: error.message });
  }
};

/**
 * Update a bulk message (only draft messages can be updated)
 * PUT /api/v1/bulk-messages/:id
 */
exports.updateBulkMessage = async (req, res) => {
  try {
    const existingMessage = await resolveOwnedMessage(req, res);
    if (!existingMessage) return undefined;

    // Only allow updates to draft messages
    if (existingMessage.status !== 'draft' && existingMessage.status !== 'scheduled') {
      return res.status(400).json({ message: 'Cannot update a sent message' });
    }

    const allowedUpdates = [
      'subject', 'content', 'messageType', 'recipientFilter',
      'templateVariables', 'rateLimiting', 'metadata', 'tags'
    ];

    const updateData = {};
    allowedUpdates.forEach(field => {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    });

    const updatedMessage = await databaseAdapter.findByIdAndUpdate(
      'BulkMessage',
      req.params.id,
      updateData,
      { new: true }
    );

    res.status(200).json({ bulkMessage: updatedMessage });
  } catch (error) {
    console.error('Error updating bulk message:', error);
    res.status(500).json({ message: 'Failed to update bulk message', error: error.message });
  }
};

/**
 * Delete a bulk message
 * DELETE /api/v1/bulk-messages/:id
 */
exports.deleteBulkMessage = async (req, res) => {
  try {
    // Issue #1022: this deleted FIRST and then inspected the return value for
    // existence — so by the time it had anything to check, the row was gone.
    //
    // And the check was dead code regardless: databaseAdapter's
    // findByIdAndDelete returns the raw ZeroDB result, a count object, which is
    // always truthy. So `if (!deletedMessage)` could never fire and a delete of
    // a nonexistent id reported success. Same trap as #940/#975.
    //
    // Note Task's model-level findByIdAndDelete DOES return the document (it
    // re-fetches), which is why #1021's equivalent guard in taskController was
    // live while this one was not. The two layers differ, so each needs
    // checking rather than assuming.
    const existing = await resolveOwnedMessage(req, res);
    if (!existing) return undefined;

    await databaseAdapter.findByIdAndDelete('BulkMessage', req.params.id);

    res.status(200).json({ message: 'Bulk message deleted' });
  } catch (error) {
    console.error('Error deleting bulk message:', error);
    res.status(500).json({ message: 'Failed to delete bulk message', error: error.message });
  }
};

/**
 * Send a bulk message immediately
 * POST /api/v1/bulk-messages/:id/send
 */
exports.sendBulkMessage = async (req, res) => {
  try {
    const message = await resolveOwnedMessage(req, res);
    if (!message) return undefined;

    // Check if message has already been sent
    if (message.status === 'sent' || message.status === 'partially_sent') {
      return res.status(400).json({ message: 'Message has already been sent' });
    }

    if (message.status === 'processing') {
      return res.status(400).json({ message: 'Message is currently being processed' });
    }

    // Send the message
    const result = await bulkMessageService.sendBulkMessage(message);

    res.status(200).json({
      success: result.success,
      totalRecipients: result.totalRecipients,
      sent: result.sent,
      failed: result.failed
    });
  } catch (error) {
    console.error('Error sending bulk message:', error);
    res.status(500).json({ message: 'Failed to send bulk message', error: error.message });
  }
};

/**
 * Schedule a bulk message for future delivery
 * POST /api/v1/bulk-messages/:id/schedule
 */
exports.scheduleBulkMessage = async (req, res) => {
  try {
    const { scheduledAt } = req.body;

    if (!scheduledAt) {
      return res.status(400).json({ message: 'scheduledAt is required' });
    }

    const scheduledTime = new Date(scheduledAt);

    // Validate scheduled time is in the future
    if (scheduledTime <= new Date()) {
      return res.status(400).json({ message: 'Scheduled time must be in the future' });
    }

    const message = await resolveOwnedMessage(req, res);
    if (!message) return undefined;

    // Only draft messages can be scheduled
    if (message.status !== 'draft') {
      return res.status(400).json({ message: 'Only draft messages can be scheduled' });
    }

    const updatedMessage = await databaseAdapter.findByIdAndUpdate(
      'BulkMessage',
      req.params.id,
      {
        status: 'scheduled',
        scheduledAt: scheduledTime
      },
      { new: true }
    );

    res.status(200).json({
      message: 'Message scheduled successfully',
      bulkMessage: updatedMessage
    });
  } catch (error) {
    console.error('Error scheduling bulk message:', error);
    res.status(500).json({ message: 'Failed to schedule bulk message', error: error.message });
  }
};

/**
 * Cancel a scheduled message
 * POST /api/v1/bulk-messages/:id/cancel
 */
exports.cancelScheduledMessage = async (req, res) => {
  try {
    const message = await resolveOwnedMessage(req, res);
    if (!message) return undefined;

    if (message.status !== 'scheduled') {
      return res.status(400).json({ message: 'Only scheduled messages can be cancelled' });
    }

    const updatedMessage = await databaseAdapter.findByIdAndUpdate(
      'BulkMessage',
      req.params.id,
      {
        status: 'cancelled',
        cancelledAt: new Date()
      },
      { new: true }
    );

    res.status(200).json({
      message: 'Scheduled message cancelled',
      bulkMessage: updatedMessage
    });
  } catch (error) {
    console.error('Error cancelling scheduled message:', error);
    res.status(500).json({ message: 'Failed to cancel scheduled message', error: error.message });
  }
};

/**
 * Preview recipients for a bulk message
 * GET /api/v1/bulk-messages/:id/recipients
 */
exports.previewRecipients = async (req, res) => {
  try {
    const message = await resolveOwnedMessage(req, res);
    if (!message) return undefined;

    // Issue #1110: #1022's resolveOwnedMessage above proves the MESSAGE belongs
    // to the caller's company; it says nothing about who the message's
    // caller-supplied recipientFilter reaches. Without the company argument
    // this preview returned other tenants' stakeholder names, emails and roles
    // for a filter of `{ filterType: 'all' }`.
    const recipients = await bulkMessageService.getRecipientsByFilter(
      message.recipientFilter,
      message.companyId
    );

    res.status(200).json({
      recipients,
      totalCount: recipients.length
    });
  } catch (error) {
    console.error('Error previewing recipients:', error);
    res.status(500).json({ message: 'Failed to preview recipients', error: error.message });
  }
};

/**
 * Get delivery status for a bulk message
 * GET /api/v1/bulk-messages/:id/status
 */
exports.getDeliveryStatus = async (req, res) => {
  try {
    const message = await resolveOwnedMessage(req, res);
    if (!message) return undefined;

    const failedRecipients = (message.recipients || []).filter(r => r.status === 'failed');

    res.status(200).json({
      status: message.status,
      deliveryStats: message.deliveryStats || {},
      sentAt: message.sentAt,
      completedAt: message.completedAt,
      failedRecipients
    });
  } catch (error) {
    console.error('Error getting delivery status:', error);
    res.status(500).json({ message: 'Failed to get delivery status', error: error.message });
  }
};

/**
 * Retry sending to failed recipients
 * POST /api/v1/bulk-messages/:id/retry
 */
exports.retryFailedRecipients = async (req, res) => {
  try {
    const message = await resolveOwnedMessage(req, res);
    if (!message) return undefined;

    const failedRecipients = (message.recipients || []).filter(r => r.status === 'failed');

    if (failedRecipients.length === 0) {
      return res.status(400).json({ message: 'No failed recipients to retry' });
    }

    const result = await bulkMessageService.retryFailedRecipients(message);

    res.status(200).json({
      success: result.success,
      retried: result.retried,
      succeeded: result.succeeded,
      stillFailed: result.stillFailed
    });
  } catch (error) {
    console.error('Error retrying failed recipients:', error);
    res.status(500).json({ message: 'Failed to retry failed recipients', error: error.message });
  }
};

/**
 * Get message history for a company
 * GET /api/v1/bulk-messages/history
 */
exports.getMessageHistory = async (req, res) => {
  try {
    const { limit = 50, offset = 0 } = req.query;

    // Issue #1022: this took `companyId` straight from req.query and checked
    // only that it was PRESENT — a presence check reads like authorization and
    // provides none (the #1034/#989 shape). Naming another tenant returned
    // their entire bulk-message history: subjects, bodies and recipient lists.
    //
    // resolveTargetCompanyId honours a client-supplied target for platform
    // callers only and otherwise returns the JWT's company. A falsy resolution
    // must mean "nothing", not "no filter" — an absent companyId in a ZeroDB
    // filter matches every tenant (#1033), which is how several of these
    // became whole-table reads.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(400).json({ message: 'companyId is required' });
    }

    const messages = await databaseAdapter.find('BulkMessage', { companyId }, {
      skip: parseInt(offset),
      limit: parseInt(limit),
      sort: { createdAt: -1 }
    });

    let total = 0;
    if (databaseAdapter.count) {
      total = await databaseAdapter.count('BulkMessage', { companyId });
    } else {
      total = messages.length;
    }

    res.status(200).json({
      messages,
      total,
      hasMore: parseInt(offset) + messages.length < total
    });
  } catch (error) {
    console.error('Error getting message history:', error);
    res.status(500).json({ message: 'Failed to get message history', error: error.message });
  }
};
