/**
 * messageController.sendMessage participant authorization
 *
 * Issue #1115: POST /api/v1/messages accepted any client-supplied
 * `conversationId` and appended a message to it with no check that the caller
 * was a participant of that conversation. The route's hasRole() gate restricts
 * WHICH roles may call the endpoint at all; it says nothing about WHICH
 * conversation the body names.
 *
 * This is a cross-USER IDOR, not a company-scoping gap: the conversations and
 * messages tables have no companyId field, so there is no tenancy column to
 * lean on. The authorization predicate is participation, exactly the one
 * getConversations already applies on the read path:
 *
 *   participants.includes(userId) || createdBy === userId
 *
 * Note on ZeroDB: queryTable does SUBSTRING matching on filter values
 * (issue #979), so a server-side `{ id: convId }` filter can return rows whose
 * id merely CONTAINS convId. Every assertion below therefore also covers the
 * exact-match post-filter, not just the presence of a lookup.
 */

const httpMocks = require('node-mocks-http');
const zerodbService = require('../../../services/zerodbService');

jest.mock('../../../services/zerodbService');

const messageController = require('../../../controllers/messageController');

// A conversation between two OTHER users. The caller below is in neither slot.
const FOREIGN_CONV = {
  id: 'conv-foreign',
  name: 'Private thread',
  participants: ['user-alice', 'user-bob'],
  participantNames: ['alice@a.com', 'bob@b.com'],
  createdBy: 'user-alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const OWN_CONV = {
  id: 'conv-own',
  name: 'My thread',
  participants: ['user-carol', 'user-alice'],
  participantNames: ['carol@c.com', 'alice@a.com'],
  createdBy: 'user-alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const CREATED_BY_CONV = {
  id: 'conv-created',
  name: 'Thread I opened',
  // participants omits the creator entirely — getConversations' read-side
  // predicate accepts this shape via createdBy, so the write side must too.
  participants: ['user-dave'],
  createdBy: 'user-carol',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/** Shape a ZeroDB query response the way the real service returns it. */
function rows(...records) {
  return { data: records.map((r) => ({ row_id: `rid-${r.id}`, row_data: r })) };
}

describe('messageController.sendMessage — participant authorization (#1115)', () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.createTable.mockResolvedValue({});
    zerodbService.insertRow.mockResolvedValue({ row_id: 'new-row' });
    zerodbService.updateRows.mockResolvedValue({ updated: 1 });
    zerodbService.queryTable.mockResolvedValue({ data: [] });

    req = httpMocks.createRequest();
    // 'user-carol' is a participant of OWN_CONV and the creator of
    // CREATED_BY_CONV, but has no relationship to FOREIGN_CONV.
    req.user = {
      userId: 'user-carol',
      _id: 'user-carol',
      email: 'carol@c.com',
      role: 'founder',
      companyId: 'company-001',
    };
    res = httpMocks.createResponse();
  });

  it("refuses to append a message to another users' conversation", async () => {
    zerodbService.queryTable.mockResolvedValue(rows(FOREIGN_CONV));
    req.body = { conversationId: 'conv-foreign', text: 'injected' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBe(404);

    // The authorization failure must happen BEFORE any write. A 404 response
    // with the row already inserted is not a fix.
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
    // ...and the conversation's updatedAt must not be bumped either: that bump
    // alone surfaces activity in the real participants' inbox.
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('allows a participant to append to their own conversation', async () => {
    zerodbService.queryTable.mockResolvedValue(rows(OWN_CONV));
    req.body = { conversationId: 'conv-own', text: 'hello' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBe(201);
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'messages',
      expect.objectContaining({
        conversationId: 'conv-own',
        senderId: 'user-carol',
        text: 'hello',
      })
    );
  });

  it("allows the conversation's creator even when absent from participants", async () => {
    zerodbService.queryTable.mockResolvedValue(rows(CREATED_BY_CONV));
    req.body = { conversationId: 'conv-created', text: 'hello' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBe(201);
    expect(zerodbService.insertRow).toHaveBeenCalled();
  });

  it('404s on a conversationId that resolves to nothing', async () => {
    zerodbService.queryTable.mockResolvedValue({ data: [] });
    req.body = { conversationId: 'conv-does-not-exist', text: 'hello' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBe(404);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('does not accept a substring match as the named conversation (#979)', async () => {
    // ZeroDB filter matching is substring-based, so a lookup for 'conv-own'
    // can come back holding 'conv-own-extended' — a DIFFERENT conversation the
    // caller happens to be a participant of. Accepting it would write the
    // message into the wrong thread.
    zerodbService.queryTable.mockResolvedValue(
      rows({ ...OWN_CONV, id: 'conv-own-extended' })
    );
    req.body = { conversationId: 'conv-own', text: 'hello' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBe(404);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('refuses a conversation whose participants list is missing entirely', async () => {
    // A malformed/legacy row must fail CLOSED, not fall through a
    // `(c.participants || []).includes(...)` that quietly yields false and
    // then gets skipped by an `existing &&`-style guard (#1202).
    zerodbService.queryTable.mockResolvedValue(
      rows({ id: 'conv-bare', createdBy: 'user-alice' })
    );
    req.body = { conversationId: 'conv-bare', text: 'hello' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBe(404);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('fails closed when the conversation lookup throws', async () => {
    // A lookup error must not degrade into "no owner found, proceed" — the
    // original code wrapped its conversation write in .catch(() => {}) and
    // carried on regardless.
    zerodbService.queryTable.mockRejectedValue(new Error('zerodb unavailable'));
    req.body = { conversationId: 'conv-own', text: 'hello' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('still creates a brand-new conversation when no conversationId is given', async () => {
    // The fix must not break the legitimate `to`-only path, which has no
    // existing conversation to be a participant of.
    req.body = { to: 'dave@d.com', text: 'hi dave' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBe(201);
    // Conversation row, then message row.
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'conversations',
      expect.objectContaining({
        createdBy: 'user-carol',
        participants: expect.arrayContaining(['user-carol', 'dave@d.com']),
      })
    );
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'messages',
      expect.objectContaining({ senderId: 'user-carol', text: 'hi dave' })
    );
  });

  it('rejects an unauthenticated caller rather than writing an ownerless message', async () => {
    // No userId means no participation can ever be established. The old code
    // happily wrote senderId: undefined into whatever conversation was named.
    zerodbService.queryTable.mockResolvedValue(rows(OWN_CONV));
    req.user = {};
    req.body = { conversationId: 'conv-own', text: 'hello' };

    await messageController.sendMessage(req, res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });
});
