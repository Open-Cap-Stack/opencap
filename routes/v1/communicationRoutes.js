/**
 * Communication Routes - v1
 *
 * Issue #1043: every route in this file was gated by hasRole alone, with NO
 * company-ownership check of any kind — and the Communication model carried no
 * tenancy field at all, so there was nothing to check against. Any
 * founder/manager/service_provider could list every communication on the
 * platform (`Communication.find({})`, no filter whatsoever), read any thread or
 * any user's messages by id, and update or DELETE any message.
 *
 * WHY THE FIX IS HERE AND NOT IN controllers/Communication.js
 *
 * This issue was closed twice against a fix applied to
 * controllers/Communication.js. That file is dead code: nothing live requires
 * it — verified again, `grep -rn "controllers/Communication"` across app.js,
 * routes, services, controllers, middleware and models returns nothing, and
 * only its own unit test references it. The handlers that actually serve
 * /api/v1/communications are defined INLINE below, so the fix belongs here.
 * That file-identity mismatch is what the issue was reopened for, twice.
 */

const express = require('express');
const { authenticateToken } = require('../../middleware/authMiddleware');
const { hasRole } = require('../../middleware/rbacMiddleware');
const Communication = require('../../models/Communication');
const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
  isPlatformRole
} = require('../../middleware/companyScope');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');

// Apply authentication middleware to all routes
router.use(authenticateToken);

/**
 * Issue #1043: resolve a communication by its business id and authorize it
 * against the caller's company.
 *
 * Answers 404 rather than 403 on a foreign record, so communicationIds cannot
 * be enumerated — existence is itself a disclosure here, since these records
 * hold message bodies and the ids are a short predictable shape (`COM-` plus 8
 * hex characters).
 *
 * Delegates the decision to isCompanyScopeSatisfied rather than comparing a
 * field name, so it inherits the #970 alias list, the #970
 * deny-on-undeterminable-tenancy rule — which is what covers rows written
 * before companyId existed on this model — and #1007's case-normalised
 * platform-role check.
 *
 * @returns {Promise<Object|null>} the record, or null once a response was sent
 */
const resolveOwnedCommunication = async (req, res, id) => {
  const communication = await Communication.findOne({ communicationId: id });

  if (!communication) {
    res.status(404).json({ message: 'Communication not found' });
    return null;
  }

  if (!isCompanyScopeSatisfied(communication, req.user)) {
    res.status(404).json({ message: 'Communication not found' });
    return null;
  }

  return communication;
};

/**
 * Issue #1043: keep only the rows belonging to the caller's company.
 *
 * Used by the three collection reads (list / by-thread / by-user). A platform
 * role sees everything; everyone else sees exact matches only, and never an
 * untenanted legacy row.
 *
 * Compared in JS rather than pushed into the query because #979 found ZeroDB
 * read filters substring-match instead of matching exactly, so a company id
 * that is a substring of another tenant's could survive a store-side filter.
 * Here the comparison is exact and verifiable.
 */
const scopeToCompany = (rows, req) => {
  const list = Array.isArray(rows) ? rows : [];
  if (isPlatformRole(req.user?.role)) return list;
  return list.filter((row) => isCompanyScopeSatisfied(row, req.user));
};

/**
 * Issue #1753: BOTH create routes accept a caller-supplied `ThreadId`, and
 * #1043 guarded only `POST /thread`.
 *
 * A `ThreadId` naming an EXISTING conversation makes the write an append to
 * that conversation. `POST /thread` refused a foreign one; `POST /` accepted
 * the identical body and wrote the row, measured:
 *
 *     POST /thread  -> 404 Thread not found
 *     POST /        -> 201, create() called with ThreadId: THREAD-victim
 *
 * SCOPE OF THE RISK, STATED HONESTLY so nobody weakens this on a false premise
 * or over-claims it in a changelog: the injected row was NOT readable by the
 * other tenant. Every read in this file goes through `scopeToCompany`, which
 * filters on the READER's company, and #1043 also stamps `companyId`
 * server-side from the JWT — so the row was correctly tenanted to its author
 * and silently dropped from the victim's reads. Verified against all five read
 * paths, not assumed.
 *
 * So this closes a defence-in-depth gap, not a live breach. It is still worth
 * closing because the boundary was being held by the `companyId` stamping
 * rather than by any decision about `ThreadId`: relax the stamping, honour a
 * client `companyId` for a non-platform role, or add a "thread participants"
 * read that queries by `ThreadId` without re-scoping, and the injection the
 * `/thread` comment describes becomes real with no test to catch it. That is
 * the #1235 shape — a boundary held by something other than the guard that
 * appears to hold it.
 *
 * A SHARED HELPER, not a copied block (#984/#1148): a duplicated tenancy
 * comparison in this repo has drifted every single time. This file is itself
 * the cautionary case — #1043 was closed TWICE against a fix applied to
 * `controllers/Communication.js`, which is dead code, because the live
 * handlers are defined inline here.
 *
 * `existingRows.length > 0 &&` is carried over verbatim and is load-bearing:
 * it is what allows STARTING a thread. A brand-new threadId has nothing stored
 * under it, so there is no conversation to join and nothing to refuse. Without
 * that clause this would reject every legitimate new-thread creation — turning
 * a hardening fix into an outage, which would be a worse outcome than the gap.
 *
 * @returns {Promise<boolean>} true when the caller may write to this thread
 */
const mayWriteToThread = async (threadId, req) => {
  if (!threadId) return true; // no thread named: nothing to authorize
  const existing = await Communication.findByThread(threadId);
  const existingRows = Array.isArray(existing) ? existing : [];
  if (existingRows.length === 0) return true; // starting a conversation, not joining one
  return scopeToCompany(existingRows, req).length > 0;
};

// POST /api/communications - Create a new communication
router.post('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const { communicationId, MessageType, Sender, Recipient, Timestamp, Content, ThreadId } = req.body;

    // Check if all required fields are present
    if (!communicationId || !MessageType || !Sender || !Recipient || !Content) {
      return res.status(400).json({ message: 'Invalid communication data: missing required fields' });
    }

    // Issue #1043: stamp the tenancy at creation time, resolved SERVER-side
    // from the JWT. Without this the record had no company at all, which is
    // why no read path could be scoped. resolveTargetCompanyId honours a
    // client-supplied override only for a platform role, so a founder cannot
    // file a message into another tenant.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      // Validation above runs first, so a malformed body still answers 400
      // rather than being reported as an authorization failure.
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    // Issue #1753: this route accepts a ThreadId too, so it appends to an
    // existing conversation exactly as POST /thread does. #1043 guarded only
    // the sibling; the identical body was refused there and written here.
    if (!await mayWriteToThread(ThreadId, req)) {
      return res.status(404).json({ message: 'Thread not found' });
    }

    // Use ZeroDB create method instead of Mongoose constructor
    const savedCommunication = await Communication.create({
      communicationId,
      companyId: resolvedCompanyId,
      MessageType,
      Sender,
      Recipient,
      Timestamp: Timestamp || new Date().toISOString(),
      Content,
      ThreadId
    });

    res.status(201).json(savedCommunication);
  } catch (error) {
    if (error.message.includes('Validation failed')) {
      res.status(400).json({ message: 'Invalid communication data', error: error.message });
    } else {
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
});

// POST /api/communications/thread - Create a new message in a thread
router.post('/thread', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const { MessageType, Sender, Recipient, Content, ThreadId } = req.body;

    // Check if all required fields are present
    if (!MessageType || !Sender || !Recipient || !Content) {
      return res.status(400).json({ message: 'Invalid communication data: missing required fields' });
    }

    // Issue #1043: tenancy resolved server-side, as in POST / above.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    // Generate a unique communication ID
    const communicationId = `COM-${uuidv4().substring(0, 8)}`;

    // Create a new thread ID if not provided
    const threadId = ThreadId || `THREAD-${uuidv4().substring(0, 8)}`;

    // Issue #1043: a caller-supplied ThreadId names an EXISTING conversation,
    // so appending to it is a write into that conversation. Without this check
    // a founder could post a message into another company's thread, where it
    // would then be read back by that thread's legitimate participants — an
    // injection, not merely a mis-filed row. A thread the caller's company has
    // no messages in is refused; a brand-new threadId (nothing stored under it
    // yet) is allowed, since that starts a conversation rather than joining one.
    // Issue #1753: the inline form of this check lived here only, leaving the
    // sibling POST / route accepting the same foreign ThreadId. Same decision,
    // now shared.
    if (!await mayWriteToThread(ThreadId, req)) {
      return res.status(404).json({ message: 'Thread not found' });
    }

    // Use ZeroDB create method instead of Mongoose constructor
    const savedCommunication = await Communication.create({
      communicationId,
      companyId: resolvedCompanyId,
      MessageType,
      Sender,
      Recipient,
      Timestamp: new Date().toISOString(),
      Content,
      ThreadId: threadId
    });

    res.status(201).json(savedCommunication);
  } catch (error) {
    if (error.message.includes('Validation failed')) {
      res.status(400).json({ message: 'Invalid communication data', error: error.message });
    } else {
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
});

// GET /api/communications - Get all communications
router.get('/', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Issue #1043: this was `Communication.find({})` — no filter of ANY kind,
    // returning every communication on the platform to any allowed role.
    const communications = scopeToCompany(await Communication.find({}), req);
    // Return 200 with empty array for consistent REST API behavior
    res.status(200).json({ communications });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/communications/thread/:threadId - Get all messages in a thread
router.get('/thread/:threadId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const threadId = req.params.threadId;
    // Issue #1043: any role could read any conversation by naming its
    // threadId. Scoped to the caller's own company.
    const messages = scopeToCompany(await Communication.findByThread(threadId), req);

    // Return 200 with empty array for consistent REST API behavior
    res.status(200).json({ messages });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/communications/user/:userId - Get all messages for a user
router.get('/user/:userId', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    const userId = req.params.userId;

    // Get messages where user is sender or recipient
    const sentMessages = await Communication.findBySender(userId);
    const receivedMessages = await Communication.findByRecipient(userId);

    // Combine and deduplicate
    const messageMap = new Map();
    [...sentMessages, ...receivedMessages].forEach(msg => {
      const id = msg._id || msg.communicationId;
      if (!messageMap.has(id)) {
        messageMap.set(id, msg);
      }
    });

    // Issue #1043: `:userId` names SOMEONE ELSE, so there was no implicit
    // scope here — any role could read any user's sent and received messages
    // at any company by naming their id. Scoped to the caller's company.
    const messages = scopeToCompany(Array.from(messageMap.values()), req);

    // Return 200 with empty array for consistent REST API behavior
    res.status(200).json({ messages });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// GET /api/communications/:id - Get communication by ID
router.get('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Issue #1043: resolve and authorize before returning the message body.
    const communication = await resolveOwnedCommunication(req, res, req.params.id);
    if (!communication) return undefined;

    res.status(200).json(communication);
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// PUT /api/communications/:id - Update communication by ID
router.put('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Validate that at least one updatable field is provided
    const { MessageType, Content, Recipient } = req.body;
    if (!MessageType && !Content && !Recipient) {
      return res.status(400).json({ message: 'At least one field (MessageType, Content, Recipient) is required for update' });
    }

    // Issue #1043: authorize BEFORE writing. This handler updated any
    // company's message by id.
    if (!(await resolveOwnedCommunication(req, res, req.params.id))) return undefined;

    // Build safe update payload with only allowed fields.
    //
    // Issue #1043: this allowlist is also what prevents the record-reassignment
    // shape (#1199/#1207/#1208) — `companyId` is deliberately absent, so no
    // caller can move a message into another company and thereby make a later
    // ownership check pass. Keep it out if this list is ever extended.
    const allowedFields = ['MessageType', 'Content', 'Recipient', 'Timestamp', 'ThreadId'];
    const updateData = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }

    const communication = await Communication.findOneAndUpdate(
      { communicationId: req.params.id },
      updateData,
      { new: true }
    );

    if (!communication) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    res.status(200).json(communication);
  } catch (error) {
    if (error.message.includes('Validation failed')) {
      res.status(400).json({ message: 'Invalid communication data', error: error.message });
    } else {
      res.status(500).json({ message: 'Server error', error: error.message });
    }
  }
});

// DELETE /api/communications/:id - Delete communication by ID
router.delete('/:id', hasRole(['super_admin', 'admin', 'founder', 'manager', 'service_provider']), async (req, res) => {
  try {
    // Issue #1043: authorize BEFORE destroying. This handler deleted any
    // company's message by id — the most damaging of the seven gaps, since a
    // deleted communication record is not recoverable through this API.
    if (!(await resolveOwnedCommunication(req, res, req.params.id))) return undefined;

    const communication = await Communication.findOneAndDelete({ communicationId: req.params.id });

    if (!communication) {
      return res.status(404).json({ message: 'Communication not found' });
    }

    res.status(200).json({ message: 'Communication deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

module.exports = router;
