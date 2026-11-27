'use strict';

/**
 * Issue #1957 — a `payments` row corrupted BEFORE #1955 still authorised a
 * negative refund, and wrote a `refunds` row for it.
 *
 * #1939/#1955 (`2d71ef7b`) stopped new rows being corrupted by the
 * concatenating `refundedAmount` arithmetic. This is the state the rows
 * corrupted before that fix are already in, and neither of its guards reaches
 * it:
 *
 *   - the exceeds-available check compares against a NEGATIVE ceiling, so
 *     `refundAmount > availableForRefund` is false and it passes;
 *   - the positive-amount check only runs in the `options.amount` branch, and
 *     with no amount supplied `refundAmount` is assigned `availableForRefund`
 *     directly and never reaches it.
 *
 * In one line: both guards validate the REQUESTED amount; neither validated
 * that there was anything available to refund.
 *
 * ## WHY IT WAS HARD TO SEE
 *
 * The arithmetic REPAIRS the row. `20008000 + (-19998000)` is 10000 — the
 * correct figure — and the status becomes 'refunded'. So `payments` ends up
 * correct and internally consistent, and the only surviving evidence is a
 * `refunds` row for a negative amount plus a negative `refundAmount` returned
 * to the caller. A negative refund is a charge.
 *
 * ## WHAT THIS SUITE ASSERTS ON, AND WHY IT IS NOT THE RESPONSE
 *
 * The response's negative `refundAmount` is the symptom; the inserted `refunds`
 * row is the persisted harm, and it outlives the request. So the refusal cases
 * assert that BOTH `updateRows` and `insertRow` were never called — a suite
 * checking only the thrown error would pass against an implementation that
 * threw after writing.
 *
 * ## NON-VACUITY
 *
 * The distinguishing case is **no supplied `options.amount`** on a row whose
 * `refundedAmount` exceeds `amount`. A test that supplies a negative amount
 * proves nothing here: #1955 already refuses that, so such a case passes
 * against the pre-#1957 code. Both are included and labelled, so the two are
 * not confused with each other.
 *
 * The healthy-row controls carry equal weight. A floor this blunt could refuse
 * every legitimate refund, which would be far worse than the bug — so a first
 * refund, a partial refund, and a second partial refund that completes the
 * payment are all asserted to still work.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const zerodbService = require('../../services/zerodbService');
const paymentService = require('../../services/paymentService');

const paymentRow = (over = {}) => ({
  paymentId: 'pay_1957',
  amount: 10000,
  refundedAmount: 0,
  status: 'succeeded',
  companyId: 'COMP-1957',
  ...over,
});

/** Capture the persisted update, since that is where the harm lands. */
const captureWrite = () => {
  const captured = {};
  zerodbService.updateRows.mockImplementation(async (table, args) => {
    captured.table = table;
    captured.set = args?.update?.$set;
    return {};
  });
  return captured;
};

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.insertRow.mockResolvedValue({});
  zerodbService.updateRows.mockResolvedValue({});
});

describe('#1957 a row with nothing available to refund is refused', () => {
  describe('ANTI-VACUITY: the premise', () => {
    it('the corrupted shape really does yield a negative available amount', () => {
      // The arithmetic, demonstrated rather than described: this is why the
      // exceeds-available guard passes instead of refusing.
      const paymentAmount = 10000;
      const alreadyRefunded = Number('20008000');
      const availableForRefund = paymentAmount - alreadyRefunded;

      expect(availableForRefund).toBe(-19998000);
      // The guard that was supposed to stop this:
      expect(availableForRefund > availableForRefund).toBe(false);
    });

    it('and the sum would REPAIR the row, which is what hid it', () => {
      // 20008000 + (-19998000) === 10000, the correct figure. The payments row
      // ends up right; only the refunds row and the response are wrong.
      expect(20008000 + -19998000).toBe(10000);
    });
  });

  describe('the corrupted row (no amount supplied — the distinguishing case)', () => {
    const CORRUPTED = { refundedAmount: '20008000' };

    it('throws instead of returning a negative refundAmount', async () => {
      zerodbService.queryTable.mockResolvedValue([paymentRow(CORRUPTED)]);

      await expect(
        paymentService.refundPayment('pay_1957', {})
      ).rejects.toThrow(/no amount available to refund/i);
    });

    it('WRITES NOTHING — neither the payment update nor a refunds row', async () => {
      // The load-bearing assertion. Pre-fix this persisted
      // refundedAmount: 10000 (a silent "repair") AND inserted a refunds row
      // for -19998000. A test asserting only the throw would pass against an
      // implementation that threw after writing.
      zerodbService.queryTable.mockResolvedValue([paymentRow(CORRUPTED)]);

      await expect(paymentService.refundPayment('pay_1957', {})).rejects.toThrow();

      expect(zerodbService.updateRows).not.toHaveBeenCalled();
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it('names the inconsistency, not "already fully refunded"', async () => {
      /**
       * A corrupt row and a legitimately exhausted one are different
       * conditions. Collapsing them is the conflation #1082/#1863 exist to
       * prevent: it would leave the corrupted population invisible in logs
       * while its size is unmeasured (#1409 blocks the read).
       */
      zerodbService.queryTable.mockResolvedValue([paymentRow(CORRUPTED)]);

      await expect(
        paymentService.refundPayment('pay_1957', {})
      ).rejects.toThrow(/records are inconsistent/i);
      await expect(
        paymentService.refundPayment('pay_1957', {})
      ).rejects.not.toThrow(/already been fully refunded/i);
    });

    it('reports both figures so the row is findable from the message', async () => {
      zerodbService.queryTable.mockResolvedValue([paymentRow(CORRUPTED)]);

      await expect(
        paymentService.refundPayment('pay_1957', {})
      ).rejects.toThrow(/refunded 20008000 of 10000/);
    });

    it('refuses a corrupted row carrying a NUMERIC over-refund too', async () => {
      // The corruption arrived as a string, but a repair script or a manual
      // edit could leave a numeric over-refund. The floor must key off the
      // arithmetic, not off the field's type.
      zerodbService.queryTable.mockResolvedValue([
        paymentRow({ refundedAmount: 20008000 }),
      ]);

      await expect(paymentService.refundPayment('pay_1957', {})).rejects.toThrow();
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it('refuses even when an explicit amount is supplied', async () => {
      // The floor runs BEFORE the request is considered, so a caller cannot
      // route around it by naming a small positive amount that happens to be
      // below a negative ceiling.
      zerodbService.queryTable.mockResolvedValue([paymentRow(CORRUPTED)]);

      await expect(
        paymentService.refundPayment('pay_1957', { amount: 100 })
      ).rejects.toThrow(/no amount available to refund/i);
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });
  });

  describe('exactly-exhausted rows whose status disagrees with the figures', () => {
    it('refuses a succeeded row that is already fully refunded', async () => {
      // availableForRefund === 0. The pre-existing guard only catches this
      // when status is 'refunded'; reaching here as 'succeeded' means the
      // status and the figures disagree, which is also an inconsistency and
      // also not something to compute against. Hence `<= 0`, not `< 0`.
      zerodbService.queryTable.mockResolvedValue([
        paymentRow({ refundedAmount: '10000', status: 'succeeded' }),
      ]);

      await expect(paymentService.refundPayment('pay_1957', {})).rejects.toThrow();
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it('still refuses a refunded row through the EARLIER guard, unchanged', async () => {
      // #1955's guard owns this case and must keep owning it — the new floor
      // must not have taken over a path with a better-established message.
      zerodbService.queryTable.mockResolvedValue([
        paymentRow({ refundedAmount: '10000', status: 'refunded' }),
      ]);

      await expect(
        paymentService.refundPayment('pay_1957', {})
      ).rejects.toThrow(/already been fully refunded/i);
    });
  });

  describe('already covered by #1955 — included so the two are not confused', () => {
    it('a supplied NEGATIVE amount was already refused before this change', async () => {
      // This case passes against the pre-#1957 code. It is here to make
      // explicit that it is NOT what #1957 fixed — the distinguishing case is
      // the one with no amount supplied, above.
      zerodbService.queryTable.mockResolvedValue([paymentRow()]);

      await expect(
        paymentService.refundPayment('pay_1957', { amount: -500 })
      ).rejects.toThrow();
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });
  });

  describe('regression controls — every legitimate refund must still work', () => {
    it('a first full refund on a clean row', async () => {
      zerodbService.queryTable.mockResolvedValue([paymentRow()]);
      const captured = captureWrite();

      const result = await paymentService.refundPayment('pay_1957', {});

      expect(result.refundAmount).toBe(10000);
      expect(captured.set.refundedAmount).toBe(10000);
      expect(captured.set.status).toBe('refunded');
    });

    it('a partial refund leaving a balance', async () => {
      zerodbService.queryTable.mockResolvedValue([paymentRow()]);
      const captured = captureWrite();

      await paymentService.refundPayment('pay_1957', { amount: 2500 });

      expect(captured.set.refundedAmount).toBe(2500);
      expect(captured.set.status).toBe('succeeded');
    });

    it('a SECOND partial refund on a ZeroDB string row — #1939\'s own case', async () => {
      // The headline case #1955 fixed. The new floor sits directly above this
      // code path, so it is the one most at risk of being refused by mistake.
      zerodbService.queryTable.mockResolvedValue([
        paymentRow({ refundedAmount: '2000' }),
      ]);
      const captured = captureWrite();

      const result = await paymentService.refundPayment('pay_1957', {});

      expect(result.refundAmount).toBe(8000);
      expect(captured.set.refundedAmount).toBe(10000);
      expect(typeof captured.set.refundedAmount).toBe('number');
    });

    it('a refund of exactly the remaining balance', async () => {
      // availableForRefund is positive but the request consumes all of it —
      // the boundary the `<= 0` floor must not catch.
      zerodbService.queryTable.mockResolvedValue([
        paymentRow({ refundedAmount: '9999' }),
      ]);
      const captured = captureWrite();

      await paymentService.refundPayment('pay_1957', { amount: 1 });

      expect(captured.set.refundedAmount).toBe(10000);
      expect(captured.set.status).toBe('refunded');
    });

    it('an absent refundedAmount still refunds in full', async () => {
      // #1189: the field can arrive absent despite its declared default. That
      // must read as 0 available-already, not as nothing available.
      const { refundedAmount, ...withoutRefunded } = paymentRow();
      zerodbService.queryTable.mockResolvedValue([withoutRefunded]);
      const captured = captureWrite();

      await paymentService.refundPayment('pay_1957', {});

      expect(captured.set.refundedAmount).toBe(10000);
    });

    it('inserts a refunds row with a positive amount on the happy path', async () => {
      zerodbService.queryTable.mockResolvedValue([paymentRow()]);
      captureWrite();

      await paymentService.refundPayment('pay_1957', { amount: 3000 });

      const [table, refund] = zerodbService.insertRow.mock.calls[0];
      expect(table).toBe('refunds');
      expect(refund.amount).toBe(3000);
      expect(refund.amount).toBeGreaterThan(0);
    });
  });
});
