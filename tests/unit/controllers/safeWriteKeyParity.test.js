/**
 * Issue #1550: six SAFE write handlers passed the raw URL id to the write.
 *
 * `resolveSafe(id)` reaches a SAFE by business `safeId` OR, failing that, by
 * ZeroDB `row_id` (the #1353 fallback). Six handlers then handed the RAW URL
 * PARAM to the write instead of the resolved record's own id, so the read and
 * the write disagreed about what identifies the record:
 *
 *   updateSAFE               SAFE.updateOne({ safeId }, ...)
 *   sendSAFE                 SAFE.transitionTo(safeId, 'sent', ...)
 *   markFunded               SAFE.transitionTo(safeId, 'funded', ...)
 *   cancelSAFE               SAFE.transitionTo(safeId, 'cancelled', ...)
 *   recordInvestorSignature  SAFE.addInvestorSignature(safeId, ...)
 *   recordCompanySignature   SAFE.addCompanySignature(safeId, ...)
 *
 * `updateStatus` was the ONLY handler that did it right — it already computed
 * `const currentSafeId = safe.safeId || safeId`. So the correct pattern was in
 * the file; six handlers just did not use it. That handler is covered here too,
 * as a control: it must keep working, and it documents the shape the other six
 * now follow.
 *
 * WHY THIS PRODUCED A 400 THAT READ LIKE A VALIDATION ERROR, and why static
 * review kept clearing the code:
 *
 *   models/SAFE.js's `transitionTo`, `addInvestorSignature` and
 *   `addCompanySignature` each do their OWN `findOne({ safeId })` and
 *   `throw new Error('SAFE not found')` on a miss. Every one of these handlers
 *   maps a throw to 400. So on a row_id-addressed request:
 *     1. resolveSafe finds the SAFE  -> ownership check PASSES
 *     2. the handler's domain guard (canTransitionTo etc.) PASSES — it is
 *        reading the real, correctly-resolved record
 *     3. the write re-looks-up by the wrong key, misses, and THROWS
 *     4. the generic catch renders it as 400, not 404
 *
 *   The 400 is thrown a layer BELOW the guard everyone was reading. #905's QA
 *   pass reasoned correctly that `canTransitionTo('draft','cancelled')` returns
 *   true and so "contradicts the observed 400" — it does return true; the 400
 *   came from somewhere else entirely. And #953's 400 was unreproducible for
 *   three agents because it reproduces only when the SAFE is addressed by
 *   row_id, which is a data-shape-dependent repro, not a request-shape one.
 *
 * Every test here addresses the SAFE by row_id, because that is the only path
 * on which the bug fires. Each asserts the write received the RESOLVED business
 * id, not the row_id from the URL.
 */

jest.mock('../../../models/SAFE', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  updateOne: jest.fn(),
  transitionTo: jest.fn(),
  canTransitionTo: jest.fn(),
  addInvestorSignature: jest.fn(),
  addCompanySignature: jest.fn()
}));
// `sendSAFE` creates a SignatureRequest and then sends it before transitioning,
// so both must be stubbed or it throws before reaching the write under test.
jest.mock('../../../models/SignatureRequest', () => ({
  create: jest.fn(),
  send: jest.fn()
}));
jest.mock('../../../models/SAFEConversion');
jest.mock('../../../services/safeConversionService');

const SAFE = require('../../../models/SAFE');
const SignatureRequest = require('../../../models/SignatureRequest');
const ctrl = require('../../../controllers/safeController');

// The SAFE as it exists in ZeroDB: reachable by row_id, and carrying a real
// business id that the write must use.
const ROW_ID = 'row-7f3a-abcd';
const BUSINESS_ID = 'safe_real_42';

function safeRow(overrides = {}) {
  return {
    row_id: ROW_ID,
    safeId: BUSINESS_ID,
    companyId: 'c1',
    status: 'draft',
    __v: 0,
    ...overrides
  };
}

describe('Issue #1550: SAFE writes key off the resolved record, not the URL id', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      body: {},
      params: { safeId: ROW_ID },
      query: {},
      user: { _id: 'uid', companyId: 'c1', role: 'founder' },
      ip: '127.0.0.1',
      get: jest.fn().mockReturnValue('jest')
    };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

    // Addressed by row_id: the business-id lookup misses, the fallback hits.
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue(safeRow());
    SAFE.canTransitionTo.mockReturnValue(true);
    SAFE.transitionTo.mockResolvedValue(safeRow({ status: 'sent' }));
    SignatureRequest.create.mockResolvedValue({ _id: 'sigreq_1' });
    SignatureRequest.send.mockResolvedValue({ _id: 'sigreq_1', status: 'sent' });
  });

  describe('updateSAFE', () => {
    it('updates the resolved SAFE, not a filter built from the row_id', async () => {
      req.body = { investmentAmount: 250000 };
      SAFE.updateOne.mockResolvedValue({ modifiedCount: 1 });

      await ctrl.updateSAFE(req, res);

      expect(SAFE.updateOne).toHaveBeenCalledTimes(1);
      const filter = SAFE.updateOne.mock.calls[0][0];
      // The old code produced `{ safeId: 'row-7f3a-abcd' }` — a row_id in a
      // safeId field, which matches nothing.
      expect(filter.safeId).not.toBe(ROW_ID);
      expect(filter).toEqual({ safeId: BUSINESS_ID });
    });

    // The worst of the six: updateOne matched nothing and the handler still
    // answered 200 with the unchanged record, so the UI showed a save that
    // silently did not happen.
    it('does not report success for an update that matched no row', async () => {
      req.body = { investmentAmount: 250000 };
      SAFE.updateOne.mockResolvedValue({ modifiedCount: 0, matchedCount: 0 });

      await ctrl.updateSAFE(req, res);

      const statuses = res.status.mock.calls.map(c => c[0]);
      expect(statuses).not.toContain(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: false })
      );
    });
  });

  describe('sendSAFE', () => {
    it('transitions the resolved SAFE id, not the row_id', async () => {
      await ctrl.sendSAFE(req, res);

      expect(SAFE.transitionTo).toHaveBeenCalledTimes(1);
      expect(SAFE.transitionTo.mock.calls[0][0]).not.toBe(ROW_ID);
      expect(SAFE.transitionTo.mock.calls[0][0]).toBe(BUSINESS_ID);
    });
  });

  describe('markFunded', () => {
    it('transitions the resolved SAFE id, not the row_id', async () => {
      SAFE.findById.mockResolvedValue(safeRow({ status: 'fully_signed' }));
      req.body = { fundedAt: '2026-03-01' };

      await ctrl.markFunded(req, res);

      expect(SAFE.transitionTo).toHaveBeenCalledTimes(1);
      expect(SAFE.transitionTo.mock.calls[0][0]).not.toBe(ROW_ID);
      expect(SAFE.transitionTo.mock.calls[0][0]).toBe(BUSINESS_ID);
    });
  });

  describe('cancelSAFE', () => {
    // This is #905's Cancel 400 specifically.
    it('transitions the resolved SAFE id, not the row_id', async () => {
      req.body = { reason: 'investor withdrew' };

      await ctrl.cancelSAFE(req, res);

      expect(SAFE.transitionTo).toHaveBeenCalledTimes(1);
      expect(SAFE.transitionTo.mock.calls[0][0]).not.toBe(ROW_ID);
      expect(SAFE.transitionTo.mock.calls[0][0]).toBe(BUSINESS_ID);
    });

    // The end-to-end shape of the reported bug: a draft SAFE reached by row_id
    // must not answer 400 'SAFE not found'. Here the model throws exactly as it
    // does in production when handed a row_id, proving the handler no longer
    // feeds it one.
    it('does not answer 400 for a cancellable draft SAFE reached by row_id', async () => {
      req.body = { reason: 'investor withdrew' };
      SAFE.transitionTo.mockImplementation(async (id) => {
        // Mirrors models/SAFE.js: its own findOne({ safeId: id }), throwing on
        // a miss. A row_id misses.
        if (id !== BUSINESS_ID) throw new Error('SAFE not found');
        return safeRow({ status: 'cancelled' });
      });

      await ctrl.cancelSAFE(req, res);

      expect(res.status).not.toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true })
      );
    });
  });

  describe('recordInvestorSignature', () => {
    it('signs the resolved SAFE id, not the row_id', async () => {
      SAFE.findById.mockResolvedValue(safeRow({ status: 'sent' }));
      req.body = { signatureData: 'sig', signerName: 'J', signerEmail: 'j@i.com' };
      SAFE.addInvestorSignature.mockResolvedValue(safeRow());

      await ctrl.recordInvestorSignature(req, res);

      expect(SAFE.addInvestorSignature).toHaveBeenCalledTimes(1);
      expect(SAFE.addInvestorSignature.mock.calls[0][0]).not.toBe(ROW_ID);
      expect(SAFE.addInvestorSignature.mock.calls[0][0]).toBe(BUSINESS_ID);
    });
  });

  describe('recordCompanySignature', () => {
    it('signs the resolved SAFE id, not the row_id', async () => {
      SAFE.findById.mockResolvedValue(safeRow({ status: 'sent' }));
      req.body = { signatureData: 'sig', signerName: 'F', signerEmail: 'f@c.com' };
      SAFE.addCompanySignature.mockResolvedValue(safeRow());

      await ctrl.recordCompanySignature(req, res);

      expect(SAFE.addCompanySignature).toHaveBeenCalledTimes(1);
      expect(SAFE.addCompanySignature.mock.calls[0][0]).not.toBe(ROW_ID);
      expect(SAFE.addCompanySignature.mock.calls[0][0]).toBe(BUSINESS_ID);
    });
  });

  // CONTROL. updateStatus was already correct before this change; it must stay
  // correct, and it is the reference shape the other six now follow. If this
  // ever goes red, the shared pattern regressed rather than one handler.
  describe('updateStatus (control — was already correct)', () => {
    it('transitions the resolved SAFE id, not the row_id', async () => {
      req.body = { status: 'sent' };

      await ctrl.updateStatus(req, res);

      expect(SAFE.transitionTo).toHaveBeenCalledTimes(1);
      expect(SAFE.transitionTo.mock.calls[0][0]).toBe(BUSINESS_ID);
    });
  });

  // A genuinely absent SAFE must still 404, and must not reach any write.
  // Guards against "fix the key by making every miss look like success".
  describe('a SAFE that does not exist at all', () => {
    it('404s from cancelSAFE without attempting a transition', async () => {
      SAFE.findOne.mockResolvedValue(null);
      SAFE.findById.mockResolvedValue(null);

      await ctrl.cancelSAFE(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(SAFE.transitionTo).not.toHaveBeenCalled();
    });

    it('404s from updateSAFE without attempting an update', async () => {
      SAFE.findOne.mockResolvedValue(null);
      SAFE.findById.mockResolvedValue(null);
      req.body = { investmentAmount: 1 };

      await ctrl.updateSAFE(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(SAFE.updateOne).not.toHaveBeenCalled();
    });
  });

  // Ownership is still enforced before any write, on the row_id path that this
  // change routes through. Widening how a record is reached without keeping
  // this ordering is how #1142 quietly became an access change.
  describe('tenancy is still enforced on the row_id path', () => {
    it('refuses to cancel another company\'s SAFE resolved by row_id', async () => {
      SAFE.findById.mockResolvedValue(safeRow({ companyId: 'c2' }));

      await ctrl.cancelSAFE(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(SAFE.transitionTo).not.toHaveBeenCalled();
    });

    it('refuses to update another company\'s SAFE resolved by row_id', async () => {
      SAFE.findById.mockResolvedValue(safeRow({ companyId: 'c2' }));
      req.body = { investmentAmount: 1 };

      await ctrl.updateSAFE(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(SAFE.updateOne).not.toHaveBeenCalled();
    });
  });
});
