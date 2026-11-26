/**
 * Issues #969 and #974 — tender offer row-key resolution and the
 * totalSharesTendered lost-update race.
 *
 * These two issues are in the same service and share a root cause worth stating
 * once: `services/tenderOfferService.js` talks to `databaseAdapter`, NOT to a
 * ZeroDBModel, so it gets none of the `_id`/`__v` machinery the models have —
 * and it was written as though it did.
 *
 * #969: `closeTenderOffer`/`settleOffer`/`cancelTenderOffer` keyed their
 *       per-submission writes on `submission._id`. `databaseAdapter.find`
 *       flattens a ZeroDB row as `{...row_data, row_id}` and never synthesises
 *       an `_id` (services/databaseAdapter.js `_findInZeroDB`), and these rows
 *       are created through `databaseAdapter.create` rather than
 *       `ZeroDBModel.create` (the only thing that generates an `_id`), so
 *       `submission._id` is `undefined` for every real row. `findByIdAndUpdate`
 *       has an explicit falsy-id guard (added for #818) that throws
 *       synchronously, so these calls CRASH mid-loop rather than no-op.
 *
 * #974: `submitTender`/`withdrawSubmission` write `totalSharesTendered` as an
 *       absolute value computed from a snapshot read at the top of the function,
 *       so two concurrent callers lose one another's contribution.
 *
 * MOCKING NOTE: `databaseAdapter` is mocked (the pattern already used by
 * tests/unit/services/tenderOfferService.test.js). The point of mocking at this
 * boundary is that it is where the real `_id`-vs-`row_id` distinction lives: a
 * fixture that supplies `_id` would hide #969 entirely, which is how the bug
 * survived. Every submission fixture below therefore carries `row_id` and
 * `submissionId` and NO `_id`, exactly like a real row.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn()
}));

const tenderOfferService = require('../../../services/tenderOfferService');
const databaseAdapter = require('../../../services/databaseAdapter');

const OFFER_ID = 'TO-ABC12345';

/**
 * A TenderSubmission exactly as `databaseAdapter.find` returns one: row_data
 * fields spread flat, plus `row_id`. No `_id` — that is the whole point.
 */
const submissionRow = (overrides = {}) => ({
  row_id: 'row-' + Math.random().toString(36).slice(2, 10),
  submissionId: 'TS-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
  offerId: OFFER_ID,
  stakeholderId: 'SH-1',
  sharesOffered: 1000,
  pricePerShare: 10,
  status: 'pending',
  sharesAccepted: 0,
  payoutAmount: 0,
  ...overrides
});

const offerRow = (overrides = {}) => ({
  row_id: 'row-offer-1',
  offerId: OFFER_ID,
  companyId: 'COMP-test',
  name: 'Buyback',
  pricePerShare: 10,
  totalBudget: 1000000,
  status: 'open',
  totalSharesTendered: 0,
  totalSharesAccepted: 0,
  ...overrides
});

/**
 * Stand-in for the real `findByIdAndUpdate`, reproducing the two behaviours
 * that matter to these issues:
 *   1. the #818 falsy-id guard, which is what turns #969 into a crash;
 *   2. returning a COUNT object, not a document — the real adapter ignores
 *      `options` entirely, including `{ new: true }`.
 */
const realisticFindByIdAndUpdate = (seenWrites) =>
  jest.fn(async (modelName, id, update) => {
    if (!id) {
      throw new Error(`findByIdAndUpdate called with no id for model ${modelName}`);
    }
    seenWrites.push({ modelName, id, update });
    return { modified_count: 1, matched_count: 1 };
  });

describe('Issue #969 — per-submission writes must key on a real row identifier', () => {
  let writes;

  beforeEach(() => {
    jest.clearAllMocks();
    writes = [];
    databaseAdapter.findByIdAndUpdate = realisticFindByIdAndUpdate(writes);
  });

  describe('closeTenderOffer', () => {
    it('writes every submission without throwing on an absent _id', async () => {
      const subs = [submissionRow({ sharesOffered: 1000 }), submissionRow({ sharesOffered: 500 })];
      databaseAdapter.findById.mockResolvedValue(offerRow());
      databaseAdapter.find.mockResolvedValue(subs);

      // Pre-fix this rejected with
      // "findByIdAndUpdate called with no id for model TenderSubmission"
      // on the FIRST submission, leaving the offer open and every submission
      // unprocessed.
      await expect(tenderOfferService.closeTenderOffer(OFFER_ID)).resolves.toBeDefined();

      const subWrites = writes.filter((w) => w.modelName === 'TenderSubmission');
      expect(subWrites).toHaveLength(2);
      subWrites.forEach((w) => {
        expect(w.id).toBeTruthy();
        // Must be a key the row actually carries.
        expect(subs.some((s) => s.row_id === w.id || s.submissionId === w.id)).toBe(true);
      });
    });

    it('accepts all shares when not oversubscribed', async () => {
      const subs = [submissionRow({ sharesOffered: 1000 })];
      databaseAdapter.findById.mockResolvedValue(offerRow());
      databaseAdapter.find.mockResolvedValue(subs);

      await tenderOfferService.closeTenderOffer(OFFER_ID);

      const subWrite = writes.find((w) => w.modelName === 'TenderSubmission');
      expect(subWrite.update.sharesAccepted).toBe(1000);
      expect(subWrite.update.status).toBe('accepted');
    });

    it('prorates and still writes each submission when oversubscribed', async () => {
      // Budget 1000 @ $10 = 100 available shares against 2000 offered.
      const subs = [
        submissionRow({ sharesOffered: 1000 }),
        submissionRow({ sharesOffered: 1000 })
      ];
      databaseAdapter.findById.mockResolvedValue(offerRow({ totalBudget: 1000 }));
      databaseAdapter.find.mockResolvedValue(subs);

      const result = await tenderOfferService.closeTenderOffer(OFFER_ID);

      const subWrites = writes.filter((w) => w.modelName === 'TenderSubmission');
      expect(subWrites).toHaveLength(2);
      subWrites.forEach((w) => expect(w.update.sharesAccepted).toBe(50));
      expect(result.prorata).not.toBeNull();
      expect(result.prorata.availableShares).toBe(100);
    });

    it('returns the offer fields, not a modified_count object', async () => {
      databaseAdapter.findById.mockResolvedValue(offerRow());
      databaseAdapter.find.mockResolvedValue([submissionRow()]);

      const result = await tenderOfferService.closeTenderOffer(OFFER_ID);

      // Pre-fix this spread `{ modified_count: 1, matched_count: 1 }`, because
      // databaseAdapter.findByIdAndUpdate ignores `{ new: true }` and returns a
      // count. The API handed that to the client as the closed offer.
      expect(result.modified_count).toBeUndefined();
      expect(result.offerId).toBe(OFFER_ID);
      expect(result.status).toBe('closed');
      expect(result.totalSharesAccepted).toBe(1000);
    });

    it('closes cleanly with no submissions at all', async () => {
      databaseAdapter.findById.mockResolvedValue(offerRow());
      databaseAdapter.find.mockResolvedValue([]);

      const result = await tenderOfferService.closeTenderOffer(OFFER_ID);

      expect(result.status).toBe('closed');
      expect(result.totalSharesAccepted).toBe(0);
      expect(result.prorata).toBeNull();
      expect(writes.filter((w) => w.modelName === 'TenderSubmission')).toHaveLength(0);
    });
  });

  describe('settleOffer', () => {
    it('settles every accepted submission without throwing', async () => {
      const subs = [
        submissionRow({ status: 'accepted', sharesAccepted: 600, pricePerShare: 10 }),
        submissionRow({ status: 'accepted', sharesAccepted: 400, pricePerShare: 10 })
      ];
      databaseAdapter.findById.mockResolvedValue(offerRow({ status: 'closed' }));
      databaseAdapter.find.mockResolvedValue(subs);

      // This is the money-movement path: pre-fix it threw on the first
      // submission, so a closed offer could never be settled and no
      // stakeholder could be paid out.
      const result = await tenderOfferService.settleOffer(OFFER_ID);

      const subWrites = writes.filter((w) => w.modelName === 'TenderSubmission');
      expect(subWrites).toHaveLength(2);
      subWrites.forEach((w) => expect(w.id).toBeTruthy());
      expect(result.totalPayoutAmount).toBe(10000);
    });

    it('reports each settlement with a real submissionId and payout', async () => {
      const sub = submissionRow({ status: 'accepted', sharesAccepted: 600, pricePerShare: 10 });
      databaseAdapter.findById.mockResolvedValue(offerRow({ status: 'closed' }));
      databaseAdapter.find.mockResolvedValue([sub]);

      const result = await tenderOfferService.settleOffer(OFFER_ID);

      // Pre-fix the settlement row was built from the RETURN of
      // findByIdAndUpdate — a count object — so `submissionId`,
      // `stakeholderId` and `sharesAccepted` were all `undefined` in the
      // settlement report even if the write had somehow succeeded.
      expect(result.settlements).toHaveLength(1);
      expect(result.settlements[0]).toEqual({
        submissionId: sub.submissionId,
        stakeholderId: sub.stakeholderId,
        sharesAccepted: 600,
        payoutAmount: 6000
      });
      expect(result.status).toBe('settled');
    });

    it('refuses to settle an offer that is not closed', async () => {
      databaseAdapter.findById.mockResolvedValue(offerRow({ status: 'open' }));

      await expect(tenderOfferService.settleOffer(OFFER_ID))
        .rejects.toThrow('Can only settle closed offers');
      expect(writes).toHaveLength(0);
    });
  });

  describe('cancelTenderOffer', () => {
    it('rejects every pending submission without throwing', async () => {
      const subs = [submissionRow(), submissionRow()];
      databaseAdapter.findById.mockResolvedValue(offerRow());
      databaseAdapter.find.mockResolvedValue(subs);

      await expect(tenderOfferService.cancelTenderOffer(OFFER_ID)).resolves.toBeDefined();

      const subWrites = writes.filter((w) => w.modelName === 'TenderSubmission');
      expect(subWrites).toHaveLength(2);
      subWrites.forEach((w) => {
        expect(w.id).toBeTruthy();
        expect(w.update.status).toBe('rejected');
        expect(w.update.rejectionReason).toBe('Offer canceled');
      });
    });

    it('refuses to cancel a settled offer', async () => {
      databaseAdapter.findById.mockResolvedValue(offerRow({ status: 'settled' }));

      await expect(tenderOfferService.cancelTenderOffer(OFFER_ID))
        .rejects.toThrow('Cannot cancel settled offer');
      expect(writes).toHaveLength(0);
    });
  });

  it('a submission reachable only by submissionId is still written', async () => {
    // Belt and braces: even a row with no row_id (older data, or a different
    // ingest path) must resolve through the business key rather than crash.
    // databaseAdapter._businessIdField already maps
    // TenderSubmission -> submissionId, so the adapter can resolve it.
    const sub = submissionRow();
    delete sub.row_id;
    databaseAdapter.findById.mockResolvedValue(offerRow());
    databaseAdapter.find.mockResolvedValue([sub]);

    await expect(tenderOfferService.closeTenderOffer(OFFER_ID)).resolves.toBeDefined();

    const subWrite = writes.find((w) => w.modelName === 'TenderSubmission');
    expect(subWrite.id).toBe(sub.submissionId);
  });
});

describe('Issue #974 — totalSharesTendered must not be lost under concurrency', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  /**
   * The race, made deterministic.
   *
   * Both callers are served the SAME offer snapshot (`totalSharesTendered: 0`),
   * which is exactly what happens in production when two submissions arrive
   * close enough together that both read before either writes. A fix that
   * recomputes the counter from the live TenderSubmission rows, or that writes a
   * relative delta rather than an absolute value, survives this; a fix that
   * still writes `snapshot + mine` does not.
   */
  it('two concurrent submissions both end up counted', async () => {
    const offer = offerRow({ totalSharesTendered: 0 });
    const created = [];

    databaseAdapter.findById.mockResolvedValue(offer);
    databaseAdapter.findOne.mockResolvedValue(null); // no existing submission
    databaseAdapter.create.mockImplementation(async (model, doc) => {
      created.push(doc);
      return { ...doc, row_id: 'row-' + created.length };
    });
    // After both creates, a recount sees both rows.
    databaseAdapter.find.mockImplementation(async () =>
      created.map((d, i) => ({ ...d, row_id: 'row-' + (i + 1) }))
    );

    const offerWrites = [];
    databaseAdapter.findByIdAndUpdate = jest.fn(async (modelName, id, update) => {
      if (!id) throw new Error(`findByIdAndUpdate called with no id for model ${modelName}`);
      if (modelName === 'TenderOffer') offerWrites.push(update);
      return { modified_count: 1, matched_count: 1 };
    });

    await Promise.all([
      tenderOfferService.submitTender({
        offerId: OFFER_ID, stakeholderId: 'SH-1', sharesOffered: 1000, shareClass: 'common'
      }),
      tenderOfferService.submitTender({
        offerId: OFFER_ID, stakeholderId: 'SH-2', sharesOffered: 500, shareClass: 'common'
      })
    ]);

    expect(created).toHaveLength(2);

    // Pre-fix: both reads saw 0, both wrote an absolute value (1000 and 500),
    // and the last write won — so the counter ended at 500 or 1000, never 1500.
    const finalTendered = offerWrites[offerWrites.length - 1].totalSharesTendered;
    expect(finalTendered).toBe(1500);
  });

  it('a withdrawal racing a submission leaves a correct total', async () => {
    // Live rows: SH-1 (1000) already submitted, SH-2 (500) arriving, and SH-1
    // withdrawing at the same moment. The only correct end state is 500.
    const sh1 = submissionRow({ stakeholderId: 'SH-1', sharesOffered: 1000, status: 'pending' });
    const rows = [sh1];

    databaseAdapter.findById.mockImplementation(async (model, id) => {
      if (model === 'TenderOffer') return offerRow({ totalSharesTendered: 1000 });
      return rows.find((r) => r.row_id === id || r.submissionId === id) || null;
    });
    databaseAdapter.findOne.mockResolvedValue(null);
    databaseAdapter.create.mockImplementation(async (model, doc) => {
      const row = { ...doc, row_id: 'row-new' };
      rows.push(row);
      return row;
    });
    databaseAdapter.find.mockImplementation(async (model, query) =>
      rows.filter((r) => {
        if (query.status && query.status.$nin) return !query.status.$nin.includes(r.status);
        if (query.status) return r.status === query.status;
        return true;
      })
    );

    const offerWrites = [];
    databaseAdapter.findByIdAndUpdate = jest.fn(async (modelName, id, update) => {
      if (!id) throw new Error(`findByIdAndUpdate called with no id for model ${modelName}`);
      if (modelName === 'TenderSubmission') {
        const row = rows.find((r) => r.row_id === id || r.submissionId === id);
        if (row) Object.assign(row, update);
      }
      if (modelName === 'TenderOffer') offerWrites.push(update);
      return { modified_count: 1, matched_count: 1 };
    });

    await Promise.all([
      tenderOfferService.submitTender({
        offerId: OFFER_ID, stakeholderId: 'SH-2', sharesOffered: 500, shareClass: 'common'
      }),
      tenderOfferService.withdrawSubmission(sh1.row_id)
    ]);

    const finalTendered = offerWrites[offerWrites.length - 1].totalSharesTendered;
    // Only SH-2's 500 remains pending; SH-1 withdrew.
    expect(finalTendered).toBe(500);
  });

  it('never writes a negative total', async () => {
    const sub = submissionRow({ sharesOffered: 1000, status: 'pending' });
    databaseAdapter.findById.mockImplementation(async (model) =>
      model === 'TenderOffer' ? offerRow({ totalSharesTendered: 0 }) : sub
    );
    // The offer's counter disagrees with the rows (already-drifted data, which
    // is the state #974 produces). A recount must floor at 0, not go negative.
    databaseAdapter.find.mockResolvedValue([]);

    const offerWrites = [];
    databaseAdapter.findByIdAndUpdate = jest.fn(async (modelName, id, update) => {
      if (!id) throw new Error(`findByIdAndUpdate called with no id for model ${modelName}`);
      if (modelName === 'TenderOffer') offerWrites.push(update);
      return { modified_count: 1, matched_count: 1 };
    });

    await tenderOfferService.withdrawSubmission(sub.row_id);

    expect(offerWrites[offerWrites.length - 1].totalSharesTendered).toBeGreaterThanOrEqual(0);
  });
});
