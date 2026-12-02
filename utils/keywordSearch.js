/**
 * Keyword search without `$or` — issues #2017 and #1979 (defect 2).
 *
 * ZeroDB implements neither `$or` nor `$regex`. Its two matchers get a `$or`
 * wrong in opposite directions: `_localMatchesFilter` has no `$or` branch and
 * DISCARDS true hits, and the remote post-filter `_rowMatchesFilterExactly`
 * skips object/array values and KEEPS true misses. So a keyword search built as
 * `{ ..., $or: [{ field: { $regex } }, ...] }` returned zero rows locally and
 * every scoped row remotely.
 *
 * The repo's settled answer (option 1 on #2017, and the existing pattern at
 * `valuationAuditService.js:211`, `valuationPartnerController:200`,
 * `models/DocumentFolder.js:203`, `authController` and
 * `documentTemplateService.searchTemplates`) is: fetch the scope-filtered row
 * set with plain equality terms only, match the keyword in JS, and page the
 * MATCHED set — never the raw one, or the page is the wrong N rows.
 *
 * The matchers are deliberately NOT taught `$or` (see #2017): the remote one
 * is a post-filter, so it could only narrow what the server returned, and it is
 * shared by every caller of every table.
 */

/**
 * Upper bound on rows read per keyword search.
 *
 * Without an explicit limit, `zerodbService.queryTable` (and therefore
 * `databaseAdapter.find`) silently caps a read at 100 rows. With the match now
 * in JS, that default would make any match past the 100th scoped row invisible
 * with no signal. 1000 is the bound this codebase already uses for JS-side
 * filtering over a scoped read (`documentController`, `accessGroupController`,
 * `newsletterController`, `dataRoomController`); it is deliberately NOT raised
 * to an unbounded scan, because "how much may load per search" is a
 * per-request cost.
 *
 * When a scan returns exactly this many rows the result may be incomplete, and
 * every call site reports that (`scanTruncated` / `X-Search-Scan-Truncated`)
 * rather than presenting a possibly-partial result as complete.
 */
const KEYWORD_SEARCH_SCAN_LIMIT = 1000;

/** Resolve a dotted path (`actor.email`) on a plain row. */
function resolvePath(row, path) {
  let cur = row;
  for (const part of String(path).split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * Does `row` contain `term` in any of `fields`?
 *
 * Case-insensitive substring test, NOT a RegExp built from the term: the term
 * is user input, so a RegExp would be a ReDoS surface and would turn `C++` or
 * `Q1 (2026)` into a syntax error or a different query. Every replaced site
 * either escaped the term or intended literal matching.
 *
 * Arrays are matched per element. Only string values match (a `$regex` never
 * matched a non-string either). A blank term matches nothing — "match every
 * row" is exactly the wrong answer these issues are about.
 *
 * @param {Object} row
 * @param {string} term
 * @param {string[]} fields - field names or dotted paths
 * @returns {boolean}
 */
function rowMatchesKeyword(row, term, fields) {
  if (!row || typeof row !== 'object') return false;
  const needle = String(term == null ? '' : term).trim().toLowerCase();
  if (!needle) return false;

  const contains = (value) =>
    typeof value === 'string' && value.toLowerCase().includes(needle);

  return fields.some((field) => {
    const value = resolvePath(row, field);
    return Array.isArray(value) ? value.some(contains) : contains(value);
  });
}

/**
 * Page an already-matched array. `total` and `hasMore` describe the MATCHED
 * set, so they are truthful — unlike a `count()` handed the same `$or` filter
 * the store could not execute.
 *
 * @param {Array} matched
 * @param {{skip?: number, limit?: number}} options
 * @param {number} defaultLimit
 */
function paginateMatches(matched, { skip, limit } = {}, defaultLimit = 100) {
  const offset = Number.isFinite(skip) && skip > 0 ? skip : 0;
  const size = Number.isFinite(limit) && limit > 0 ? limit : defaultLimit;
  const page = matched.slice(offset, offset + size);
  return {
    page,
    total: matched.length,
    skip: offset,
    limit: size,
    hasMore: offset + page.length < matched.length
  };
}

module.exports = {
  KEYWORD_SEARCH_SCAN_LIMIT,
  rowMatchesKeyword,
  paginateMatches
};
