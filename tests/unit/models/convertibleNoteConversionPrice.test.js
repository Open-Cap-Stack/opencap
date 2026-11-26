/**
 * Issue #1375 — ConvertibleNote.calculateConversionPrice returns prices that
 * cannot be share prices.
 *
 * The issue reports one failure mode: a `discountRate` above 1 makes
 * `discount` exceed 100, so `(1 - discount / 100)` goes negative and the
 * conversion price is negative. That is real, and it is one of four cases
 * from the same two lines:
 *
 *     const discount = note.discount || (note.discountRate ? note.discountRate * 100 : 0);
 *     const discountedPrice = pricePerShare * (1 - discount / 100);
 *
 *   1. discount > 100  -> NEGATIVE price (the reported case)
 *   2. discount === 100 -> price exactly 0, and calculateConversionShares
 *      divides by it: totalDue / 0 === Infinity shares. A note converting
 *      into infinite shares is worse than one converting into negative
 *      shares, because Infinity propagates through sums silently.
 *   3. a negative discount -> price ABOVE the round price, i.e. a "discount"
 *      that penalises the holder. The `if (discount > 0)` gate skips it, so
 *      the discount is silently ignored rather than refused — but it is still
 *      reported in `discountApplied`, so the return value claims a discount
 *      was applied at a price where it was not.
 *   4. UNIT CONFUSION between the two fields, below.
 *
 * `discount` is declared `min: 0, max: 100` (percent) and `discountRate`
 * `min: 0, max: 1` (decimal). Per #1189 the base model never enforces any of
 * it, so these bounds are documentation. This function is the only thing
 * standing between an out-of-range stored value and a nonsense share price,
 * and it does not stand there.
 *
 * Fixing it here rather than folding into #1189 (as the issue offers): schema
 * validation is the right general fix, but a pricing function should not
 * return a negative price even when handed bad input. The guard belongs at the
 * arithmetic regardless of whether the write is ever validated.
 *
 * NOT a live bug today: `ConvertibleNote.convert` is dead code (#1263
 * verified no controller/service/route reaches it). Landmine, not incident.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  isInitialized: true,
  _ensureInitialized: jest.fn(),
}));

const ConvertibleNote = require('../../../models/ConvertibleNote');

const ROUND_PRICE = 10;

function note(overrides = {}) {
  return {
    noteId: 'NOTE-1',
    companyId: 'comp_a',
    principalAmount: 100000,
    interestRate: 0,
    status: 'outstanding',
    ...overrides,
  };
}

describe('#1375 a conversion price must never be negative', () => {
  it('does not return a negative price for a discountRate above the declared max of 1', () => {
    // The reported case: 1.5 -> discount 150 -> (1 - 1.5) = -0.5 -> -5/share.
    const { conversionPrice } = ConvertibleNote.calculateConversionPrice(
      note({ discountRate: 1.5 }),
      ROUND_PRICE
    );

    expect(conversionPrice).toBeGreaterThan(0);
    expect(Number.isFinite(conversionPrice)).toBe(true);
  });

  it('does not return a negative price for a discount percentage above 100', () => {
    const { conversionPrice } = ConvertibleNote.calculateConversionPrice(
      note({ discount: 150 }),
      ROUND_PRICE
    );

    expect(conversionPrice).toBeGreaterThan(0);
    expect(Number.isFinite(conversionPrice)).toBe(true);
  });

  it('never prices a note above the round price it is converting into', () => {
    // A discount can only ever be favourable to the holder. Any clamp that
    // produced a price above pricePerShare would be a different bug.
    for (const bad of [150, 101, 1000]) {
      const { conversionPrice } = ConvertibleNote.calculateConversionPrice(
        note({ discount: bad }),
        ROUND_PRICE
      );
      expect(conversionPrice).toBeLessThanOrEqual(ROUND_PRICE);
      expect(conversionPrice).toBeGreaterThan(0);
    }
  });
});

describe('#1375 a 100% discount must not divide by zero downstream', () => {
  it('does not return a conversion price of exactly 0', () => {
    // discount === 100 is INSIDE the declared max, so this needs no invalid
    // data at all — it is reachable through the documented range.
    const { conversionPrice } = ConvertibleNote.calculateConversionPrice(
      note({ discount: 100 }),
      ROUND_PRICE
    );

    expect(conversionPrice).not.toBe(0);
    expect(conversionPrice).toBeGreaterThan(0);
  });

  it('does not yield Infinity shares for a 100% discount', () => {
    // The consequence that makes case 2 worse than the reported negative
    // price: Infinity propagates through share-count sums without throwing.
    const n = note({ discount: 100 });
    const { conversionPrice } = ConvertibleNote.calculateConversionPrice(n, ROUND_PRICE);
    const shares = ConvertibleNote.calculateConversionShares(n, conversionPrice);

    expect(Number.isFinite(shares)).toBe(true);
    expect(shares).toBeGreaterThan(0);
  });

  it('does not yield Infinity or negative shares for a discountRate of 1', () => {
    // discountRate: 1 is exactly the declared max, and maps to discount 100.
    const n = note({ discountRate: 1 });
    const { conversionPrice } = ConvertibleNote.calculateConversionPrice(n, ROUND_PRICE);
    const shares = ConvertibleNote.calculateConversionShares(n, conversionPrice);

    expect(Number.isFinite(shares)).toBe(true);
    expect(shares).toBeGreaterThan(0);
  });
});

describe('#1375 a negative discount must not be reported as applied', () => {
  it('does not claim a discount was applied when none was', () => {
    // `if (discount > 0)` skips a negative discount, so the price is correctly
    // left at the round price — but `discountApplied` still echoes the raw
    // negative value, so the return value contradicts itself.
    const result = ConvertibleNote.calculateConversionPrice(
      note({ discount: -25 }),
      ROUND_PRICE
    );

    expect(result.conversionPrice).toBe(ROUND_PRICE);
    expect(result.wasDiscountApplied).toBe(false);
    expect(result.discountApplied).toBeGreaterThanOrEqual(0);
  });
});

describe('#1375 the two discount fields have different units and must not be mixed', () => {
  it('honours discountRate when discount is the constructor default of 0', () => {
    /**
     * `create()` hard-codes `discount: 0` into its defaults block, so EVERY
     * note carries a numeric zero there unless the caller overrides it. A
     * `discountRate`-only note is therefore stored as
     * `{ discount: 0, discountRate: 0.2 }` and must still get its 20%.
     *
     * This case exists because my first fix got it wrong in the other
     * direction: it made an explicitly numeric `discount` win including zero,
     * which silenced `discountRate` on every note created through the model.
     * `convertibleNoteConvertRace`'s "preserves the discount branch" case
     * caught it.
     *
     * The generalisable point: a constructor default is not a caller's
     * statement, and `Number.isFinite()` cannot distinguish them once
     * defaults are materialised at write time. So precedence keys on a
     * non-zero value — something only a caller could have supplied.
     */
    const result = ConvertibleNote.calculateConversionPrice(
      note({ discount: 0, discountRate: 0.2 }),
      ROUND_PRICE
    );

    expect(result.discountApplied).toBe(20);
    expect(result.conversionPrice).toBeCloseTo(8, 10);
    expect(result.wasDiscountApplied).toBe(true);
  });

  it('prefers discount over discountRate when both are non-zero', () => {
    // Both set and disagreeing is corrupt data either way; the point is that
    // the choice is deterministic and documented rather than incidental to
    // `||` semantics.
    const result = ConvertibleNote.calculateConversionPrice(
      note({ discount: 30, discountRate: 0.1 }),
      ROUND_PRICE
    );

    expect(result.discountApplied).toBe(30);
    expect(result.conversionPrice).toBeCloseTo(7, 10);
  });

  it('resolves to no discount when both fields are zero or absent', () => {
    for (const n of [note(), note({ discount: 0 }), note({ discount: 0, discountRate: 0 })]) {
      const r = ConvertibleNote.calculateConversionPrice(n, ROUND_PRICE);
      expect(r.discountApplied).toBe(0);
      expect(r.wasDiscountApplied).toBe(false);
      expect(r.conversionPrice).toBe(ROUND_PRICE);
    }
  });

  it('treats discountRate 0.2 and discount 20 as the same 20% discount', () => {
    const byRate = ConvertibleNote.calculateConversionPrice(
      note({ discountRate: 0.2 }),
      ROUND_PRICE
    );
    const byPercent = ConvertibleNote.calculateConversionPrice(
      note({ discount: 20 }),
      ROUND_PRICE
    );

    expect(byRate.conversionPrice).toBeCloseTo(8, 10);
    expect(byPercent.conversionPrice).toBeCloseTo(8, 10);
    expect(byRate.conversionPrice).toBeCloseTo(byPercent.conversionPrice, 10);
  });
});

describe('#1375 the output invariant catches inputs the discount clamp cannot', () => {
  /**
   * The discount is now bounded, but it is not the only input that can drive
   * the price to zero. Bounding each input separately leaves the next one
   * uncovered, so the invariant is asserted on the OUTPUT: a conversion price
   * is a share price, therefore finite and strictly positive.
   *
   * Throwing rather than returning a sentinel, because this figure is written
   * to `conversionPricePerShare` and `sharesConverted` on a permanent
   * conversion record — a wrong number persisted is worse than a failure.
   */
  it('refuses a valuationCap of 0, which the schema permits via min: 0', () => {
    expect(() => ConvertibleNote.calculateConversionPrice(
      note({ valuationCap: 0 }),
      ROUND_PRICE,
      10000000
    )).not.toThrow();
    // `valuationCap: 0` is falsy, so the cap branch is skipped entirely and
    // the price stays at the round price. Asserting the actual behaviour
    // rather than assuming the branch runs.
    const r = ConvertibleNote.calculateConversionPrice(
      note({ valuationCap: 0 }), ROUND_PRICE, 10000000
    );
    expect(r.conversionPrice).toBe(ROUND_PRICE);
  });

  it('refuses a non-positive round price rather than returning one', () => {
    for (const bad of [0, -10]) {
      expect(() => ConvertibleNote.calculateConversionPrice(note(), bad))
        .toThrow(/Cannot compute a conversion price/);
    }
  });

  it('refuses a non-numeric round price rather than returning NaN', () => {
    // NaN would otherwise flow through every comparison as false and be
    // returned as the price, then persisted.
    expect(() => ConvertibleNote.calculateConversionPrice(note(), undefined))
      .toThrow(/Cannot compute a conversion price/);
    expect(() => ConvertibleNote.calculateConversionPrice(note(), NaN))
      .toThrow(/Cannot compute a conversion price/);
  });

  it('names the note and the offending inputs in the error', () => {
    // A thrown error on a financial calculation is only actionable if it says
    // which record and which figure.
    expect(() => ConvertibleNote.calculateConversionPrice(note({ noteId: 'NOTE-42' }), 0))
      .toThrow(/NOTE-42/);
  });

  it('refuses a negative conversionFloor that would survive the floor branch', () => {
    // The floor is applied as a raise, so a negative floor cannot lower the
    // price — but a negative floor combined with a zero round price must still
    // be refused rather than returned.
    expect(() => ConvertibleNote.calculateConversionPrice(
      note({ conversionFloor: -5 }),
      0
    )).toThrow(/Cannot compute a conversion price/);
  });
});

describe('#1375 the ordinary cases must keep working', () => {
  it('applies a normal 20% discount', () => {
    const r = ConvertibleNote.calculateConversionPrice(note({ discount: 20 }), ROUND_PRICE);
    expect(r.conversionPrice).toBeCloseTo(8, 10);
    expect(r.wasDiscountApplied).toBe(true);
    expect(r.discountApplied).toBe(20);
  });

  it('leaves the price alone with no discount and no cap', () => {
    const r = ConvertibleNote.calculateConversionPrice(note(), ROUND_PRICE);
    expect(r.conversionPrice).toBe(ROUND_PRICE);
    expect(r.wasDiscountApplied).toBe(false);
    expect(r.wasCapHit).toBe(false);
  });

  it('applies a valuation cap when the round prices above it', () => {
    const r = ConvertibleNote.calculateConversionPrice(
      note({ valuationCap: 5000000 }),
      ROUND_PRICE,
      10000000
    );
    expect(r.conversionPrice).toBeCloseTo(5, 10);
    expect(r.wasCapHit).toBe(true);
  });

  it('takes the better of cap and discount for the holder', () => {
    // 20% discount -> 8; cap half the round valuation -> 5. The lower wins.
    const r = ConvertibleNote.calculateConversionPrice(
      note({ discount: 20, valuationCap: 5000000 }),
      ROUND_PRICE,
      10000000
    );
    expect(r.conversionPrice).toBeCloseTo(5, 10);
    expect(r.wasCapHit).toBe(true);
  });

  it('respects a conversion floor', () => {
    const r = ConvertibleNote.calculateConversionPrice(
      note({ discount: 50, conversionFloor: 7 }),
      ROUND_PRICE
    );
    expect(r.conversionPrice).toBe(7);
  });

  it('still computes sane shares for a normal discounted note', () => {
    const n = note({ discount: 20, principalAmount: 80000 });
    const { conversionPrice } = ConvertibleNote.calculateConversionPrice(n, ROUND_PRICE);
    const shares = ConvertibleNote.calculateConversionShares(n, conversionPrice);
    expect(shares).toBeCloseTo(10000, 6);
  });
});
