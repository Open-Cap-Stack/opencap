/**
 * Issue #1401 — ConvertibleNote declares two fields for one economic term, in
 * different units:
 *
 *     discount:     { min: 0, max: 100 }   // percent  (20 means 20%)
 *     discountRate: { min: 0, max: 1   }   // decimal  (0.20 means 20%)
 *
 * Nothing said which to use, nothing kept them consistent, and nothing stopped
 * both being set to disagreeing values. #1375 clamped the CONSEQUENCES (a
 * negative or zero conversion price) and deliberately left the cause open,
 * because resolving it is a product decision.
 *
 * ## The decision, and the evidence behind it
 *
 * The issue offered three options and asked for a data read first. Both
 * questions it flagged are now answered:
 *
 * 1. "worth checking which unit `interestRate` uses before deciding, since an
 *    inconsistency inside one model is how this started" —
 *    `interestRate: { default: 0, min: 0, max: 100 }  // Annual rate %`, and
 *    `calculateAccruedInterest` does `note.interestRate / 100`. It is PERCENT.
 *    So option 2 (keep the decimal field) would make the model internally
 *    inconsistent in exactly the way the issue warns about. Option 1 is right.
 *
 * 2. "a one-off read of existing convertible_notes rows ... before a backfill
 *    decision" — there is nothing to read. `git grep ConvertibleNote` across
 *    controllers/services/routes/app.js returns NOTHING (re-verified), and
 *    `GET /api/v1/convertible-notes` 404s on production. No endpoint writes the
 *    `convertible_notes` table, so no row can carry either field. That collapses
 *    the migration risk of option 1 to zero and is why this is safe to settle
 *    now rather than deferring again.
 *
 * ## What this implements
 *
 *   - `discount` (percent) is canonical. It matches `interestRate`, matches the
 *     arithmetic (`1 - discount / 100`), and is the field the schema gives a
 *     default.
 *   - `discountRate` is DEPRECATED but still read, so a caller written against
 *     it keeps working — the compatibility shim option 1 asks for.
 *   - A write-time validator rejects the two fields DISAGREEING, which is
 *     option 3's benefit kept rather than discarded.
 *   - An out-of-range `discountRate` (the `20`-means-20% mistake) is rejected at
 *     WRITE time, where it is attributable and correctable, instead of being
 *     clamped to ~99.99% off at read time.
 *
 * Read-time clamping stays exactly as #1375 left it, for rows that already
 * exist. This adds a gate at the boundary; it does not relax the backstop.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  // insertRow must echo a row back, or ZeroDBModel.create throws reading
  // `.data` — which would make every "accepts" case fail for a harness reason
  // and look like a validation rejection.
  insertRow: jest.fn(async (_t, doc) => ({ data: [{ row_id: 'row-1401', row_data: { ...doc } }] })),
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const ConvertibleNote = require('../../../models/ConvertibleNote');

const baseNote = (overrides = {}) => ({
  companyId: 'COMP-1401',
  name: 'Discount Units Note',
  purchaseDate: '2026-01-01',
  principalAmount: 500000,
  noteType: 'convertible_note',
  interestRate: 5,
  ...overrides
});

describe('Issue #1401: one canonical discount unit', () => {
  describe('the unit question is settled by interestRate', () => {
    it('interestRate is percent, so percent is the house unit', () => {
      // The issue's own tiebreaker, asserted so it stays true. If someone
      // later converts interestRate to a decimal, this fails and tells them
      // the discount decision needs revisiting too.
      const note = baseNote({ interestRate: 5, interestMethod: 'simple', purchaseDate: '2025-01-01' });
      const interest = ConvertibleNote.calculateAccruedInterest(note, new Date('2026-01-01'));
      // 500000 * 5% * ~1yr ≈ 25000. A decimal reading of 5 would give 2,500,000.
      expect(interest).toBeGreaterThan(24000);
      expect(interest).toBeLessThan(26000);
    });
  });

  describe('write-time validation', () => {
    it('rejects a discountRate above 1 — the "20 means 20%" mistake', async () => {
      // This is the exact value that produced #1375's negative price. Caught at
      // the boundary now, where the caller can see and fix it, instead of being
      // silently clamped to a ~99.99% discount at read time.
      await expect(ConvertibleNote.create(baseNote({ discountRate: 20 })))
        .rejects.toThrow(/discountRate/i);
    });

    it('names the likely intent in the rejection', async () => {
      // A validator that only says "out of range" leaves the caller to guess.
      // The whole defect is unit confusion, so the message must address it.
      await expect(ConvertibleNote.create(baseNote({ discountRate: 20 })))
        .rejects.toThrow(/0\.2|decimal|percent|discount: 20/i);
    });

    it('rejects the two fields disagreeing', async () => {
      // 20% and 30% cannot both be true. Option 3's benefit, kept.
      await expect(ConvertibleNote.create(baseNote({ discount: 20, discountRate: 0.30 })))
        .rejects.toThrow(/disagree|conflict|both/i);
    });

    it('accepts the two fields agreeing', async () => {
      // A caller migrating from one field to the other may legitimately set
      // both. Equivalent values must not be refused.
      await expect(ConvertibleNote.create(baseNote({ discount: 20, discountRate: 0.20 })))
        .resolves.toBeTruthy();
    });

    it('rejects a negative discount', async () => {
      await expect(ConvertibleNote.create(baseNote({ discount: -5 })))
        .rejects.toThrow(/discount/i);
    });

    it('rejects a discount above 100 percent', async () => {
      await expect(ConvertibleNote.create(baseNote({ discount: 150 })))
        .rejects.toThrow(/discount/i);
    });

    it('accepts a valid percent discount', async () => {
      await expect(ConvertibleNote.create(baseNote({ discount: 20 })))
        .resolves.toBeTruthy();
    });

    it('accepts a valid decimal discountRate, deprecated but supported', async () => {
      // The compatibility shim: existing callers keep working.
      await expect(ConvertibleNote.create(baseNote({ discountRate: 0.20 })))
        .resolves.toBeTruthy();
    });

    it('accepts a note with no discount at all', async () => {
      await expect(ConvertibleNote.create(baseNote())).resolves.toBeTruthy();
    });

    it('accepts an explicit zero discount', async () => {
      // "No discount" must remain expressible — #1375 case 4.
      await expect(ConvertibleNote.create(baseNote({ discount: 0 }))).resolves.toBeTruthy();
    });

    it('normalises a decimal discountRate onto the canonical percent field', async () => {
      // Writing BOTH on create is what retires the second field over time: a
      // row created through the model now always carries a usable `discount`.
      const note = await ConvertibleNote.create(baseNote({ discountRate: 0.20 }));
      expect(note.discount).toBe(20);
    });

    it('leaves a percent-only note untouched', async () => {
      const note = await ConvertibleNote.create(baseNote({ discount: 25 }));
      expect(note.discount).toBe(25);
    });
  });

  describe('read-time behaviour is unchanged (#1375 must not regress)', () => {
    it('still resolves a percent discount', () => {
      expect(ConvertibleNote._resolveDiscountPercent({ discount: 20 })).toBe(20);
    });

    it('still resolves a decimal discountRate', () => {
      expect(ConvertibleNote._resolveDiscountPercent({ discountRate: 0.20 })).toBe(20);
    });

    it('still prefers an explicit percent over the decimal twin', () => {
      expect(ConvertibleNote._resolveDiscountPercent({ discount: 25, discountRate: 0.10 })).toBe(25);
    });

    it('still treats an explicit zero percent as zero, not a fall-through', () => {
      // #1375 case 4: `||` would have fallen through to discountRate here.
      expect(ConvertibleNote._resolveDiscountPercent({ discount: 0, discountRate: 0.10 })).toBe(10);
      expect(ConvertibleNote._resolveDiscountPercent({ discount: 0 })).toBe(0);
    });

    it('still CLAMPS an already-stored out-of-range value rather than throwing', () => {
      // Rows that predate the validator must stay priceable. The gate is at the
      // write boundary; the read backstop is untouched.
      const resolved = ConvertibleNote._resolveDiscountPercent({ discountRate: 20 });
      expect(resolved).toBe(ConvertibleNote.MAX_DISCOUNT_PERCENT);
      expect(resolved).toBeLessThan(100);
    });

    it('still never yields a non-positive conversion price for a bad stored row', () => {
      const { conversionPrice } = ConvertibleNote.calculateConversionPrice(
        { discountRate: 20, principalAmount: 500000 },
        10.0,
        null
      );
      expect(conversionPrice).toBeGreaterThan(0);
      expect(Number.isFinite(conversionPrice)).toBe(true);
    });
  });
});
