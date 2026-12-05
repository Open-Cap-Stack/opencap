/**
 * Issue #1064 part 2: refuse to delete a stakeholder while live equity still
 * points at them.
 *
 * WHAT THIS PREVENTS, CONCRETELY
 *
 * #1064 reports equity grant `GRANT-MQ0ERXAR-4ABE6A70` — 25,000 shares, status
 * active, still vesting — whose `employeeId` resolves to no stakeholder the
 * cap table can see. The grant is live equity with no owner: the person it
 * belongs to cannot see it on their equity page, it counts toward nobody's
 * ownership, and it is invisible to every by-stakeholder report, while
 * continuing to vest.
 *
 * `DELETE /api/v1/stakeholders/:id` is how that state is created. The handler
 * deletes the row and never looks at what referenced it, so a single delete
 * silently orphans every grant, vesting schedule, security, exercise request
 * and tender submission belonging to that person.
 *
 * WHY REFUSE RATHER THAN CASCADE
 *
 * Cascading would delete a person's equity grants because their stakeholder
 * record was removed. That destroys cap-table history — the record that someone
 * was granted 25,000 shares is not a detail of their contact card, it is the
 * company's own issuance history, and it is what a 409A valuation, a waterfall
 * and an OCF export are computed from. A refusal is visible and reversible; a
 * cascade is neither, and an operator who meant to tidy a duplicate contact
 * would have silently rewritten the cap table.
 *
 * So this blocks, names what is in the way, and leaves the operator to detach
 * or reassign the equity first. That is the same judgement #1429 made for the
 * audit: it reports and never repairs.
 *
 * WHY THE EDGE LIST IS IMPORTED, NOT RETYPED
 *
 * `STAKEHOLDER_REFERENCES` already exists in `scripts/data-integrity-validator.js`
 * (#1429) as the definition of what references a stakeholder. A second copy
 * here would drift the first time an edge is added to one and not the other —
 * this repo's #984 failure mode, and the reason a local reimplementation of a
 * shared rule is never the right call even when the values currently agree.
 *
 * The audit that FINDS orphans and the guard that PREVENTS them must agree
 * about what an edge is, or the guard will permit exactly the orphans the audit
 * then reports.
 *
 * THE FILTERED-VIEW TRAP, IN BOTH DIRECTIONS
 *
 * #1429's comment records that `/stakeholders` hides `role: 'investor'` rows by
 * default, so auditing through that filtered view would report thousands of
 * false orphans against ~13K bulk-imported investor rows.
 *
 * The mirror hazard applies here and is worse. This guard asks "does anything
 * reference this person?" — if that question were asked through a filter, a
 * referencing row the filter excluded would read as absent and the delete would
 * be ALLOWED, creating the orphan the guard exists to stop. A false negative
 * here is a silent data loss, where a false positive is only an inconvenient
 * refusal. So the referencing tables are read with the stakeholder-id filter
 * and nothing else.
 *
 * A FAILED READ IS NOT "NO REFERENCES"
 *
 * The whole #1082/#1326 family of bugs in this codebase comes from a failed
 * query being indistinguishable from an empty one. Applied here that mistake
 * deletes data: a table that 404s, a credential that 401s, or a fallback store
 * answering from memory would all report "nothing references this" and the
 * delete would proceed.
 *
 * So this fails CLOSED. A read that did not genuinely succeed blocks the
 * delete, with the reason reported. Refusing a legitimate delete during an
 * outage is recoverable; permitting an orphaning one is not.
 */

const zerodbService = require('./zerodbService');
const { STAKEHOLDER_REFERENCES } = require('../scripts/data-integrity-validator');

/**
 * Every id spelling a referencing row might legitimately hold for this person.
 *
 * #1064's own diagnosis turned on this: the reported grant's `employeeId` is
 * the stakeholder's `row_id`, not its `stakeholderId`, and the issue was first
 * misdiagnosed as a dangling reference precisely because only one spelling was
 * checked. A guard that checked a single spelling would permit a delete that
 * orphans rows pointing at the other two.
 *
 * @param {Object} stakeholder - the resolved stakeholder row
 * @returns {string[]} distinct, non-empty id values
 */
const stakeholderIdSpellings = (stakeholder) => {
  if (!stakeholder || typeof stakeholder !== 'object') return [];
  const candidates = [stakeholder.row_id, stakeholder._id, stakeholder.stakeholderId];
  const seen = new Set();
  for (const value of candidates) {
    if (typeof value === 'string' && value !== '') seen.add(value);
    else if (typeof value === 'number') seen.add(String(value));
  }
  return [...seen];
};

/**
 * Rows returned by `queryTable` arrive either already flat or wrapped as
 * `{ row_id, row_data }`. Both shapes occur (see zerodbRowUnwrap), and reading
 * only one of them is how #1429's original audit built `referencedIds` entirely
 * out of `undefined` and reported a clean bill of health over broken data.
 */
const toRecords = (result) => {
  const raw = Array.isArray(result) ? result : (result?.data || []);
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => (item && item.row_data
    ? { ...item.row_data, row_id: item.row_id }
    : item));
};

/**
 * The business id a table uses, so a refusal names records the way the API and
 * the UI do rather than handing back an internal key nobody can search for.
 */
const businessIdOf = (record) => record?.grantId
  || record?.scheduleId
  || record?.securityId
  || record?.requestId
  || record?.submissionId
  || record?.row_id
  || record?._id
  || null;

/**
 * Issue #2185: statuses that mean "this equity's effect is already reversed" —
 * the grant/schedule no longer counts toward ownership, no longer vests, and
 * does not feed a 409A / waterfall / OCF export. A reference whose only rows
 * are terminal is not LIVE equity, so it must not permanently wedge a delete.
 *
 * Deliberately a closed allow-list of KNOWN-terminal values. Anything else —
 * including a missing or unrecognised status — is treated as live and still
 * blocks, matching the fail-closed stance of the rest of this guard: an
 * inconvenient refusal is recoverable, an orphaning delete is not.
 *
 * This filter is applied ONLY in the delete guard, never in the shared
 * STAKEHOLDER_REFERENCES edge list that scripts/data-integrity-validator.js's
 * dangling-reference audit also consumes — a cancelled grant pointing at a
 * missing stakeholder is still a real orphan the audit should report.
 */
const TERMINAL_REFERENCE_STATUSES = new Set([
  'cancelled',
  'canceled',
  'terminated',
  'forfeited',
  'revoked',
  'expired',
]);

/**
 * True when a referencing row's status proves it is no longer live equity, so
 * it should not block the stakeholder delete. A row with no status, or an
 * unrecognised status, is NOT terminal (returns false) and still blocks.
 */
const isTerminalReference = (record) => {
  const status = record && typeof record.status === 'string'
    ? record.status.trim().toLowerCase()
    : '';
  return TERMINAL_REFERENCE_STATUSES.has(status);
};

/**
 * Find everything that still references this stakeholder.
 *
 * @param {Object} stakeholder - the RESOLVED stakeholder row (not a request param)
 * @returns {Promise<{blocked: boolean, references: Array, unreadable: Array}>}
 *   `blocked` is true when the delete must not proceed — either because real
 *   references exist, or because a read failed and therefore proves nothing.
 */
const findReferences = async (stakeholder) => {
  const ids = stakeholderIdSpellings(stakeholder);
  const references = [];
  const unreadable = [];

  // No resolvable id at all. Fail closed rather than reporting "clean": we
  // cannot have checked anything, so we have not established that it is safe.
  if (ids.length === 0) {
    return {
      blocked: true,
      references: [],
      unreadable: [{
        table: '(all)',
        field: '(all)',
        reason: 'the stakeholder row carries no row_id, _id or stakeholderId, '
          + 'so its references cannot be looked up',
      }],
    };
  }

  for (const { table, field } of STAKEHOLDER_REFERENCES) {
    for (const id of ids) {
      let result;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await zerodbService.queryTable(table, { filter: { [field]: id } });
      } catch (error) {
        unreadable.push({ table, field, reason: error.message });
        continue;
      }

      // #1082's marker. A missing table or a fallback read resolves with a
      // MARKED empty array, which is not evidence of anything.
      if (zerodbService.queryDidFail && zerodbService.queryDidFail(result)) {
        unreadable.push({
          table,
          field,
          reason: `the read did not succeed (${result.error || 'unknown'}) — `
            + 'an empty result here is not evidence that nothing references this record',
        });
        continue;
      }

      for (const record of toRecords(result)) {
        // ZeroDB substring-matches string fields, so confirm the exact value
        // rather than trusting the filter. Without this a prefixed id would
        // collide (the #964 `TERM-2026-1` / `TERM-2026-12` shape) and the guard
        // would refuse a delete over a reference that does not exist.
        if (String(record?.[field]) !== String(id)) continue;
        // #2185: a terminal (cancelled/terminated/forfeited/...) grant or
        // schedule is not live equity, so it must not wedge the delete forever.
        // Tables without a status field (securities, exercise_requests,
        // tender_submissions) have no terminal status and so always count.
        if (isTerminalReference(record)) continue;
        references.push({
          table,
          field,
          businessId: businessIdOf(record),
          row_id: record?.row_id || null,
        });
      }
    }
  }

  return {
    blocked: references.length > 0 || unreadable.length > 0,
    references,
    unreadable,
  };
};

module.exports = {
  findReferences,
  stakeholderIdSpellings,
  toRecords,
  businessIdOf,
  isTerminalReference,
  TERMINAL_REFERENCE_STATUSES,
  STAKEHOLDER_REFERENCES,
};
