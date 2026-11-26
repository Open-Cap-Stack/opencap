'use strict';

/**
 * Issue #1379 — notifications were written with no tenancy, so every
 * company-scoped reader of the table matched nothing.
 *
 * WHAT THE ISSUE SAID, AND WHY IT IS NOT THAT
 *
 * #1379 reported that `controllers/Notification.js` filters on `isRead` while
 * the model declares `read`, concluding "the unread badge count is always 0
 * and mark-all-as-read matches no rows", and proposed renaming `isRead` to
 * `read` in the controller.
 *
 * Checking which spelling real rows carry inverts that diagnosis:
 *
 *   1. BOTH notification writers persist `isRead`, never `read` —
 *      controllers/Notification.js::createNotification and
 *      services/triggerEngineService.js::dispatchInAppNotification.
 *   2. `ZeroDBModel.create` spreads the caller's data (`{...data}`) without
 *      stripping undeclared fields, and `validateSchema` only iterates fields
 *      the schema DECLARES, so an undeclared key is neither rejected nor
 *      dropped. Notification sets no `enforceSchema`, so nothing rejects it
 *      either. `isRead` is therefore genuinely stored. Asserted below.
 *   3. The `read` spelling belongs to the model's own findUnread/markAsRead/
 *      markAllAsRead helpers, which have ZERO callers anywhere in
 *      controllers/, services/ or routes/ — and which write to a DIFFERENT
 *      table (`compliance_events`; the #1023 mismatch), not `notifications`.
 *
 * So renaming the controller to `read` would have pointed every reader at a
 * field no row in that table carries — converting a working filter into a
 * broken one, the exact inverse of the intended fix, and precisely the trap
 * the issue's own "#1023's lesson" caveat warned about.
 *
 * THE REAL DEFECT
 *
 * `companyId`. Every reader filters on it —
 * `buildNotificationFilter` (so GET /notifications), and the markAll write —
 * but NEITHER writer set it. Both filters therefore matched nothing, which is
 * why the list came back empty and mark-all-as-read no-opped. The badge
 * reaching 0 was a downstream symptom: the JS fallback at
 * controllers/Notification.js:171-173 derives `unreadCount` from the rows
 * returned, and those were empty because of the tenancy term.
 *
 * Fixed by setting tenancy ON WRITE in both writers, and declaring `isRead`,
 * `readAt` and `companyId` on the model so the fields rows carry are the
 * fields the schema describes.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');

jest.mock('../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  update: jest.fn(),
  count: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/Notification');

const VALID_BODY = {
  notificationId: 'NOTIF-1',
  notificationType: 'system',
  title: 'Vesting milestone',
  message: 'Your shares vested',
  recipient: 'user-1',
  Timestamp: '2026-01-15T10:00:00Z',
  RelatedObjects: '',
  UserInvolved: 'admin-1',
};

const mkRes = () => {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

describe('#1379 createNotification records tenancy', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.create.mockResolvedValue({ _id: 'n1', ...VALID_BODY });
  });

  it('writes the caller\'s companyId onto the row', async () => {
    const res = mkRes();

    await controller.createNotification(
      { body: { ...VALID_BODY }, user: { userId: 'u1', role: 'founder', companyId: 'COMP-A' } },
      res
    );

    expect(res.statusCode).toBe(201);
    const [, written] = databaseAdapter.create.mock.calls[0];
    // The regression: pre-fix this row had no companyId at all, so no
    // company-scoped reader could ever see it again.
    expect(written.companyId).toBe('COMP-A');
  });

  it('ignores a client-supplied companyId and uses the token\'s', async () => {
    // Trusting req.body here would let a caller plant a notification in
    // another tenant's feed — the cross-tenant-injection shape fixed in
    // #1021/#1102/#1140/#1145/#1161/#1305. Pinned so a later "just pass the
    // body through" refactor has to argue with a test.
    const res = mkRes();

    await controller.createNotification(
      {
        body: { ...VALID_BODY, companyId: 'COMP-VICTIM' },
        user: { userId: 'u1', role: 'founder', companyId: 'COMP-A' },
      },
      res
    );

    const [, written] = databaseAdapter.create.mock.calls[0];
    expect(written.companyId).toBe('COMP-A');
    expect(written.companyId).not.toBe('COMP-VICTIM');
  });

  it('refuses a caller with no company scope rather than writing an orphan row', async () => {
    // An untenanted row is invisible to every company-scoped reader, so
    // writing one is worse than refusing: it accepts data it can never return.
    for (const user of [
      { userId: 'u1', role: 'founder', companyId: null },
      { userId: 'u1', role: 'founder', companyId: '' },
      { userId: 'u1', role: 'founder' },
      undefined,
    ]) {
      jest.clearAllMocks();
      const res = mkRes();

      // eslint-disable-next-line no-await-in-loop
      await controller.createNotification({ body: { ...VALID_BODY }, user }, res);

      expect(res.statusCode).toBe(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    }
  });

  it('still validates required fields before anything else', async () => {
    const res = mkRes();

    await controller.createNotification(
      { body: { notificationId: 'only-this' }, user: { userId: 'u1', role: 'founder', companyId: 'COMP-A' } },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(databaseAdapter.create).not.toHaveBeenCalled();
  });

  it('a notification it writes is findable by the filter the list handler builds', async () => {
    // The round trip is the whole point: write, then confirm the row would
    // satisfy the reader's own company term. Pre-fix these two disagreed, and
    // nothing in the codebase compared them.
    const res = mkRes();
    await controller.createNotification(
      { body: { ...VALID_BODY }, user: { userId: 'u1', role: 'founder', companyId: 'COMP-A' } },
      res
    );
    const [, written] = databaseAdapter.create.mock.calls[0];

    // Drive the real list handler and capture the filter it issues.
    databaseAdapter.find.mockResolvedValue([written]);
    databaseAdapter.count.mockResolvedValue(1);
    const listRes = mkRes();
    await controller.getNotifications(
      { query: {}, user: { userId: 'u1', role: 'founder', companyId: 'COMP-A' } },
      listRes
    );

    const [, listFilter] = databaseAdapter.find.mock.calls[0];
    expect(listFilter.companyId).toBe('COMP-A');
    // The written row satisfies it.
    expect(written.companyId).toBe(listFilter.companyId);
    // And it survives the handler's own post-filter rather than being dropped.
    expect(listRes.body.notifications).toHaveLength(1);
  });
});

describe('#1379 triggerEngineService records tenancy on in-app notifications', () => {
  it('stamps the trigger\'s companyId on every recipient\'s notification', async () => {
    jest.resetModules();
    jest.doMock('../../services/databaseAdapter', () => ({
      create: jest.fn().mockResolvedValue({}),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    }));
    // eslint-disable-next-line global-require
    const adapter = require('../../services/databaseAdapter');
    // Exports the CLASS, not a singleton instance.
    // eslint-disable-next-line global-require
    const TriggerEngineService = require('../../services/triggerEngineService');
    const triggerEngine = new TriggerEngineService();

    await triggerEngine.dispatchInAppNotification(
      { subject: 'Deadline', body: 'Form due' },
      [{ _id: 'user-1' }, { _id: 'user-2' }],
      { triggerId: 'TRG-1', companyId: 'COMP-A' }
    );

    expect(adapter.create).toHaveBeenCalledTimes(2);
    for (const [model, row] of adapter.create.mock.calls) {
      expect(model).toBe('Notification');
      // Pre-fix: trigger-generated notifications were invisible to the very
      // tenant whose trigger raised them — the #1121 shape.
      expect(row.companyId).toBe('COMP-A');
    }
  });

  it('does not invent a company when the trigger has none', async () => {
    jest.resetModules();
    jest.doMock('../../services/databaseAdapter', () => ({
      create: jest.fn().mockResolvedValue({}),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    }));
    // eslint-disable-next-line global-require
    const adapter = require('../../services/databaseAdapter');
    // Exports the CLASS, not a singleton instance.
    // eslint-disable-next-line global-require
    const TriggerEngineService = require('../../services/triggerEngineService');
    const triggerEngine = new TriggerEngineService();

    await triggerEngine.dispatchInAppNotification(
      { subject: 's', body: 'b' },
      [{ _id: 'user-1' }],
      { triggerId: 'TRG-1' }
    );

    // A platform-wide trigger (findMatchingTriggers explicitly matches
    // `companyId: null`) must not be silently attributed to some arbitrary
    // company. null is honest and distinguishable.
    const [, row] = adapter.create.mock.calls[0];
    expect(row.companyId).toBeNull();
  });
});

describe('#1379 the premise: isRead is what rows carry, not read', () => {
  it('an undeclared field is neither rejected nor stripped on create', () => {
    // This is the load-bearing fact that inverts the issue's diagnosis. If
    // ZeroDBModel ever starts stripping undeclared keys, `isRead` really would
    // stop being persisted and the rename would become correct — so assert it
    // rather than relying on the reasoning staying true.
    // eslint-disable-next-line global-require
    const Notification = require('../../models/Notification');

    const violations = Notification.validateSchema({
      notificationId: 'n1',
      notificationType: 'system',
      title: 't',
      message: 'm',
      recipient: 'r',
      Timestamp: new Date(),
      UserInvolved: 'u',
      isRead: false,
    });

    expect(violations.filter((v) => v.field === 'isRead')).toEqual([]);
  });

  it('both writers persist isRead, and neither persists read', () => {
    const ctl = fs.readFileSync(path.join(REPO_ROOT, 'controllers/Notification.js'), 'utf8');
    const svc = fs.readFileSync(path.join(REPO_ROOT, 'services/triggerEngineService.js'), 'utf8');

    expect(ctl).toMatch(/isRead:\s*false/);
    expect(svc).toMatch(/isRead:\s*false/);
    // Neither writer sets a bare `read:` key on the row it creates.
    expect(ctl).not.toMatch(/^\s+read:\s*false,?$/m);
    expect(svc).not.toMatch(/^\s+read:\s*false,?$/m);
  });

  it('the read-based model helpers have no callers, and target another table', () => {
    // Why `read` is not the spelling to converge on: nothing calls these, and
    // they write to `compliance_events` rather than `notifications`.
    const dirs = ['controllers', 'services', 'routes'];
    const callers = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) {
          const src = fs.readFileSync(full, 'utf8');
          if (/\b(?:findUnread|markAllAsRead)\s*\(/.test(src)) {
            callers.push(path.relative(REPO_ROOT, full));
          }
        }
      }
    };
    dirs.forEach((d) => walk(path.join(REPO_ROOT, d)));

    expect(callers).toEqual([]);

    const model = fs.readFileSync(path.join(REPO_ROOT, 'models/Notification.js'), 'utf8');
    expect(model).toMatch(/createModel\('compliance_events'/);
  });

  it('the model now declares the fields the rows actually carry', () => {
    // eslint-disable-next-line global-require
    const { schema } = require('../../models/Notification');
    expect(schema).toHaveProperty('isRead');
    expect(schema).toHaveProperty('companyId');
    expect(schema).toHaveProperty('readAt');
    // `read` is retained deliberately — the model helpers still use it against
    // the other table, so removing it would break them.
    expect(schema).toHaveProperty('read');
  });
});
