'use strict';

/**
 * Row-type discrimination for the `financial_reports` table (#1675, #1613)
 *
 * FIVE models share this one physical table, discriminated by `documentType`:
 *
 * | model | stamp |
 * |---|---|
 * | `models/financialReport.js`   | `financial_report`    |
 * | `models/IncomeStatement.js`   | `income_statement`    |
 * | `models/BalanceSheet.js`      | `balance_sheet`       |
 * | `models/CashFlowStatement.js` | `cash_flow_statement` |
 * | `models/FinancialMetrics.js`  | `financial_metrics`   |
 *
 * ## Why a shared module rather than five local predicates
 *
 * Every other instance of this family (#1626 `stakeholders`, #1636
 * `audit_logs`/`companies`, #1649 `valuations`) is a TWO-model table, where a
 * local predicate keyed on the model's own id field is both correct and
 * self-evidently so. This table has five, and the correct predicate for each
 * is "mine, and not any of the other four" — which cannot be stated locally
 * without each model knowing all five stamps. Five copies of that list is five
 * chances for it to drift, on a table where drift means either a silent data
 * leak (too loose) or an availability outage (too strict).
 *
 * The stamps below are therefore the single source of truth, and each model's
 * own `create` is asserted against this list in
 * `tests/security/financialReportsSharedTableGuards.test.js`.
 *
 * ## Why the discrimination has to happen CLIENT-SIDE
 *
 * All five models already add `query.documentType = '<own stamp>'` to their
 * reads. That term does nothing: `documentType` lives in `row_data`, which
 * ZeroDB cannot filter (documented at `ZeroDBModel._scanPagesFor`). #1626
 * established this empirically for `stakeholders` and #1636 confirmed it again.
 * So the filter terms read as protection and are not, and the rows must be
 * filtered after they come back. The terms are KEPT in the queries
 * deliberately, as #1626 and `Migration` do: they are correct, and become
 * effective for free if ZeroDB ever gains `row_data` filtering.
 *
 * ## THE ASYMMETRY, which is the whole design decision here
 *
 * `documentType` equality looks like the obvious predicate for all five. It is
 * WRONG for one of them, and getting that wrong is an availability outage —
 * strictly worse than the bug being fixed (#1658, #1007).
 *
 * `controllers/v1/financialReportController.zerodb.js` only began stamping
 * `documentType` at `dbe9de01` (#1613). Every financial report the API wrote
 * before that commit carries NO `documentType` at all. #1613's own test calls
 * this out as "the quieter half" and warns that *"fixing only the read filter
 * would make every API-created report invisible to its own endpoints"* — the
 * same hazard, now on the write side too, where it is not invisibility but
 * permanent unmanageability.
 *
 * The other four have only ever been written by their own models, which have
 * stamped since the ZeroDB migration (`68644e3b`). Verified: no controller,
 * service, route or script requires them at all except
 * `scripts/migrate-financial-metrics.js`, which only reads. No legacy window.
 *
 * So:
 *   - `financial_report` OWNS the table's default shape. Its predicate accepts
 *     a MISSING `documentType` and refuses only positively-foreign values.
 *   - The other four require their own stamp EXACTLY.
 *
 * This is the `Company`/`ValuationPartner` lesson from #1398 — same family,
 * same table shape, opposite correct answers — on a five-way table.
 *
 * ## Why `financial_report`'s looseness does not reopen the hole
 *
 * An unstamped row is accepted by `financial_report` and refused by the other
 * four. That is exactly right: an unstamped row on this table IS a legacy
 * financial report, because nothing else ever wrote one unstamped. The
 * asymmetry is what keeps the five-way discrimination intact for legacy rows
 * instead of collapsing it to nothing.
 */

/** Every `documentType` value written to this table, by the model that writes it. */
const DOCUMENT_TYPES = Object.freeze({
    FINANCIAL_REPORT: 'financial_report',
    INCOME_STATEMENT: 'income_statement',
    BALANCE_SHEET: 'balance_sheet',
    CASH_FLOW_STATEMENT: 'cash_flow_statement',
    /**
     * NOTE the value. #1613's controller comment names this type
     * `FinancialMetrics`, but `models/FinancialMetrics.js:321` stamps
     * `'financial_metrics'`. A predicate written from the comment rather than
     * the stamp would refuse EVERY genuine metrics write — the outage shape
     * above. Read off the stamp, and pinned by test.
     */
    FINANCIAL_METRICS: 'financial_metrics'
});

const ALL_STAMPS = Object.freeze(Object.values(DOCUMENT_TYPES));

/**
 * How many rows to fetch when the caller wants the single newest/first row.
 *
 * A `limit: 1` ahead of an INERT `documentType` term is the worst combination
 * on this table: the one row the store returns may belong to a sibling model,
 * and filtering it away afterwards reports "none" for a company that has one —
 * turning a data leak into a data-availability bug, which is the trade this
 * fix exists to avoid making. `ZeroDBModel.findOne` already escalates its own
 * probe limit for exactly this reason once a guard is registered (`:1017`);
 * the named helpers that call `find` directly do not get that for free, so
 * they use this.
 *
 * Bounded rather than unlimited so no read here can become an unpaged table
 * scan. Five document types share the table, so a genuine row being pushed
 * past 25 colliding siblings under the SAME company-and-period filter is not a
 * shape this table produces.
 */
const PAGE_FOR_FILTERED_TOP = 25;

/**
 * The model that owns this table's default (unstamped) shape.
 *
 * Exactly one model may hold this, or an unstamped row would be claimed by two
 * models and the discrimination would be ambiguous.
 */
const DEFAULT_SHAPE_OWNER = DOCUMENT_TYPES.FINANCIAL_REPORT;

/**
 * Build the row-type predicate for one of the five models.
 *
 * @param {string} ownStamp - this model's own `documentType` value; must be one
 *   of `DOCUMENT_TYPES`, so a typo is a startup error rather than a silent
 *   predicate that refuses everything this model writes.
 * @returns {(row: any) => boolean} true when a read may return, or a write may
 *   target, this row.
 */
function makeRowTypePredicate(ownStamp) {
    if (!ALL_STAMPS.includes(ownStamp)) {
        throw new Error(
            `[financialReportsRowType] unknown documentType '${ownStamp}'. ` +
            `A model registering a stamp absent from DOCUMENT_TYPES would refuse ` +
            `every row it writes. Known: ${ALL_STAMPS.join(', ')}`
        );
    }

    const ownsDefaultShape = ownStamp === DEFAULT_SHAPE_OWNER;
    const foreignStamps = ALL_STAMPS.filter((s) => s !== ownStamp);

    return (row) => {
        /*
         * `Array.isArray` is not redundant with the `typeof` test: `typeof []`
         * is `'object'`, so an array would reach the stamp checks below, have
         * no `documentType`, and be CLAIMED by the default-shape owner as a
         * legacy row. Found by mutation-driven testing of this predicate, not
         * by reasoning about it. An array arriving here means a caller passed
         * a result set where a row was expected, and failing closed on that is
         * the only safe answer.
         */
        if (!row || typeof row !== 'object' || Array.isArray(row)) return false;

        const stamp = row.documentType;

        if (stamp === ownStamp) return true;

        // A positively-foreign stamp is refused by everyone, including the
        // default-shape owner. This is the only check that must never be
        // relaxed: it is what stops a financial-report delete destroying an
        // income statement.
        if (foreignStamps.includes(stamp)) return false;

        /*
         * No stamp, or an unrecognised one. Only the default-shape owner may
         * claim it, and only for a legacy row — which, on this table, is what
         * an unstamped row is.
         *
         * An UNRECOGNISED stamp (some future sixth type) is refused by
         * everyone, the default-shape owner included: claiming a type we do not
         * know about would be the leak this fix exists to close, and failing
         * closed on an unknown is recoverable where mis-claiming is not.
         */
        if (stamp === undefined || stamp === null || stamp === '') {
            return ownsDefaultShape;
        }

        return false;
    };
}

/**
 * Keep only this model's own rows from a read of the shared table.
 *
 * @param {(row: any) => boolean} predicate - from `makeRowTypePredicate`
 * @returns {(rows: any) => any[]}
 */
function makeRowFilter(predicate) {
    return (rows) => (Array.isArray(rows) ? rows.filter(predicate) : []);
}

module.exports = {
    DOCUMENT_TYPES,
    ALL_STAMPS,
    DEFAULT_SHAPE_OWNER,
    PAGE_FOR_FILTERED_TOP,
    makeRowTypePredicate,
    makeRowFilter
};
