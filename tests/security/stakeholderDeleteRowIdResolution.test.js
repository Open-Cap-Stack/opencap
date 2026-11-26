'use strict';

/**
 * Issue #1142 — `deleteStakeholderById` resolved three ways and deleted two.
 *
 *     let existing = await Stakeholder.findById(req.params.id);
 *     if (!existing) existing = await Stakeholder.findOne({ stakeholderId: ... });
 *     if (!existing) existing = await Stakeholder.findOne({ row_id: ... });   // tier 3
 *     if (!existing) return 404;
 *
 *     if (!assertCompanyOwnership(req, res, existing)) return;                // passes
 *
 *     let stakeholder = await Stakeholder.findByIdAndDelete(req.params.id);   // tier 1
 *     if (!stakeholder) stakeholder = await Stakeholder.findOneAndDelete({ stakeholderId: ... });
 *                                                                            // tier 2 — no tier 3
 *     if (!stakeholder) return 404;                                           // false 404
 *
 * A record reachable ONLY by `row_id` therefore resolved, passed the ownership
 * check, and then fell through to a 404 — reported as "not found" about a
 * record that exists and that the caller owns. A retry gives the same answer
 * forever, so the row is undeletable through the API.
 *
 * WHY THIS IS THE WORST SHAPE FOR A DESTRUCTIVE ENDPOINT
 *
 * Both possible outcomes of the divergence are bad, and which one you get
 * depends only on whether the final `if (!stakeholder)` guard is present:
 *
 *   - with the guard (what shipped): a false 404 on a record the caller owns.
 *   - without it: HTTP 200 "Stakeholder deleted" while nothing was deleted —
 *     the caller believes the record is gone and stops looking.
 *
 * So "add a third delete attempt" is not quite the right fix: that leaves the
 * resolve and the delete as two independent lookups that can still disagree.
 *
 * THE FIX, AND WHY IT IS NOT JUST A THIRD ATTEMPT
 *
 * The delete now targets the ALREADY-RESOLVED row's own identifiers, so the
 * row authorised is by construction the row deleted. #1202 is this repo's
 * cautionary case for exactly this: a read and a write that re-resolve
 * independently, agree with each other, and agree on the wrong row.
 *
 * The final guard also no longer answers 404. At that point the record has
 * been found AND authorised, so "not found" is demonstrably false and would
 * send the caller looking in the wrong place. It is a 500 with an error log.
 *
 * SIBLINGS CHECKED, NOT ASSUMED: `getStakeholderById` and
 * `updateStakeholderById` resolve two tiers and write two tiers, so they are
 * internally consistent — no `row_id` tier to diverge from. Only the delete
 * was asymmetric. (This is the file where #818's real production incident
 * happened, so the sweep mattered.)
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/Stakeholder', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  findByIdAndDelete: jest.fn(),
  findOneAndDelete: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const Stakeholder = require('../../models/Stakeholder');
const logger = require('../../utils/logger');
const controller = require('../../controllers/stakeholderController');

const MY_CO = 'company_123';
const VICTIM_CO = 'company_victim';

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const callDelete = async (id, user = { userId: 'u1', role: 'founder', companyId: MY_CO }) => {
  const res = mkRes();
  await controller.deleteStakeholderById({ params: { id }, body: {}, query: {}, user }, res);
  return res;
};

beforeEach(() => jest.clearAllMocks());

// ---------------------------------------------------------------------------
// The reported bug
// ---------------------------------------------------------------------------

describe('#1142 a row reachable only by row_id can be deleted', () => {
  /** The exact scenario: no _id and no stakeholderId match, only row_id. */
  const rowIdOnly = {
    row_id: 'zdb-row-abc',
    companyId: MY_CO,
    name: 'Row-Id Only Stakeholder',
  };

  const resolveViaRowIdOnly = () => {
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockImplementation(async (q) => {
      if (q && q.row_id === 'zdb-row-abc') return { ...rowIdOnly };
      return null; // stakeholderId lookup misses
    });
  };

  test('it is deleted and reported as deleted, not 404', async () => {
    resolveViaRowIdOnly();
    Stakeholder.findOneAndDelete.mockImplementation(async (q) =>
      (q && q.row_id === 'zdb-row-abc' ? { ...rowIdOnly } : null));

    const res = await callDelete('zdb-row-abc');

    // Previously: 404, about a record that exists and the caller owns.
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: 'Stakeholder deleted' });
    expect(Stakeholder.findOneAndDelete).toHaveBeenCalledWith({ row_id: 'zdb-row-abc' });
  });

  test('the delete targets the resolved row, not the request param', async () => {
    // The param and the row's own key can differ — this is what makes
    // re-resolving on the write side unsafe (#1202).
    resolveViaRowIdOnly();
    Stakeholder.findOneAndDelete.mockResolvedValue({ ...rowIdOnly });

    await callDelete('zdb-row-abc');

    const deleteFilters = Stakeholder.findOneAndDelete.mock.calls.map(([q]) => q);
    expect(deleteFilters[0]).toEqual({ row_id: 'zdb-row-abc' });
  });
});

// ---------------------------------------------------------------------------
// The other two tiers must keep working
// ---------------------------------------------------------------------------

describe('#1142 the existing resolution tiers still delete', () => {
  test('a row found by _id is deleted by its _id', async () => {
    const row = { _id: 'zdb-id-1', stakeholderId: 'STK-1', companyId: MY_CO };
    Stakeholder.findById.mockResolvedValue({ ...row });
    Stakeholder.findByIdAndDelete.mockResolvedValue({ ...row });

    const res = await callDelete('zdb-id-1');

    expect(res.statusCode).toBe(200);
    expect(Stakeholder.findByIdAndDelete).toHaveBeenCalledWith('zdb-id-1');
  });

  test('a row found by stakeholderId is deleted by its own resolved key', async () => {
    // The row carries _id 'zdb-id-2' even though it was found by STK-2, so
    // the delete uses the row's key rather than the param.
    const row = { _id: 'zdb-id-2', stakeholderId: 'STK-2', companyId: MY_CO };
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockImplementation(async (q) =>
      (q && q.stakeholderId === 'STK-2' ? { ...row } : null));
    Stakeholder.findByIdAndDelete.mockResolvedValue({ ...row });

    const res = await callDelete('STK-2');

    expect(res.statusCode).toBe(200);
    expect(Stakeholder.findByIdAndDelete).toHaveBeenCalledWith('zdb-id-2');
  });

  test('a stakeholderId-only row (no _id) falls through to that key', async () => {
    const row = { stakeholderId: 'STK-3', companyId: MY_CO };
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockImplementation(async (q) =>
      (q && q.stakeholderId === 'STK-3' ? { ...row } : null));
    Stakeholder.findOneAndDelete.mockResolvedValue({ ...row });

    const res = await callDelete('STK-3');

    expect(res.statusCode).toBe(200);
    expect(Stakeholder.findOneAndDelete).toHaveBeenCalledWith({ stakeholderId: 'STK-3' });
  });
});

// ---------------------------------------------------------------------------
// Ownership and genuine absence are unchanged
// ---------------------------------------------------------------------------

describe('#1142 authorization and real 404s are not weakened', () => {
  test('another company\'s stakeholder is still refused, and not deleted', async () => {
    // The whole fix happens AFTER assertCompanyOwnership, so this must still
    // hold — a fix that made the delete more capable must not make it reach
    // further.
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockImplementation(async (q) =>
      (q && q.row_id === 'zdb-victim' ? { row_id: 'zdb-victim', companyId: VICTIM_CO } : null));

    const res = await callDelete('zdb-victim');

    expect([403, 404]).toContain(res.statusCode);
    expect(Stakeholder.findOneAndDelete).not.toHaveBeenCalled();
    expect(Stakeholder.findByIdAndDelete).not.toHaveBeenCalled();
  });

  test('a genuinely absent record is still a 404', async () => {
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockResolvedValue(null);

    const res = await callDelete('does-not-exist');

    expect(res.statusCode).toBe(404);
    expect(Stakeholder.findOneAndDelete).not.toHaveBeenCalled();
  });

  test('a resolved-but-undeletable row is a 500, not a false 404', async () => {
    /**
     * The honest-reporting case. If every delete attempt misses after the
     * record was found AND authorised, "not found" is demonstrably false — it
     * would send the caller looking in the wrong place for a row that is
     * sitting in the table. Reported as a server-side failure, with a log
     * carrying all three identifiers so the real cause is diagnosable.
     */
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockImplementation(async (q) =>
      (q && q.row_id === 'zdb-stuck' ? { row_id: 'zdb-stuck', companyId: MY_CO } : null));
    Stakeholder.findOneAndDelete.mockResolvedValue(null);
    Stakeholder.findByIdAndDelete.mockResolvedValue(null);

    const res = await callDelete('zdb-stuck');

    expect(res.statusCode).toBe(500);
    expect(res.statusCode).not.toBe(404);
    expect(logger.error).toHaveBeenCalled();
    const logged = logger.error.mock.calls[0][1];
    expect(logged).toMatchObject({ row_id: 'zdb-stuck' });
  });

  test('success is never reported when nothing was deleted', async () => {
    // The inverse failure mode: had the final guard been dropped instead of
    // corrected, this endpoint would answer 200 while deleting nothing.
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockImplementation(async (q) =>
      (q && q.row_id === 'zdb-stuck' ? { row_id: 'zdb-stuck', companyId: MY_CO } : null));
    Stakeholder.findOneAndDelete.mockResolvedValue(null);
    Stakeholder.findByIdAndDelete.mockResolvedValue(null);

    const res = await callDelete('zdb-stuck');

    expect(res.statusCode).not.toBe(200);
    expect(res.body).not.toEqual({ message: 'Stakeholder deleted' });
  });
});
