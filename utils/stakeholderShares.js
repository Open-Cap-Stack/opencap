'use strict';

const { numericField } = require('./numericField');

/**
 * Issue #1942: the one place that answers "how many shares does this
 * stakeholder row hold?"
 *
 * WHY THIS IS SHARED RATHER THAN A THIRD PRIVATE COPY
 *
 * The alias knowledge below already existed in two places when #1942 was
 * found, and a third reader had meanwhile invented its own field name that
 * never existed at all:
 *
 *   controllers/exportController.js:59  a private SHARE_FIELD_ALIASES +
 *                                       sharesFrom(), neither exported
 *   controllers/stakeholderController.js:53  reads totalGrantedShares and
 *                                       re-exposes it as sharesHeld/shares/
 *                                       sharesOwned for the frontend
 *   services/advancedAnalyticsService.js     read `equityHoldings` in SEVEN
 *                                       places — a name NO schema declares and
 *                                       NO write path sets, so every analytic
 *                                       it fed was structurally 0 (#1942)
 *
 * That is the exact drift shape `utils/numericField.js` documents paying for
 * three times over, and the case `utils/rowKey.js` (#1661) makes for itself.
 * The analytics service did not merely copy the logic wrongly — it did not know
 * the logic existed, and invented a plausible-sounding field instead. A shared
 * helper is the only version of this that a fourth reader can find.
 *
 * THE UNIT IS SHARES, AND ONLY SHARES
 *
 * `totalGrantedShares` is a share COUNT. #1942's underlying defect was one
 * field being read as a count in one place (`holdings / totalEquity`) and as a
 * percentage in another (`holdings > 80`), so one of the two was wrong by
 * construction. This helper therefore returns a count and nothing else;
 * `ownershipPercentage` below is the explicit, separate conversion for callers
 * that mean a percentage. Do not add a "percent mode" to `sharesHeld`.
 *
 * PRESENCE IS DECIDED BEFORE COERCION, which is why this is not a one-liner.
 * Taken verbatim from exportController's reasoning, because it is right: a
 * legitimately stored 0 must NOT fall through to the next alias, since on a cap
 * table "holds zero shares" and "field absent" are different facts. And the
 * coercion uses the explicit-`undefined` fallback so a non-numeric value is
 * treated as absent rather than silently becoming 0 — `numericField(x, 0)`
 * would collapse the distinction this function exists to preserve.
 */

/**
 * Declared name FIRST, so the authoritative field always wins over a legacy
 * spelling. The legacy names are real rows in this store (#1189: the base model
 * never enforces declared schema, so older rows genuinely carry them), which is
 * why they are read at all — but a row carrying both must answer with the
 * declared one.
 */
const GRANTED_SHARE_ALIASES = Object.freeze([
  'totalGrantedShares',
  'sharesHeld',
  'currentSharesHeld',
  'shares',
]);

/**
 * Shares held by one stakeholder row.
 *
 * @param {Object} row - a stakeholder row as stored
 * @returns {number} a finite share count; 0 when no alias carries one
 */
function sharesHeld(row) {
  if (row == null || typeof row !== 'object') return 0;

  for (const key of GRANTED_SHARE_ALIASES) {
    const raw = row[key];
    // Absent or blank: try the next alias. A stored 0 is NOT absent and stops
    // here, by design.
    if (raw === undefined || raw === null || raw === '') continue;

    // #1220: ZeroDB returns numerics as STRINGS for real rows, so this must
    // coerce — `'500000' > '2000000'` is true lexicographically, and
    // `'1000000' + '4000000'` concatenates.
    const n = numericField(raw, undefined);
    if (n !== undefined) return n;
  }

  return 0;
}

/**
 * Total shares across a set of stakeholder rows.
 *
 * Exists so callers cannot reintroduce `rows.reduce((s, r) => s + r.field, 0)`,
 * which is the #1784/#1811 concatenation bug when the field is a string.
 *
 * @param {Array<Object>} rows
 * @returns {number}
 */
function totalShares(rows) {
  if (!Array.isArray(rows)) return 0;
  return rows.reduce((sum, row) => sum + sharesHeld(row), 0);
}

/**
 * One row's ownership as a PERCENTAGE of the supplied total.
 *
 * The explicit conversion that keeps #1942's unit mismatch from recurring: a
 * caller that means "does this holder exceed 80%" must come through here rather
 * than comparing a share count against 80.
 *
 * @param {Object} row
 * @param {number} total - total shares, normally from `totalShares(rows)`
 * @returns {number} 0..100; 0 when the total is 0, so a company with no granted
 *   shares reports 0% rather than NaN or Infinity.
 */
function ownershipPercentage(row, total) {
  const denominator = numericField(total);
  if (!(denominator > 0)) return 0;
  return (sharesHeld(row) / denominator) * 100;
}

module.exports = {
  GRANTED_SHARE_ALIASES,
  sharesHeld,
  totalShares,
  ownershipPercentage,
};
