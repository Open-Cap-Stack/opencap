'use strict';

/**
 * Issue #1202 — ownership checks guarded by `existing &&`, so the check
 * absents itself exactly when the pre-fetch misses but the write hits.
 *
 * THE SHAPE
 *
 *     let existing = await Model.findByBusinessId(id);
 *     if (!existing) existing = await Model.findById(id);
 *     if (existing && !assertCompanyOwnership(req, res, existing)) return;  // conditional
 *
 *     let deleted = await Model.findOneAndDelete({ AssetID: id.toUpperCase() });
 *     if (!deleted) deleted = await Model.findByIdAndDelete(id);
 *
 * Read it as a truth table rather than as English. The guard fires only on
 * `existing && NOT-owned`. The remaining branch — `existing` falsy — skips the
 * check and falls through to a write that uses a DIFFERENT lookup strategy. So
 * "the record could not be found" silently becomes "no authorization required",
 * and then the mutation is attempted anyway.
 *
 * WHY MISS-THEN-HIT IS REACHABLE, NOT THEORETICAL
 *
 * The precondition is "the read accessor misses a row the write accessor
 * reaches", and this adapter is documented to do exactly that:
 *
 *   - #979: ZeroDB `findOne`/`find` do SUBSTRING matching with no exact-match
 *     post-filter, so `findByAssetID('X')` and
 *     `findOneAndDelete({ AssetID: 'X'.toUpperCase() })` do not resolve
 *     identically — different predicate, different casing.
 *   - #978: `_id` vs `row_id` mismatches make `find()`-based lookups miss rows
 *     that other accessors reach.
 *   - #818: an unresolved id reaching a ZeroDB delete reads as "match every
 *     row" — a real data-loss incident in shareClassController.
 *
 * WHAT THE FIX IS
 *
 * Make the check unconditional by refusing an unresolvable id, which is what
 * #970 already requires (tenancy that cannot be established is DENIED, not
 * assumed) and what the sibling READ handlers in these same files already do:
 * fetch, 404 if absent, then check ownership unconditionally. The mutating
 * handlers had inverted that order.
 *
 * `shareClassController` was fixed first and is the reference form:
 *
 *     if (!existing) return errorResponse(res, 404, '... not found');
 *     if (!assertCompanyOwnership(req, res, existing)) return;
 *
 * 404 rather than 403 for the absent case keeps anti-enumeration intact.
 *
 * WHY THE ASSERTIONS LOOK LIKE THIS
 *
 * Every case asserts that the MUTATING call never happened, not merely that the
 * status was 4xx. For this bug the status code is close to meaningless: the
 * pre-fix handlers return a perfectly reasonable 404 while having already
 * attempted the delete. `expect(Model.findOneAndDelete).not.toHaveBeenCalled()`
 * is the only assertion that distinguishes the fix, and it is the one that
 * fails against the pre-fix code.
 */

const httpMocks = require('node-mocks-http');

jest.mock('../../services/databaseAdapter');
jest.mock('../../models/SPVasset');

const databaseAdapter = require('../../services/databaseAdapter');
const SPVAsset = require('../../models/SPVasset');

const equityGrantController = require('../../controllers/equityGrantController');
const spvAssetController = require('../../controllers/SPVasset');

const CALLER = { userId: 'user_mine', companyId: 'company-mine', role: 'founder' };

const mkReq = (user, over = {}) => {
  const req = httpMocks.createRequest(over);
  req.user = user;
  return req;
};

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// SPVasset.deleteSPVAsset — the live instance of the shape
// ---------------------------------------------------------------------------
describe('Issue #1202 — SPVasset.deleteSPVAsset', () => {
  it('does NOT attempt the delete when the id cannot be resolved', async () => {
    // Both read accessors miss. Pre-fix, `existing` is falsy, the ownership
    // check is skipped entirely, and the handler proceeds to call
    // findOneAndDelete with a DIFFERENT predicate (uppercased AssetID) that may
    // well match something — per #979 ZeroDB substring-matches, and per #818 an
    // unresolved id in a ZeroDB delete can read as "match every row".
    SPVAsset.findByAssetID.mockResolvedValue(null);
    SPVAsset.findById.mockResolvedValue(null);
    SPVAsset.findOneAndDelete.mockResolvedValue(null);
    SPVAsset.findByIdAndDelete.mockResolvedValue(null);

    const req = mkReq(CALLER, { params: { id: 'asset-unresolvable' } });
    const res = httpMocks.createResponse();

    await spvAssetController.deleteSPVAsset(req, res);

    expect(res.statusCode).toBe(404);
    // The assertion that matters. Pre-fix the status is ALSO 404 — but only
    // after the delete was attempted with no authorization.
    expect(SPVAsset.findOneAndDelete).not.toHaveBeenCalled();
    expect(SPVAsset.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('is the miss-then-hit case: read misses, write would have succeeded', async () => {
    // The scenario the issue describes, made concrete. The read accessors miss,
    // but findOneAndDelete WOULD have found and destroyed a row belonging to
    // another company. Pre-fix this returns 200 "deleted successfully" for a
    // record the caller never owned.
    SPVAsset.findByAssetID.mockResolvedValue(null);
    SPVAsset.findById.mockResolvedValue(null);
    SPVAsset.findOneAndDelete.mockResolvedValue({
      AssetID: 'ASSET-THEIRS',
      companyId: 'company-theirs',
      Value: 5000000,
    });

    const req = mkReq(CALLER, { params: { id: 'asset-theirs' } });
    const res = httpMocks.createResponse();

    await spvAssetController.deleteSPVAsset(req, res);

    expect(SPVAsset.findOneAndDelete).not.toHaveBeenCalled();
    expect(res.statusCode).not.toBe(200);
  });

  it('still refuses a resolvable asset owned by another company', async () => {
    SPVAsset.findByAssetID.mockResolvedValue({
      AssetID: 'ASSET-THEIRS',
      companyId: 'company-theirs',
    });

    const req = mkReq(CALLER, { params: { id: 'asset-theirs' } });
    const res = httpMocks.createResponse();

    await spvAssetController.deleteSPVAsset(req, res);

    expect(res.statusCode).toBe(403);
    expect(SPVAsset.findOneAndDelete).not.toHaveBeenCalled();
  });

  it('still deletes the caller\'s OWN asset, so the fix is not a blanket deny', async () => {
    // Anti-vacuity positive control. Refusing everything would pass all three
    // assertions above while breaking the feature.
    SPVAsset.findByAssetID.mockResolvedValue({
      AssetID: 'ASSET-MINE',
      companyId: 'company-mine',
    });
    SPVAsset.findOneAndDelete.mockResolvedValue({ AssetID: 'ASSET-MINE' });

    const req = mkReq(CALLER, { params: { id: 'asset-mine' } });
    const res = httpMocks.createResponse();

    await spvAssetController.deleteSPVAsset(req, res);

    expect(res.statusCode).toBe(200);
    expect(SPVAsset.findOneAndDelete).toHaveBeenCalled();
  });

  it('updateSPVAsset does NOT write when the id cannot be resolved (6th site)', async () => {
    // A SIXTH site #1202's write-up did not list, found by the structural test
    // below rather than by reading the issue: this handler spells the variable
    // `precheck` instead of `existing`, so an identifier-based search for the
    // pattern misses it. #1081 learned the same lesson when a search for
    // ADMIN_ROLES missed the bare `role === 'admin'` comparisons.
    SPVAsset.findByAssetID.mockResolvedValue(null);
    SPVAsset.findById.mockResolvedValue(null);
    SPVAsset.findOneAndUpdate.mockResolvedValue({ AssetID: 'ASSET-THEIRS', Value: 1 });

    const req = mkReq(CALLER, { params: { id: 'asset-unresolvable' }, body: { Value: 1 } });
    const res = httpMocks.createResponse();

    await spvAssetController.updateSPVAsset(req, res);

    expect(res.statusCode).toBe(404);
    expect(SPVAsset.findOneAndUpdate).not.toHaveBeenCalled();
    expect(SPVAsset.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('updateSPVAsset still refuses another company\'s asset and still strips tenancy (#1209)', async () => {
    SPVAsset.findByAssetID.mockResolvedValue({ AssetID: 'A', companyId: 'company-theirs' });

    const req = mkReq(CALLER, { params: { id: 'a' }, body: { Value: 1 } });
    const res = httpMocks.createResponse();

    await spvAssetController.updateSPVAsset(req, res);

    expect(res.statusCode).toBe(403);
    expect(SPVAsset.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('updateSPVAsset still updates the caller\'s own asset, tenancy stripped (#1209)', async () => {
    // Positive control plus a regression guard on #1209's strip, which lives on
    // the lines this change edits.
    SPVAsset.findByAssetID.mockResolvedValue({ AssetID: 'A', companyId: 'company-mine' });
    SPVAsset.findOneAndUpdate.mockResolvedValue({ AssetID: 'A', Value: 42 });

    const req = mkReq(CALLER, {
      params: { id: 'a' },
      body: { Value: 42, companyId: 'company-theirs' },
    });
    const res = httpMocks.createResponse();

    await spvAssetController.updateSPVAsset(req, res);

    expect(res.statusCode).toBe(200);
    const [, update] = SPVAsset.findOneAndUpdate.mock.calls[0];
    expect(update.$set.companyId).toBeUndefined();
    expect(update.$set.Value).toBe(42);
  });

  it('falls back to findById when findByAssetID misses, and still checks ownership', async () => {
    // The two-accessor read path must keep working — the fix must not collapse
    // it into a single lookup, or legitimate row_id-addressed deletes break.
    SPVAsset.findByAssetID.mockResolvedValue(null);
    SPVAsset.findById.mockResolvedValue({ AssetID: 'ASSET-THEIRS', companyId: 'company-theirs' });

    const req = mkReq(CALLER, { params: { id: '12345' } });
    const res = httpMocks.createResponse();

    await spvAssetController.deleteSPVAsset(req, res);

    expect(SPVAsset.findById).toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(SPVAsset.findOneAndDelete).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// equityGrantController — update and delete
// ---------------------------------------------------------------------------
describe('Issue #1202 — equityGrantController update/delete', () => {
  it('updateEquityGrant does NOT write when the grant cannot be resolved', async () => {
    databaseAdapter.findById.mockResolvedValue(null);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

    const req = mkReq(CALLER, { params: { id: 'grant-unresolvable' }, body: { numberOfShares: 1 } });
    const res = httpMocks.createResponse();

    await equityGrantController.updateEquityGrant(req, res);

    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('deleteEquityGrant does NOT delete when the grant cannot be resolved', async () => {
    databaseAdapter.findById.mockResolvedValue(null);
    databaseAdapter.findByIdAndDelete.mockResolvedValue(null);

    const req = mkReq(CALLER, { params: { id: 'grant-unresolvable' } });
    const res = httpMocks.createResponse();

    await equityGrantController.deleteEquityGrant(req, res);

    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('deleteEquityGrant is the miss-then-hit case: read misses, delete would have hit', async () => {
    databaseAdapter.findById.mockResolvedValue(null);
    databaseAdapter.findByIdAndDelete.mockResolvedValue({
      grantId: 'GRANT-THEIRS',
      companyId: 'company-theirs',
    });

    const req = mkReq(CALLER, { params: { id: 'grant-theirs' } });
    const res = httpMocks.createResponse();

    await equityGrantController.deleteEquityGrant(req, res);

    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    expect(res.statusCode).not.toBe(200);
  });

  it('still refuses a resolvable grant owned by another company', async () => {
    databaseAdapter.findById.mockResolvedValue({ grantId: 'G', companyId: 'company-theirs' });

    const req = mkReq(CALLER, { params: { id: 'grant-theirs' }, body: { numberOfShares: 1 } });
    const res = httpMocks.createResponse();

    await equityGrantController.updateEquityGrant(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('still updates the caller\'s OWN grant, and still strips tenancy (#1168)', async () => {
    // Positive control, and a regression guard on #1168's strip, which lives on
    // the very lines this change edits.
    databaseAdapter.findById.mockResolvedValue({ grantId: 'G', companyId: 'company-mine' });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ grantId: 'G', companyId: 'company-mine' });

    const req = mkReq(CALLER, {
      params: { id: 'grant-mine' },
      body: { numberOfShares: 500, companyId: 'company-theirs' },
    });
    const res = httpMocks.createResponse();

    await equityGrantController.updateEquityGrant(req, res);

    expect(res.statusCode).toBe(200);
    const [, , payload] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(payload.companyId).toBeUndefined();
    expect(payload.numberOfShares).toBe(500);
  });

  it('still deletes the caller\'s own grant', async () => {
    databaseAdapter.findById.mockResolvedValue({ grantId: 'G', companyId: 'company-mine' });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ grantId: 'G' });

    const req = mkReq(CALLER, { params: { id: 'grant-mine' } });
    const res = httpMocks.createResponse();

    await equityGrantController.deleteEquityGrant(req, res);

    expect(res.statusCode).toBe(200);
    expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Structural ratchet: the shape must not come back.
// ---------------------------------------------------------------------------
describe('Issue #1202 — the `existing &&` shape stays gone', () => {
  const { execSync } = require('child_process');

  it('no controller guards an ownership check on the pre-fetch succeeding', () => {
    // Grep-based rather than per-handler, because the bug is a SHAPE and the
    // next instance will be in a file this suite does not import. #1081's
    // ledger established the same approach for bare admin comparisons; the
    // lesson there was that a name-based search misses value-based occurrences,
    // so this matches the expression form directly.
    //
    // Note it matches any identifier, not just `existing` — `if (row && !assert`
    // is the same bug spelled differently.
    const raw = execSync(
      `grep -rnE "if \\(\\w+ && !assert(CompanyOwnership|UserOwnership)" controllers/ routes/ middleware/ services/ || true`,
      { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
    ).toString().trim();

    const live = raw
      .split('\n')
      .filter(Boolean)
      .filter((l) => {
        const code = l.split(':').slice(2).join(':').trim();
        return !code.startsWith('//') && !code.startsWith('*') && !code.startsWith('/*');
      });

    expect(live).toEqual([]);
  });

  it('the grep is still capable of matching, so the check is not vacuous', () => {
    // Anti-vacuity for the guard itself. If the pattern or paths ever stop
    // working, the assertion above passes while measuring nothing — the exact
    // failure mode #1081 documents. Prove the regex matches the known-bad form.
    const bad = "    if (existing && !assertCompanyOwnership(req, res, existing)) return;";
    expect(/if \(\w+ && !assert(CompanyOwnership|UserOwnership)/.test(bad)).toBe(true);
  });
});
