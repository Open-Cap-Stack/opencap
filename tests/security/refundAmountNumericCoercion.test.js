'use strict';

/**
 * Issue #1939 — `paymentService.refundPayment` treats ZeroDB's string numerics
 * as numbers at three sites, on a live-money path.
 *
 * Same family as #1892 (`Webhook`/`ScheduledReport`/`ScheduledTrigger`/
 * `WebhookDelivery`), one service over. #1220 measured, against live
 * production data, that ZeroDB returns fields declared `type: 'number'` as
 * STRINGS; #1189 explains why nothing enforces the declared type on read. So
 * `models/Payment.js`'s `refundedAmount: { type: 'number', default: 0 }` comes
 * back as `'2000'`, and `|| 0` guards absence, not type.
 *
 * ## TWO INDEPENDENT DEFECTS, which is why the mutants are run per-half
 *
 * Each fails on its own; fixing one leaves the other live.
 *
 * 1. THE SUM (line 281) CONCATENATES, AND STRANDS THE MONEY.
 *
 *      ('2000' + 1000)            -> '20001000'
 *      '20001000' >= 10000        -> true
 *
 *    A $2,000-then-$1,000 partial refund on a $10,000 payment should leave
 *    $7,000 refundable. Instead it writes `refundedAmount: '20001000'` AND
 *    flips `status` to `'refunded'`, after which the guard at line 265 refuses
 *    every further attempt as "already fully refunded". The remaining $7,000
 *    becomes permanently unrefundable through this API. The filing described
 *    the status transition as landing correctly "on this input" — true for the
 *    full-refund input, false for the partial-then-partial case, which is the
 *    case `options.amount` exists to serve.
 *
 * 2. THE ALREADY-REFUNDED GUARD (line 265) IS LEXICOGRAPHIC, AND SYSTEMATIC.
 *
 *    Both operands come from the same row, so per #1220 BOTH are strings:
 *
 *      '2000' >= '10000'  -> true      (numerically false)
 *      '900'  >= '1000'   -> true      (numerically false)
 *
 *    `numericField`'s own header documents the bias: a shorter numeric string
 *    sorts before a longer one regardless of magnitude. So ANY payment whose
 *    refunded total has fewer digits than its amount reads as fully refunded —
 *    a second, independent route to the same stranded money, reachable with no
 *    concatenation having occurred.
 *
 * A THIRD SITE THAT IS *NOT* AN INDEPENDENT DEFECT — recorded because I first
 * filed it as one, and the convenient move would have been to leave the claim
 * standing. Line 282's status transition compares the sum against
 * `payment.amount`. A mutation reverting just that line to the raw
 * `payment.amount` killed NOTHING, and probing says why: once the sum is a
 * NUMBER, `number >= string` coerces the string operand correctly in every
 * case (`3000 >= '10000'` false, `10000 >= '10000'` true), and the one shape
 * that would not coerce — a non-numeric `amount` — is already refused by the
 * `paymentAmount` guard. That site was only ever wrong BECAUSE defect 1 made
 * its left operand a string. No test here claims otherwise, and the surviving
 * mutant is reported as a survivor rather than papered over with a test
 * written to match it.
 *
 * ## A NEGATIVE RESULT, recorded so nobody re-derives it
 *
 * `options.amount` reaches the service straight from `req.body`
 * (`controllers/paymentController.js:212`), so `refundAmount` can be a client
 * -controlled string. That is NOT a ceiling bypass:
 *
 *      '20000' > 10000 -> true    '100' > 99 -> true    '1e9' > 10000 -> true
 *
 * `availableForRefund` is always a NUMBER (the result of `-`), so the string
 * operand is numerically coerced and `refundAmount > availableForRefund`
 * holds. What a string amount actually does is feed defect 1. Stated
 * explicitly because "client-controlled string reaches a comparison" reads
 * like an authz bypass and is not one here.
 *
 * Also not a defect: the `charge.refunded` webhook path OVERWRITES
 * `refundedAmount` with Stripe's `amount_refunded` rather than accumulating,
 * so it cannot concatenate. Noted so a sweep does not "fix" it into an
 * accumulator.
 *
 * ## WHY THE EXISTING SUITE MISSED ALL THREE
 *
 * `tests/unit/services/paymentService.test.js`'s `refundPayment` fixtures set
 * `refundedAmount: 0` and `amount: 10000` as real JS numbers. A numeric
 * fixture passes against the broken code — the blind spot #1901 named when it
 * fixed #1892: "a numeric fixture would pass against the broken code, which is
 * how these four survived." Every fixture below supplies ZeroDB's string
 * shape, and assertions check `typeof` as well as value, because a
 * concatenated `'20008000'` is finite and plausible.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  insertRow: jest.fn(),
  createTable: jest.fn().mockResolvedValue({ success: true })
}));

const zerodbService = require('../../services/zerodbService');
const paymentService = require('../../services/paymentService');

/** The write the service issues, as `$set`. */
const writtenSet = () => zerodbService.updateRows.mock.calls[0][1].update.$set;

/**
 * A real row as ZeroDB hands it back: every declared-numeric field a STRING.
 * $10,000 charge with $2,000 already refunded, so $8,000 remains.
 */
const PARTIALLY_REFUNDED_ROW = {
  paymentId: 'pay-1939',
  status: 'succeeded',
  amount: '10000',
  refundedAmount: '2000',
  currency: 'USD',
  companyId: 'COMP-1939',
  customerId: 'cus-1939'
};

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
  zerodbService.insertRow.mockResolvedValue({ rows: [{}] });
});

describe('#1939 refundPayment coerces ZeroDB string numerics', () => {
  describe('defect 1: the running total must add, not concatenate', () => {
    it('writes a numeric total for a second partial refund', async () => {
      /**
       * THE REPRODUCTION. Pre-fix this writes the string '20001000' for what
       * should be 3000.
       */
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      const result = await paymentService.refundPayment('pay-1939', { amount: 1000 });

      expect(writtenSet().refundedAmount).toBe(3000);
      expect(typeof writtenSet().refundedAmount).toBe('number');
      expect(result.newTotalRefunded).toBe(3000);
      // The specific corrupt value, named so a regression is unambiguous.
      expect(String(writtenSet().refundedAmount)).not.toBe('20001000');
    });

    it('does not strand the remaining balance by flipping status early', async () => {
      /**
       * The money-loss half, and the reason this is not merely a cosmetic
       * corruption. '20001000' >= 10000 is TRUE, so the pre-fix code marks a
       * $3,000-refunded payment 'refunded'; the guard at line 265 then refuses
       * the remaining $7,000 forever.
       */
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      const result = await paymentService.refundPayment('pay-1939', { amount: 1000 });

      expect(writtenSet().status).toBe('succeeded');
      expect(result.status).toBe('succeeded');
      expect(writtenSet().status).not.toBe('refunded');
    });

    it('still marks a genuinely complete refund as refunded', async () => {
      /**
       * The availability direction, tested at least as heavily as the refusal
       * direction (#1658's rule). A fix that never transitions to 'refunded'
       * would leave fully-refunded payments eternally refundable — worse than
       * the bug, and the shape a too-strict guard produces.
       */
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      const result = await paymentService.refundPayment('pay-1939', { amount: 8000 });

      expect(writtenSet().refundedAmount).toBe(10000);
      expect(writtenSet().status).toBe('refunded');
      expect(result.status).toBe('refunded');
    });

    it('coerces a client-supplied STRING amount before summing it', async () => {
      /**
       * `options.amount` arrives from `req.body` untouched, so it can be a
       * JSON string. Pre-fix, `'2000' + '1000'` is `'20001000'` — the same
       * corruption from the other operand.
       */
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      const result = await paymentService.refundPayment('pay-1939', { amount: '1000' });

      expect(writtenSet().refundedAmount).toBe(3000);
      expect(typeof writtenSet().refundedAmount).toBe('number');
      expect(result.refundAmount).toBe(1000);
      expect(typeof result.refundAmount).toBe('number');
    });

    it('sums correctly from a row that has never been refunded', async () => {
      // `refundedAmount` absent entirely — the `|| 0` case, which was always
      // fine and must stay fine.
      zerodbService.queryTable.mockResolvedValue([
        { ...PARTIALLY_REFUNDED_ROW, refundedAmount: undefined }
      ]);

      const result = await paymentService.refundPayment('pay-1939', { amount: '2500' });

      expect(writtenSet().refundedAmount).toBe(2500);
      expect(writtenSet().status).toBe('succeeded');
      expect(result.newTotalRefunded).toBe(2500);
    });
  });

  describe('defect 2: the already-refunded guard must compare numbers', () => {
    it('allows the remaining balance on a partially-refunded row', async () => {
      /**
       * THE SECOND REPRODUCTION, independent of any concatenation. A row that
       * reached status 'refunded' with a partial total — which defect 1
       * produces, and which a Stripe webhook can also produce — is refused:
       *
       *   '2000' >= '10000'  ->  true   (numerically false)
       *
       * so the $8,000 still owed is unreachable. Lexicographic ordering makes
       * this systematic, not occasional: a shorter numeric string always sorts
       * first regardless of magnitude.
       */
      zerodbService.queryTable.mockResolvedValue([
        { ...PARTIALLY_REFUNDED_ROW, status: 'refunded' }
      ]);

      const result = await paymentService.refundPayment('pay-1939', { amount: 8000 });

      expect(result.refundAmount).toBe(8000);
      expect(writtenSet().refundedAmount).toBe(10000);
      expect(writtenSet().status).toBe('refunded');
    });

    it.each([
      ['2000', '10000', 8000],
      ['900', '1000', 100],
      ['9000', '10000', 1000]
    ])('allows the balance when refunded %s of %s (lexicographically "greater")',
      async (refundedAmount, amount, expectedRemaining) => {
        /**
         * Each pair satisfies `refunded >= amount` as STRINGS and fails it as
         * numbers, so each is refused pre-fix. Three pairs rather than one
         * because a single case could be dismissed as a contrived string.
         */
        zerodbService.queryTable.mockResolvedValue([
          { ...PARTIALLY_REFUNDED_ROW, status: 'refunded', refundedAmount, amount }
        ]);

        const result = await paymentService.refundPayment('pay-1939');

        expect(result.refundAmount).toBe(expectedRemaining);
      });

    it('STILL refuses a genuinely fully-refunded payment', async () => {
      /**
       * The availability counterpart, and the assertion that stops this fix
       * from becoming a double-refund hole. Loosening the guard must not make
       * a fully-refunded payment refundable again — that would be real money
       * leaving twice, strictly worse than the bug being fixed.
       */
      zerodbService.queryTable.mockResolvedValue([
        { ...PARTIALLY_REFUNDED_ROW, status: 'refunded', refundedAmount: '10000' }
      ]);

      await expect(paymentService.refundPayment('pay-1939'))
        .rejects.toThrow('already been fully refunded');
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('refuses an over-refunded row rather than computing a negative balance', async () => {
      // A row already corrupted past its amount (what defect 1 leaves behind)
      // must be refused, not handed a negative `availableForRefund`.
      zerodbService.queryTable.mockResolvedValue([
        { ...PARTIALLY_REFUNDED_ROW, status: 'refunded', refundedAmount: '20001000' }
      ]);

      await expect(paymentService.refundPayment('pay-1939'))
        .rejects.toThrow('already been fully refunded');
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });
  });

  describe('the ceiling still holds (the filing\'s negative result, pinned)', () => {
    it.each([
      ['a number over the balance', 20000],
      ['a string over the balance', '20000'],
      ['exponential notation', '1e9']
    ])('refuses a refund exceeding the balance: %s', async (_label, amount) => {
      /**
       * `availableForRefund` is the result of `-`, hence always a number, so a
       * string `options.amount` is numerically coerced and the ceiling was
       * never bypassable. Pinned so the coercion added for defect 1 cannot
       * weaken it — a fix that coerced the stored side but let the ceiling
       * compare the raw client string would be an overpayment hole.
       */
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      await expect(paymentService.refundPayment('pay-1939', { amount }))
        .rejects.toThrow('exceeds available amount');
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });
  });

  describe('availability: an unusable amount must refuse, never become $0', () => {
    it('refuses rather than treating an unparseable payment amount as 0', async () => {
      /**
       * The #1658/#1675 lesson, and the specific trap `numericField`'s own
       * header warns about: its DEFAULT fallback is 0, and a $0 `amount` makes
       * `availableForRefund` 0, so every refund "exceeds the available amount"
       * and legitimate refunds are refused with a message blaming the caller.
       * Silently refusing money movement while reporting a caller error is
       * worse than the bug, so an unusable amount must say what is wrong.
       */
      zerodbService.queryTable.mockResolvedValue([
        { ...PARTIALLY_REFUNDED_ROW, amount: 'not-a-number' }
      ]);

      await expect(paymentService.refundPayment('pay-1939', { amount: 100 }))
        .rejects.toThrow(/usable amount|invalid amount/i);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('refuses an unparseable client-supplied refund amount explicitly', async () => {
      // `Number('abc')` is NaN and every comparison against NaN is false, so
      // pre-fix this slipped past the ceiling and wrote `refundedAmount: NaN`
      // — a row no later read can interpret.
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      await expect(paymentService.refundPayment('pay-1939', { amount: 'abc' }))
        .rejects.toThrow(/usable amount|invalid amount/i);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('never writes NaN as a refunded total', async () => {
      // Stated separately because a NaN write is silent: it throws nothing and
      // corrupts the row for every subsequent reader.
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      await paymentService.refundPayment('pay-1939', { amount: 1000 }).catch(() => {});

      for (const call of zerodbService.updateRows.mock.calls) {
        expect(Number.isNaN(call[1].update.$set.refundedAmount)).toBe(false);
      }
    });

    it('refuses a negative refund amount instead of crediting the total down', async () => {
      /**
       * `-500 > 8000` is false, so a negative amount passed the ceiling and
       * wrote `refundedAmount: 1500` — REDUCING the recorded refund total and
       * re-opening headroom to refund the same money twice. Found while
       * probing the coercion rather than reported, and it is the same
       * re-opened-headroom shape `EquityGrant.recordExercise` guards against
       * when it refuses to write its counter downwards.
       */
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      await expect(paymentService.refundPayment('pay-1939', { amount: -500 }))
        .rejects.toThrow(/usable amount|invalid amount|positive/i);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });
  });

  describe('the refund record must carry numbers too', () => {
    it('writes a numeric amount on the refunds row', async () => {
      // The `refunds` row is what a reconciliation or financial report reads.
      // A string there is the same corruption one table over.
      zerodbService.queryTable.mockResolvedValue([PARTIALLY_REFUNDED_ROW]);

      await paymentService.refundPayment('pay-1939', { amount: '1000' });

      const refundRow = zerodbService.insertRow.mock.calls[0][1];
      expect(refundRow.amount).toBe(1000);
      expect(typeof refundRow.amount).toBe('number');
    });
  });
});
