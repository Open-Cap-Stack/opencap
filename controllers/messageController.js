/**
 * Message Controller
 *
 * Provides conversation/messaging endpoints for the frontend messages page.
 * Data is stored in ZeroDB under the 'conversations' and 'messages' tables.
 */

const zerodbService = require('../services/zerodbService');
// Issue #1326: the shared row unwrap lives in its OWN module, not on
// zerodbService, because 108 test files mock that module with hand-written
// factories — so a pure helper reached through it is absent in any of them.
const rowUnwrap = require('../services/zerodbRowUnwrap');
const crypto = require('crypto');

const CONV_TABLE = 'conversations';
const MSG_TABLE = 'messages';

let tablesEnsured = false;

async function ensureTables() {
  if (tablesEnsured) return;
  try {
    await zerodbService.createTable(CONV_TABLE, {
      id: 'string', name: 'string', participants: 'json',
      participantNames: 'json', createdBy: 'string',
      createdAt: 'string', updatedAt: 'string',
    });
  } catch { /* table already exists */ }
  try {
    await zerodbService.createTable(MSG_TABLE, {
      id: 'string', conversationId: 'string', senderId: 'string',
      senderName: 'string', text: 'string', read: 'boolean',
      createdAt: 'string',
    });
  } catch { /* table already exists */ }
  tablesEnsured = true;
}

function generateUUID() {
  return crypto.randomUUID();
}

/**
 * Issue #1326: delegates to the shared rowUnwrap helper, which carries #1082's
 * non-enumerable queryFailed marker across the map. The hand-rolled version
 * here returned a NEW array from `.map(...)`, silently discarding it — so a
 * missing table read as "no rows", which is the exact failure mode #1082 was
 * filed to end. `idFields` preserves this caller's response shape byte for
 * byte; see services/zerodbRowUnwrap.js for why it is its own module.
 */
function unwrap(result) {
  return rowUnwrap.unwrapRows(result, undefined, { idFields: ['id'], preferRowDataId: true });
}

/**
 * GET /api/v1/messages
 * Returns all conversations for the authenticated user, each with their messages.
 */
exports.getConversations = async (req, res) => {
  try {
    await ensureTables();
    const userId = req.user?.userId;

    // Fetch all conversations where this user is a participant
    const convResult = await zerodbService.queryTable(CONV_TABLE, {
      filter: {},
      limit: 200,
    });

    let conversations = unwrap(convResult);

    // Filter to conversations involving the current user
    if (userId) {
      conversations = conversations.filter((c) => {
        const participants = c.participants || [];
        return participants.includes(userId) || c.createdBy === userId;
      });
    }

    // Sort by most recent activity
    conversations.sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));

    // For each conversation, fetch its messages and attach them
    const enriched = await Promise.all(
      conversations.map(async (conv) => {
        try {
          const msgResult = await zerodbService.queryTable(MSG_TABLE, {
            filter: { conversationId: conv.id },
            limit: 500,
          });
          const msgs = unwrap(msgResult).sort(
            (a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
          );

          const last = msgs[msgs.length - 1];
          const unread = msgs.filter((m) => !m.read && m.senderId !== userId).length;

          return {
            id: conv.id,
            name: conv.name || conv.participantNames?.find((n) => n !== req.user?.email) || 'Unknown',
            preview: last?.text || '',
            timestamp: last?.createdAt || conv.updatedAt || conv.createdAt,
            unread,
            messages: msgs.map((m) => ({
              id: m.id,
              from: m.senderName || m.senderId,
              text: m.text,
              ts: m.createdAt,
              sent: m.senderId === userId,
            })),
          };
        } catch {
          return {
            id: conv.id,
            name: conv.name || 'Unknown',
            preview: '',
            timestamp: conv.updatedAt || conv.createdAt,
            unread: 0,
            messages: [],
          };
        }
      })
    );

    res.json(enriched);
  } catch (error) {
    console.error('getConversations error:', error.message);
    res.json([]); // Return empty so frontend falls back to sample data gracefully
  }
};

/**
 * Issue #1115: the authorization predicate for a conversation.
 *
 * Deliberately the SAME predicate getConversations already applies on the read
 * path (participant, or creator) rather than a new one, so a conversation a
 * caller can write into is exactly a conversation they can see. Two different
 * predicates on the two halves of one resource is how the write side drifted
 * open in the first place.
 *
 * NOT a company check: the `conversations` and `messages` tables have no
 * companyId field at all, so there is no tenancy column to compare and
 * middleware/companyScope.js's helpers do not apply here. The resource is
 * scoped to USERS, not companies.
 *
 * No platform-role bypass, for the same reason. PLATFORM_ROLES exists so a
 * super_admin can administer a tenant's business records; private
 * correspondence between two named users is not a tenant business record, and
 * getConversations grants a super_admin no such view either — it filters every
 * caller by participation with no role exemption. Adding a write-side bypass
 * absent from the read side would let a role append to threads it cannot read.
 */
function isConversationParticipant(conv, userId) {
  if (!conv || !userId) return false;
  // Array.isArray, not `|| []`: a malformed row with a non-array `participants`
  // must fail closed rather than coerce to "no participants, so not a match"
  // on one branch and something else on another.
  const participants = Array.isArray(conv.participants) ? conv.participants : [];
  return participants.includes(userId) || conv.createdBy === userId;
}

/**
 * Issue #1115: resolve a client-supplied conversationId to a row the caller is
 * actually party to, or null.
 *
 * Issue #979: ZeroDB filter matching is SUBSTRING-based, so querying
 * `{ id: convId }` can return rows whose id merely CONTAINS convId. The
 * returned candidates are therefore re-checked for an exact id match before
 * any of them is treated as "the" conversation — otherwise a caller could
 * steer a write into a neighbouring thread whose id shares a prefix.
 *
 * Throws on a lookup failure rather than returning null, so the caller can
 * distinguish "not authorized" from "could not determine" and fail closed on
 * both. The previous code swallowed its conversation write with
 * `.catch(() => {})` and appended the message regardless.
 */
async function findParticipantConversation(convId, userId) {
  const result = await zerodbService.queryTable(CONV_TABLE, {
    filter: { id: convId },
    limit: 200,
  });
  const candidates = unwrap(result).filter((c) => c.id === convId);
  const conv = candidates[0];
  return isConversationParticipant(conv, userId) ? conv : null;
}

/**
 * POST /api/v1/messages
 * Send a message. Body: { conversationId?, to?, text }
 * - If conversationId is provided, adds a message to that conversation —
 *   only if the caller is a participant of it (#1115).
 * - If `to` is provided (no conversationId), creates a new conversation first.
 */
exports.sendMessage = async (req, res) => {
  try {
    await ensureTables();
    const { conversationId, to, text } = req.body;
    const userId = req.user?.userId;
    const now = new Date().toISOString();

    if (!text?.trim()) {
      return res.status(400).json({ message: 'text is required' });
    }

    // Issue #1115: without an authenticated identity there is no participation
    // to establish, and the old code wrote `senderId: undefined` into whatever
    // conversation the body named. Refuse rather than author an ownerless
    // message. (authenticateToken should make this unreachable; it is cheap
    // insurance against this handler being remounted behind a weaker gate.)
    if (!userId) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    let convId = conversationId;

    // Create a new conversation if none specified
    if (!convId) {
      if (!to?.trim()) {
        return res.status(400).json({ message: 'conversationId or to is required' });
      }
      convId = generateUUID();
      const conv = {
        id: convId,
        _id: convId,
        name: to.trim(),
        participants: [userId, to.trim()],
        participantNames: [req.user?.email || userId, to.trim()],
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      };
      await zerodbService.insertRow(CONV_TABLE, conv);
    } else {
      // Issue #1115: authorize BEFORE either write. The updatedAt bump is
      // itself observable to the real participants (it reorders their inbox),
      // so it has to sit behind the check too, not just the message insert.
      const conv = await findParticipantConversation(convId, userId);
      if (!conv) {
        // 404, not 403: a conversation the caller is not party to should not
        // have its existence confirmed, and id enumeration is the entry point
        // this bug was reachable through.
        return res.status(404).json({ message: 'Conversation not found' });
      }

      // Update conversation updatedAt
      await zerodbService.updateRows(CONV_TABLE, {
        filter: { id: convId },
        update: { updatedAt: now },
      }).catch(() => {});
    }

    // Insert the message
    const msgId = generateUUID();
    const message = {
      id: msgId,
      _id: msgId,
      conversationId: convId,
      senderId: userId,
      senderName: req.user?.email || userId,
      text: text.trim(),
      read: false,
      createdAt: now,
    };

    await zerodbService.insertRow(MSG_TABLE, message);

    res.status(201).json({
      id: msgId,
      from: message.senderName,
      text: message.text,
      ts: message.createdAt,
      sent: true,
      conversationId: convId,
    });
  } catch (error) {
    console.error('sendMessage error:', error.message);
    res.status(500).json({ message: error.message });
  }
};
