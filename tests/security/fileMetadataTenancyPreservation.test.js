'use strict';

/**
 * A file's companyId is server-controlled, not client-supplied (#1596)
 *
 * WHY THIS ONE ESCAPED THE REPO-WIDE TENANCY SWEEPS
 *
 * File tenancy is NESTED: metadata.metadata.companyId. resolveOwnedFile has to
 * lift it explicitly to authorise (fileStorageController.js:67):
 *
 *     const tenancy = { companyId: metadata?.metadata?.companyId };
 *     if (!isCompanyScopeSatisfied(tenancy, req.user)) { … }
 *
 * `stripTenancyFields` — applied to essentially every other write path in this
 * codebase (#1170/#1174/#1201/#1207/#1182) — deletes TOP-LEVEL
 * COMPANY_ID_ALIASES. It therefore silently does not cover this payload,
 * because the companyId sits one level down inside `metadata`. That is what
 * makes this distinct from the rest of the family rather than another instance
 * of it, and it is why a reader scanning for the usual mitigation sees nothing
 * missing.
 *
 * THE TWO OUTCOMES
 *
 * 1. RETENANT. `{ metadata: { companyId: 'victim-co' } }` moves a file the
 *    caller legitimately owns into another company. listFiles filters on
 *    metadata.companyId, so it appears in the victim's listing and their users
 *    can download it — an arbitrary-file plant. Self-legitimising, like every
 *    reassignment bug: after the move every ownership comparison agrees.
 *
 * 2. ORPHAN. `merge` defaults to FALSE, so a partial update REPLACES the blob.
 *    `{ metadata: { description: 'note' } }` erases companyId, and the file
 *    becomes invisible to every listing and denied by resolveOwnedFile to every
 *    caller including its owner — unreadable and undeletable through any API
 *    path. This one needs no malice: an ordinary description-only edit destroys
 *    the file's tenancy.
 *
 * createVersion has the same root cause: with preserveMetadata false the new
 * row's metadata is only `{ previousVersion: fileId }`, with no companyId.
 * That flag should govern USER metadata, never tenancy.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * Every case asserts the companyId that REACHES THE SERVICE, not the response
 * code — the handler answered 200 while doing the wrong thing, so a status
 * assertion proves nothing here. Paired with positive controls: ordinary
 * metadata edits must still be applied, merge:true must still merge, and
 * #1074's ownership check must still refuse another company's file (so these
 * cases cannot be passing merely because the resolve step short-circuits).
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

// Issue #1512: the service-level block below drives the REAL createVersion,
// which reaches zerodbService.client — a property tests/setup.js's global mock
// does not define, so without this the service cases would run against the
// fake and prove nothing. Flagged by globalMockMissingMethodGuard, which is
// exactly what that guard is for.
jest.unmock('../../services/zerodbService');

jest.mock('../../services/fileStorageService', () => ({
  updateFileMetadata: jest.fn().mockResolvedValue({ ok: true }),
  getFileMetadata: jest.fn(),
  createVersion: jest.fn().mockResolvedValue({ ok: true }),
  listFiles: jest.fn().mockResolvedValue([]),
  uploadFile: jest.fn(),
  downloadFile: jest.fn(),
  deleteFile: jest.fn(),
}));

const fileStorageService = require('../../services/fileStorageService');
const controller = require('../../controllers/fileStorageController');

const OWN = 'attacker-co';
const VICTIM = 'victim-co';

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

/** A per-company role that legitimately owns the file. */
const req = (body = {}, over = {}) => ({
  params: { id: 'f1' },
  query: {},
  body,
  user: { userId: 'u-1', _id: 'u-1', role: 'manager', companyId: OWN },
  ...over,
});

/** The stored record, with tenancy nested exactly as production stores it. */
const ownedFile = {
  fileId: 'f1',
  version: 1,
  metadata: { companyId: OWN, description: 'original', tag: 'keep' },
};

/** The metadata object that reached the service on the last write. */
const sentMetadata = () => fileStorageService.updateFileMetadata.mock.calls.at(-1)?.[1];

beforeEach(() => {
  jest.clearAllMocks();
  fileStorageService.getFileMetadata.mockResolvedValue(ownedFile);
  fileStorageService.updateFileMetadata.mockResolvedValue({ ok: true });
  fileStorageService.createVersion.mockResolvedValue({ ok: true });
});

describe('#1596 the nested companyId cannot be rewritten by the client', () => {
  it('ignores a client-supplied companyId and keeps the file\'s own', async () => {
    await controller.updateFileMetadata(
      req({ metadata: { companyId: VICTIM, description: 'x' } }), makeRes()
    );

    const sent = sentMetadata();
    expect(sent).toBeDefined();
    // The decisive assertion: what reached the SERVICE. The handler answered
    // 200 while doing the wrong thing, so a status check proves nothing.
    expect(sent.companyId).toBe(OWN);
    expect(sent.companyId).not.toBe(VICTIM);
  });

  it.each(['company_id', 'ownerCompanyId', 'ParentCompanyID'])(
    'ignores the %s alias too, nested inside metadata',
    async (alias) => {
      await controller.updateFileMetadata(
        req({ metadata: { [alias]: VICTIM, description: 'x' } }), makeRes()
      );

      const sent = sentMetadata();
      expect(sent[alias]).toBeUndefined();
      expect(sent.companyId).toBe(OWN);
    }
  );

  it('still applies the legitimate part of the edit', async () => {
    // Positive control: a fix that rejected the whole payload, or dropped
    // every field, would satisfy the assertions above while breaking the
    // feature.
    await controller.updateFileMetadata(
      req({ metadata: { companyId: VICTIM, description: 'new text' } }), makeRes()
    );

    expect(sentMetadata().description).toBe('new text');
  });
});

describe('#1596 a partial update cannot erase tenancy (merge defaults to false)', () => {
  it('preserves companyId on a description-only edit', async () => {
    // The accidental path: no malice needed, and the result is unrecoverable
    // through any API route.
    await controller.updateFileMetadata(
      req({ metadata: { description: 'note' } }), makeRes()
    );

    const sent = sentMetadata();
    expect(sent.companyId).toBe(OWN);
    expect(sent.description).toBe('note');
  });

  it('preserves companyId even for an empty metadata object', async () => {
    await controller.updateFileMetadata(req({ metadata: {} }), makeRes());

    expect(sentMetadata().companyId).toBe(OWN);
  });

  it('still honours merge:true, and still pins the company', async () => {
    await controller.updateFileMetadata(
      req({ metadata: { description: 'merged' }, merge: true }), makeRes()
    );

    const opts = fileStorageService.updateFileMetadata.mock.calls.at(-1)?.[2];
    expect(opts.merge).toBe(true);
    expect(sentMetadata().companyId).toBe(OWN);
  });
});

describe('#1596 createVersion carries tenancy regardless of preserveMetadata', () => {
  it('passes the parent company through even when preserveMetadata is false', async () => {
    await controller.createVersion(
      req({ preserveMetadata: 'false' }, { file: { buffer: Buffer.from('v2') } }),
      makeRes()
    );

    const opts = fileStorageService.createVersion.mock.calls.at(-1)?.[2];
    expect(opts).toBeDefined();
    // preserveMetadata governs USER metadata; tenancy is not user metadata.
    expect(opts.companyId).toBe(OWN);
    expect(opts.preserveMetadata).toBe(false);
  });

  it('still defaults preserveMetadata to true', async () => {
    await controller.createVersion(
      req({}, { file: { buffer: Buffer.from('v2') } }), makeRes()
    );

    expect(fileStorageService.createVersion.mock.calls.at(-1)?.[2].preserveMetadata).toBe(true);
  });

  it('still refuses with no file', async () => {
    const res = makeRes();
    await controller.createVersion(req({}), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(fileStorageService.createVersion).not.toHaveBeenCalled();
  });
});

describe('#1596 #1074 ownership stays intact, and is a different bug', () => {
  it('refuses a file belonging to another company', async () => {
    // Pinned so a regression in #1074's read-side fix is not mistaken for this
    // issue, and so the cases above cannot be passing because resolve
    // short-circuits.
    fileStorageService.getFileMetadata.mockResolvedValue({
      fileId: 'f1', metadata: { companyId: 'someone-else' },
    });
    const res = makeRes();

    await controller.updateFileMetadata(
      req({ metadata: { companyId: VICTIM } }), res
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(fileStorageService.updateFileMetadata).not.toHaveBeenCalled();
  });

  it('lets super_admin through, since only super_admin is platform-wide', async () => {
    const { PLATFORM_ROLES } = require('../../middleware/companyScope');
    // Read fresh: if `manager` were ever added to the platform tier, every
    // case above would become a false expectation rather than silently passing.
    expect(PLATFORM_ROLES.has('manager')).toBe(false);
    expect(PLATFORM_ROLES.has('super_admin')).toBe(true);
  });
});

/**
 * The service half, exercised for real.
 *
 * The cases above mock fileStorageService, so they prove the CONTROLLER passes
 * the right companyId — not that the service applies it. Mutation-testing
 * showed that gap: removing the service's re-stamp left them all green. These
 * drive the real createVersion with only the ZeroDB client mocked.
 */
describe('#1596 the service applies tenancy to a new version itself', () => {
  const realService = jest.requireActual('../../services/fileStorageService');
  const zerodbService = require('../../services/zerodbService');

  const parentRow = {
    version: 1,
    file_metadata: { companyId: OWN, description: 'original' },
  };

  function stubClient() {
    const post = jest.fn().mockResolvedValue({ data: { file_id: 'f2' } });
    zerodbService.client = {
      get: jest.fn().mockResolvedValue({ data: parentRow }),
      post,
      patch: jest.fn().mockResolvedValue({ data: {} }),
    };
    zerodbService.projectId = 'proj-1';
    return post;
  }

  /** The metadata that reached ZeroDB on the create. */
  const postedMetadata = (post) => {
    const body = post.mock.calls.at(-1)?.[1];
    // The service posts multipart/form or a JSON body depending on build; read
    // whichever carries the metadata rather than assuming one shape.
    if (body && body.file_metadata) return body.file_metadata;
    if (body && typeof body.get === 'function') {
      try { return JSON.parse(body.get('file_metadata')); } catch { return undefined; }
    }
    return undefined;
  };

  it('keeps companyId when preserveMetadata is false', async () => {
    const post = stubClient();

    await realService.createVersion('f1', Buffer.from('v2'), {
      preserveMetadata: false,
      companyId: OWN,
    });

    const md = postedMetadata(post);
    expect(md).toBeDefined();
    expect(md.companyId).toBe(OWN);
    // preserveMetadata: false still drops the USER metadata, as intended.
    expect(md.description).toBeUndefined();
    expect(md.previousVersion).toBe('f1');
  });

  it('falls back to the parent row when no companyId is passed', async () => {
    // So a direct service call (a script, a future caller) cannot orphan a
    // version by omitting the option.
    const post = stubClient();

    await realService.createVersion('f1', Buffer.from('v2'), { preserveMetadata: false });

    expect(postedMetadata(post).companyId).toBe(OWN);
  });

  it('still preserves user metadata when preserveMetadata is true', async () => {
    const post = stubClient();

    await realService.createVersion('f1', Buffer.from('v2'), {
      preserveMetadata: true,
      companyId: OWN,
    });

    const md = postedMetadata(post);
    expect(md.description).toBe('original');
    expect(md.companyId).toBe(OWN);
  });
});
