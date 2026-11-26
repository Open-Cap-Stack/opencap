/**
 * Regression tests for issues #1021, #1015 and #1022.
 *
 * ONE SHAPE, THREE FILES: the list/analytics handlers were hardened earlier and
 * the by-ID handlers in the same file were never touched. That asymmetry is the
 * most common finding in this whole audit, and it is dangerous precisely
 * because the file looks fixed — it has recent security commits, correct
 * `resolveTargetCompanyId` calls, and comments citing issue numbers.
 *
 *   #1021 taskController      — list fixed by #856/#950/#916; 4 by-ID handlers open
 *   #1015 auditLogController  — list fixed by #1029;           1 by-ID handler open
 *   #1022 bulkMessageController — nothing fixed;               9 by-ID handlers open
 *
 * EXPLOITABILITY, reproduced against the real verifyCompanyAccess rather than
 * reasoned about — reading that middleware is how I mis-assessed four issues
 * earlier today. As a `manager` at COMP-ATTACKER (`manager` is the
 * lowest-privilege role on taskRoutes' hasRole list):
 *
 *   GET    /api/v1/tasks/TASK-VICTIM              -> 200
 *   PUT    /api/v1/tasks/TASK-VICTIM              -> 200
 *   DELETE /api/v1/tasks/TASK-VICTIM              -> 200
 *   POST   /api/v1/tasks/TASK-VICTIM/comments     -> 200
 *   PUT    /api/v1/tasks/TASK-VICTIM {companyId: COMP-VICTIM}   -> 403 at the gate
 *   PUT    /api/v1/tasks/TASK-VICTIM {companyId: COMP-ATTACKER} -> 200
 *
 * THE LAST TWO LINES ARE THE INTERESTING PART. `updateTask` passed `req.body`
 * straight through, so `companyId` was writable — a tenancy-reassignment
 * primitive. The global gate blocks naming the VICTIM's company, which is the
 * one request an attacker has no reason to send; it ALLOWS naming the
 * ATTACKER's own company, because that matches the caller. So the gate blocked
 * the harmless direction and left the theft direction open.
 *
 * TWO LAYERS DISAGREE ABOUT MUTATOR RETURNS, so each needed checking:
 *   - models/Task.findByIdAndDelete re-fetches and returns the DOCUMENT, so
 *     taskController's `if (!task)` guard was live.
 *   - databaseAdapter.findByIdAndDelete returns the raw ZeroDB result, a COUNT
 *     OBJECT, which is always truthy — so bulkMessageController's identical
 *     guard was DEAD CODE, and deleting a nonexistent id reported success.
 * Assuming one from the other is how #940/#975 went wrong.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Task', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  addComment: jest.fn(),
  create: jest.fn((d) => Promise.resolve(d)),
  find: jest.fn().mockResolvedValue([])
}));

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  find: jest.fn().mockResolvedValue([]),
  count: jest.fn().mockResolvedValue(0),
  create: jest.fn((m, d) => Promise.resolve(d))
}));

jest.mock('../../services/auditLogService', () => ({
  getAuditLogs: jest.fn().mockResolvedValue([]),
  getAuditLogById: jest.fn()
}));

jest.mock('../../services/bulkMessageService', () => ({
  getRecipientsByFilter: jest.fn().mockResolvedValue([]),
  sendBulkMessage: jest.fn().mockResolvedValue({ sent: 0 }),
  processBulkMessage: jest.fn().mockResolvedValue({ sent: 0 })
}));

const taskController = require('../../controllers/taskController');
const auditLogController = require('../../controllers/auditLogController');
const bulkController = require('../../controllers/bulkMessageController');

const Task = require('../../models/Task');
const databaseAdapter = require('../../services/databaseAdapter');
const auditLogService = require('../../services/auditLogService');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

// Content that must never cross a tenant boundary.
const TASK_MARKER = 'victim-internal-task-title-and-notes';
const LOG_MARKER = 'victim-actor-and-action-detail';
const MSG_MARKER = 'victim-recipient-list-and-message-body';

// `admin` is included: #1007 (d29647d) confined it to its own company, and
// these controllers ask the shared helper rather than keeping a role list, so
// the narrowing applies with no local edit. Only super_admin crosses.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json, _json: json };
};

const sent = (res) =>
  JSON.stringify([res.json.mock.calls, res._json.mock.calls]);

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

const victimTask = (o = {}) => ({
  _id: 'TASK-VICTIM',
  companyId: VICTIM,
  title: TASK_MARKER,
  status: 'todo',
  ...o
});

describe('taskController by-ID handlers are company-scoped (#1021)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Task.findById.mockResolvedValue(victimTask());
    Task.findByIdAndUpdate.mockResolvedValue(victimTask({ title: 'changed' }));
    Task.findByIdAndDelete.mockResolvedValue(victimTask());
    Task.addComment.mockResolvedValue(victimTask());
  });

  const handlers = ['getTaskById', 'updateTask', 'deleteTask', 'addComment'];

  describe.each(handlers)('%s', (handler) => {
    const body = { text: 'c', authorId: 'u' };

    it.each(SCOPED_ROLES)("refuses a %s on another company's task", async (role) => {
      const res = makeRes();
      await taskController[handler](req(role, { params: { id: 'TASK-VICTIM' }, body }), res);

      // 404 rather than 403, matching the not-found these handlers already
      // return, so task ids cannot be enumerated across tenants.
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it.each(SCOPED_ROLES)('leaks nothing about the victim task to a %s', async (role) => {
      const res = makeRes();
      await taskController[handler](req(role, { params: { id: 'TASK-VICTIM' }, body }), res);

      expect(sent(res)).not.toContain(TASK_MARKER);
      expect(sent(res)).not.toContain(VICTIM);
    });

    it("serves the caller's own task", async () => {
      Task.findById.mockResolvedValue(victimTask({ _id: 'TASK-OWN', companyId: OWN }));

      const res = makeRes();
      await taskController[handler](req('manager', { params: { id: 'TASK-OWN' }, body }), res);

      expect(res.status).not.toHaveBeenCalledWith(404);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('serves super_admin across companies', async () => {
      const res = makeRes();
      await taskController[handler](
        req('super_admin', { params: { id: 'TASK-VICTIM' }, body, companyId: null }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('refuses a caller with no company at all', async () => {
      const res = makeRes();
      await taskController[handler](
        req('manager', { params: { id: 'TASK-VICTIM' }, body, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('still answers 404 for a genuinely missing task', async () => {
      Task.findById.mockResolvedValue(null);

      const res = makeRes();
      await taskController[handler](req('manager', { params: { id: 'NOSUCH' }, body }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('a foreign task and a missing one are indistinguishable', async () => {
      Task.findById.mockResolvedValue(victimTask());
      const foreign = makeRes();
      await taskController[handler](req('manager', { params: { id: 'TASK-VICTIM' }, body }), foreign);

      Task.findById.mockResolvedValue(null);
      const missing = makeRes();
      await taskController[handler](req('manager', { params: { id: 'TASK-VICTIM' }, body }), missing);

      expect(sent(foreign)).toBe(sent(missing));
    });
  });

  describe('the writes must not happen at all', () => {
    it('updateTask does not reach the update', async () => {
      // A 404 alone would not prove the mutation was prevented.
      await taskController.updateTask(
        req('manager', { params: { id: 'TASK-VICTIM' }, body: { title: 'pwned' } }),
        makeRes()
      );

      expect(Task.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteTask does not reach the delete', async () => {
      // The old code deleted FIRST and inspected the return value for
      // existence, so by the time it had a task to check, the row was gone.
      await taskController.deleteTask(req('manager', { params: { id: 'TASK-VICTIM' } }), makeRes());

      expect(Task.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('addComment does not reach the comment', async () => {
      await taskController.addComment(
        req('manager', { params: { id: 'TASK-VICTIM' }, body: { text: 'x', authorId: 'u' } }),
        makeRes()
      );

      expect(Task.addComment).not.toHaveBeenCalled();
    });
  });

  describe('updateTask was a tenancy-REASSIGNMENT primitive (#1021)', () => {
    beforeEach(() => {
      Task.findById.mockResolvedValue(victimTask({ _id: 'TASK-OWN', companyId: OWN }));
    });

    it('strips companyId from the update payload', async () => {
      // The theft direction: the global gate ALLOWS companyId matching the
      // caller's own company, so a manager could move a task they can reach
      // into their own tenant. Stripped rather than validated — there is no
      // legitimate reason for this endpoint to move a task between companies,
      // and a field that cannot be set cannot be set wrongly.
      await taskController.updateTask(
        req('manager', {
          params: { id: 'TASK-OWN' },
          body: { title: 'ok', companyId: 'COMP-ELSEWHERE' }
        }),
        makeRes()
      );

      expect(Task.findByIdAndUpdate).toHaveBeenCalled();
      const [, updates] = Task.findByIdAndUpdate.mock.calls[0];
      expect(updates).not.toHaveProperty('companyId');
      expect(updates.title).toBe('ok');
    });

    it('strips the internal row keys too', async () => {
      // _id / row_id are the record's identity; a writable identity is a way
      // to make one row impersonate another.
      await taskController.updateTask(
        req('manager', {
          params: { id: 'TASK-OWN' },
          body: { title: 'ok', _id: 'OTHER', row_id: 'OTHER' }
        }),
        makeRes()
      );

      const [, updates] = Task.findByIdAndUpdate.mock.calls[0];
      expect(updates).not.toHaveProperty('_id');
      expect(updates).not.toHaveProperty('row_id');
    });
  });

  describe('createTask no longer honours a client companyId (#1021, not in the report)', () => {
    it('pins the company to the JWT for a scoped caller', async () => {
      const r = req('manager', { body: { title: 't', companyId: VICTIM } });
      await taskController.createTask(r, makeRes());

      expect(Task.create).toHaveBeenCalled();
      expect(Task.create.mock.calls[0][0].companyId).toBe(OWN);
    });

    it('refuses a scopeless caller instead of taking the body value', async () => {
      // The old code read `req.user?.companyId || req.body.companyId`, which
      // pins for a normal caller but FALLS BACK to the client value for one
      // with no company — so a scopeless token could create inside any company
      // it named. Found by auditing the whole file rather than the four named
      // handlers.
      const res = makeRes();
      await taskController.createTask(
        req('manager', { body: { title: 't', companyId: VICTIM }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(Task.create).not.toHaveBeenCalled();
    });
  });
});

describe('auditLogController.getAuditLogById is company-scoped (#1015)', () => {
  const next = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    auditLogService.getAuditLogById.mockResolvedValue({
      logId: 'LOG-VICTIM',
      companyId: VICTIM,
      action: LOG_MARKER,
      userId: 'victim-actor'
    });
  });

  it.each(SCOPED_ROLES)("refuses a %s reading another company's log", async (role) => {
    const res = makeRes();
    await auditLogController.getAuditLogById(req(role, { params: { id: 'LOG-VICTIM' } }), res, next);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(sent(res)).not.toContain(LOG_MARKER);
    expect(sent(res)).not.toContain('victim-actor');
  });

  it("serves the caller's own company's log", async () => {
    auditLogService.getAuditLogById.mockResolvedValue({ logId: 'L', companyId: OWN, action: 'x' });

    const res = makeRes();
    await auditLogController.getAuditLogById(req('manager', { params: { id: 'L' } }), res, next);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('serves super_admin platform-wide, matching the list endpoint', async () => {
    const res = makeRes();
    await auditLogController.getAuditLogById(
      req('super_admin', { params: { id: 'LOG-VICTIM' }, companyId: null }),
      res,
      next
    );

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('refuses a caller with no company', async () => {
    const res = makeRes();
    await auditLogController.getAuditLogById(
      req('manager', { params: { id: 'LOG-VICTIM' }, companyId: null }),
      res,
      next
    );

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('withholds a log row carrying no companyId rather than sharing it', async () => {
    // #970: tenancy that cannot be established is denied, not assumed.
    auditLogService.getAuditLogById.mockResolvedValue({ logId: 'L', action: LOG_MARKER });

    const res = makeRes();
    await auditLogController.getAuditLogById(req('manager', { params: { id: 'L' } }), res, next);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('enforces exact equality, not a ZeroDB prefix match', async () => {
    // 'ainative-studio' is a substring of 'ainative-studio-team', and both are
    // real neighbouring tenants in production (#875).
    auditLogService.getAuditLogById.mockResolvedValue({
      logId: 'L',
      companyId: 'ainative-studio-team',
      action: LOG_MARKER
    });

    const res = makeRes();
    await auditLogController.getAuditLogById(
      req('manager', { params: { id: 'L' }, companyId: 'ainative-studio' }),
      res,
      next
    );

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('a foreign log and a missing one are byte-identical', async () => {
    auditLogService.getAuditLogById.mockResolvedValue({ logId: 'L', companyId: VICTIM });
    const foreign = makeRes();
    await auditLogController.getAuditLogById(req('manager', { params: { id: 'L' } }), foreign, next);

    auditLogService.getAuditLogById.mockResolvedValue(null);
    const missing = makeRes();
    await auditLogController.getAuditLogById(req('manager', { params: { id: 'L' } }), missing, next);

    expect(sent(foreign)).toBe(sent(missing));
  });
});

describe('bulkMessageController by-ID handlers are company-scoped (#1022)', () => {
  const victimMessage = (o = {}) => ({
    _id: 'MSG-VICTIM',
    bulkMessageId: 'MSG-VICTIM',
    companyId: VICTIM,
    subject: MSG_MARKER,
    content: MSG_MARKER,
    status: 'draft',
    recipients: [{ email: 'victim@victim-co.example', status: 'failed' }],
    recipientFilter: {},
    ...o
  });

  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimMessage());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ matchedCount: 1 });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ deletedCount: 1 });
  });

  // All nine by-ID handlers. The issue named the FILE, not the handlers;
  // auditing every exports.* produced this list.
  const handlers = [
    'getBulkMessageById',
    'updateBulkMessage',
    'deleteBulkMessage',
    'sendBulkMessage',
    'scheduleBulkMessage',
    'cancelScheduledMessage',
    'previewRecipients',
    'getDeliveryStatus',
    'retryFailedRecipients'
  ];

  describe.each(handlers)('%s', (handler) => {
    const body = { scheduledAt: new Date(Date.now() + 86400000).toISOString(), subject: 's' };

    it.each(SCOPED_ROLES)("refuses a %s on another company's message", async (role) => {
      const res = makeRes();
      await bulkController[handler](req(role, { params: { id: 'MSG-VICTIM' }, body }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it.each(SCOPED_ROLES)('never leaks recipients or body to a %s', async (role) => {
      const res = makeRes();
      await bulkController[handler](req(role, { params: { id: 'MSG-VICTIM' }, body }), res);

      expect(sent(res)).not.toContain(MSG_MARKER);
      expect(sent(res)).not.toContain('victim@victim-co.example');
      expect(sent(res)).not.toContain(VICTIM);
    });

    it("serves the caller's own message", async () => {
      databaseAdapter.findById.mockResolvedValue(
        victimMessage({ _id: 'MSG-OWN', companyId: OWN })
      );

      const res = makeRes();
      await bulkController[handler](req('manager', { params: { id: 'MSG-OWN' }, body }), res);

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('refuses a caller with no company', async () => {
      const res = makeRes();
      await bulkController[handler](
        req('manager', { params: { id: 'MSG-VICTIM' }, body, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('still answers 404 for a genuinely missing message', async () => {
      databaseAdapter.findById.mockResolvedValue(null);

      const res = makeRes();
      await bulkController[handler](req('manager', { params: { id: 'NOSUCH' }, body }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('the send paths are the serious half (#1022)', () => {
    it('sendBulkMessage does not dispatch another tenant\'s message', async () => {
      // This controller SENDS. Cross-tenant access here is not only a read of
      // recipient lists and bodies — it is transmitting mail on another
      // tenant's behalf, under their name.
      const bulkMessageService = require('../../services/bulkMessageService');

      await bulkController.sendBulkMessage(req('manager', { params: { id: 'MSG-VICTIM' } }), makeRes());

      expect(bulkMessageService.sendBulkMessage).not.toHaveBeenCalled();
      expect(bulkMessageService.processBulkMessage).not.toHaveBeenCalled();
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('retryFailedRecipients does not re-send to another tenant\'s recipients', async () => {
      const bulkMessageService = require('../../services/bulkMessageService');

      await bulkController.retryFailedRecipients(
        req('manager', { params: { id: 'MSG-VICTIM' } }),
        makeRes()
      );

      expect(bulkMessageService.sendBulkMessage).not.toHaveBeenCalled();
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('cancelScheduledMessage cannot suppress another tenant\'s send', async () => {
      // The withholding direction: cancelling a send the victim was relying on.
      databaseAdapter.findById.mockResolvedValue(victimMessage({ status: 'scheduled' }));

      await bulkController.cancelScheduledMessage(
        req('manager', { params: { id: 'MSG-VICTIM' } }),
        makeRes()
      );

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteBulkMessage authorizes BEFORE deleting', async () => {
      // The old guard here was DEAD CODE: databaseAdapter.findByIdAndDelete
      // returns a count object, always truthy, so `if (!deletedMessage)` could
      // never fire — a delete of a nonexistent id reported success. Note
      // models/Task's equivalent DOES return the document, so #1021's guard was
      // live while this one was not; the two layers differ and each needs
      // checking rather than inferring one from the other.
      await bulkController.deleteBulkMessage(
        req('manager', { params: { id: 'MSG-VICTIM' } }),
        makeRes()
      );

      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });
  });

  describe('the list and create paths (#1022)', () => {
    it('getBulkMessages ignores a client companyId and uses the JWT', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await bulkController.getBulkMessages(req('manager', { query: { companyId: VICTIM } }), makeRes());

      expect(databaseAdapter.find).toHaveBeenCalled();
      const [, filter] = databaseAdapter.find.mock.calls[0];
      expect(filter.companyId).toBe(OWN);
    });

    it('getBulkMessages returns nothing for a scopeless caller rather than everything', async () => {
      // An absent companyId in a ZeroDB filter matches EVERY tenant (#1033),
      // so "no filter" is the worst possible default here.
      const res = makeRes();
      await bulkController.getBulkMessages(req('manager', { query: {}, companyId: null }), res);

      expect(databaseAdapter.find).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('getBulkMessages post-filters for exact equality', async () => {
      // ZeroDB substring-matches, so the filter alone is not a guarantee.
      databaseAdapter.find.mockResolvedValue([
        { bulkMessageId: 'M-OWN', companyId: OWN },
        { bulkMessageId: 'M-NEIGHBOUR', companyId: OWN + '-team', subject: MSG_MARKER }
      ]);

      const res = makeRes();
      await bulkController.getBulkMessages(req('manager', { query: {} }), res);

      expect(sent(res)).not.toContain(MSG_MARKER);
      expect(sent(res)).not.toContain('M-NEIGHBOUR');
    });

    it('getMessageHistory ignores a client companyId', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await bulkController.getMessageHistory(
        req('manager', { query: { companyId: VICTIM } }),
        makeRes()
      );

      const [, filter] = databaseAdapter.find.mock.calls[0];
      expect(filter.companyId).toBe(OWN);
    });

    it('createBulkMessage pins the company to the JWT', async () => {
      // sanitizeBulkMessageInput runs isValidObjectId on bulkMessageId,
      // companyId and senderId, which requires a UUID v4 or Mongo ObjectId
      // shape and THROWS otherwise — so short fixture ids like 'M1' never
      // reach the handler body. My first version used those and read the
      // resulting "create was not called" as a missing pin; it was my fixture
      // failing validation one step earlier. Real-shaped ids below.
      await bulkController.createBulkMessage(
        req('manager', {
          body: {
            bulkMessageId: '11111111-1111-4111-8111-111111111111',
            companyId: '22222222-2222-4222-8222-222222222222',
            senderId: '33333333-3333-4333-8333-333333333333',
            subject: 's',
            content: 'c',
            messageType: 'email',
            recipientFilter: {}
          }
        }),
        makeRes()
      );

      expect(databaseAdapter.create).toHaveBeenCalled();
      // The client-supplied companyId above must be discarded for the JWT's.
      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
    });

    it('createBulkMessage still answers 400 for a malformed body, not 403', async () => {
      // Validation before the scope check, so a bad request reads as a bad
      // request. Ordering a scope refusal first broke legitimate SPV creation
      // earlier in this sweep.
      const res = makeRes();
      await bulkController.createBulkMessage(
        req('manager', { body: { bulkMessageId: 'M1' }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });
});

describe('no local role list in any of the three files (#1007 durability)', () => {
  it.each([
    ['taskController', 'controllers/taskController.js'],
    ['bulkMessageController', 'controllers/bulkMessageController.js']
  ])('%s delegates the platform-tier decision', (_name, rel) => {
    // The other agent's #1081 found 9 plain-admin bypasses that a name-based
    // grep missed because they compare the role as a bare string, and the 24th
    // ADMIN_ROLES copy was one I re-introduced three hours after the
    // consolidation. The generalisable lesson: delegating inside one function
    // does not help if the file still owns the literal. Matched by VALUE, not
    // by variable name, so a function-local declaration cannot hide.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // No locally-defined platform-role set, and no bare role comparisons.
    expect(code).not.toMatch(/\[\s*'admin'\s*,\s*'superadmin'/);
    expect(code).not.toMatch(/role\s*===\s*'admin'/);
    expect(code).toMatch(/isCompanyScopeSatisfied|isPlatformRole|resolveTargetCompanyId/);

    // Anti-vacuity: the stripper must not have blanked the file.
    expect(code).toContain('exports.');
  });

  it('every source file stays greppable — no NUL bytes', () => {
    // A NUL byte I wrote into kycController.js made git classify it as BINARY,
    // so it vanished from every text grep INCLUDING the other agent's
    // role-literal sweep, which was genuinely blind to that file. A corrupted
    // file that still executes and hides from search is worse than one that
    // fails. Neither "match the identifier" nor "match the value" survives a
    // file grep will not read, so the precondition is asserted directly.
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..', '..');

    for (const rel of [
      'controllers/taskController.js',
      'controllers/auditLogController.js',
      'controllers/bulkMessageController.js',
      'controllers/kycController.js'
    ]) {
      const buf = fs.readFileSync(path.join(root, rel));
      expect(buf.includes(0)).toBe(false);
    }
  });
});
