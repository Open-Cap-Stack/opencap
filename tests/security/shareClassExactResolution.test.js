'use strict';

/**
 * Issue #1202 — the ownership check that answers the wrong question.
 *
 * All three by-ID handlers in shareClassController resolved their target as:
 *
 *     const results = await databaseAdapter.find(MODEL_NAME, { shareClassId: req.params.id });
 *     const existing = results && results.length > 0 ? results[0] : null;
 *
 * ZeroDB SUBSTRING-matches string fields, and `find()` applies no exact-match
 * post-filter (#979 — only `findById`/`_resolveById` has one). So a request for
 * `SC-1` can resolve `SC-12`, a different company's share class. Then:
 *
 *   1. assertCompanyOwnership runs on the wrongly-resolved row;
 *   2. lookupId is THAT row's own row_id;
 *   3. the update or delete is applied to it.
 *
 * The ownership check does not fail — it PASSES, because it is validating the
 * very row it is about to clobber. The read and the write agree perfectly; they
 * agree on the wrong row.
 *
 * That makes it harder to spot than a missing check: every handler reads as
 * correctly guarded, and the 403 that should fire never does. A test asserting
 * "cross-company request gets 403" would PASS against the vulnerable code,
 * because the attacker's own company owns the row that got resolved. These
 * tests therefore assert WHICH ROW the write targeted.
 *
 * WHAT THIS ISSUE ORIGINALLY CLAIMED, AND WHY IT IS NOT THAT
 *
 * I filed #1202 claiming five handlers were exploitable because "the pre-fetch
 * misses but the write's lookup hits". Enumerating every read/write lookup pair
 * showed that is unreachable at all five: equityGrant's read and write both go
 * through `_resolveById`; shareClass's `: req.params.id` fallback is inert
 * because `ShareClass` is absent from `databaseAdapter._businessIdField`'s map;
 * and SPVasset's missing `.trim()` is unreachable past `isValidId`'s charset.
 * The real bug is this one, at the same lines, and it is the inverse of what I
 * described. The correction is recorded on the issue.
 *
 * The `existing &&` conditional and the `: req.params.id` fallback were still
 * removed, as hardening rather than an exploit: the only thing disarming that
 * fallback is ShareClass's absence from a lookup map, and adding
 * `ShareClass: 'shareClassId'` to it is an obvious future change that would
 * silently arm an unchecked write. The last two tests pin that.
 *
 * This is also the file of #818's real production incident — one delete wiped
 * every ShareClass row for every company — which is why the delete path gets
 * the most attention here.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/shareClassController');

const MY_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const FOUNDER = { userId: 'u1', role: 'founder', companyId: MY_CO };

// The collision. `SC-1` is a prefix of `SC-12`, so a ZeroDB substring filter on
// shareClassId: 'SC-1' returns BOTH — and the victim's row can come first.
const MINE = {
  shareClassId: 'SC-1', row_id: 'row-mine', name: 'Series Seed', companyId: MY_CO,
};
const VICTIMS = {
  shareClassId: 'SC-12', row_id: 'row-victim', name: 'Their Series B', companyId: VICTIM_CO,
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { id, body = {} } = {}) => {
  const res = mkRes();
  await handler({ params: { id }, body, query: {}, user }, res);
  return res;
};

/**
 * ZeroDB's real matching semantics, not an exact-match mock.
 *
 * An exact-match mock would make the vulnerable code look correct and every
 * test here would pass against it — the same trap the #1173 suite had to avoid.
 */
const zeroDbLike = (rows) => (_model, filter = {}) =>
  Promise.resolve(rows.filter((row) =>
    Object.entries(filter).every(([k, v]) => {
      if (v === undefined || v === null) return true;
      const rv = row[k];
      return rv !== undefined && rv !== null && String(rv).includes(String(v));
    })
  ));

beforeEach(() => {
  jest.resetAllMocks();
  databaseAdapter.findById.mockResolvedValue(null);
});

describe('#1202 a prefix id must not resolve a different company\'s share class', () => {
  // The victim's row is returned FIRST, which is what results[0] picked up.
  const collidingRows = [VICTIMS, MINE];

  test('getShareClassById returns the exact match, not the longer sibling', async () => {
    databaseAdapter.find.mockImplementation(zeroDbLike(collidingRows));

    const res = await call(controller.getShareClassById, FOUNDER, { id: 'SC-1' });

    expect(res.statusCode).toBe(200);
    expect(res.body.shareClass.shareClassId).toBe('SC-1');
    expect(res.body.shareClass.companyId).toBe(MY_CO);
  });

  test('updateShareClassById writes to the exact row, not the victim\'s', async () => {
    databaseAdapter.find.mockImplementation(zeroDbLike(collidingRows));
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...MINE, name: 'Renamed' });

    const res = await call(controller.updateShareClassById, FOUNDER, {
      id: 'SC-1', body: { name: 'Renamed' },
    });

    expect(res.statusCode).toBe(200);
    // The assertion that matters: WHICH row_id the write targeted. Pre-fix this
    // was 'row-victim', with the ownership check having passed on that row.
    const [, lookupId] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(lookupId).toBe('row-mine');
  });

  test('deleteShareClassById deletes the exact row, not the victim\'s', async () => {
    databaseAdapter.find.mockImplementation(zeroDbLike(collidingRows));
    databaseAdapter.findByIdAndDelete.mockResolvedValue(MINE);

    const res = await call(controller.deleteShareClassById, FOUNDER, { id: 'SC-1' });

    expect(res.statusCode).toBe(200);
    const [, lookupId] = databaseAdapter.findByIdAndDelete.mock.calls[0];
    expect(lookupId).toBe('row-mine');
  });

  test('a 403 would NOT have caught this — the check passed on the wrong row', async () => {
    // Shows why the status code is the wrong assertion. With only the victim's
    // row present under a colliding prefix and no exact match, the vulnerable
    // code resolved the victim's row and 403'd correctly — so a status-only
    // suite looks green either way. Post-fix the id resolves to nothing, which
    // is a 404: the request named no share class the caller may act on, and
    // 404 rather than 403 also avoids confirming the foreign row exists.
    databaseAdapter.find.mockImplementation(zeroDbLike([VICTIMS]));

    const res = await call(controller.updateShareClassById, FOUNDER, {
      id: 'SC-1', body: { name: 'hijacked' },
    });

    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#1202 an unresolvable id is refused rather than written through', () => {
  test('updateShareClassById refuses instead of falling back to the raw param', async () => {
    // Pre-fix: `lookupId = existing ? ... : req.params.id`, with the ownership
    // check skipped by `if (existing && ...)`. Inert today only because
    // ShareClass is missing from _businessIdField's map — adding it would arm
    // an unchecked write, so the dependency is removed rather than relied on.
    databaseAdapter.find.mockResolvedValue([]);
    databaseAdapter.findById.mockResolvedValue(null);

    const res = await call(controller.updateShareClassById, FOUNDER, {
      id: 'SC-DOES-NOT-EXIST', body: { name: 'planted' },
    });

    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('deleteShareClassById refuses instead of falling back to the raw param', async () => {
    databaseAdapter.find.mockResolvedValue([]);
    databaseAdapter.findById.mockResolvedValue(null);

    const res = await call(controller.deleteShareClassById, FOUNDER, {
      id: 'SC-DOES-NOT-EXIST',
    });

    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });
});

describe('#1202 the legitimate paths still work', () => {
  test('a genuine cross-company request is still refused with 403', async () => {
    // The exact match resolves, and it belongs to someone else.
    databaseAdapter.find.mockImplementation(zeroDbLike([VICTIMS]));

    const res = await call(controller.updateShareClassById, FOUNDER, {
      id: 'SC-12', body: { name: 'hijacked' },
    });

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('resolution by row_id still works when no shareClassId matches', async () => {
    // The findById fallback is preserved — it has its own exact-match
    // post-filter, so it was never the problem.
    databaseAdapter.find.mockResolvedValue([]);
    databaseAdapter.findById.mockResolvedValue(MINE);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ ...MINE, name: 'Renamed' });

    const res = await call(controller.updateShareClassById, FOUNDER, {
      id: 'row-mine', body: { name: 'Renamed' },
    });

    expect(res.statusCode).toBe(200);
    expect(databaseAdapter.findByIdAndUpdate.mock.calls[0][1]).toBe('row-mine');
  });

  test('an exact id with no collision resolves normally on all three handlers', async () => {
    databaseAdapter.find.mockImplementation(zeroDbLike([MINE]));
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(MINE);
    databaseAdapter.findByIdAndDelete.mockResolvedValue(MINE);

    const get = await call(controller.getShareClassById, FOUNDER, { id: 'SC-1' });
    const upd = await call(controller.updateShareClassById, FOUNDER, {
      id: 'SC-1', body: { name: 'x' },
    });
    const del = await call(controller.deleteShareClassById, FOUNDER, { id: 'SC-1' });

    expect([get.statusCode, upd.statusCode, del.statusCode]).toEqual([200, 200, 200]);
  });

  test('#1170\'s tenancy strip is still applied alongside the new resolution', async () => {
    // The two fixes touch the same handler; neither may displace the other.
    databaseAdapter.find.mockImplementation(zeroDbLike([MINE]));
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(MINE);

    await call(controller.updateShareClassById, FOUNDER, {
      id: 'SC-1', body: { name: 'x', companyId: VICTIM_CO },
    });

    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload.companyId).toBeUndefined();
    expect(payload.name).toBe('x');
  });
});
