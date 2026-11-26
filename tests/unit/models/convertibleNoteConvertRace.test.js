/**
 * Issue #1263 — ConvertibleNote.convert has the same lost-update race as #1261
 * and #1264, on a note's conversion TERMS rather than on a share counter.
 *
 *     const note = await this.findByNoteId(noteId);              // READ
 *     if (note.status !== 'outstanding') throw ...;              // CHECK
 *     return baseModel.findOneAndUpdate.call(baseModel,
 *       { noteId },                                              // WRITE, by id only
 *       { status: 'converted', conversionPricePerShare, ... });
 *
 * The write filter carries no status term, and `findOneAndUpdate` delegates to
 * `updateOne` without `expectedVersion`, so there is no compare-and-set
 * anywhere in the path. Two concurrent `convert` calls on the same note — a
 * double-submit from a retry, or two calls racing with different
 * `conversionDetails` because a round's terms changed between them — both read
 * `outstanding`, both pass the guard, and both write. The second silently
 * overwrites the first's `conversionPricePerShare`, `sharesConverted`,
 * `conversionValuation`, `wasCapHit`, `wasDiscountApplied` and
 * `convertedToRoundId`, with no error raised to either caller.
 *
 * Unlike the TenderOffer counter (#974, self-correcting by derivation at close
 * time), nothing recomputes a note's conversion terms elsewhere: this write IS
 * the permanent legal record of which round the note converted into and at
 * what price. So the requirement is single-winner, same as #1264 — not a
 * derived value, because there is nothing to sum.
 *
 * The model is dead code today (no controller, service or route references it),
 * so this is hardening against a landmine rather than a live fix. The tests are
 * therefore the only thing standing between the race and whoever wires it up.
 *
 * Harness note: this mirrors tests/unit/models/safeConversionRace.test.js —
 * a store modelling ZeroDB's real write semantics (whole-row PUT, no CAS) with
 * reads and writes yielding to the microtask queue so two in-flight callers
 * genuinely interleave. These are RED on pre-fix code.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const ConvertibleNote = require('../../../models/ConvertibleNote');
const zerodbService = require('../../../services/zerodbService');

/**
 * A store that models ZeroDB's actual write semantics: `client.put` on a
 * row_id is a whole-row PUT with no compare-and-swap, so a stale writer
 * clobbers a fresher one. Reads and writes each yield to the microtask queue
 * so two in-flight callers genuinely interleave.
 */
function installStore() {
  const rows = [];
  let nextRowId = 0;

  zerodbService.insertRow.mockImplementation(async (tableName, doc) => {
    const row_id = `row_${++nextRowId}`;
    rows.push({ row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });

  zerodbService.queryTable.mockImplementation(async (tableName, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => {
        const actual = r.row_data[k];
        if (v && typeof v === 'object' && Array.isArray(v.$in)) return v.$in.includes(actual);
        if (v && typeof v === 'object' && '$ne' in v) return actual !== v.$ne;
        return actual === v;
      })
    );
    return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

  // ZeroDB PUT: last write wins on the whole row. No CAS.
  zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
    await Promise.resolve();
    const rowId = url.split('/rows/')[1];
    const entry = rows.find((r) => r.row_id === rowId);
    if (entry) entry.row_data = { ...row_data };
    return { data: { row_data } };
  });

  zerodbService.updateRows.mockImplementation(async (tableName, { filter = {}, update = {} }) => {
    await Promise.resolve();
    const set = update.$set || update;
    let modified = 0;
    for (const r of rows) {
      const hit = Object.entries(filter).every(([k, v]) => r.row_data[k] === v);
      if (hit) {
        r.row_data = { ...r.row_data, ...set };
        modified += 1;
      }
    }
    return { modified_count: modified, matched_count: modified };
  });

  return {
    raw: (predicate) => rows.find((r) => predicate(r.row_data))?.row_data,
    all: () => rows.map((r) => ({ ...r.row_data }))
  };
}

const settle = (results) => ({
  fulfilled: results.filter((r) => r.status === 'fulfilled').length,
  rejected: results.filter((r) => r.status === 'rejected')
});

const baseNote = (overrides = {}) => ({
  companyId: 'COMP-1263',
  // `name`, `principalAmount` and `purchaseDate` are the model's required
  // fields — create() refuses without them.
  name: 'Race Note 1263',
  purchaseDate: '2025-01-01',
  investorId: 'INV-1263',
  investorName: 'Race Investor',
  noteType: 'convertible_note',
  principalAmount: 500000,
  interestRate: 5,
  // DECIMAL form. The schema documents `discountRate` as "Decimal form (e.g.,
  // 0.20 for 20%)" with max 1, and calculateConversionPrice multiplies it by
  // 100. Writing 20 here (the natural mistake) yields a discount of 2000% and
  // a NEGATIVE conversion price — see the out-of-range test at the end of this
  // file, which pins that behaviour so it is at least visible.
  discountRate: 0.20,
  valuationCap: 8000000,
  issueDate: '2025-01-01',
  status: 'outstanding',
  ...overrides
});

describe('Issue #1263 — ConvertibleNote.convert concurrency', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('lets exactly one of two concurrent conversions of the same note win', async () => {
    const note = await ConvertibleNote.create(baseNote());

    // Two different rounds' terms, racing. Pre-fix both read 'outstanding',
    // both pass the status guard, and both write — the note ends up recording
    // whichever landed last, with no error to the loser.
    const results = await Promise.allSettled([
      ConvertibleNote.convert(note.noteId, {
        pricePerShare: 2.0,
        preMoneyValuation: 20000000,
        roundId: 'round_A',
        shareClassId: 'class_A'
      }),
      ConvertibleNote.convert(note.noteId, {
        pricePerShare: 5.0,
        preMoneyValuation: 50000000,
        roundId: 'round_B',
        shareClassId: 'class_B'
      })
    ]);

    const { fulfilled, rejected } = settle(results);

    expect(fulfilled).toBe(1);
    expect(rejected).toHaveLength(1);

    const stored = store.raw((r) => r.noteId === note.noteId);
    expect(stored.status).toBe('converted');

    // The stored terms must be internally consistent — all from ONE round,
    // never a mix of the two racing callers' payloads.
    const wonRoundA = stored.convertedToRoundId === 'round_A';
    expect(stored.shareClassId).toBe(wonRoundA ? 'class_A' : 'class_B');
    expect(stored.conversionPricePerShare).toBeGreaterThan(0);
  });

  it('tells the loser it lost rather than silently discarding its write', async () => {
    const note = await ConvertibleNote.create(baseNote());

    const results = await Promise.allSettled([
      ConvertibleNote.convert(note.noteId, {
        pricePerShare: 2.0, preMoneyValuation: 20000000, roundId: 'round_A', shareClassId: 'class_A'
      }),
      ConvertibleNote.convert(note.noteId, {
        pricePerShare: 5.0, preMoneyValuation: 50000000, roundId: 'round_B', shareClassId: 'class_B'
      })
    ]);

    const { rejected } = settle(results);
    expect(rejected).toHaveLength(1);

    // A surfaced conflict is the whole point: a caller whose conversion did
    // not take effect must be able to retry or report, which it cannot do when
    // its write appeared to succeed.
    const err = rejected[0].reason;
    expect(err).toBeDefined();
    expect(
      err.code === 'TRANSITION_CONFLICT' || /already|concurrent|status/i.test(err.message)
    ).toBe(true);
  });

  it('holds for three concurrent conversions — still exactly one winner', async () => {
    const note = await ConvertibleNote.create(baseNote());

    const results = await Promise.allSettled(
      ['A', 'B', 'C'].map((tag, i) => ConvertibleNote.convert(note.noteId, {
        pricePerShare: 2.0 + i,
        preMoneyValuation: 20000000 + i * 1000000,
        roundId: `round_${tag}`,
        shareClassId: `class_${tag}`
      }))
    );

    const { fulfilled, rejected } = settle(results);
    expect(fulfilled).toBe(1);
    expect(rejected).toHaveLength(2);

    const stored = store.raw((r) => r.noteId === note.noteId);
    const tag = stored.convertedToRoundId.replace('round_', '');
    expect(stored.shareClassId).toBe(`class_${tag}`);
  });

  it('does not convert a note that is already converted', async () => {
    const note = await ConvertibleNote.create(baseNote());

    await ConvertibleNote.convert(note.noteId, {
      pricePerShare: 2.0, preMoneyValuation: 20000000, roundId: 'round_first', shareClassId: 'class_first'
    });

    await expect(ConvertibleNote.convert(note.noteId, {
      pricePerShare: 9.0, preMoneyValuation: 90000000, roundId: 'round_second', shareClassId: 'class_second'
    })).rejects.toThrow(/converted/i);

    // The first conversion's terms must be untouched.
    const stored = store.raw((r) => r.noteId === note.noteId);
    expect(stored.convertedToRoundId).toBe('round_first');
    expect(stored.shareClassId).toBe('class_first');
  });

  it('refuses a note in a non-outstanding terminal status', async () => {
    for (const status of ['repaid', 'defaulted', 'cancelled']) {
      // eslint-disable-next-line no-await-in-loop
      const note = await ConvertibleNote.create(baseNote({ status }));

      // eslint-disable-next-line no-await-in-loop
      await expect(ConvertibleNote.convert(note.noteId, {
        pricePerShare: 2.0, preMoneyValuation: 20000000, roundId: 'r', shareClassId: 'c'
      })).rejects.toThrow(new RegExp(status));

      const stored = store.raw((r) => r.noteId === note.noteId);
      expect(stored.status).toBe(status);
      expect(stored.convertedToRoundId).toBeFalsy();
    }
  });

  // --- Regression guards: the fix must not change what a single conversion records ---

  it('still records a single conversion with correct terms', async () => {
    const note = await ConvertibleNote.create(baseNote());

    const result = await ConvertibleNote.convert(note.noteId, {
      pricePerShare: 2.0,
      preMoneyValuation: 20000000,
      roundId: 'round_solo',
      shareClassId: 'class_solo',
      conversionDate: new Date('2026-01-01')
    });

    expect(result).toBeTruthy();

    const stored = store.raw((r) => r.noteId === note.noteId);
    expect(stored.status).toBe('converted');
    expect(stored.convertedToRoundId).toBe('round_solo');
    expect(stored.shareClassId).toBe('class_solo');
    expect(stored.sharesConverted).toBeGreaterThan(0);
    expect(stored.conversionPricePerShare).toBeGreaterThan(0);
    expect(typeof stored.wasCapHit).toBe('boolean');
    expect(typeof stored.wasDiscountApplied).toBe('boolean');
    expect(stored.accruedInterest).toBeGreaterThanOrEqual(0);
  });

  it('preserves the valuation-cap branch of the price calculation', async () => {
    // A $20M pre-money against an $8M cap must convert at the cap, so the
    // conversion price is cap-derived and wasCapHit is true. The fix must not
    // disturb which branch of calculateConversionPrice applies.
    const note = await ConvertibleNote.create(baseNote({ valuationCap: 8000000, discountRate: 0 }));

    await ConvertibleNote.convert(note.noteId, {
      pricePerShare: 2.0,
      preMoneyValuation: 20000000,
      roundId: 'round_cap',
      shareClassId: 'class_cap'
    });

    const stored = store.raw((r) => r.noteId === note.noteId);
    expect(stored.wasCapHit).toBe(true);
    expect(stored.conversionValuation).toBe(8000000);
    expect(stored.conversionPricePerShare).toBeLessThan(2.0);
  });

  it('preserves the discount branch of the price calculation', async () => {
    // No cap, 20% discount (decimal form): price is 80% of the round price and
    // the cap branch must not fire.
    const note = await ConvertibleNote.create(baseNote({ valuationCap: null, discountRate: 0.20 }));

    await ConvertibleNote.convert(note.noteId, {
      pricePerShare: 10.0,
      preMoneyValuation: 50000000,
      roundId: 'round_disc',
      shareClassId: 'class_disc'
    });

    const stored = store.raw((r) => r.noteId === note.noteId);
    expect(stored.wasCapHit).toBe(false);
    expect(stored.wasDiscountApplied).toBe(true);
    expect(stored.conversionPricePerShare).toBeCloseTo(8.0, 5);
  });

  it('still requires a price per share', async () => {
    const note = await ConvertibleNote.create(baseNote());

    await expect(ConvertibleNote.convert(note.noteId, {
      preMoneyValuation: 20000000, roundId: 'r', shareClassId: 'c'
    })).rejects.toThrow(/price per share/i);

    const stored = store.raw((r) => r.noteId === note.noteId);
    expect(stored.status).toBe('outstanding');
  });

  it('still reports a missing note', async () => {
    await expect(ConvertibleNote.convert('NOTE-does-not-exist', {
      pricePerShare: 2.0, preMoneyValuation: 20000000, roundId: 'r', shareClassId: 'c'
    })).rejects.toThrow(/not found/i);
  });

  /**
   * Was a characterisation test pinning a NEGATIVE conversion price for an
   * out-of-range `discountRate`. UPDATED by #1375 exactly as its own closing
   * instruction asked — "If a future change makes this throw or clamp
   * instead, this test should be UPDATED to assert that better behaviour, not
   * deleted."
   *
   * The original note was right on every count: schema `min`/`max` are
   * documentation only (#1189), so a caller writing the percentage form (20 —
   * the natural mistake, and the spelling `discount` uses) produced a 2000%
   * discount, a negative price, and negative `sharesConverted`: shares removed
   * from the cap table by a conversion.
   *
   * `calculateConversionPrice` now bounds the discount to
   * MAX_DISCOUNT_PERCENT and asserts a finite, strictly-positive price before
   * returning, so none of those outputs is reachable.
   *
   * It deliberately does NOT "infer the unit from magnitude" — the option this
   * note correctly flagged as a product decision about existing data.
   * Clamping makes the output safe without guessing that `20` meant `0.20`: a
   * clamped note converts at a steep but valid price, which is visibly wrong
   * and correctable, whereas a silently reinterpreted one looks right and is
   * unauditable. The unit-confusion question stays open; only the nonsense
   * output is closed.
   */
  it('an out-of-range discountRate is now REFUSED at write time (#1401)', async () => {
    // UPDATED for #1401, following this block's own standing instruction to
    // assert better behaviour rather than delete the case.
    //
    // #1375 clamped the OUTPUT so the value could no longer produce a negative
    // price. #1401 settled the cause: `discount` (percent) is canonical, and a
    // `discountRate` outside [0, 1] is refused by `create` — at the boundary,
    // where it is attributable to a caller and still correctable, instead of
    // being clamped to ~99.99% off and stored as a plausible-looking note.
    await expect(ConvertibleNote.create(baseNote({
      valuationCap: null,
      discountRate: 20 // percentage form, which this field does NOT take
    }))).rejects.toThrow(/discountRate/i);
  });

  it('still CLAMPS rather than throws for a row already stored (#1375)', async () => {
    // The read-time backstop is unchanged and still matters: #1401 guards the
    // write boundary, but a row that predates it must stay priceable. Refusing
    // to price an existing note would turn a bad write into an unreadable
    // record, which is worse than a visibly-steep price.
    //
    // Driven through calculateConversionPrice directly, bypassing create, which
    // is exactly the "row already in the table" case.
    const { conversionPrice } = ConvertibleNote.calculateConversionPrice(
      { discountRate: 20, principalAmount: 500000 },
      10.0,
      null
    );

    expect(conversionPrice).toBeGreaterThan(0);
    expect(Number.isFinite(conversionPrice)).toBe(true);
    // Clamped, NOT reinterpreted as 20% — at an inferred 20% the price would be
    // 8.0, so a price far below that proves the magnitude was not guessed.
    expect(conversionPrice).toBeLessThan(1.0);
  });
});
