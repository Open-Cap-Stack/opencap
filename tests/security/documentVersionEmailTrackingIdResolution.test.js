'use strict';

/**
 * Issue #1650 (2 of the 8 files) — documentVersionService and
 * emailTrackingService addressed rows by `._id`, which ZeroDB rows never have.
 *
 * The adapter's unwrap attaches only `row_id` (#1178):
 *
 *     return { ...item.row_data, row_id: item.row_id };
 *
 * TWO DIFFERENT CONSEQUENCES, NOT ONE
 *
 * Most of this family throws, because `findByIdAndUpdate` rejects a falsy id
 * (#818's guard). documentVersionService has a second, quieter failure:
 * `previousVersion` / `nextVersion` were WRITTEN from `._id`, so the version
 * chain was populated with `undefined`. Nothing threw — the linked list every
 * version-history walk depends on was simply never built, making "what came
 * before this version" unanswerable for every document ever versioned.
 *
 * emailTrackingService's is the throw shape, but silent in practice: every
 * open, click and bounce event failed to record, and `recordOpen` is driven by
 * a tracking-pixel request that returns a 1x1 image either way. So the table
 * collected rows at send time and never advanced their status.
 *
 * WHY THESE TESTS DO NOT NAIVELY MOCK THE ADAPTER
 *
 * Found while fixing #1657: the #818 throw originates in the ADAPTER, so a
 * `jest.fn()` adapter resolves happily on `undefined` and a test asserting the
 * handler's outcome passes against the broken code. Every case here either
 * borrows the real guard's behaviour or asserts the id actually passed —
 * never just the return value.
 *
 * WHO FIXED WHAT
 *
 * documentVersionService was fixed concurrently by the agent who owns #1650,
 * using a shared `utils/rowKey` helper. On rebase I took their version: I had
 * flagged on #1650 that a combined resolver could address a DocumentVersion by
 * its PARENT `documentId`, and checked theirs before accepting — `rowKey`
 * takes business-id fields as an OPT-IN parameter that defaults to none, so it
 * tries `row_id`/`_id`/`id` only and cannot reach `documentId`. Safe, and the
 * tests below are rewritten against that contract rather than my own.
 *
 * emailTrackingService was NOT in their pass, so its fix and its two scoped
 * resolvers are mine. `EmailSuppression` has no model file and no business id
 * at all, so `row_id` is its only addressable key — which is why
 * `_suppressionKey` is separate from `_trackingKey` rather than one helper.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn(),
  count: jest.fn(),
}));

jest.mock('../../services/fileStorageService', () => ({
  uploadFile: jest.fn().mockResolvedValue({ fileKey: 'k/1' }),
  downloadFile: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const documentVersionService = require('../../services/documentVersionService');
const { rowKey } = require('../../utils/rowKey');
const emailTrackingService = require('../../services/emailTrackingService');

/** The #818 guard, as the real adapter enforces it. */
const withRealGuard = () => {
  databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id) => {
    if (!id) throw new Error(`findByIdAndUpdate called with no id for model ${model}`);
    return { modified_count: 1 };
  });
  databaseAdapter.findByIdAndDelete.mockImplementation(async (model, id) => {
    if (!id) throw new Error(`findByIdAndDelete called with no id for model ${model}`);
    return { deleted_count: 1 };
  });
};

/** A DocumentVersion row as the adapter returns it: row_id, and NO _id. */
const versionRow = (over = {}) => ({
  versionId: 'DV-AAA111',
  documentId: 'DOC-PARENT',
  row_id: 'vrow-1',
  versionNumber: 1,
  majorVersion: 1,
  minorVersion: 0,
  fileHash: 'sha256:aaa',
  fileSize: 10,
  status: 'draft',
  ...over,
});

const updateIdsFor = (model) => databaseAdapter.findByIdAndUpdate.mock.calls
  .filter(([m]) => m === model)
  .map(([, id]) => id);

describe('#1650 fixtures carry row_id and no _id, so these cannot pass vacuously', () => {
  it('a DocumentVersion row has versionId, documentId, row_id — never _id', () => {
    const v = versionRow();
    expect(v._id).toBeUndefined();
    expect(v.versionId).toBe('DV-AAA111');
    // The parent's id is present too — the reason a combined resolver is wrong.
    expect(v.documentId).toBe('DOC-PARENT');
  });
});

describe('#1650 documentVersionService: the version chain is actually linked', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    withRealGuard();
    databaseAdapter.find.mockResolvedValue([versionRow()]);
    databaseAdapter.create.mockImplementation(async (_m, d) => ({
      ...d,
      row_id: 'vrow-2',
    }));
  });

  it('writes previousVersion as a real id, not undefined', async () => {
    await documentVersionService.createVersion('DOC-PARENT', Buffer.from('x'), {
      author: 'u1',
      originalFilename: 'f.pdf',
    });

    const [, created] = databaseAdapter.create.mock.calls
      .find(([m]) => m === 'DocumentVersion');

    // The quiet half of the bug: this was `undefined`, so the chain had no
    // links and no error was ever raised. `rowKey` resolves `row_id` first,
    // so the stored link is the internal key.
    expect(created.previousVersion).toBe('vrow-1');
    expect(created.previousVersion).toBeDefined();
  });

  it('links the previous version forward by a real id', async () => {
    await documentVersionService.createVersion('DOC-PARENT', Buffer.from('x'), {
      author: 'u1',
      originalFilename: 'f.pdf',
    });

    const call = databaseAdapter.findByIdAndUpdate.mock.calls
      .find(([m]) => m === 'DocumentVersion');
    expect(call).toBeDefined();

    const [, id, update] = call;
    expect(id).toBe('vrow-1');
    expect(update.nextVersion).toBeDefined();
    expect(update.nextVersion).not.toBeUndefined();
  });

  it('does not address a version by its PARENT document id', async () => {
    // The distinction that justifies a scoped resolver. A combined
    // `versionId ?? documentId` fallback would update the wrong record here.
    await documentVersionService.createVersion('DOC-PARENT', Buffer.from('x'), {
      author: 'u1',
      originalFilename: 'f.pdf',
    });

    for (const id of updateIdsFor('DocumentVersion')) {
      expect(id).not.toBe('DOC-PARENT');
    }
  });

  it('resolves by row_id', () => {
    expect(rowKey({ row_id: 'only-row' })).toBe('only-row');
  });

  it('refuses to resolve a version by documentId alone', () => {
    // The hazard I flagged on #1650 before seeing their fix: a resolver that
    // accepted a parent's id would address the wrong record, and nothing
    // would throw. `rowKey` takes business-id fields as an opt-in parameter
    // defaulting to none, so `documentId` is unreachable. Asserted so a later
    // "helpful" default cannot quietly introduce it.
    expect(rowKey({ documentId: 'DOC-PARENT' })).toBeUndefined();
  });

  it('returns undefined for a row with no id at all', () => {
    expect(rowKey({})).toBeUndefined();
    expect(rowKey(null)).toBeUndefined();
  });
});

describe('#1650 emailTrackingService: delivery events actually record', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    withRealGuard();
  });

  it('updates delivery status against a real id', async () => {
    databaseAdapter.findOne.mockResolvedValue({
      trackingId: 'ET-123',
      row_id: 'erow-1',
      messageId: 'msg-1',
      status: 'sent',
    });

    // Pre-fix this threw on the #818 guard, so no bounce was ever recorded.
    await expect(
      emailTrackingService.updateDeliveryStatus('msg-1', 'bounced', { type: 'hard' })
    ).resolves.toBeDefined();

    for (const id of updateIdsFor('EmailTracking')) {
      expect(id).toBe('ET-123');
    }
  });

  it('resolves a tracking row by trackingId, then row_id', () => {
    expect(emailTrackingService._trackingKey({ trackingId: 'ET-9', row_id: 'r' })).toBe('ET-9');
    expect(emailTrackingService._trackingKey({ row_id: 'r' })).toBe('r');
    expect(emailTrackingService._trackingKey({})).toBeNull();
  });

  it('resolves a suppression row by row_id only', () => {
    // EmailSuppression has NO model file and no business id — row_id is the
    // only addressable key, which is why it gets its own resolver.
    expect(emailTrackingService._suppressionKey({ row_id: 'srow-1' })).toBe('srow-1');
    expect(emailTrackingService._suppressionKey({})).toBeNull();
  });

  it('does not address a suppression row by an unrelated trackingId', () => {
    // If a suppression row ever gained a trackingId field, the tracking
    // resolver would have addressed it by that. The scoped one cannot.
    expect(
      emailTrackingService._suppressionKey({ trackingId: 'ET-STRAY' })
    ).toBeNull();
  });

  it('removes a suppression by a real id', async () => {
    databaseAdapter.findOne.mockResolvedValue({ row_id: 'srow-7', email: 'a@b.co' });

    await emailTrackingService.removeSuppression('a@b.co').catch(() => {});

    const deleteIds = databaseAdapter.findByIdAndDelete.mock.calls.map(([, id]) => id);
    for (const id of deleteIds) {
      expect(id).toBeTruthy();
      expect(id).toBe('srow-7');
    }
  });
});

describe('#1650 no live ._id reads remain in either file', () => {
  const fs = require('fs');
  const path = require('path');
  const REPO_ROOT = path.join(__dirname, '..', '..');

  // Strip comments: both files now explain the old pattern by quoting it, and
  // counting that as live code is a mistake I have made before here.
  const codeOf = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it.each([
    ['services/documentVersionService.js', /rowKey\(/],
    ['services/emailTrackingService.js', /_trackingKey\(/],
  ])('%s routes ids through a resolver', (rel, resolver) => {
    const code = codeOf(rel);

    // Only the resolvers themselves may mention `._id`, via `?.`.
    const bare = code.match(/[A-Za-z]+\._id/g) || [];
    expect(bare).toEqual([]);
    expect(code).toMatch(resolver);
  });
});
