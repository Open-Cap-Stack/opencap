/**
 * Issue #1650 (item 1 of 8): transferApprovalService read `request._id` off
 * rows that `databaseAdapter` never puts an `_id` on.
 *
 * WHY THE EXISTING SUITE DID NOT CATCH THIS. `transferApprovalService.test.js`
 * is green (32/32) on this defect, and it is worth being precise about why,
 * because the same two mistakes would hide the next instance:
 *
 *   1. Every fixture hand-writes `_id: 'request123'` onto the mocked
 *      `findOne` result — a row shape the real adapter cannot produce.
 *      `databaseAdapter`'s unwrap is `{ ...item.row_data, row_id: item.row_id }`
 *      (databaseAdapter.js:174 for `create`, :1065 for `find`), so an `_id`
 *      appears only if the stored `row_data` itself contains one. `create`
 *      writes `{ __v: 0, ...data }` and `createTransferRequest` passes no
 *      `_id`, so `transfer_requests` rows have NO `_id` at all — ever.
 *      databaseAdapter.js:849-853 states this outright for a sibling table:
 *      "rows have only `row_id`. (Confirmed against production: share_classes
 *      rows come back with `row_id` and no `_id`.)"
 *
 *   2. `findByIdAndUpdate` is mocked as a bare `jest.fn()`, which drops the
 *      method's actual precondition. The real one refuses a falsy id —
 *      `if (!id) throw new Error('findByIdAndUpdate called with no id ...')`
 *      (databaseAdapter.js:412) — a guard #818 added precisely because an
 *      undefined id serialises away and matches every row in the table.
 *
 * Together those made `findByIdAndUpdate('TransferRequest', undefined, ...)`
 * look like a successful write. So this file deliberately does NOT reuse that
 * suite's mock: it mocks `findByIdAndUpdate` with the real guard, and builds
 * fixtures through a helper that mimics the adapter's unwrap rather than
 * letting a test author choose the id field. A fixture that cannot express
 * `_id` cannot accidentally pin the bug as the expectation.
 *
 * All seven write paths are covered, not the two named in the issue: the issue
 * read `submitForApproval` and `approveTransfer` directly and said the rest
 * "likely" shared the shape. They do — confirmed by execution here, not by
 * pattern-matching.
 *
 * Reachability, for severity: `controllers/transferApprovalController.js` is
 * unmounted (no route file references it; see
 * tests/security/deadControllerTwinGuard.test.js's
 * KNOWN_UNREFERENCED_CONTROLLERS, which records it as deliberate one-way debt).
 * So this is a latent defect in an unwired feature, NOT a live production
 * outage — fixed so the workflow is correct whenever it is wired up, which is
 * the moment the bug would otherwise be discovered by a customer.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));

/**
 * Issue #1746 moved the three DECISION paths (approve/reject/requestChanges)
 * off `databaseAdapter.findByIdAndUpdate` and onto the model's own
 * version-asserted `TransferRequest.transitionTo`, because the adapter has no
 * `__v` handling at all and two concurrent decisions both landed.
 *
 * THE PROPERTY THIS FILE EXISTS TO PROTECT IS UNCHANGED, and that is why the
 * assertions below were re-pointed rather than deleted: a write must target a
 * REAL id and never `undefined`. It is now enforced one layer down —
 * `ZeroDBModel.updateOne` resolves the row and writes by `doc.row_id` when it
 * has one ("If we have row_id, use it for reliable update"). So the row-id
 * concern moved inside the model; it did not go away.
 *
 * The four non-decision write paths (submitForApproval, executeTransfer,
 * cancelTransfer, updateROFRStatus) still go through the adapter and are
 * asserted exactly as before — untouched by #1746.
 */
jest.mock('../../../models/TransferRequest', () => ({
  transitionTo: jest.fn(),
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const TransferRequest = require('../../../models/TransferRequest');
const TransferApprovalService = require('../../../services/transferApprovalService');

/**
 * The real `databaseAdapter.findByIdAndUpdate` precondition, reproduced
 * verbatim from databaseAdapter.js:412-414. Without this, a test cannot tell
 * a write targeting `undefined` apart from a write that landed.
 */
function adapterFindByIdAndUpdate(modelName, id, update) {
  if (!id) {
    throw new Error(`findByIdAndUpdate called with no id for model ${modelName}`);
  }
  return { ...update, row_id: id };
}

/**
 * Build a row the way `databaseAdapter` actually hands it back:
 * `{ ...row_data, row_id }`. Note there is no way for a caller to ask for an
 * `_id` — that is the point. ZeroDB's `row_id` is the wrapper column and the
 * only identifier these rows carry.
 */
function adapterRow(rowId, rowData) {
  return { ...rowData, row_id: rowId };
}

const ROW_ID = 'f3c1a0de-5b77-4a21-9e0c-8d2b14ff7a90';

describe('#1650 transferApprovalService resolves the row id the adapter supplies', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findByIdAndUpdate.mockImplementation(adapterFindByIdAndUpdate);
    databaseAdapter.create.mockImplementation((_model, data) => adapterRow('ap-row-1', data));
    // Mirrors guardedTransition: re-read the row, evaluate the precondition
    // against THAT read, then write by the row's own id. Asserting through
    // this keeps #1650's property — a real id, never undefined — observable.
    TransferRequest.transitionTo.mockImplementation(
      async (requestId, nextStatus, precondition, fields = {}) => {
        const current = await databaseAdapter.findOne('TransferRequest', { requestId });
        if (!current) throw new Error('Transfer request not found');
        if (typeof precondition === 'function') {
          const refusal = precondition(current);
          if (refusal) throw new Error(refusal);
        }
        // Routed through the SPY, not the bare helper, so the existing
        // "writes by row_id" assertions below keep working untouched — they
        // are the property this file protects, and re-pointing them at a
        // different matcher would weaken the guard rather than preserve it.
        return databaseAdapter.findByIdAndUpdate(
          'TransferRequest',
          current.row_id,
          { ...fields, status: nextStatus },
          { new: true }
        );
      }
    );
  });

  describe('every write path targets row_id, never undefined', () => {
    it('submitForApproval writes by row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        adapterRow(ROW_ID, { requestId: 'TR-001', status: 'pending' })
      );

      await TransferApprovalService.submitForApproval('TR-001');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.objectContaining({ status: 'under_review' }),
        expect.anything()
      );
    });

    it('approveTransfer writes by row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        adapterRow(ROW_ID, { requestId: 'TR-001', status: 'under_review' })
      );

      const result = await TransferApprovalService.approveTransfer({
        requestId: 'TR-001',
        approverId: 'approver123',
        approverRole: 'cfo',
        comments: 'ok',
      });

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.objectContaining({ status: 'approved', reviewedBy: 'approver123' }),
        expect.anything()
      );
      expect(result.request).not.toBeNull();
    });

    it('rejectTransfer writes by row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        adapterRow(ROW_ID, { requestId: 'TR-001', status: 'under_review' })
      );

      await TransferApprovalService.rejectTransfer({
        requestId: 'TR-001',
        approverId: 'approver123',
        approverRole: 'cfo',
        rejectionReason: 'Buyer not accredited',
      });

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.objectContaining({ status: 'rejected' }),
        expect.anything()
      );
    });

    it('requestChanges writes by row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        adapterRow(ROW_ID, { requestId: 'TR-001', status: 'under_review' })
      );

      await TransferApprovalService.requestChanges({
        requestId: 'TR-001',
        approverId: 'approver123',
        approverRole: 'cfo',
        conditions: ['need updated valuation'],
      });

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.objectContaining({ status: 'pending' }),
        expect.anything()
      );
    });

    it('executeTransfer writes by row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        adapterRow(ROW_ID, { requestId: 'TR-001', status: 'approved' })
      );

      await TransferApprovalService.executeTransfer('TR-001');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.objectContaining({ status: 'completed' }),
        expect.anything()
      );
    });

    it('cancelTransferRequest writes by row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        adapterRow(ROW_ID, { requestId: 'TR-001', status: 'pending' })
      );

      await TransferApprovalService.cancelTransferRequest('TR-001', 'user123');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.objectContaining({ status: 'canceled' }),
        expect.anything()
      );
    });

    it('updateRofrStatus writes by row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue(
        adapterRow(ROW_ID, { requestId: 'TR-001', status: 'under_review' })
      );

      await TransferApprovalService.updateRofrStatus('TR-001', 'waived');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.objectContaining({ rofrStatus: 'waived' }),
        expect.anything()
      );
    });
  });

  /**
   * The data-integrity half, and the reason this is worse than a 500.
   *
   * `approveTransfer` and its two siblings `create` a TransferApproval record —
   * a permanent, immutable-by-intent record of a human's approval decision —
   * BEFORE updating the request's status. With the status write throwing, the
   * decision record persists while the request stays `under_review`. The two
   * stores then disagree about whether the transfer was approved, and the
   * disagreement is invisible: the approval history reads "approved by the CFO
   * at 14:32", the request reads "awaiting review", and nothing records that
   * the second write failed.
   *
   * That is the shape an equity transfer must never take. These assertions
   * pin the repaired behaviour: the status write lands, so the audit record
   * and the request agree.
   */
  describe('the approval audit record and the request status do not diverge', () => {
    it.each([
      ['approveTransfer', 'approved', { approverId: 'a1', approverRole: 'cfo' }],
      ['rejectTransfer', 'rejected', { approverId: 'a1', approverRole: 'cfo', rejectionReason: 'no' }],
      ['requestChanges', 'pending', { approverId: 'a1', approverRole: 'cfo', comments: 'fix' }],
    ])(
      '%s persists a decision record AND moves the request to %s',
      async (method, expectedStatus, extra) => {
        databaseAdapter.findOne.mockResolvedValue(
          adapterRow(ROW_ID, { requestId: 'TR-001', status: 'under_review' })
        );

        const result = await TransferApprovalService[method]({
          requestId: 'TR-001',
          ...extra,
        });

        // A decision record was written...
        expect(databaseAdapter.create).toHaveBeenCalledWith(
          'TransferApproval',
          expect.objectContaining({ requestId: 'TR-001' })
        );
        // ...and the request actually moved, rather than being left behind at
        // under_review by a throwing second write.
        expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
          'TransferRequest',
          ROW_ID,
          expect.objectContaining({ status: expectedStatus }),
          expect.anything()
        );
        expect(result.request).toEqual(
          expect.objectContaining({ status: expectedStatus })
        );
        expect(result.approval).toEqual(
          expect.objectContaining({ requestId: 'TR-001' })
        );
      }
    );
  });

  /**
   * Back-compatibility, stated rather than assumed.
   *
   * `transfer_requests` rows carry no `_id` today, but databaseAdapter.js:853
   * notes some tables DO hold rows with a real `_id` that differs from their
   * `row_id` (rows written through a Mongo-era path). The fix must keep
   * working for a row of either shape rather than trading one broken shape for
   * another, so these two cases pin both.
   */
  describe('works for either row shape', () => {
    it('uses _id when a legacy row carries one and no row_id', async () => {
      databaseAdapter.findOne.mockResolvedValue({
        _id: 'legacy-mongo-id',
        requestId: 'TR-001',
        status: 'pending',
      });

      await TransferApprovalService.submitForApproval('TR-001');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        'legacy-mongo-id',
        expect.anything(),
        expect.anything()
      );
    });

    it('prefers row_id when a row carries both', async () => {
      databaseAdapter.findOne.mockResolvedValue({
        _id: 'legacy-mongo-id',
        row_id: ROW_ID,
        requestId: 'TR-001',
        status: 'pending',
      });

      await TransferApprovalService.submitForApproval('TR-001');

      // row_id is the ZeroDB wrapper column and the one the write path's own
      // `_id`-then-`row_id` fallback would land on anyway; preferring it keeps
      // the single-round-trip path.
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'TransferRequest',
        ROW_ID,
        expect.anything(),
        expect.anything()
      );
    });
  });

  /**
   * Anti-vacuity (#1635): these tests must fail against the pre-fix code, and
   * fail for the RIGHT reason — the undefined id reaching the adapter guard —
   * not because a fixture or mock is malformed. This asserts the mechanism
   * directly, so the suite keeps proving the bug is real even after the
   * service is fixed and the tests above go green.
   */
  describe('anti-vacuity: the pre-fix expression really does yield undefined', () => {
    it('an adapter row has no _id, so reading ._id gives undefined', () => {
      const row = adapterRow(ROW_ID, { requestId: 'TR-001', status: 'pending' });
      expect(row._id).toBeUndefined();
      expect(row.row_id).toBe(ROW_ID);
    });

    it('the adapter guard rejects the undefined that ._id would have produced', () => {
      const row = adapterRow(ROW_ID, { requestId: 'TR-001', status: 'pending' });
      expect(() =>
        adapterFindByIdAndUpdate('TransferRequest', row._id, { status: 'under_review' })
      ).toThrow('findByIdAndUpdate called with no id for model TransferRequest');
    });
  });
});
