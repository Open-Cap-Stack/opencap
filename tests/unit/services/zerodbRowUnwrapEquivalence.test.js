/**
 * Issue #1451 — finish #1326's sweep: the remaining hand-rolled unwrap copies
 * each `.map(...)` into a NEW array, so #1082's non-enumerable `queryFailed`
 * marker is discarded and a missing table reads as "no rows".
 *
 * ## The trap this file exists to avoid
 *
 * The issue warns that this looks mechanical and is not, because #1326 already
 * produced the evidence: three of its six converted copies had subtly
 * DIFFERENT id-fallback chains, and one (`messageController`) deliberately
 * inverts the preference. A first attempt that checked only `row_data[field]`
 * left `_id` undefined — a silent API response-shape change caught only by
 * diffing the two implementations on that exact input.
 *
 * So these are EQUIVALENCE tests, not behaviour tests. Each case runs the
 * ORIGINAL hand-rolled expression and the shared helper against the same input
 * and asserts they agree, on:
 *
 *   - a row WITH row_id
 *   - a row WITHOUT row_id (only row_data.id) — the case that caught #1326
 *   - a row with neither
 *   - a non-row_data passthrough item
 *   - a marked-failure result (where the helper must DIFFER, by preserving
 *     the marker the original dropped — that is the fix)
 *
 * ## What inspection of the nine sites actually found
 *
 * The issue predicted the four clerk and clerky files "look identical to each
 * other — verify, don't assume". They are TWO pairs, not one group:
 *
 *   clerkWebhookController, clerkyWebhookController
 *       { ...row_data, id: row_id || row_data.id }          -> idFields ['id']
 *   clerkIntegrationController, clerkyIntegrationController
 *       { ...row_data, _rowId: row_id }                     -> NOT expressible
 *       via idFields; `_rowId` is a field the helper does not emit, and the
 *       helper always adds `row_id`, which these do not. Converting them would
 *       change their response shape, so they are handled separately below.
 *
 *   agentOnboardingRoutes, investorPortalController
 *       { ...row_data, id: row_data.id || row_id }           -> PREFERS
 *       row_data, i.e. preferRowDataId: true. The opposite of the clerk pair,
 *       and the distinction the issue flagged as easy to miss.
 *
 *   documentController, DocumentFolder
 *       id:  row_id || row_data.id
 *       _id: row_id || row_data._id || row_data.id           -> idFields
 *       ['id','_id'], default preference. Matches the helper's documented
 *       chain exactly.
 */
process.env.SKIP_DB_SETUP = 'true';

const { unwrapRows } = require('../../../services/zerodbRowUnwrap');

/** Mark an array the way #1082 marks a failed query: non-enumerably. */
const markFailed = (rows, tableName) => {
  for (const [k, v] of [['queryFailed', true], ['error', 'TABLE_NOT_FOUND'], ['tableName', tableName]]) {
    Object.defineProperty(rows, k, { value: v, enumerable: false, writable: true, configurable: true });
  }
  return rows;
};

/** The five input shapes that distinguish the id-fallback chains. */
const INPUTS = {
  withRowId: [{ row_id: 'R1', row_data: { id: 'A1', _id: 'M1', name: 'with' } }],
  // The case that caught #1326: no row_id, only an application-level id.
  withoutRowId: [{ row_data: { id: 'A2', name: 'no-row-id' } }],
  // No row_id and no `id` either — only `_id`.
  onlyUnderscoreId: [{ row_data: { _id: 'M3', name: 'only-_id' } }],
  neither: [{ row_data: { name: 'bare' } }],
  passthrough: [{ notARow: true }]
};

const wrap = (rows) => ({ data: rows });

describe('Issue #1451: helper must match each hand-rolled unwrap exactly', () => {
  describe('documentController / DocumentFolder shape: idFields [id,_id], row_id first', () => {
    // The original expression, copied verbatim from both files.
    const original = (result) => {
      const rawData = result.data || result.rows || result || [];
      return rawData.map((item) => (item.row_data ? {
        ...item.row_data,
        id: item.row_id || item.row_data.id,
        _id: item.row_id || item.row_data._id || item.row_data.id,
        row_id: item.row_id
      } : item));
    };
    const viaHelper = (result) => unwrapRows(result, 'documents', { idFields: ['id', '_id'] });

    Object.entries(INPUTS).forEach(([name, rows]) => {
      it(`agrees on ${name}`, () => {
        expect(viaHelper(wrap(rows))).toEqual(original(wrap(rows)));
      });
    });

    it('specifically: a row with no row_id still gets _id from row_data.id', () => {
      // This is the exact regression #1326 hit. Asserted on the VALUE, not
      // just on equivalence, so it cannot pass by both sides being undefined.
      const [row] = viaHelper(wrap(INPUTS.withoutRowId));
      expect(row._id).toBe('A2');
      expect(row.id).toBe('A2');
    });

    it('prefers _id over id when filling _id', () => {
      const [row] = viaHelper(wrap(INPUTS.onlyUnderscoreId));
      expect(row._id).toBe('M3');
    });
  });

  describe('agentOnboardingRoutes / investorPortalController shape: prefers row_data.id', () => {
    // `{ ...row_data, id: row_data.id || row_id }` — the INVERTED preference.
    const original = (result) => {
      const rawData = result.data || result || [];
      return rawData.map((item) => (item.row_data
        ? { ...item.row_data, id: item.row_data.id || item.row_id }
        : item));
    };
    const viaHelper = (result) => unwrapRows(result, 'agent_onboarding', {
      idFields: ['id'], preferRowDataId: true
    });

    it('agrees on a row WITH row_id — row_data.id must win', () => {
      const viaH = viaHelper(wrap(INPUTS.withRowId));
      const orig = original(wrap(INPUTS.withRowId));
      // The distinguishing case: row_id is 'R1' but row_data.id is 'A1'.
      expect(orig[0].id).toBe('A1');
      expect(viaH[0].id).toBe('A1');
    });

    it('falls back to row_id when row_data has no id', () => {
      const rows = [{ row_id: 'R9', row_data: { name: 'x' } }];
      expect(viaHelper(wrap(rows))[0].id).toBe('R9');
      expect(original(wrap(rows))[0].id).toBe('R9');
    });

    it('would be WRONG with the default preference — pins the distinction', () => {
      // Guards against someone "simplifying" these two onto the default.
      const wrongWay = unwrapRows(wrap(INPUTS.withRowId), 't', { idFields: ['id'] });
      expect(wrongWay[0].id).toBe('R1');
      expect(wrongWay[0].id).not.toBe(original(wrap(INPUTS.withRowId))[0].id);
    });
  });

  describe('clerkWebhookController / clerkyWebhookController shape: idFields [id], row_id first', () => {
    const original = (result) => {
      const rawData = result.data || result || [];
      return rawData.map((item) => (item.row_data
        ? { ...item.row_data, id: item.row_id || item.row_data.id }
        : item));
    };
    const viaHelper = (result) => unwrapRows(result, 'clerk', { idFields: ['id'] });

    it('agrees on id for a row WITH row_id', () => {
      expect(viaHelper(wrap(INPUTS.withRowId))[0].id)
        .toBe(original(wrap(INPUTS.withRowId))[0].id);
    });

    it('agrees on id for a row WITHOUT row_id', () => {
      expect(viaHelper(wrap(INPUTS.withoutRowId))[0].id)
        .toBe(original(wrap(INPUTS.withoutRowId))[0].id);
    });

    it('differs only by also adding row_id, which is additive', () => {
      // The helper always sets row_id; these originals did not. Documented as
      // an intentional, additive difference rather than hidden — a new field
      // cannot break a reader that never looked for it.
      const [viaH] = viaHelper(wrap(INPUTS.withRowId));
      const [orig] = original(wrap(INPUTS.withRowId));
      expect(viaH).toMatchObject(orig);
      expect(viaH.row_id).toBe('R1');
      expect(orig.row_id).toBeUndefined();
    });
  });

  describe('the marker — the whole point of the sweep', () => {
    const originalDropsMarker = (result) => {
      const rawData = result.data || result || [];
      return rawData.map((item) => (item.row_data ? { ...item.row_data } : item));
    };

    it('the hand-rolled map DISCARDS the failure marker', () => {
      const failed = markFailed([], 'missing_table');
      const out = originalDropsMarker({ data: failed });
      // This is #1082's failure mode: a missing table reads as "no rows".
      expect(out.queryFailed).toBeUndefined();
      expect(out).toHaveLength(0);
    });

    it('the helper PRESERVES it through the transformation', () => {
      const failed = markFailed([], 'missing_table');
      const out = unwrapRows({ data: failed }, 'missing_table', { idFields: ['id'] });
      expect(out.queryFailed).toBe(true);
      expect(out.error).toBe('TABLE_NOT_FOUND');
      expect(out.tableName).toBe('missing_table');
    });

    it('preserves a marker on the WRAPPER as well as on the array (#979)', () => {
      // queryTable marks a bare array; _applyReadExactMatch can mark the
      // { data, total } wrapper. Checking only one silently misses the other.
      const result = { data: [], total: 0 };
      Object.defineProperty(result, 'queryFailed', { value: true, enumerable: false });
      Object.defineProperty(result, 'error', { value: 'TABLE_NOT_FOUND', enumerable: false });
      const out = unwrapRows(result, 'wrapper_marked', { idFields: ['id'] });
      expect(out.queryFailed).toBe(true);
    });

    it('leaves a SUCCESSFUL empty result unmarked', () => {
      // A genuinely empty table must not look like a failure, or every caller
      // that now checks the marker starts throwing on normal emptiness.
      const out = unwrapRows({ data: [], total: 0 }, 'empty_table', { idFields: ['id'] });
      expect(out).toHaveLength(0);
      expect(out.queryFailed).toBeUndefined();
    });
  });

  describe('_rowId sites are deliberately NOT converted', () => {
    it('the helper cannot reproduce the _rowId shape', () => {
      // clerkIntegrationController / clerkyIntegrationController emit
      // `{ ...row_data, _rowId: row_id }` — a field the helper does not emit,
      // and they do NOT emit `row_id`. Converting them would change their
      // response shape, so they stay hand-rolled and are listed in the issue
      // follow-up instead. Pinned so nobody "finishes" the sweep by changing
      // an API contract.
      const [viaH] = unwrapRows(wrap(INPUTS.withRowId), 't', { idFields: ['id'] });
      expect(viaH._rowId).toBeUndefined();
    });
  });
});
