'use strict';

/**
 * Issue #1622 — an SPV resolved by SPVID has no `_id`, and every nested read
 * keyed on `spv._id` then degrades to an unfiltered, cross-tenant read.
 *
 * ## THE SHAPE
 *
 * controllers/SPVNested.js runs 12 nested reads keyed on `spv._id` (lines 142,
 * 156, 201, 221, 265, 266, 286, 405, 473, 474, 506, 524):
 *
 *     const spv = await resolveOwnedSPV(req, res, id);
 *     if (!spv) return undefined;
 *     const allInvestments = await SPVInvestment.find({ spvId: spv._id });
 *
 * `findSPVById` resolves two ways, and the SECOND is the ordinary one — SPVID
 * is the id the API mints and hands to clients:
 *
 *     if (isValidMongoId(id)) spv = await SPV.findById(id);
 *     if (!spv) spv = await SPV.findOne({ SPVID: id });
 *
 * `databaseAdapter._findInZeroDB`'s unwrap attaches only `row_id`:
 *
 *     return { ...item.row_data, row_id: item.row_id };   // never _id
 *
 * So `_id` survives only if it is INSIDE `row_data`. ZeroDBModel.create writes
 * one, so model-created rows are fine — but a row created before that
 * behaviour, or inserted directly through zerodbService, has none, and
 * `spv._id` is then `undefined`.
 *
 * ## WHY UNDEFINED IS A CROSS-TENANT READ, NOT A NO-OP
 *
 * `JSON.stringify({ spvId: undefined })` is `'{}'`, and zerodbService's
 * post-filter skips an undefined filter value — the #1033 pattern. So
 * `SPVInvestment.find({ spvId: undefined })` becomes an unfiltered read of the
 * whole table: every company's SPV investments and assets.
 *
 * The #1085 ownership check on the SPV itself is intact and does its job. The
 * defect is that the NESTED read is then not scoped to that SPV at all.
 *
 * The adapter's existing #1033 undefined-filter guard does NOT catch this:
 * re-verified before writing this file, it covers only #970's tenancy-key
 * alias list, and `spvId` is not a tenancy key. That is why a repo-wide
 * mitigation already exists and this still slipped through.
 *
 * ## WHY THIS FIX IS A REFUSAL, AND WHY THAT NEEDS NO CREDENTIAL
 *
 * #1622's other half — correcting the read filters — is blocked on #1409,
 * because nobody can tell from code whether existing `spv_investments.spvId`
 * values hold an `_id`, a `row_id` or an `SPVID`. A wrong guess converts a
 * widened read into one matching nothing: a visible outage on a real
 * customer's SPV. That reasoning is correct and this change does not touch
 * those filters.
 *
 * Refusing is safe precisely because it only triggers when the id is
 * `undefined` — and in that state the current code is already serving a
 * cross-tenant result rather than a correct one. There is no working behaviour
 * to break:
 *
 *     spv._id present   -> unchanged, every read behaves exactly as today
 *     spv._id undefined -> refused, instead of an unfiltered cross-tenant read
 *
 * That is #970's rule applied one level in: an identity that cannot be
 * established is denied, not assumed.
 *
 * ## WHY THE EXISTING SUITE CANNOT SEE THIS
 *
 * tests/security/spvNestedOwnership.test.js's `VICTIM_SPV` hardcodes
 * `_id: 'spv-victim-oid'`. Every fixture in it therefore has the field whose
 * absence is the entire bug. These cases deliberately omit it.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/SPV', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../../models/SPVAssetModel', () => ({ find: jest.fn() }));
jest.mock('../../models/SPVInvestment', () => ({ find: jest.fn() }));

const SPV = require('../../models/SPV');
const SPVAsset = require('../../models/SPVAssetModel');
const SPVInvestment = require('../../models/SPVInvestment');
const controller = require('../../controllers/SPVNested');

const OWNER_CO = 'spacetime-industries';
const OWNER = { userId: 'own', role: 'founder', companyId: OWNER_CO };

/**
 * An SPV exactly as the adapter returns one that was resolved by SPVID: a
 * `row_id`, the business id, the tenancy alias — and NO `_id`.
 *
 * This is the whole fixture. Adding `_id` here would reproduce the existing
 * suite's blind spot.
 */
const SPV_WITHOUT_ID = Object.freeze({
  row_id: 'zerodb-row-1622',
  SPVID: 'SPV-NOID',
  Name: 'SPV_WITHOUT_ID',
  ParentCompanyID: OWNER_CO,
  Status: 'Active',
});

/** The same SPV with an `_id`, to prove the happy path is untouched. */
const SPV_WITH_ID = Object.freeze({ ...SPV_WITHOUT_ID, _id: 'spv-oid-1622' });

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res);
  return res;
};

/** Every nested read that could have been issued. */
const nestedReads = () => [
  ...SPVAsset.find.mock.calls,
  ...SPVInvestment.find.mock.calls,
];

/** Any read whose filter carries an undefined/absent spvId. */
const unscopedReads = () => nestedReads().filter(([filter]) => {
  if (!filter || typeof filter !== 'object') return true;
  return !Object.prototype.hasOwnProperty.call(filter, 'spvId')
    || filter.spvId === undefined
    || filter.spvId === null
    || filter.spvId === '';
});

const withoutId = () => {
  SPV.findById.mockResolvedValue(null);
  SPV.findOne.mockResolvedValue({ ...SPV_WITHOUT_ID });
};

const withId = () => {
  SPV.findById.mockResolvedValue(null);
  SPV.findOne.mockResolvedValue({ ...SPV_WITH_ID });
};

beforeEach(() => {
  jest.resetAllMocks();
  SPV.findByIdAndUpdate.mockResolvedValue({ ...SPV_WITH_ID, Status: 'Closed' });
  SPVAsset.find.mockResolvedValue([]);
  SPVInvestment.find.mockResolvedValue([]);
});

// ---------------------------------------------------------------------------
// The handlers that READ
// ---------------------------------------------------------------------------

const READ_HANDLERS = ['getSPVInvestments', 'getSPVAssets'];

describe('#1622 an SPV with no _id never issues an unscoped nested read', () => {
  it.each(READ_HANDLERS)('%s issues no undefined-spvId read', async (handler) => {
    if (typeof controller[handler] !== 'function') return;
    withoutId();

    await call(handler, OWNER, { params: { id: 'SPV-NOID' } });

    // The assertion that matters. Before the fix these reads went out with
    // `{ spvId: undefined }`, which serialises to `{}` and returns every
    // tenant's rows.
    expect(unscopedReads()).toEqual([]);
  });

  it.each(READ_HANDLERS)('%s refuses rather than answering 200 with foreign data', async (handler) => {
    if (typeof controller[handler] !== 'function') return;
    withoutId();
    // Make the danger concrete: if an unfiltered read DID go out, it would
    // return another company's rows.
    SPVInvestment.find.mockResolvedValue([
      { spvId: 'other-spv', investorName: 'FOREIGN_LP', ParentCompanyID: 'other-co' },
    ]);
    SPVAsset.find.mockResolvedValue([
      { spvId: 'other-spv', Name: 'FOREIGN_ASSET', ParentCompanyID: 'other-co' },
    ]);

    const res = await call(handler, OWNER, { params: { id: 'SPV-NOID' } });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body || {})).not.toContain('FOREIGN_LP');
    expect(JSON.stringify(res.body || {})).not.toContain('FOREIGN_ASSET');
  });

  it.each(READ_HANDLERS)('%s still works normally when _id IS present', async (handler) => {
    if (typeof controller[handler] !== 'function') return;
    withId();

    const res = await call(handler, OWNER, { params: { id: 'SPV-NOID' } });

    // No behaviour change on the path that works today — the containment
    // property that makes this safe without #1409.
    expect(res.statusCode).toBeLessThan(400);
    expect(unscopedReads()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The irreversible writes — #1622 names these as the worst cases
// ---------------------------------------------------------------------------

const WRITE_HANDLERS = ['closeSPV', 'liquidateSPV'];

describe('#1622 closeSPV / liquidateSPV do not decide against a cross-tenant list', () => {
  it.each(WRITE_HANDLERS)('%s refuses when _id is unresolvable', async (handler) => {
    if (typeof controller[handler] !== 'function') return;
    withoutId();

    const res = await call(handler, OWNER, { params: { id: 'SPV-NOID' }, body: {} });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(unscopedReads()).toEqual([]);
  });

  it.each(WRITE_HANDLERS)('%s performs NO write when _id is unresolvable', async (handler) => {
    if (typeof controller[handler] !== 'function') return;
    withoutId();

    await call(handler, OWNER, { params: { id: 'SPV-NOID' }, body: {} });

    // The severe half of #1622: these are terminal lifecycle transitions on a
    // fund vehicle, not reversible through the API. A refusal that still wrote
    // would be worse than the bug.
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it.each(WRITE_HANDLERS)(
    "%s's active-asset precondition is never evaluated against foreign assets",
    async (handler) => {
      if (typeof controller[handler] !== 'function') return;
      withoutId();
      // Another company's ACTIVE asset. Unfiltered, this would block a
      // legitimate closure; the inverse (an empty foreign result permitting
      // one it should not) is the same defect read the other way.
      SPVAsset.find.mockResolvedValue([
        { spvId: 'other-spv', Name: 'FOREIGN_ACTIVE', status: 'active', ParentCompanyID: 'other-co' },
      ]);

      const res = await call(handler, OWNER, { params: { id: 'SPV-NOID' }, body: {} });

      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      // And the reason must not be the foreign asset — it must be the
      // unresolvable id, or the user is told something false about their SPV.
      expect(JSON.stringify(res.body || {})).not.toContain('FOREIGN_ACTIVE');
      expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
    }
  );
});

// ---------------------------------------------------------------------------
// The guard is at the resolution point, not duplicated per call site
// ---------------------------------------------------------------------------

describe('#1622 the guard is one check, not twelve', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '..', '..', 'controllers', 'SPVNested.js'),
    'utf8'
  );
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

  it('every handler still routes through resolveOwnedSPV', () => {
    // The choke point. If a handler ever resolves an SPV another way it
    // bypasses BOTH the #1085 ownership check and this guard, so the guard
    // being in one place is only safe while nothing routes around it.
    const resolveCalls = (code.match(/resolveOwnedSPV\(/g) || []).length;
    // One definition plus one call per handler.
    expect(resolveCalls).toBeGreaterThanOrEqual(5);

    // findSPVById must be called ONLY from inside resolveOwnedSPV. A handler
    // calling it directly would skip both checks — which is exactly the state
    // this file existed in before #1085.
    const directCalls = (code.match(/await\s+findSPVById\(/g) || []).length;
    expect(directCalls).toBe(1);
  });

  it('the refusal is implemented once, not inline at each read', () => {
    // Twelve inline checks is the N-copies drift #1007/#1008 (23 copies of
    // ADMIN_ROLES) and #1148 (nine copies of assertCompanyParam) each needed
    // two PRs to undo. Counting the guard's own marker keeps that honest.
    const guards = (code.match(/SPV_IDENTITY_UNRESOLVED|spvRowIdentity/g) || []).length;
    expect(guards).toBeLessThanOrEqual(4);
    expect(guards).toBeGreaterThan(0);
  });
});
