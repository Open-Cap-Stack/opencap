'use strict';

/**
 * Issue #2091 — `POST /api/v1/safes/:safeId/fund` accepted `fundedAmount` and
 * `fundedDate` and stored NEITHER.
 *
 * `controllers/safeController.js` passed them as `SAFE.transitionTo`'s FIFTH
 * argument. The signature is:
 *
 *   transitionTo(safeId, newStatus, userId, reason, metadata = {}, extraFields = {})
 *
 * and the two trailing parameters go to different places (models/SAFE.js):
 * `metadata` is embedded in the appended `statusHistory` entry, while only
 * `extraFields` is spread into the row's update data. So the values survived
 * solely inside `statusHistory[n].metadata` — an audit blob nothing reads as a
 * field.
 *
 * A SLIP, not a design choice. `controllers/mercuryController.js:539-545`
 * passes `{}` for metadata and `{ fundingVerification }` for extraFields,
 * under a comment saying so. `markFunded` was the only payload-carrying caller
 * using the wrong slot.
 *
 * ## THE SECOND HALF, WHICH THE SLOT FIX ALONE DOES NOT CLOSE
 *
 * `transitionTo` spread `...extraFields` and THEN wrote its timestamp
 * unconditionally:
 *
 *   updateData[timestampMap[newStatus]] = new Date().toISOString();
 *
 * So a caller-supplied `fundedAt` was always clobbered. While the payload went
 * to `metadata` nothing was ever in that slot to be overwritten, which is
 * exactly why this half is invisible until the first half is fixed — and
 * `services/ocfExportService.js` reads `safe.fundedAt` as the OCF transaction
 * date. Fixing only the slot would store `fundedDate` on the row and still
 * export the CONFIRMATION date, leaving a backdated wire misdated in the
 * filing.
 *
 * The guard is `hasOwnProperty`, not `if (!updateData[field])`: the latter
 * would re-stamp over any falsy value a caller deliberately set, and `null` is
 * how a caller says "clear this" (#1565, presence vs truthiness).
 *
 * ## WHY THE SUITE WAS GREEN
 *
 * `tests/unit/controllers/safeController.test.js` asserted
 *
 *   toHaveBeenCalledWith('s1', 'funded', userId, 'Wire received', expect.any(Object))
 *
 * which passes whether the payload is in slot 5, slot 6, or absent entirely —
 * and never named `fundedAmount`. An assertion on the arguments a caller
 * passed, standing in for an assertion on what was persisted. 29/29 green
 * against a route that discarded both fields.
 *
 * So THIS suite asserts the persisted row. It drives the real `SAFE` model
 * with only the store mocked, so the parameter semantics are genuinely
 * exercised rather than mocked away — the difference that made the original
 * defect invisible.
 *
 * ## DELIBERATELY NOT CHANGED
 *
 * `SAFE.getTotalFundedAmount` still sums `investmentAmount` (the COMMITTED
 * amount), so the `totalFunded` on the company summary endpoint is unchanged
 * by this fix. Flagged on the issue as an owner's call: it would move a figure
 * on a shipped endpoint, every pre-#2091 row has no `fundedAmount` to sum, and
 * which number "total funded" should mean is a product question. Pinned by a
 * test below so the omission is deliberate and visible rather than forgotten.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const mockPut = jest.fn(async () => ({ data: {} }));
const mockQueryTable = jest.fn();
const mockUpdateRows = jest.fn(async () => ({ data: [] }));

jest.mock('../../services/zerodbService', () => ({
  projectId: 'proj_test',
  initialize: jest.fn(async () => undefined),
  useLocalFallback: false,
  client: { put: (...args) => mockPut(...args) },
  _withRetry: (fn) => fn(),
  queryTable: (...args) => mockQueryTable(...args),
  updateRows: (...args) => mockUpdateRows(...args),
}));

const SAFE = require('../../models/SAFE');
const safeController = require('../../controllers/safeController');

const COMPANY = 'COMP-SAFEFUND-1';

/** A fully-signed SAFE committed at $50,000, as the store holds it. */
const storedSafe = () => ({
  row_id: 'zrow_safe_1',
  row_data: {
    safeId: 'SAFE-1',
    companyId: COMPANY,
    status: 'fully_signed',
    investmentAmount: 50000,
    __v: 0,
    statusHistory: [],
  },
});

/**
 * The mock store is STATEFUL — a PUT updates what the next read returns.
 *
 * Required, not a nicety. `guardedTransition` does a read-after-write
 * verification (#1659): it writes, then re-reads and compares to confirm its
 * write won. A mock whose reads always answer the ORIGINAL row makes that
 * verification conclude the row "was already modified by another request" and
 * throw TRANSITION_CONFLICT — so every test 400s with a concurrency error
 * while the PUT it is asserting on has in fact already happened.
 *
 * That failure is badly misleading: the route returns 400 and the controller
 * looks broken, when the only thing wrong is that the fixture cannot represent
 * a successful write. Caught in this suite's first revision, where the PUT
 * count was 1 and the response was still 400.
 */
let table;

/** The row_data of the most recent persisted write. */
const persisted = () => mockPut.mock.calls.at(-1)?.[1]?.row_data;

const makeReq = (body = {}) => ({
  user: { _id: 'user-1', userId: 'user-1', role: 'admin', companyId: COMPANY },
  params: { safeId: 'SAFE-1' },
  body,
});

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

/** Point the stateful store at a given starting row. */
const seed = (rowData = {}) => {
  table = [{ row_id: 'zrow_safe_1', row_data: { ...storedSafe().row_data, ...rowData } }];
};

beforeEach(() => {
  jest.clearAllMocks();
  seed();
  mockQueryTable.mockImplementation(async () => ({
    data: table.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })),
  }));
  mockPut.mockImplementation(async (url, body) => {
    // Apply the write, so the read-after-write verification sees it land.
    const id = String(url).split('/').pop();
    const row = table.find((r) => r.row_id === id);
    if (row && body?.row_data) row.row_data = { ...body.row_data };
    return { data: {} };
  });
});

describe('#2091 markFunded must persist fundedAmount and fundedDate', () => {
  describe('ANTI-VACUITY: the premise', () => {
    it("transitionTo's two trailing slots go to different places", async () => {
      // The entire defect in one assertion, run against the REAL model. If
      // this ever stops being true the bug is gone and the rest of this suite
      // would pass for the wrong reason.
      await SAFE.transitionTo('SAFE-1', 'funded', 'user-1', 'via arg 5', { probe: 'metadata' });
      const viaMetadata = persisted();
      expect(viaMetadata.probe).toBeUndefined();
      expect(viaMetadata.statusHistory.at(-1).metadata).toEqual({ probe: 'metadata' });

      mockPut.mockClear();
      seed();
      await SAFE.transitionTo('SAFE-1', 'funded', 'user-1', 'via arg 6', {}, { probe: 'extraFields' });
      expect(persisted().probe).toBe('extraFields');
    });

    it('the fixture is a PARTIAL wire, so committed and received differ', () => {
      // Without this the assertions below could pass by coincidence — if the
      // received amount equalled the commitment, the fallback and the stored
      // value would be indistinguishable.
      expect(storedSafe().row_data.investmentAmount).toBe(50000);
    });

    it('the schema now declares both fields', () => {
      // Declared rather than written as undeclared junk: #1942/#1999 is the
      // shape where a field nothing declares reads back as a confident zero,
      // and `_applySchemaValidation` only logs, never strips.
      expect(SAFE.schema.fundedAmount).toMatchObject({ type: 'number' });
      expect(SAFE.schema.fundedDate).toMatchObject({ type: 'date' });
    });
  });

  describe('REPRODUCTION: a partial wire', () => {
    it('persists fundedAmount 25000 against a 50000 commitment', async () => {
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 25000, notes: 'Partial wire' }), res);

      expect(res.statusCode).toBe(200);
      // Before the fix: undefined on the row.
      expect(persisted().fundedAmount).toBe(25000);
      // And the commitment is untouched — the two are different facts.
      expect(persisted().investmentAmount).toBe(50000);
    });

    it('does not leave the amount only in the statusHistory blob', async () => {
      // Where the value used to end up. Asserting the absence pins the fix as
      // a move rather than a duplication.
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 25000 }), res);
      expect(persisted().statusHistory.at(-1).metadata).toEqual({});
    });
  });

  describe('REPRODUCTION: a backdated wire and the OCF date', () => {
    it('sets fundedAt from an explicit fundedDate, not to now', async () => {
      // `services/ocfExportService.js` reads `safe.fundedAt` as the OCF
      // transaction date. Before the fix this was stamped unconditionally, so
      // a wire that settled in January exported on the confirmation date.
      const res = makeRes();
      await safeController.markFunded(
        makeReq({ fundedAmount: 50000, fundedDate: '2026-01-15' }),
        res
      );

      expect(res.statusCode).toBe(200);
      expect(persisted().fundedDate).toBe(new Date('2026-01-15').toISOString());
      expect(persisted().fundedAt).toBe(new Date('2026-01-15').toISOString());
      expect(persisted().fundedAt.startsWith('2026-01-15')).toBe(true);
    });

    it('still auto-stamps fundedAt when no date is supplied', async () => {
      // The default must not regress: the model stays the single place that
      // decides what "now" means for a transition.
      const before = Date.now();
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 50000 }), res);

      expect(persisted().fundedDate).toBeUndefined();
      const stamped = new Date(persisted().fundedAt).getTime();
      expect(stamped).toBeGreaterThanOrEqual(before - 1000);
      expect(stamped).toBeLessThanOrEqual(Date.now() + 1000);
    });
  });

  describe('the `||` fallback: presence, not truthiness', () => {
    it('falls back to the committed amount when none is supplied', async () => {
      // The common case: the full amount arrived and the caller sends no
      // figure. Behaviour preserved from the original intent.
      const res = makeRes();
      await safeController.markFunded(makeReq({ notes: 'Wire received' }), res);
      expect(res.statusCode).toBe(200);
      expect(persisted().fundedAmount).toBe(50000);
    });

    it('records a deliberate fundedAmount of 0 as 0, not as the full commitment', async () => {
      // THE CONTROL THAT MATTERS. The original `fundedAmount || safe.investmentAmount`
      // is a TRUTHINESS test, so a $0 wire — one that failed, or a placeholder
      // — would have recorded the FULL $50,000 as received. The worst
      // direction for a money field to fail in, and inert only for as long as
      // the value was being discarded entirely.
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 0 }), res);
      expect(res.statusCode).toBe(200);
      expect(persisted().fundedAmount).toBe(0);
      expect(persisted().fundedAmount).not.toBe(50000);
    });
  });

  describe('a non-numeric amount is REFUSED, not coerced', () => {
    it.each([
      ['a non-numeric string', 'lots'],
      ['an array', [25000]],
      ['an empty array', []],
      ['a boolean', true],
      ['an object', {}],
      ['Infinity', Infinity],
    ])('rejects fundedAmount: %s with 400', async (_label, fundedAmount) => {
      // This is a WRITE to a funding record. `Number('')` and `Number(null)`
      // are both 0 (#1973), and `Number([25000])` is 25000 — so coercing would
      // either persist a confident $0 received against a real commitment, or
      // silently accept a shape the API never documented.
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount }), res);
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/fundedAmount/);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('rejects a negative fundedAmount', async () => {
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: -25000 }), res);
      expect(res.statusCode).toBe(400);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('rejects an unparseable fundedDate rather than storing Invalid Date', async () => {
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 25000, fundedDate: 'whenever' }), res);
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/fundedDate/);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('accepts the numeric STRING a form posts, stored as a number', async () => {
      // Over-denial control. A form posts "25000", and a check written as
      // `typeof x !== 'number'` alone would have started 400ing real
      // submissions — an availability regression introduced by a validation
      // fix. Stored coerced so the row does not carry a string in a
      // declared-numeric money field (#1220/#1772).
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: '25000' }), res);
      expect(res.statusCode).toBe(200);
      expect(persisted().fundedAmount).toBe(25000);
      expect(typeof persisted().fundedAmount).toBe('number');
    });
  });

  describe('REGRESSION GUARDS', () => {
    it('still refuses a transition from a status that cannot be funded', async () => {
      seed({ status: 'draft' });
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 25000 }), res);
      expect(res.statusCode).toBe(400);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('still refuses another company\'s SAFE', async () => {
      // The #1073-family ownership check must survive this change.
      seed({ companyId: 'COMP-OTHER' });
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 25000 }), res);
      expect([403, 404]).toContain(res.statusCode);
      expect(mockPut).not.toHaveBeenCalled();
    });

    it('still appends a statusHistory entry with the reason', async () => {
      const res = makeRes();
      await safeController.markFunded(makeReq({ fundedAmount: 25000, notes: 'Wire 1 of 2' }), res);
      const entry = persisted().statusHistory.at(-1);
      expect(entry).toMatchObject({ status: 'funded', reason: 'Wire 1 of 2', changedBy: 'user-1' });
    });

    it('does not disturb the OTHER transitions\' auto-stamps', async () => {
      // `hasOwnProperty` is per-field, so a transition whose caller supplies
      // nothing must still be stamped. Checked on `cancelled`, which shares
      // the timestampMap.
      seed({ status: 'draft' });
      await SAFE.transitionTo('SAFE-1', 'cancelled', 'user-1', 'Deal fell through');
      expect(persisted().cancelledAt).toBeTruthy();
    });
  });

  describe('DELIBERATELY NOT CHANGED: the summary figure', () => {
    it('getTotalFundedAmount still sums the COMMITTED amount', async () => {
      // Pinned so the omission is visible and deliberate rather than
      // forgotten. Changing this moves a figure on a shipped endpoint, every
      // pre-#2091 row has no `fundedAmount` to sum, and which number "total
      // funded" should mean is a product question — flagged on the issue as an
      // owner's call.
      table = [
        { row_id: 'r1', row_data: { safeId: 'S1', companyId: COMPANY, status: 'funded', investmentAmount: 50000, fundedAmount: 25000 } },
      ];
      const total = await SAFE.getTotalFundedAmount(COMPANY);
      expect(total).toBe(50000); // the commitment, NOT the 25000 received
    });
  });
});
