'use strict';

/**
 * Issue #1661: the one place that answers "what id do I address this row by?"
 *
 * THE BUG THIS EXISTS TO PREVENT
 *
 * `databaseAdapter.create` never writes an `_id`, and unwraps its result as
 * `{ ...row_data, row_id }` (databaseAdapter.js:168-173). `adapter.findOne` is
 * the same, because the stored row has no `_id` to read back. Meanwhile
 * `findByIdAndUpdate`/`findByIdAndDelete` THROW on a falsy id
 * (databaseAdapter.js:412-414) — correctly and deliberately, because #818 was a
 * real data-loss incident in which a null id reached a ZeroDB filter and
 * matched every row in the table.
 *
 * So `findByIdAndUpdate('Model', doc._id, …)` on an adapter-created row throws,
 * and it throws AFTER the preceding insert has already landed: a partial write
 * that reports failure. Measured consequences before this fix:
 *
 *   - every upload of a SECOND or later document version created the version
 *     row, then answered HTTP 400 and never wrote the `nextVersion` link
 *   - integration install left an `InstalledIntegration` row and reported
 *     failure; uninstall could not delete anything at all
 *
 * WHY A SHARED HELPER RATHER THAN N EDITS
 *
 * This bug class has now been fixed FOUR times, one subsystem at a time —
 * #818 (ShareClass), #1618 (Investor: "was `investor._id`, which is ALWAYS
 * undefined on a ZeroDB row"), #1629 (billing, which introduced a local
 * `billingRowKey` and reasoned explicitly that one resolver used once out of
 * twelve "is precisely the #984/#1148 drift this codebase keeps paying for"),
 * and now this one. That reasoning was right and it generalises: at the time of
 * writing there were three separate local copies of this expression
 * (services/billingService.js:73, utils/spvPaymentReference.js:48, and a
 * comment in services/zerodbRowUnwrap.js:120) and no shared one, which is how
 * a fifth instance gets written.
 *
 * KEY ORDER, AND WHY
 *
 * `row_id` first: it is the real ZeroDB column and the key `_resolveById` tries
 * first. `_id` next, because MODEL-created rows (ZeroDBModel.create) do carry
 * one — this must keep working for them. Then `id`, then any business id the
 * caller may be holding, since the API hands those out and a caller resolving
 * by one should still work (#964).
 *
 * `??` rather than `||` throughout: a legitimate id of `0` or `''` should not
 * fall through to a different key. That falsy slip is how this bug class
 * survives its own fix — the same trap #1234 and #1216 hit in this codebase.
 *
 * Returns `undefined` when there is genuinely no usable key, which is the
 * honest answer: the adapter's own `!id` guard then refuses the write rather
 * than letting a null filter match every row. Callers must NOT paper over that
 * with a fallback of their own.
 *
 * @param {Object} row - a row from databaseAdapter, or a model document
 * @param {string[]} [businessIdFields] - extra business-id field names to try,
 *   in order, after the generic keys (e.g. ['invoiceId', 'subscriptionId'])
 * @returns {string|undefined} the id to address this row by
 */
const rowKey = (row, businessIdFields = []) => {
  if (!row || typeof row !== 'object') return undefined;

  const generic = [row.row_id, row._id, row.id];
  for (const candidate of generic) {
    if (candidate !== undefined && candidate !== null && candidate !== '') return candidate;
  }

  for (const field of businessIdFields) {
    const candidate = row[field];
    if (candidate !== undefined && candidate !== null && candidate !== '') return candidate;
  }

  return undefined;
};

module.exports = { rowKey };
