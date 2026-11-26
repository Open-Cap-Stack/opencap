/**
 * Issue #905 (bug 2 of 2): "Delete silently does not persist."
 *
 * Two separate defects produced one symptom — a 200 `{ success: true,
 * message: 'SAFE deleted' }` for a SAFE that is still there on reload.
 *
 * DEFECT A — the delete filter used the URL string, not the resolved record.
 *   `resolveSafe(id)` reaches a SAFE EITHER by `safeId` OR, failing that, by
 *   ZeroDB `row_id` (the #1353 fallback). The handler then deleted with
 *   `findOneAndDelete({ safeId })`, re-using the raw URL param. So whenever the
 *   caller addressed the SAFE by row_id — which the frontend's
 *   `id || _id || row_id` list key does for any SAFE whose row carries no
 *   `safeId` — the filter was `{ safeId: '<a row_id>' }`, which matches no row.
 *   Nothing was deleted and the handler still answered success. The lookup and
 *   the write disagreed about what identifies the record.
 *
 * DEFECT B — the result was never checked. Even with the right filter, a
 *   delete that matched nothing (already gone, or a store-level no-op) returned
 *   null from `findOneAndDelete` and the handler reported success regardless.
 *   This is the same false-200 shape the adapter's `findByIdAndDelete` was
 *   fixed for ("a delete response is truthy even when nothing was deleted"):
 *   a false 404 makes a caller retry, a false 200 tells them the record is gone
 *   and they stop looking.
 *
 * These tests drive on the SAFE model mock, so they assert the controller's
 * contract: delete by the record's own identity, and only claim success when a
 * row actually went away.
 */

jest.mock('../../../models/SAFE', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findOneAndDelete: jest.fn()
}));

const SAFE = require('../../../models/SAFE');
const ctrl = require('../../../controllers/safeController');

describe('Issue #905: deleteSAFE actually persists the delete', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      body: {},
      params: {},
      query: {},
      user: { _id: 'uid', companyId: 'c1', role: 'founder' },
      ip: '127.0.0.1',
      get: jest.fn().mockReturnValue('jest')
    };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  });

  // DEFECT A. The headline bug: addressed by row_id, the old code filtered on
  // `{ safeId: <row_id> }` and deleted nothing while answering success.
  it('deletes by row_id when the SAFE was resolved by row_id, not by the safeId filter', async () => {
    req.params.safeId = 'row-abc-123';

    // Not found by business id; found by row_id via the #1353 fallback.
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue({
      row_id: 'row-abc-123',
      safeId: 'safe_real_999',
      companyId: 'c1'
    });
    SAFE.findOneAndDelete.mockResolvedValue({ row_id: 'row-abc-123' });

    await ctrl.deleteSAFE(req, res);

    expect(SAFE.findOneAndDelete).toHaveBeenCalledTimes(1);
    const filter = SAFE.findOneAndDelete.mock.calls[0][0];

    // The filter must address the row that was actually found. The old code
    // produced `{ safeId: 'row-abc-123' }` — a row_id in a safeId field, which
    // matches nothing.
    expect(filter).not.toEqual({ safeId: 'row-abc-123' });
    expect(filter.safeId).not.toBe('row-abc-123');
    expect(filter).toEqual({ row_id: 'row-abc-123' });

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    );
  });

  // DEFECT B. A delete that matched no row must not report success.
  it('answers 404 instead of a false success when the delete matched no row', async () => {
    req.params.safeId = 'safe_gone';

    SAFE.findOne.mockResolvedValue({ safeId: 'safe_gone', companyId: 'c1' });
    // findOneAndDelete returns the deleted doc, or null when nothing matched.
    SAFE.findOneAndDelete.mockResolvedValue(null);

    await ctrl.deleteSAFE(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false })
    );
    // Must never claim the SAFE was deleted when it was not.
    const payload = res.json.mock.calls[0][0];
    expect(payload.success).toBe(false);
  });

  // The normal path still works and still keys off the business id when that
  // is how the record was reached — no behaviour change for the common case.
  it('deletes by safeId when the SAFE was resolved by safeId', async () => {
    req.params.safeId = 'safe_123';

    SAFE.findOne.mockResolvedValue({ safeId: 'safe_123', companyId: 'c1' });
    SAFE.findOneAndDelete.mockResolvedValue({ safeId: 'safe_123' });

    await ctrl.deleteSAFE(req, res);

    expect(SAFE.findOneAndDelete).toHaveBeenCalledWith({ safeId: 'safe_123' });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    );
    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  // Guard the ordering: ownership is still enforced before any delete is
  // attempted, including on the row_id path that this fix widened the write to.
  it('refuses to delete another company\'s SAFE resolved by row_id', async () => {
    req.params.safeId = 'row-other-1';

    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue({
      row_id: 'row-other-1',
      safeId: 'safe_other',
      companyId: 'c2'
    });

    await ctrl.deleteSAFE(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SAFE.findOneAndDelete).not.toHaveBeenCalled();
  });
});
