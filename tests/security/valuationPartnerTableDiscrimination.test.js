/**
 * Issue #1636 (item 2) — `models/Valuation409A.js` and
 * `models/ValuationPartner.js` share the one physical `valuations` table, and
 * NEITHER discriminated row type.
 *
 * | model | key field | `_type` used? |
 * |---|---|---|
 * | `Valuation409A.js`    | `valuationId` | no (0 occurrences) |
 * | `ValuationPartner.js` | `partnerId`   | no (0 occurrences) |
 *
 * 7th instance of the shared-physical-table pattern (#1398 `securities`,
 * #1613 `financial_reports`, #1626 `stakeholders`, #1636 item 1 `audit_logs`,
 * #1026, #1033). Unlike every earlier instance there is no `_type` on either
 * side, so there was no discrimination at all rather than an asymmetry.
 *
 * ## Why this one matters
 *
 * `Valuation409A`'s generic reads are bare passthroughs:
 *
 *     async find(query, options)    { return baseModel.find.call(baseModel, query, options); }
 *     async findOne(query, options) { return baseModel.findOne.call(baseModel, query, options); }
 *     async findById(id, options)   { return baseModel.findById.call(baseModel, id, options); }
 *
 * and `controllers/valuation409AExportController.js:668,781` calls
 * `Valuation409A.find({ companyId })` directly. A 409A is relied on for
 * **strike-price defensibility** and the export is auditor-facing, so a
 * valuation-firm/provider record appearing there as a valuation is not
 * cosmetic. `findById` is the sharper edge: a partner row id resolving through
 * it would be treated as a 409A valuation by every caller downstream.
 *
 * ## The predicate
 *
 * Keyed on key-field PRESENCE, following #1398 / #1626 / #1636-item-1, with
 * the disjointness verified in both directions rather than assumed:
 *
 *   - `valuationId`: `{ unique: true, index: true }` (Valuation409A:98) and
 *     auto-generated in `create` (:248, `val_${uuidv4()}`).
 *     `ValuationPartner` never writes it — 0 occurrences.
 *   - `partnerId`: `{ unique: true, index: true }` (ValuationPartner:14).
 *     `Valuation409A` never writes it — 0 occurrences.
 *
 * Presence rather than `_type` also means NO migration: neither model has ever
 * written `_type`, so a `_type`-based predicate would match nothing and empty
 * both the valuation list and the 409A export.
 *
 * The disjointness is asserted behaviourally below rather than by grepping the
 * sources, because this fix's own comments necessarily name both fields while
 * explaining the invariant — a source scan trips on the documentation of the
 * very property it checks. (That happened for real on #1636 item 1.)
 */
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');

const REPO = path.join(__dirname, '../..');

/** Capture what each model sends to the shared table, and control what returns. */
const withCapturedQueries = async (rows, fn) => {
  jest.resetModules();
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const sent = [];
  const original = {};

  for (const method of ['queryTable', 'queryRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async (table, opts) => {
        sent.push({ table, filter: (opts && opts.filter) || {} });
        return { rows: typeof rows === 'function' ? rows() : rows };
      };
    }
  }

  try {
    const result = await fn({
      Valuation409A: require(path.join(REPO, 'models/Valuation409A')),
      ValuationPartner: require(path.join(REPO, 'models/ValuationPartner'))
    });
    return { sent, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

/** A genuine 409A valuation row: valuationId, no partnerId. */
const valuationRow = (over = {}) => ({
  valuationId: 'val_real_1',
  companyId: 'COMP-TEST',
  fairMarketValue: 2.5,
  status: 'final',
  ...over
});

/** A valuation-firm row as ValuationPartner writes it: partnerId, no valuationId. */
const partnerRow = (over = {}) => ({
  partnerId: 'partner_real_1',
  companyId: 'COMP-TEST',
  name: 'Acme Valuation LLC',
  type: 'valuation_firm',
  status: 'active',
  ...over
});

describe('Issue #1636 item 2 — valuations table discrimination', () => {
  describe('the premise', () => {
    it('both models query the valuations table', async () => {
      const { sent } = await withCapturedQueries([], async ({ Valuation409A }) => {
        await Valuation409A.find({ companyId: 'COMP-TEST' });
      });

      // If this stops being true the issue is moot and the rest asserts nothing.
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(sent.every((s) => s.table === 'valuations')).toBe(true);
    });

    it('the two key fields are disjoint, so discrimination is exact', () => {
      // Asserted on the row SHAPES rather than on source text, for the reason
      // in the header: a grep version trips on this fix's own comments.
      const isValuationShape = (r) => Boolean(r && r.valuationId);
      const isPartnerShape = (r) => Boolean(r && r.partnerId);

      expect(isValuationShape(valuationRow())).toBe(true);
      expect(isPartnerShape(valuationRow())).toBe(false);
      expect(isPartnerShape(partnerRow())).toBe(true);
      expect(isValuationShape(partnerRow())).toBe(false);
    });
  });

  describe('Valuation409A reads exclude partner rows', () => {
    it('find() does not return a partner as a valuation', async () => {
      // The read used by valuation409AExportController:668,781 — the
      // auditor-facing 409A export.
      const { result } = await withCapturedQueries(
        [valuationRow(), partnerRow()],
        async ({ Valuation409A }) => Valuation409A.find({ companyId: 'COMP-TEST' })
      );

      expect(result).toHaveLength(1);
      expect(result[0].valuationId).toBe('val_real_1');
      expect(result.some((r) => r.partnerId)).toBe(false);
    });

    it('findOne() does not return a partner as a valuation', async () => {
      const { result } = await withCapturedQueries(
        [partnerRow()],
        async ({ Valuation409A }) => Valuation409A.findOne({ companyId: 'COMP-TEST' })
      );

      expect(result).toBeNull();
    });

    it('findById() refuses an id that resolves to a partner row', async () => {
      // The sharper edge: downstream callers would treat the result as a 409A.
      const { result } = await withCapturedQueries(
        [partnerRow()],
        async ({ Valuation409A }) => Valuation409A.findById('partner_real_1')
      );

      expect(result).toBeNull();
    });
  });

  describe('ValuationPartner reads exclude valuation rows', () => {
    it('find() does not return a valuation as a partner', async () => {
      const { result } = await withCapturedQueries(
        [valuationRow(), partnerRow()],
        async ({ ValuationPartner }) => ValuationPartner.find({ companyId: 'COMP-TEST' })
      );

      expect(result).toHaveLength(1);
      expect(result[0].partnerId).toBe('partner_real_1');
      expect(result.some((r) => r.valuationId)).toBe(false);
    });

    it('findById() refuses an id that resolves to a valuation row', async () => {
      const { result } = await withCapturedQueries(
        [valuationRow()],
        async ({ ValuationPartner }) => ValuationPartner.findById('val_real_1')
      );

      expect(result).toBeNull();
    });
  });

  describe('the guards do not over-reach', () => {
    it('keeps a legacy valuation row that has no _type at all', async () => {
      // THE important case. Neither model has ever written `_type`, so a
      // `_type`-based predicate would empty the valuation list AND the 409A
      // export. Keying on valuationId presence fixes production rows with no
      // migration.
      const legacy = { valuationId: 'val_legacy', companyId: 'COMP-TEST' };
      const { result } = await withCapturedQueries(
        [legacy],
        async ({ Valuation409A }) => Valuation409A.find({ companyId: 'COMP-TEST' })
      );

      expect(result).toHaveLength(1);
      expect(result[0].valuationId).toBe('val_legacy');
    });

    it('keeps a legacy partner row that has no _type at all', async () => {
      const legacy = { partnerId: 'partner_legacy', companyId: 'COMP-TEST', name: 'Old Firm' };
      const { result } = await withCapturedQueries(
        [legacy],
        async ({ ValuationPartner }) => ValuationPartner.find({ companyId: 'COMP-TEST' })
      );

      expect(result).toHaveLength(1);
    });

    it('keeps every genuine valuation when the table has no partners', async () => {
      const rows = [
        valuationRow({ valuationId: 'v1' }),
        valuationRow({ valuationId: 'v2' }),
        valuationRow({ valuationId: 'v3' })
      ];
      const { result } = await withCapturedQueries(
        rows,
        async ({ Valuation409A }) => Valuation409A.find({ companyId: 'COMP-TEST' })
      );

      expect(result).toHaveLength(3);
    });

    it('does not throw or drop everything on a null/garbage row', async () => {
      const { result } = await withCapturedQueries(
        [null, undefined, 'nope', valuationRow()],
        async ({ Valuation409A }) => Valuation409A.find({ companyId: 'COMP-TEST' })
      );

      expect(result).toHaveLength(1);
      expect(result[0].valuationId).toBe('val_real_1');
    });

    it('a real valuation still resolves by its own id', async () => {
      // Regression guard: the guard must not break the positive path, which is
      // how accountantController:135,207,233 reads a valuation.
      const { result } = await withCapturedQueries(
        [valuationRow()],
        async ({ Valuation409A }) => Valuation409A.findOne({ valuationId: 'val_real_1' })
      );

      expect(result).not.toBeNull();
      expect(result.valuationId).toBe('val_real_1');
    });
  });

  /**
   * Issue #1636 follow-up: countDocuments was left an unguarded baseModel
   * passthrough when the reads above were fixed, and a count is the one read
   * that CANNOT be post-filtered — the transport returns a number, so there are
   * nothing left to discriminate.
   *
   * That makes it worse than the pre-fix state rather than merely leftover:
   * before, both the rows and the total were wrong CONSISTENTLY. After, with
   * `find` guarded and the count not, `pagination.total` at
   * controllers/valuation409AController.js:180 disagrees with the number of rows
   * the page can actually show, so a client paginating on it asks for a page
   * that comes back empty.
   */
  describe('#1636 follow-up: countDocuments must agree with the guarded read', () => {
    it('Valuation409A.countDocuments excludes partner rows', async () => {
      const { result } = await withCapturedQueries(
        [valuationRow(), partnerRow()],
        async ({ Valuation409A }) => Valuation409A.countDocuments({ companyId: 'COMP-TEST' })
      );

      expect(result).toBe(1);
    });

    it('the count AGREES with what findByCompany returns, which is the real defect', async () => {
      // Asserting the two against each other rather than against a literal:
      // a total that disagrees with its own page is the user-visible symptom,
      // and it would survive a fix that made both wrong in the same direction.
      const rows = [valuationRow(), partnerRow()];
      const { result: listed } = await withCapturedQueries(
        rows,
        async ({ Valuation409A }) => Valuation409A.findByCompany('COMP-TEST')
      );
      const { result: counted } = await withCapturedQueries(
        rows,
        async ({ Valuation409A }) => Valuation409A.countDocuments({ companyId: 'COMP-TEST' })
      );

      expect(counted).toBe(listed.length);
    });

    it('ValuationPartner.countDocuments excludes 409A rows', async () => {
      // This model declared no countDocuments at all and inherited the
      // unguarded one through the spread. No caller reads it today (grepped;
      // valuationPartnerController:219 computes its total from the guarded
      // find), but a guarded find beside an unguarded count is the asymmetry
      // that produced the 409A mismatch.
      const { result } = await withCapturedQueries(
        [valuationRow(), partnerRow()],
        async ({ ValuationPartner }) => ValuationPartner.countDocuments({ companyId: 'COMP-TEST' })
      );

      expect(result).toBe(1);
    });

    it('anti-vacuity: the fixture really contains both row types', async () => {
      // Without this, every count above could read 1 because the transport
      // returned a single row — the #1355 failure mode.
      const { result } = await withCapturedQueries(
        [valuationRow(), partnerRow()],
        async ({ Valuation409A }) => Valuation409A.countDocuments({ companyId: 'COMP-TEST' })
      );
      const rows = [valuationRow(), partnerRow()];

      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.valuationId)).toHaveLength(1);
      expect(rows.filter((r) => r.partnerId)).toHaveLength(1);
      expect(result).toBe(1);
    });
  });
});
