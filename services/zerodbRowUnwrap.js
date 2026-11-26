/**
 * Issue #1326: the single place that turns a ZeroDB query result into a flat
 * array of rows, carrying #1082's failure marker across the transformation.
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS ITS OWN MODULE AND NOT A METHOD ON zerodbService
 * ──────────────────────────────────────────────────────────────────────────────
 *
 * It started as `zerodbService.unwrapRows`, which is the obvious home. That
 * broke 4 controller suites, and the reason generalises:
 *
 *   108 test files call `jest.mock('.../zerodbService', () => ({ ... }))` with
 *   a hand-written factory listing only the methods that suite happens to use.
 *
 * A shared PURE helper reached through that module is therefore absent in any
 * of those suites — `zerodbService.unwrapRows is not a function` — and there is
 * no way to fix that centrally, because each inline factory is its own closed
 * object literal. Adding it to the global `tests/setup.js` mock covers only the
 * suites that do not supply their own.
 *
 * So the rule this module embodies: **a pure function that production code
 * shares must not live behind a module that tests routinely mock.** Mocking
 * exists to replace I/O; this helper has none. Keeping it separate means
 * consolidating the ~15 hand-rolled copies does not depend on 108 test files
 * agreeing to expose it.
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * WHY THE MARKER IS SO EASY TO LOSE IN THE FIRST PLACE
 * ──────────────────────────────────────────────────────────────────────────────
 *
 * #1082 tags a failed query's empty result with NON-ENUMERABLE `queryFailed`,
 * `error` and `tableName`. Non-enumerable was the right call — `Array.isArray`,
 * `.length`, spread, iteration and `JSON.stringify` all behave as before, which
 * is what made that fix safe against ~150 call sites.
 *
 * The cost is that the marker does not survive any operation building a NEW
 * container:
 *
 *     rows.map(...)     -> new array, unmarked
 *     rows.filter(...)  -> new array, unmarked
 *     { ...payload }    -> new object, marker gone
 *
 * ~15 call sites hand-rolled `(result.data || result || []).map(...)` and so
 * discarded it: for them a missing table still read as "no rows", which is the
 * exact #1082 failure mode. `databaseAdapter._findInZeroDB` needed explicit
 * propagation for this reason, and #979's `_applyReadExactMatch` has to
 * re-attach the marker after rebuilding the wrapper.
 *
 * Factoring it here is the part that KEEPS it fixed. Fifteen copies of a rule
 * drift — #984's six controllers, #1007/#1008's ADMIN_ROLES, #972's three
 * unwraps, #979's four exact-match predicates. Every time.
 */

const TABLE_NOT_FOUND = 'TABLE_NOT_FOUND';

/**
 * Tag an empty result as a FAILED query rather than as no rows.
 *
 * Non-enumerable on purpose — see the module note. Kept here as well as in
 * zerodbService so this module has no dependency on a mockable module.
 *
 * @param {Array} rows
 * @param {string} errorCode
 * @param {string} [tableName]
 * @returns {Array} the same array, marked
 */
const markRowsFailed = (rows, errorCode, tableName) => {
  const marked = Array.isArray(rows) ? rows : [];
  for (const [key, value] of [
    ['queryFailed', true],
    ['error', errorCode || TABLE_NOT_FOUND],
    ['tableName', tableName],
  ]) {
    Object.defineProperty(marked, key, {
      value, enumerable: false, writable: true, configurable: true,
    });
  }
  return marked;
};

/**
 * Did this query FAIL, as opposed to match nothing?
 *
 * Checks BOTH marker placements, which is easy to get wrong: `queryTable`
 * resolves a marked BARE ARRAY for a missing table, while #979's
 * `_applyReadExactMatch` can re-mark the `{ data, total }` WRAPPER. Testing
 * only one silently misses the other.
 */
const queryDidFail = (result) => Boolean(
  result && (result.queryFailed || (result.data && result.data.queryFailed))
);

/**
 * Flatten a ZeroDB result to plain row objects, preserving the failure marker.
 *
 * @param {Object|Array|null} result - whatever queryTable/find returned
 * @param {string} [tableName] - for the propagated marker's message
 * @param {Object} [options]
 * @param {string[]} [options.idFields] - extra id aliases to synthesise onto
 *   each row (e.g. ['id'], ['id','_id']). Several of the copies being
 *   consolidated do this and their API response shapes depend on it, so this
 *   lets them share the implementation WITHOUT changing their output.
 * @param {boolean} [options.preferRowDataId] - prefer row_data's own id over
 *   row_id when filling idFields. Two conventions are in use: most sites
 *   prefer row_id; messageController deliberately prefers the
 *   application-level id stored inside row_data.
 * @returns {Array} flat rows, marked when the underlying query failed
 */
const unwrapRows = (result, tableName, options = {}) => {
  const raw = (result && result.data) || (result && result.rows) || result || [];
  const rows = Array.isArray(raw) ? raw : [];
  const { idFields = [], preferRowDataId = false } = options;

  const flat = rows.map((item) => {
    if (!item || !item.row_data) return item;
    const out = { ...item.row_data, row_id: item.row_id };
    for (const field of idFields) {
      // The fallback chain ends at row_data.id, NOT at row_data[field]. That
      // matters: the callers consolidated here wrote
      //     _id: item.row_id || item.row_data._id || item.row_data.id
      // so a row with no row_id and only an `id` still gets an `_id`. Checking
      // only row_data[field] left `_id` undefined — a shape change caught by
      // diffing the two implementations on that exact input rather than by
      // reading them, which is the only reason it was noticed.
      const fromRow = item.row_data[field] !== undefined
        ? item.row_data[field]
        : item.row_data.id;
      out[field] = preferRowDataId
        ? (fromRow || item.row_id)
        : (item.row_id || fromRow);
    }
    return out;
  });

  const failed = (result && result.queryFailed) || (raw && raw.queryFailed);
  if (!failed) return flat;

  return markRowsFailed(
    flat,
    (result && result.error) || (raw && raw.error) || TABLE_NOT_FOUND,
    (result && result.tableName) || (raw && raw.tableName) || tableName
  );
};

/**
 * Refuse to let a swallowed query masquerade as a real result.
 *
 * The counterpart to the marker. Any code whose CONCLUSION depends on a row
 * count being real — audits, migrations, quota checks, "is the wrong-name
 * table empty?" — should pass its result through here, so a transport or
 * naming failure raises instead of printing a zero that reads as "clean".
 *
 * #1020's remediation needed a count in `api_key` vs `api_keys`, and got
 * `0 / 0` from two swallowed transport failures. That reads as "nothing to
 * migrate, safe to ship".
 *
 * @throws {Error} when the result represents a failed query
 */
const assertRealRows = (result, tableName) => {
  if (queryDidFail(result)) {
    const reason = (result && result.error)
      || (result && result.data && result.data.error)
      || 'QUERY_FAILED';
    const name = tableName || (result && result.tableName) || 'unknown';
    throw new Error(
      `[ZeroDB #1082] Refusing to treat a failed query as data: table '${name}' ` +
      `returned ${reason}. An empty result here means the request did not reach a ` +
      `table, NOT that the table is empty — do not conclude "nothing to migrate".`
    );
  }
  return result;
};

module.exports = {
  unwrapRows,
  markRowsFailed,
  queryDidFail,
  assertRealRows,
  TABLE_NOT_FOUND,
};
