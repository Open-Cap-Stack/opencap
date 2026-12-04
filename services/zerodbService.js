/**
 * ZeroDB Service Layer
 *
 * Provides integration with ZeroDB API for lakehouse functionality
 * including vector search, real-time streaming, and memory management.
 * Falls back to in-memory store when remote API is unreachable.
 */

const axios = require('axios');
const config = require('../config');
const { v4: uuidv4 } = require('uuid');

/**
 * Issue #1082: marker names for a query that FAILED rather than returned no
 * rows. Exported on the service so a caller never has to hardcode the string.
 */
const TABLE_NOT_FOUND = 'TABLE_NOT_FOUND';

/**
 * Issue #1409: reads served from the in-memory fallback are not evidence about
 * production. The fallback engages when the ZeroDB credential fails (a 401
 * sets `useLocalFallback`), after which every read answers from an empty local
 * store — indistinguishable, without this marker, from a genuinely empty
 * production table. See the note in queryTable.
 */
const LOCAL_FALLBACK = 'LOCAL_FALLBACK';

/**
 * Issue #979: over-fetch parameters for the read post-filter.
 *
 * The remote truncates to `limit` before we can drop its substring matches, so
 * a page that is exactly `limit` long may contain only decoys while the real
 * match sits just past the cut. These widen the request so the real match is
 * inside the fetched window; the caller still sees at most its own `limit`.
 *
 * The FLOOR is the important one. The multiplier does nothing useful for
 * `limit: 1` (the shape `databaseAdapter.findOne` and `ZeroDBModel.findOne`
 * both use, and the most common read in the codebase) — 1 * 4 is still a
 * 4-row window. The floor gives those lookups a window wide enough that a
 * handful of same-prefix siblings cannot crowd out the exact match.
 *
 * The CEILING keeps a large paginated listing from multiplying into a
 * pathological request: a caller asking for 1000 rows should not cause a
 * 4000-row fetch.
 */
/**
 * Issue #972: the Mongo-style update operators this adapter implements.
 *
 * Anything else `$`-prefixed is REFUSED rather than written into the row as a
 * literal field. That silent spread is the #972 defect itself, and the reason
 * the pattern recurred three times without anyone noticing: the write
 * "succeeded" and reported a modified row while discarding the caller's
 * intent. Keeping this list closed means a fourth recurrence fails at the
 * first call instead of corrupting rows for months.
 *
 * Deliberately NOT implemented: $unset, $rename, $min, $max, $mul, and the
 * positional operators. No caller needs them today, and guessing at semantics
 * for an unused operator is how the next silent-wrong-write gets added. Add
 * one here, with tests, when a caller actually needs it.
 */
const SUPPORTED_UPDATE_OPERATORS = new Set([
  '$set', '$inc', '$push', '$addToSet', '$pull',
]);

/**
 * Issue #1573: operators whose result depends on the row's CURRENT value, so a
 * read-modify-write that races loses the operation rather than merely ordering
 * it.
 *
 * `$set` and bare fields are deliberately excluded: those are last-writer-wins
 * by definition, so retrying them would change documented behaviour for every
 * existing caller and gain nothing.
 */
const RELATIVE_UPDATE_OPERATORS = ['$inc', '$push', '$addToSet', '$pull'];

/**
 * Issue #1573: attempts before a relative update RAISES rather than reporting a
 * success that may have lost an increment.
 *
 * Three, because each attempt costs a GET + PUT + GET and these sit on hot
 * paths (webhook delivery, email tracking). Under the contention these
 * counters actually see — a handful of concurrent writers, not hundreds — three
 * is ample; beyond that, failing loudly is more useful than retrying forever on
 * a path that is probably wedged.
 */
const RMW_MAX_ATTEMPTS = 3;

const READ_OVER_FETCH_FACTOR = 4;
const READ_OVER_FETCH_FLOOR = 50;
const READ_OVER_FETCH_CEILING = 2000;

/**
 * Issue #1082: tag an empty result as a FAILED query rather than no rows.
 *
 * The properties are NON-ENUMERABLE on purpose, and that choice is the whole
 * reason this fix is safe to ship against ~150 existing call sites:
 *
 *   - `Array.isArray`, `.length`, iteration, spread and `.map` are unchanged,
 *     so every caller that treats the result as a list still works;
 *   - `Object.keys`, `for..in`, object-spread and `JSON.stringify` do not see
 *     the marker, so nothing serialises it into an API response or a row;
 *   - but `result.queryFailed` is readable by anything that asks.
 *
 * The alternative shapes were both rejected: throwing breaks the bootstrap
 * path where a table legitimately does not exist yet, and returning
 * `{ data: [], error: ... }` changes the return TYPE, which would silently
 * break `result.length` and `.map` at every call site — a reporting bug
 * upgraded into an outage.
 *
 * @param {Array} rows - the (empty) result to mark
 * @param {string} errorCode - e.g. TABLE_NOT_FOUND
 * @param {string} tableName
 * @returns {Array} the same array, marked
 */
const markQueryFailed = (rows, errorCode, tableName) => {
  const marked = Array.isArray(rows) ? rows : [];
  const hidden = (key, value) => Object.defineProperty(marked, key, {
    value,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  hidden('queryFailed', true);
  hidden('error', errorCode);
  hidden('tableName', tableName);
  return marked;
};

/**
 * Issue #1409: the same marker, attached to whatever shape the caller already
 * returns.
 *
 * markQueryFailed above coerces to an array, which is right for the paths that
 * return arrays. `_localQuery` returns `{ data, total }`, and some callers read
 * those keys directly (tests/security/dottedFilterKeyResolution.test.js for
 * #1260 does). Coercing there silently drops `.total`/`.data` — the exact
 * return-TYPE breakage markQueryFailed's own comment rejects for the remote
 * path, so it must be rejected here too.
 *
 * Marks in place, non-enumerably, so JSON output and `Object.keys` are
 * unchanged and no consumer can trip over it accidentally.
 *
 * @param {*} result - whatever the local store returned (array or {data,total})
 * @param {string} errorCode
 * @param {string} tableName
 * @returns {*} the same value, marked
 */
const markQueryFailedPreservingShape = (result, errorCode, tableName) => {
  if (Array.isArray(result)) return markQueryFailed(result, errorCode, tableName);
  if (!result || typeof result !== 'object') {
    return markQueryFailed([], errorCode, tableName);
  }
  for (const [key, value] of [
    ['queryFailed', true],
    ['error', errorCode],
    ['tableName', tableName],
  ]) {
    Object.defineProperty(result, key, {
      value,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  return result;
};

/**
 * Issue #953: did this transport error mean "no such row/table", or did the
 * request genuinely fail?
 *
 * One definition, because the distinction is load-bearing in three places now
 * (`queryTable`, `databaseAdapter._findInZeroDB`, and the row_id fast path's
 * read) and because the two obvious ways to write it are both WRONG in ways
 * this codebase has already been bitten by:
 *
 *   - `error.message.includes('not found')` — ZeroDB's body is CAPITALISED
 *     (`{"detail": "Not found: /api/v1/..."}`), and `String.includes` is
 *     case-sensitive, so that test is false against every real payload. Two
 *     separate copies of exactly that dead check shipped and never once fired;
 *     see the #1082 notes in `queryTable` and `_findInZeroDB`.
 *   - checking only `error.response.status === 404` — correct for axios, but
 *     silently false for any transport that surfaces `detail` without a
 *     status, which the local-fallback and test doubles do.
 *
 * So: the structured status FIRST (it is the reliable signal), with the prose
 * checks kept as a case-INSENSITIVE fallback rather than as the primary test.
 *
 * Deliberately narrow. A 5xx, a timeout and an auth failure all return false
 * and must keep raising — treating those as "nothing matched" is the
 * #1082/#1326 mistake of letting a failed request masquerade as a real empty
 * result, which is the single most expensive bug shape in this file's history.
 *
 * @param {Error} error - a transport error
 * @returns {boolean} true only when the target genuinely does not exist
 */
const isRowNotFound = (error) => {
  if (!error) return false;
  if (error.response?.status === 404) return true;
  // Issue #2175: a 422 from the `/rows/<id>` endpoint means the id is not a
  // UUID, so it cannot name a row — the same conclusion as a 404, reached by
  // the remote's path validator instead of by a lookup. Treating it as a real
  // fault is what turned a business-id DELETE into HTTP 500 in production
  // (measured on backend a380455b: `DELETE /board-resolutions/RES-CCDF6BF2` ->
  // 500 "Request failed with status code 422", row not deleted).
  //
  // The primary fix is in databaseAdapter: the write paths now resolve the id
  // to a real row_id BEFORE building a row URL, so this case should no longer
  // be reachable from there. This stays as the backstop for the other direct
  // callers of the row endpoint (apiKeyController, securityIssuanceController)
  // and for any future one, because the failure mode it prevents — a malformed
  // id raising a 500 instead of reporting no match — is the expensive one.
  //
  // Narrow on purpose: only a 422, which FastAPI uses exclusively for request
  // validation. A 400 is NOT included — that is a semantic rejection of a
  // well-formed request, and laundering it into "nothing matched" would be the
  // #1082/#1326 mistake this helper's own docstring warns about.
  if (error.response?.status === 422) return true;
  const notFoundText = /not found/i;
  const detail = error.response?.data?.detail;
  if (typeof detail === 'string' && notFoundText.test(detail)) return true;
  return typeof error.message === 'string' && notFoundText.test(error.message);
};

/**
 * Issue #1082: normalise ZERODB_BASE_URL so the `/api/v1` prefix is supplied
 * exactly once.
 *
 * The constructor took the env value verbatim as the axios baseURL, and every
 * call site then prepends its own `/api/v1/...`. But the DOCUMENTED value of
 * that variable — in CLAUDE.md and .env.example — already ends in `/api/v1`:
 *
 *     ZERODB_BASE_URL=https://api.ainative.studio/api/v1
 *
 * so the request URL became
 *
 *     /api/v1/api/v1/projects/<id>/database/tables/<t>/query
 *
 * which 404s without ever reaching a table.
 *
 * Normalising HERE rather than at the ~35 call sites is deliberate: the call
 * sites are the thing a reader can see is consistent, and a correctly
 * documented env value must not be able to produce a doubled path. Only a
 * TRAILING `/api/v1` is stripped — a base URL pointing at a proxy path such as
 * `/api/v1-gateway` must survive, so the match is anchored and segment-exact.
 *
 * This is idempotent in both directions: a base URL that already omits the
 * suffix is returned unchanged, so the fix is a no-op wherever the env var is
 * already set to the bare host.
 */
const normalizeBaseURL = (raw) => {
  const baseHost = raw || 'api.ainative.studio';
  const withScheme = baseHost.startsWith('http') ? baseHost : `https://${baseHost}`;
  // Strip one trailing /api/v1, with or without a trailing slash. Anchored at
  // the end and requiring a segment boundary, so /api/v1-gateway is untouched.
  return withScheme.replace(/\/api\/v1\/?$/, '');
};

/**
 * Issue #1260: resolve a filter key that is a DOTTED PATH into nested row data.
 *
 * THE MECHANISM
 *
 * Several live query sites build a filter whose key is a path into the stored
 * JSON blob rather than a top-level field — the tenancy on
 * `document_audit_trails` lives at `metadata.companyId`, the acting user at
 * `actor.userId`, signature state at `signers.status`. Nothing resolved such a
 * key, and every place that compared a filter value against a row did a FLAT
 * lookup, so `data['metadata.companyId']` was `undefined` on every real row:
 *
 *   - EQUALITY matched nothing. Endpoints #989/#1134 consider scoped and fixed
 *     returned `[]` for every legitimate caller, which reads as "correctly
 *     scoped, no entries for this tenant" and is indistinguishable from a
 *     working fix from outside — a silent outage of the compliance trail, the
 *     same shape as #1007's taxDocumentController trap.
 *
 *   - `$ne` matched EVERYTHING, because `undefined !== <value>` holds for every
 *     row. A filter meant to EXCLUDE a tenant returned that tenant's rows
 *     alongside everyone else's — the #1033 leak direction, strictly worse.
 *
 *   - The write-side post-filter reduced to zero rows, so a dotted-key
 *     updateRows/deleteRows was a silent 0-modified no-op (#1142 class).
 *
 * WHY THIS MATTERS MORE SINCE #979
 *
 * #1260 framed the read-side risk as contingent on undocumented REMOTE
 * behaviour. #979 then extended _rowMatchesFilterExactly to the READ path, so
 * a dotted key now fails locally regardless of what the remote does — the
 * uncertainty became a certainty. Resolving here is what keeps #979's
 * exact-match pass from silently emptying every dotted-key read.
 *
 * WHY RESOLVE HERE RATHER THAN REWRITE THE CALL SITES
 *
 * The dotted-key sites are not six, as #1260 estimated from the audit service
 * alone — they also include SecurityAudit's `userContext.userId` /
 * `requestContext.ip`, digitalSignatureController's `signers.*`,
 * DocumentAuditTrail.getRecentActivitySummary, the `$regex` keyword search, and
 * dotted-key WRITES in bulkMessageService and dataRoomReconstructController.
 * One resolution covers reads and writes together; N point-fixes would leave
 * the next dotted key to fail the same silent way.
 *
 * THE LITERAL-KEY PRECEDENCE RULE
 *
 * A literal key that happens to contain a dot wins over path traversal. Some
 * write paths legitimately store flattened dotted keys (bulkMessageService
 * writes `'deliveryStats.sent'` as a literal field), so preferring the literal
 * and only FALLING BACK to traversal keeps those rows matchable. The other
 * order would break them.
 *
 * Returns `undefined` for a path that does not resolve — the same value a
 * genuinely absent flat field yields — so a non-existent path still FAILS an
 * equality test rather than being skipped. Skipping an unresolvable key is the
 * one thing this must never do: it would turn the equality outage green while
 * widening the `$ne` leak to every filter.
 *
 * @param {Object} row - the row data to read from
 * @param {string} key - a flat field name, or a dotted path
 * @returns {*} the resolved value, or undefined
 */
const resolveFilterPath = (row, key) => {
  if (!row || typeof row !== 'object') return undefined;

  // Literal key first — see the precedence note above.
  if (Object.prototype.hasOwnProperty.call(row, key)) return row[key];
  if (typeof key !== 'string' || !key.includes('.')) return undefined;

  let current = row;
  for (const segment of key.split('.')) {
    // An intermediate segment that is null or a primitive must yield undefined
    // rather than throwing — rows are untrusted JSON and a malformed one must
    // not take down a tenancy-scoped read.
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = current[segment];
  }
  return current;
};

/**
 * Issue #1823: compare two range-filter operands that may disagree about type.
 *
 * THE BUG THIS FIXES
 *
 * `databaseAdapter.create` seeds `createdAt`/`updatedAt` as ISO STRINGS
 * (#1676, deliberately — row_data is JSON). Every date-range call site passes
 * a DATE object (`emailTrackingService.js:770-776`, `billingService.js:355`,
 * `investorCommunicationService.js:137`, …). The local comparator compared
 * them with bare `<`/`>=`, which coerce with hint Number: a `Date` becomes
 * epoch ms, an ISO string becomes `NaN`, and EVERY NaN comparison is false —
 * in BOTH directions. So the row was unmatchable whichever way the bound
 * pointed, which is exactly why nothing surfaced it: `===` does not coerce
 * this way, so equality filters kept working.
 *
 * It is the same shape as the bug #1676 fixed, one type along: that issue
 * found `undefined < date` false in both directions and replaced `undefined`
 * with an ISO string — which is `NaN`-false in both directions too. The row
 * went from invisible-because-absent to invisible-because-mistyped, with a
 * byte-identical symptom.
 *
 * SCOPE: this is the LOCAL engine only, and therefore dev/test only.
 * `JSON.stringify` renders a `Date` as the same ISO string, so on the remote
 * path — the only one production takes, since `useLocalFallback` is set solely
 * under `NODE_ENV !== 'production'` (:421-424) — the two operand types are
 * byte-identical on the wire. The cost is false test confidence: #1676's own
 * date suite passes `cutoff.toISOString()` where the service passes a `Date`,
 * so it proved the string path and never exercised the real shape.
 *
 * WHY DATE-SPECIFIC RATHER THAN A BLANKET COERCION
 *
 * Coercing everything to strings would break numeric ranges lexically
 * ('100' < '20'), and coercing everything to numbers would make an undated row
 * compare as 0 — which on a `$lt` delete filter is data loss. So: when EITHER
 * side is a Date, compare both as epoch ms; otherwise leave the operands
 * exactly as they were, so numbers stay numbers and strings stay strings.
 *
 * FAILS CLOSED, which is the load-bearing property. A pair that cannot be
 * compared returns `undefined` and the caller treats it as NO MATCH. Never
 * substitute 0 or '' for an absent or unparseable value: making a missing
 * timestamp satisfy `$lt` would turn a silent no-op into a mass delete, which
 * is #818's actual production data-loss incident.
 *
 * @param {*} actual - the row's value
 * @param {*} bound - the filter's value
 * @returns {{a: number, b: number}|null} comparable numeric operands, or null
 *   when the pair is not comparable as dates
 */
const asComparableDates = (actual, bound) => {
  const isDate = (v) => v instanceof Date;
  if (!isDate(actual) && !isDate(bound)) return null;

  // One side is a Date, so a date comparison is what the caller meant.
  const toEpoch = (v) => {
    if (isDate(v)) {
      const t = v.getTime();
      return Number.isNaN(t) ? null : t;        // an Invalid Date is not a bound
    }
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;     // null/undefined/object: no match
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;          // 'not-a-date' stays a no-match
  };

  const a = toEpoch(actual);
  const b = toEpoch(bound);
  if (a === null || b === null) return null;
  return { a, b };
};

/**
 * Issue #1823: apply one range operator, normalising a string/Date pair first.
 * Returns `false` (no match) rather than a coerced guess when the operands
 * cannot be compared — see `asComparableDates` on why that direction matters.
 */
const compareRange = (op, actual, bound) => {
  const pair = asComparableDates(actual, bound);
  const a = pair ? pair.a : actual;
  const b = pair ? pair.b : bound;

  // When one side was a Date and normalisation failed, the pair is genuinely
  // incomparable: refuse rather than falling through to a raw comparison that
  // would be NaN-false anyway but for an unstated reason.
  if (!pair && (actual instanceof Date || bound instanceof Date)) return false;

  switch (op) {
    case '$gt': return a > b;
    case '$gte': return a >= b;
    case '$lt': return a < b;
    case '$lte': return a <= b;
    default: return false;
  }
};

/**
 * Issue #2127: the ONE equality predicate both matchers use, so they cannot
 * drift on type coercion again.
 *
 * `row_data` is JSON TEXT and ZeroDB returns a column declared `type: 'number'`
 * as a STRING (#1220, measured live; the base model enforces neither declared
 * types nor `required`, #1189). So a filter carrying a real `3` — which is what
 * callers deliberately send, e.g. `documentVersionController.js:217-220`
 * coercing its path param with `parseInt` — must match a stored `'3'`.
 *
 * The REMOTE post-filter `_rowMatchesFilterExactly` has always compared this
 * way and its comment states the reason ("row_data is JSON text and a numeric 7
 * may arrive as '7'"). The LOCAL engine's `_localMatchesFilter` ended in a bare
 * `actual === value` and therefore DISAGREED with it about the same row and the
 * same filter — the #1624/#1260 divergence shape, a predicate corrected in one
 * matcher and not revisited in the other.
 *
 * `String(a) === String(b)` and NOT `==`, and not `Number()` on both sides:
 *
 *  - `==` would make `'' == 0` and `false == 0` true, collapsing genuinely
 *    distinct stored values together. A filter for `0` must not match an empty
 *    string.
 *  - `Number()` on both sides would coerce every non-numeric string to NaN, and
 *    NaN !== NaN, so two identical strings would stop matching.
 *
 * `String()` keeps `0`, `''` and `false` distinct from one another while making
 * the numeric/text pair match, which is the property both matchers need. An
 * ABSENT field still fails against any real value, which is the call both
 * matchers already documented.
 *
 * Its one honest limit, measured against unmodified main and therefore
 * PRE-EXISTING on the remote path rather than introduced by this helper: a
 * stored `null` matches the literal string `'null'`, and an absent field
 * matches the literal string `'undefined'`. Narrowing that would change every
 * read in the application and belongs to a separate issue; both directions are
 * pinned in BOTH matchers by
 * `tests/security/localEngineNumericFilterCoercion.test.js` so the next reader
 * does not mistake it for a regression from the coercion fix.
 */
const filterValuesEqual = (actual, value) => String(actual) === String(value);

// Issue #1326: the row unwrap and failure-marker helpers live in
// services/zerodbRowUnwrap.js, NOT here, because 108 test files mock this
// module with hand-written factories — a pure helper reached through it is
// absent in every one of them. Re-exported below for convenience only.
const { unwrapRows, queryDidFail } = require('./zerodbRowUnwrap');

class ZeroDBService {
  constructor() {
    // Issue #2152: the base URL is resolved per request (see the `baseURL`
    // getter and the request interceptor below), never frozen here. This
    // constructor runs at REQUIRE time, and app.js required this module before
    // dotenv had loaded `.env` — so a ZERODB_BASE_URL set only in `.env` was
    // read as unset, the client was pinned to Cloud, and the project id (read
    // later, after dotenv) was a local one: every init call 404'd against the
    // wrong server. An explicitly assigned `baseURL` still wins.
    this._baseURLOverride = null;
    this.projectId = null;
    this.token = process.env.AINATIVE_API_TOKEN || null;
    this.useLocalFallback = false;
    this._localStore = {};  // tableName -> [{ row_id, row_data }]
    this.client = axios.create({
      baseURL: this.baseURL,
      timeout: 30000,
      headers: {
        'Content-Type': 'application/json'
      }
    });

    // Add request interceptor for authentication
    this.client.interceptors.request.use(
      (config) => {
        // Issue #2152: read the base URL now, not at construction.
        config.baseURL = this.baseURL;
        if (this.token) {
          config.headers.Authorization = `Bearer ${this.token}`;
        }
        return config;
      },
      (error) => Promise.reject(error)
    );

    // Add response interceptor for error handling
    this.client.interceptors.response.use(
      (response) => response,
      (error) => {
        if (!this.useLocalFallback) {
          // Suppress noisy logs for expected errors (table already exists)
          const detail = error.response?.data?.detail || '';
          if (!detail.includes('UniqueViolation') && !detail.includes('already exists')) {
            console.error('ZeroDB API Error:', error.response?.data || error.message);
          }
        }
        return Promise.reject(error);
      }
    );
  }
  
  /**
   * Issue #2152: the effective base URL — an explicit assignment if one was
   * made, otherwise ZERODB_BASE_URL as it is NOW, not as it was at require time.
   */
  get baseURL() {
    return this._baseURLOverride || normalizeBaseURL(process.env.ZERODB_BASE_URL);
  }

  set baseURL(value) {
    this._baseURLOverride = value ? normalizeBaseURL(value) : null;
  }

  /**
   * Retry a ZeroDB API call on transient 502/503/timeout errors.
   * @param {Function} fn - async function to call
   * @param {number} maxAttempts
   * @returns {*} result of fn
   */
  async _withRetry(fn, maxAttempts = 3) {
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const status = err.response?.status;
        const detail = err.response?.data?.detail || err.response?.data?.error || '';
        const isTransient = status === 429 || status === 502 || status === 503 || status === 504 ||
          (status === 500 && (detail.includes('connection') || detail.includes('OperationalError') || detail.includes('INTERNAL_ERROR'))) ||
          err.code === 'ECONNRESET' || err.code === 'ECONNABORTED' ||
          (err.message && err.message.includes('timeout'));
        if (!isTransient || attempt === maxAttempts) throw err;
        lastError = err;
        const delay = status === 429 ? 2000 * attempt : 1000 * attempt;
        await new Promise(r => setTimeout(r, delay));
      }
    }
    throw lastError;
  }

  /**
   * Initialize ZeroDB service with authentication
   * @param {string} token - JWT token for authentication
   */
  async initialize(token) {
    this.token = token;

    try {
      // Create or get OpenCap project
      const project = await this.initializeProject();
      this.projectId = project.id;

      // Check database status
      const dbStatus = await this.getDatabaseStatus();
      console.log('ZeroDB initialized successfully:', {
        projectId: this.projectId,
        databaseStatus: dbStatus
      });

      return {
        projectId: this.projectId,
        databaseStatus: dbStatus
      };
    } catch (error) {
      // Fall back to in-memory store for local development
      if (process.env.NODE_ENV !== 'production') {
        console.warn('⚠️  ZeroDB remote API unreachable, using in-memory fallback');
        console.warn(`   Reason: ${error.message}`);
        this.useLocalFallback = true;
        this.projectId = process.env.ZERODB_PROJECT_ID || 'local-dev';
        return {
          projectId: this.projectId,
          databaseStatus: { status: 'local-fallback' }
        };
      }
      console.error('Failed to initialize ZeroDB:', error.message);
      throw error;
    }
  }
  
  /**
   * Initialize OpenCap project in ZeroDB
   * @returns {Object} Project details
   */
  async initializeProject() {
    try {
      // Use project ID from environment if available — skip the GET call
      // since the key may not have project-level read access
      const envProjectId = process.env.ZERODB_PROJECT_ID;
      if (envProjectId) {
        console.log('Using project ID from environment:', envProjectId);
        return { id: envProjectId, name: 'OpenCap' };
      }

      // Check if OpenCap project already exists
      const projects = await this.client.get('/api/v1/projects');
      const projectList = projects.data.items || projects.data || [];
      const existingProject = projectList.find(p => p.name === 'OpenCap');

      if (existingProject) {
        return existingProject;
      }

      // Create new OpenCap project
      const response = await this.client.post('/api/v1/projects', {
        name: 'OpenCap',
        description: 'OpenCap Financial Management System with Lakehouse Analytics',
        database_enabled: true
      });

      return response.data;
    } catch (error) {
      console.error('Error initializing project:', error.message);
      throw error;
    }
  }
  
  /**
   * Get database status for the project
   * @returns {Object} Database status
   */
  async getDatabaseStatus() {
    try {
      const response = await this.client.get(`/api/v1/projects/${this.projectId}/usage`);
      return response.data;
    } catch (error) {
      console.error('Error getting database status:', error.message);
      // Return a default status if the endpoint doesn't exist
      return { status: 'active' };
    }
  }
  
  /**
   * Create a table in ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} schemaDefinition - Table schema
   * @returns {Object} Created table details
   */
  async createTable(tableName, schemaDefinition) {
    if (this.useLocalFallback) {
      if (!this._localStore[tableName]) this._localStore[tableName] = [];
      return { table_name: tableName, schema: schemaDefinition };
    }
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/tables`, {
        table_name: tableName,
        schema: schemaDefinition
      });
      return response.data;
    } catch (error) {
      // Suppress noise for tables that already exist (UniqueViolation)
      const detail = error.response?.data?.detail || error.message || '';
      if (detail.includes('UniqueViolation') || detail.includes('already exists') || error.response?.status === 409) {
        // Table exists — not an error
        return { table_name: tableName, exists: true };
      }
      console.error('Error creating table:', error.message);
      throw error;
    }
  }

  /**
   * Delete a table from ZeroDB
   * @param {string} tableName - Name of the table to delete
   * @returns {Object} Deletion result
   */
  async deleteTable(tableName) {
    try {
      const response = await this.client.delete(`/api/v1/projects/${this.projectId}/database/tables/${tableName}`);
      return response.data;
    } catch (error) {
      console.error('Error deleting table:', error.message);
      throw error;
    }
  }

  /**
   * List all tables in the project
   * @returns {Array} List of tables
   */
  async listTables() {
    if (this.useLocalFallback) {
      return Object.keys(this._localStore).map(name => ({ table_name: name }));
    }
    try {
      const response = await this.client.get(`/api/v1/projects/${this.projectId}/database/tables`);
      return response.data.tables || response.data || [];
    } catch (error) {
      console.error('Error listing tables:', error.message);
      throw error;
    }
  }

  /**
   * Insert rows into a table
   * @param {string} tableName - Name of the table
   * @param {Array} rows - Array of row objects to insert
   * @returns {Array} Inserted rows
   */
  async insertRows(tableName, rows) {
    if (this.useLocalFallback) {
      if (!this._localStore[tableName]) this._localStore[tableName] = [];
      const results = rows.map(row => {
        const rowId = uuidv4();
        const entry = { row_id: rowId, row_data: { ...row, _id: row._id || rowId } };
        this._localStore[tableName].push(entry);
        return entry;
      });
      return { data: results };
    }
    try {
      // Insert each row individually using row_data format
      const results = [];
      for (const row of rows) {
        const response = await this._withRetry(() => this.client.post(
          `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows`,
          { row_data: row }
        ));
        results.push(response.data);
      }
      return { data: results };
    } catch (error) {
      console.error('Error inserting rows:', error.message);
      throw error;
    }
  }

  /**
   * Query a table with filters, pagination, and sorting
   * @param {string} tableName - Name of the table
   * @param {Object} options - Query options
   * @param {Object} options.filter - Filter conditions (MongoDB-style)
   * @param {number} options.skip - Number of records to skip
   * @param {number} options.limit - Maximum records to return
   * @param {Object} options.sort - Sort specification
   * @param {Object} options.projection - Field projection
   * @returns {Array} Query results
   */
  async queryTable(tableName, options = {}) {
    if (this.useLocalFallback) {
      // Issue #1409: mark fallback reads as NOT REAL.
      //
      // #1082 gave `assertRealQuery` the job of refusing to let a swallowed
      // query masquerade as a real result, and #1409's whole premise is that
      // the table-rename decisions in #1023/#1026/#1020/#1365 rest entirely on
      // telling "this table is empty" from "I could not read this table".
      //
      // But the fallback path bypassed the marker completely. When the ZeroDB
      // credential 401s, `initialize()` sets useLocalFallback and every
      // subsequent read answers from an EMPTY in-memory store with a clean
      // `{ data: [], total: 0 }` — no `queryFailed`, so `assertRealQuery`
      // passes. Verified directly against the expired credential: both halves
      // of every pair, AND a deliberately impossible table name, all returned
      // `rows=0` and all passed assertRealQuery.
      //
      // That is the exact false clean zero #1082 exists to prevent, on the
      // exact decision #1409 was filed to protect — a counting harness would
      // have printed "0 / 0 — both empty, safe to fix map" for all 76 pairs.
      //
      // Marked rather than thrown, for the reason markQueryFailed documents:
      // ~150 call sites consume the return value, and local development
      // legitimately runs on this fallback. The marker is passive — it changes
      // nothing for request-serving code and makes assertRealQuery do its job
      // for any audit, count or migration path.
      //
      // The marker is attached to the SHAPE _localQuery already returns, not
      // to a bare array. A first version returned
      // `markQueryFailed([], ...)` here and broke
      // tests/security/dottedFilterKeyResolution.test.js (#1260), whose
      // callers read `result.total` and `result.data` — exactly the
      // "changes the return TYPE and silently breaks call sites" hazard
      // markQueryFailed's own comment warns about. The guard caught it;
      // preserving the shape is the fix.
      const local = this._localQuery(tableName, options);
      const rows = Array.isArray(local) ? local : (local?.data || []);
      if (rows.length === 0) {
        return markQueryFailedPreservingShape(local, LOCAL_FALLBACK, tableName);
      }
      return local;
    }
    try {
      const { filter = {}, skip = 0, limit = 100, sort = {}, projection = {} } = options;

      // Convert boolean values to strings for ZeroDB JSON field comparisons
      const normalizedFilter = this._normalizeFilterForZeroDB(filter);

      // Issue #1033: detect a filter that was MEANT to constrain but whose
      // constraint vanishes at JSON serialisation. Report-only — see below.
      this._reportVanishedFilter(tableName, filter, normalizedFilter, 'queryTable');

      // ZeroDB requires limit >= 1; skip must be omitted or >= 0 (send only when > 0)
      const safeLimit = Math.max(1, parseInt(limit) || 100);

      // Issue #979: the remote matches JSON string fields by SUBSTRING, so it
      // can hand back rows this filter never asked for. They are removed below
      // — but the removal happens after the remote has already truncated to
      // `limit`, so ask for more rows than we intend to return whenever there
      // is something to post-filter on. See _readOverFetchLimit.
      const wireLimit = this._readOverFetchLimit(normalizedFilter, safeLimit);

      const body = { filter: normalizedFilter, limit: wireLimit, sort, projection };
      if (skip > 0) body.skip = skip;

      const response = await this._withRetry(() => this.client.post(
        `/api/v1/projects/${this.projectId}/database/tables/${tableName}/query`,
        body
      ));
      return this._applyReadExactMatch(
        response.data, normalizedFilter, safeLimit, tableName
      );
    } catch (error) {
      // Issue #1082: a missing table used to return a BARE `[]`, so a caller
      // could not distinguish "this table has no rows" from "this request
      // never reached a table". That is the dangerous half of #1082, worse
      // than the path-doubling that caused it: it manufactures a false clean
      // result on exactly the question a migration decision rests on.
      //
      // #1020's remediation needed a row count in `api_key` vs `api_keys`
      // before correcting a table mapping, because if the singular table holds
      // partner keys then fixing the mapping ORPHANS them — they stop
      // authenticating and simultaneously stop being listable, so the outage
      // is invisible to whoever caused it. That count returned
      //
      //     api_key    rows=0
      //     api_keys   rows=0
      //
      // which reads as "both empty, nothing to migrate, safe to ship", and was
      // actually two swallowed transport failures.
      //
      // The string fallbacks are matched case-INSENSITIVELY. ZeroDB's body is
      // capitalised ('Not found: ...'), so `.includes('not found')` was always
      // false against the real payload; here the leading `status === 404` was
      // already carrying the branch, so the dead string checks changed
      // nothing. In databaseAdapter._findInZeroDB there was NO status check,
      // so the same dead strings meant that branch never fired at all — see
      // the note there. Aligned rather than left to differ by accident.
      const detail = error.response?.data?.detail;
      const notFoundText = /not found/i;
      if (error.response?.status === 404 ||
          (typeof detail === 'string' && notFoundText.test(detail)) ||
          (typeof error.message === 'string' && notFoundText.test(error.message))) {
        console.warn(
          `[ZeroDB #1082] Table '${tableName}' not found — returning an empty result ` +
          `MARKED as a failed query (result.queryFailed === true). This is NOT evidence ` +
          `that the table is empty. Use zerodbService.assertRealQuery(result, '${tableName}') ` +
          `in any audit, count or migration path.`
        );
        return markQueryFailed([], TABLE_NOT_FOUND, tableName);
      }
      console.error('Error querying table:', error.message);
      throw error;
    }
  }

  /**
   * Issue #1082: refuse to let a swallowed query masquerade as a real result.
   *
   * The counterpart to markQueryFailed. Any code whose CONCLUSION depends on a
   * row count being real — audits, migrations, "is the wrong-name table
   * empty?" checks — should pass its result through here, so a transport or
   * naming failure raises instead of printing a zero that reads as "clean".
   *
   * Deliberately NOT applied inside queryTable itself. A missing table is a
   * legitimate bootstrap state for a request-serving controller, and ~150 call
   * sites consume the return value as an array; throwing for all of them would
   * convert a reporting bug into an outage. The marker is therefore passive by
   * default and asserted at the call sites whose correctness depends on it.
   *
   * @param {*} result - whatever queryTable/find returned
   * @param {string} [tableName] - for the error message
   * @returns {*} the same result, when it represents a real query
   * @throws {Error} when the result is a marked failure
   */
  assertRealQuery(result, tableName) {
    if (result && result.queryFailed) {
      const reason = result.error || 'QUERY_FAILED';
      const name = tableName || result.tableName || 'unknown';
      throw new Error(
        `[ZeroDB #1082] Refusing to treat a failed query as data: table '${name}' ` +
        `returned ${reason}. An empty result here means the request did not reach a ` +
        `table, NOT that the table is empty — do not conclude "nothing to migrate".`
      );
    }
    return result;
  }

  /**
   * Issue #972: apply a Mongo-style update to a row's current data and return
   * the new row_data.
   *
   * THE DEFECT THIS REPLACES
   *
   * All three write sites in this service unwrapped the update as
   *
   *     const updateData = update.$set || update;
   *
   * `$set` was the only operator understood. So for `{ $push: { history: e } }`
   * there is no `$set` key, the whole object becomes `updateData`, and the
   * spread writes a row field LITERALLY NAMED `$push`. The array is never
   * appended to, nothing errors, and `modified_count: 1` is returned — the
   * caller cannot tell its intent was discarded.
   *
   * That silently froze: every Subscription lifecycle audit-history entry (7
   * call sites), billing plan-change history, email open/click arrays and
   * counters, webhook `failureCount` (so disable-after-N-failures could never
   * fire), trigger `fireCount`/`attempts`, sync `consecutiveFailures`/
   * `totalErrors` (defeating a circuit breaker), marketplace `installCount`,
   * and document-template `version`.
   *
   * WHY THE UNKNOWN-OPERATOR THROW IS PART OF THE FIX, NOT A FLOURISH
   *
   * This is the THIRD independent recurrence of the pattern (#341's files,
   * then securityIssuanceController patched ad hoc, then the nine in #972),
   * and it recurred because the failure is silent. Implementing four operators
   * without closing that door just sets up a fourth recurrence with
   * `$rename`/`$unset`/`$min`. An unrecognised `$`-prefixed key therefore
   * THROWS, naming what is supported. A fourth recurrence then fails at the
   * first call rather than corrupting rows for months.
   *
   * VALIDATION BEFORE ANY WRITE
   *
   * The throw happens while computing the new row_data, i.e. before the PUT,
   * so a bad update leaves the row untouched rather than half-applied.
   *
   * MIXED UPDATES ARE THE NORMAL SHAPE
   *
   * Almost every real call site mixes bare fields with operators —
   * `{ ...updates, $push: { history } }`,
   * `{ lastTriggeredAt, $inc: { failureCount: 1 } }` — so bare keys and
   * operator keys are applied together in one write.
   *
   * @param {Object} currentData - the row's existing row_data
   * @param {Object} update - the Mongo-style update
   * @param {string} [tableName] - for error messages
   * @returns {Object} the new row_data
   * @throws {Error} on an unsupported operator, or an operator applied to an
   *   incompatible field
   */
  /**
   * Issue #1573: read-modify-write ONE row, retrying when another writer got
   * there first.
   *
   * THE DEFECT THIS NARROWS
   *
   * `$inc` here was GET the row, compute, PUT the whole row — with no version
   * check of any kind. So `$inc: { failureCount: 1 }` was exactly as racy as a
   * hand-rolled `read -> +1 -> write`, while LOOKING atomic because it used the
   * operator syntax that implies atomicity. Measured, two concurrent `+1` from
   * 0 left the counter at 1.
   *
   * That is worse than the #972 state it replaced in one specific way: a
   * dropped operator was a visible no-op, whereas this reads as correct in
   * review. The nine live call sites are all operational counters, and two feed
   * circuit breakers (`webhookService.failureCount`,
   * `zerodbSyncService.consecutiveFailures`) — a lost increment makes a breaker
   * trip late or never. `integrationMarketplaceService.installCount` is also
   * DECREMENTED, so a lost decrement leaks a phantom install no uninstall can
   * clear.
   *
   * HOW THE GUARD WORKS, AND ITS HONEST LIMIT
   *
   * ZeroDB has no compare-and-swap and no conditional PUT, so this cannot be a
   * true CAS. What it does instead:
   *
   *   1. read the row, note `__v`;
   *   2. compute the new row_data and bump `__v`;
   *   3. PUT;
   *   4. re-read and verify our `__v` landed. If another writer's value is
   *      there instead, our write was overwritten (or we overwrote theirs) —
   *      so recompute from the FRESH row and try again.
   *
   * Step 4 is detection-after-the-fact rather than prevention, which is the
   * best available against a store with no preconditions. It converts "silently
   * lose an increment" into "re-apply the increment against current state",
   * which is the behaviour callers already assume. The residual window is the
   * interval between our PUT and our verifying read: two writers can still
   * interleave such that one increment is lost, but each retry strictly reduces
   * the probability rather than being a coin flip, and after
   * `maxAttempts` we RAISE instead of reporting a success that did not happen.
   *
   * Raising matters more than succeeding here. #1550 records the same judgement
   * one layer up: a guard that reports success while a concurrent write was
   * lost "is worse than no locking — an honest race is visible in review, this
   * one reads as protected."
   *
   * Only operators that are RELATIVE to current state are retried ($inc, $push,
   * $addToSet, $pull). A pure `$set`/bare-field write is last-writer-wins by
   * definition, so retrying it would change documented behaviour for every
   * existing caller and buy nothing — those keep the single-shot path exactly
   * as before.
   *
   * ISSUE #953: A ROW THAT DOES NOT EXIST IS A NO-MATCH, NOT AN ERROR.
   *
   * `readRow` below fetches one row by id. When that id is not a real
   * `row_id`, ZeroDB answers 404 — and this method used to let that 404
   * propagate as a thrown transport error. That turned the whole fast path
   * into a trap for `databaseAdapter.findByIdAndUpdate`, whose entire design
   * is a three-step fallback CHAIN:
   *
   *   1. `{ _id: id }`    -> queryTable, no match on an adapter-created row
   *                          (those carry only `row_id`), modified_count 0
   *   2. `{ row_id: id }` -> single-key row_id filter, so updateRows takes
   *                          THIS fast path -> GET 404 -> THREW
   *   3. #964's business-id resolution (`scheduleId`, `grantId`, `safeId`, …)
   *                       -> NEVER REACHED, because step 2 raised instead of
   *                          reporting "nothing matched"
   *
   * So every caller addressing a record by the business id the API handed
   * them — the documented, intended usage #964 exists to support — got the
   * step-2 transport 404 instead of the step-3 resolution. Controllers wrap
   * their handler in a generic `catch` and render it as **HTTP 400**, which is
   * why #953 presented as "PUT always 400s, with a body that says not found,
   * on a record whose own ownership check just passed". It was unreproducible
   * for three agents precisely because the trigger is the id's SHAPE, not the
   * request body: an id taken from a working listing is sometimes a real
   * row_id (works) and sometimes a business id (400).
   *
   * Returning a no-match lets the chain continue to step 3, which already
   * knows how to resolve a business id to the row's internal key and write it
   * correctly.
   *
   * WHY THIS IS NOT "SWALLOW THE 404 AND CARRY ON WITH {}". A missing row must
   * NOT fall through to the PUT. `_applyUpdateToRowData({}, update)` yields the
   * update's own fields, and PUT-ing that to a nonexistent row id would
   * manufacture a row out of a typo — turning a failed update into a silent
   * phantom insert. The read failing and the write proceeding are two different
   * decisions; only the first is recoverable. Hence an explicit no-match
   * RETURN rather than a defaulted empty object.
   *
   * Only a genuine 404 is treated this way. Any other transport fault (5xx,
   * timeout, auth) still raises — reporting those as "matched nothing" is the
   * #1082/#1326 mistake of letting a failed query masquerade as a real result,
   * and it is the mistake this file already has two fixes for.
   *
   * @param {string} rowId
   * @param {Object} update - the Mongo-style update
   * @param {string} tableName
   * @returns {Promise<{modified_count: number, matched_count: number}>}
   */
  async _readModifyWriteRow(rowId, update, tableName) {
    const url = `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows/${rowId}`;

    const isRelative = update && typeof update === 'object'
      && RELATIVE_UPDATE_OPERATORS.some((op) => Object.prototype.hasOwnProperty.call(update, op));

    // Issue #953: distinguishes "no such row" from "the read failed".
    // `null` means the row is absent; a throw still means a real fault.
    const readRow = async () => {
      try {
        const existing = await this._withRetry(() => this.client.get(url));
        return existing?.data?.row_data || existing?.data || {};
      } catch (error) {
        if (isRowNotFound(error)) {
          console.warn(
            `[ZeroDB #953] updateRows fast path: no row '${rowId}' in table ` +
            `'${tableName}' — treating as a no-match so the caller's id-resolution ` +
            `fallback can continue, rather than raising a transport 404 that a ` +
            `controller would render as HTTP 400.`
          );
          return null;
        }
        throw error;
      }
    };

    // Not relative: single-shot, byte-for-byte the previous behaviour.
    if (!isRelative) {
      const currentData = await readRow();
      if (currentData === null) return { modified_count: 0, matched_count: 0 };
      const newRowData = this._applyUpdateToRowData(currentData, update, tableName);
      await this._withRetry(() => this.client.put(url, { row_data: newRowData }));
      return { modified_count: 1, matched_count: 1 };
    }

    for (let attempt = 1; attempt <= RMW_MAX_ATTEMPTS; attempt += 1) {
      const currentData = await readRow();
      // Issue #953: as on the single-shot path above — an absent row is a
      // no-match, and must not fall through to a PUT that would create it.
      if (currentData === null) return { modified_count: 0, matched_count: 0 };
      const newRowData = this._applyUpdateToRowData(currentData, update, tableName);

      // A write token distinct per attempt, so the verification below can tell
      // OUR write from a concurrent one. Derived from __v where present so a
      // model-layer guard still sees a monotonic version.
      const baseVersion = Number.isFinite(Number(currentData.__v)) ? Number(currentData.__v) : 0;
      newRowData.__v = baseVersion + 1;
      newRowData.__rmw = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;

      await this._withRetry(() => this.client.put(url, { row_data: newRowData }));

      const after = await readRow();
      // Issue #953: the VERIFYING read is different from the opening one. We
      // just PUT this row, so its disappearing is a real fault (a concurrent
      // delete, or a store that accepted the write and lost it) — not the
      // "caller's id was never a row_id" case the opening read handles. Raise
      // rather than report a success we cannot confirm (#1550's reasoning),
      // and raise with a message that names the cause instead of letting the
      // old code read `.__rmw` off null and throw a bare TypeError.
      if (after === null) {
        const vanished = new Error(
          `[ZeroDB #953] ${tableName}/${rowId}: the row disappeared between our PUT and `
          + 'the verifying read, so we cannot confirm the relative update landed. '
          + 'Refusing to report success.'
        );
        vanished.code = 'RMW_ROW_VANISHED';
        throw vanished;
      }
      if (after.__rmw === newRowData.__rmw) {
        return { modified_count: 1, matched_count: 1 };
      }

      console.warn(
        `[ZeroDB #1573] ${tableName}/${rowId}: concurrent write detected on attempt `
        + `${attempt}/${RMW_MAX_ATTEMPTS} (expected __v ${newRowData.__v}, found ${after.__v}). `
        + 'Recomputing the relative update against current state.'
      );
    }

    // Deliberately a throw, not a reported success. See #1550's reasoning.
    const error = new Error(
      `[ZeroDB #1573] ${tableName}/${rowId}: could not apply a relative update `
      + `(${RELATIVE_UPDATE_OPERATORS.filter((op) => update[op]).join(', ')}) after `
      + `${RMW_MAX_ATTEMPTS} attempts under concurrent writes. Refusing to report success `
      + 'for an increment that may have been lost.'
    );
    error.code = 'RMW_CONFLICT';
    throw error;
  }

  /**
   * Issue #1623: apply a single-row update addressed by `row_id`, honouring any
   * ADDITIONAL filter terms rather than ignoring them or being disabled by them.
   *
   * WHY THIS EXISTS
   *
   * `row_id` is a top-level ZeroDB column, not a `row_data` key, so the remote
   * `/query` endpoint cannot match on it — hence the fast path that reads the
   * row by id instead. That fast path used to be gated on
   * `Object.keys(filter).length === 1`, i.e. on the filter's ARITY, which made
   * it a trap: any caller that added a second, perfectly sensible constraint
   * (`{ row_id, companyId }`) fell off the fast path, had its row_id POSTed as
   * a row_data query, matched nothing, and got `{ modified_count: 0 }` back
   * with no error. #1055 walked into this while HARDENING tenancy on
   * `PUT /email-templates/:id` and turned a working write into a silent no-op
   * that still answered 200 (#1623).
   *
   * THE SHAPE OF THE FIX
   *
   * Split the filter instead of refusing the shape: address the row by its
   * `row_id`, then verify the remaining terms against the row we actually
   * fetched. This is correct for any arity, and the extra constraint keeps its
   * meaning — a `row_id` whose row does not satisfy the other terms (another
   * tenant's row, a stale status) reports zero matches and is NOT written.
   *
   * Zero-match, not a throw, deliberately: that is what every other
   * non-matching filter in this method returns, and the mismatch is a
   * legitimate outcome (the caller named a row that no longer fits its
   * predicate), not a fault. Callers needing to distinguish must check
   * `matched_count` — which is now truthful, where before it was 0 for both.
   *
   * @param {Object} filter - filter containing `row_id` plus zero or more terms
   * @param {Object} update - the update to apply
   * @param {string} tableName
   * @returns {Promise<{modified_count: number, matched_count: number}>}
   */
  async _updateRowByIdWithFilter(filter, update, tableName) {
    const extraTerms = Object.fromEntries(
      Object.entries(filter).filter(([key]) => key !== 'row_id')
    );

    // No other terms: byte-for-byte the pre-#1623 single-key behaviour, so the
    // common case gains no extra round trip. apiKeyController and
    // securityIssuanceController — the repo's other row_id writers, all
    // single-key — take this branch and are unaffected.
    if (Object.keys(extraTerms).length === 0) {
      return await this._readModifyWriteRow(filter.row_id, update, tableName);
    }

    const url = `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows/${filter.row_id}`;
    let existing;
    try {
      existing = await this._withRetry(() => this.client.get(url));
    } catch (error) {
      // A row_id that does not exist is "matched nothing", same as any other
      // filter that finds no row. Anything else is a real transport fault and
      // must not be laundered into a successful no-op (#1326, #1550).
      if (error.response?.status === 404) {
        return { modified_count: 0, matched_count: 0 };
      }
      throw error;
    }

    // Verified with the SAME predicate the query path post-filters with, so the
    // two paths cannot drift on what "matches" means (#979's four hand-written
    // copies, one of which had regressed, are the argument against a second
    // implementation here).
    if (!this._rowMatchesFilterExactly(existing?.data || {}, extraTerms)) {
      console.warn(
        `[ZeroDB #1623] ${tableName}/${filter.row_id}: addressed by row_id but the `
        + `remaining filter terms (${Object.keys(extraTerms).join(', ')}) do not match `
        + 'the stored row. Reporting 0 matched rather than writing.'
      );
      return { modified_count: 0, matched_count: 0 };
    }

    return await this._readModifyWriteRow(filter.row_id, update, tableName);
  }

  /**
   * Issue #1623: the delete counterpart of `_updateRowByIdWithFilter`.
   *
   * Same split-the-filter shape: address by `row_id`, verify the remaining
   * terms against the stored row, then delete. A mismatch reports
   * `{ deleted_count: 0 }` and deletes nothing — which for a tenancy term is
   * the whole point, and is strictly stronger than the arity-gated version that
   * simply never ran.
   *
   * @param {Object} filter - filter containing `row_id` plus zero or more terms
   * @param {string} tableName
   * @returns {Promise<{deleted_count: number}>}
   */
  async _deleteRowByIdWithFilter(filter, tableName) {
    const base = `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows/${filter.row_id}`;
    const extraTerms = Object.fromEntries(
      Object.entries(filter).filter(([key]) => key !== 'row_id')
    );

    if (Object.keys(extraTerms).length > 0) {
      let existing;
      try {
        existing = await this._withRetry(() => this.client.get(base));
      } catch (error) {
        // Issue #2175: `isRowNotFound` rather than a bare `status === 404`, so
        // this agrees with the three other places that make this judgement
        // (and so a 422 on a non-UUID id is a no-match here too). The bare
        // check is exactly the drift its docstring was written to prevent.
        if (isRowNotFound(error)) return { deleted_count: 0 };
        throw error;
      }
      if (!this._rowMatchesFilterExactly(existing?.data || {}, extraTerms)) {
        console.warn(
          `[ZeroDB #1623] ${tableName}/${filter.row_id}: addressed by row_id but the `
          + `remaining filter terms (${Object.keys(extraTerms).join(', ')}) do not match `
          + 'the stored row. Refusing the delete.'
        );
        return { deleted_count: 0 };
      }
    }

    // Issue #2175: the single-term case had NO error handling at all — it went
    // straight to `client.delete`, so an id the row endpoint rejects (422) or
    // does not know (404) raised out of `deleteRows` instead of reporting a
    // no-match. That is what `databaseAdapter.findByIdAndDelete` landed on when
    // handed a business id, and what turned a failed delete into HTTP 500 while
    // leaving the adapter's own business-id resolution unreached.
    //
    // A no-match is the honest answer for both: the caller named a row the
    // store does not have, which is what every other non-matching filter in
    // this method returns. `deleted_count: 0` then lets the caller's id
    // resolution continue (or its `if (!row) return 404` fire), where a throw
    // let neither happen. Anything else — auth, timeout, 5xx — still raises,
    // because reporting an unconfirmed delete as a no-op is the #1326 mistake.
    try {
      await this._withRetry(() => this.client.delete(base));
    } catch (error) {
      if (isRowNotFound(error)) {
        console.warn(
          `[ZeroDB #2175] ${tableName}/${filter.row_id}: the row endpoint rejected or `
          + 'did not find this id, so nothing was deleted. Reporting 0 deleted rather '
          + "than raising, so the caller's id resolution can continue."
        );
        return { deleted_count: 0 };
      }
      throw error;
    }
    return { deleted_count: 1 };
  }

  _applyUpdateToRowData(currentData, update, tableName = 'unknown') {
    const base = currentData && typeof currentData === 'object' ? currentData : {};
    if (!update || typeof update !== 'object') return { ...base };

    const bare = {};
    const operators = {};
    for (const [key, value] of Object.entries(update)) {
      if (key.startsWith('$')) operators[key] = value;
      else bare[key] = value;
    }

    // Validate EVERY operator before applying anything, so an update carrying
    // one good and one unsupported operator writes neither.
    for (const key of Object.keys(operators)) {
      if (!SUPPORTED_UPDATE_OPERATORS.has(key)) {
        throw new Error(
          `[ZeroDB #972] Unsupported update operator '${key}' for table '${tableName}'. ` +
          `Supported: ${[...SUPPORTED_UPDATE_OPERATORS].join(', ')}. ` +
          `Refusing the write rather than storing '${key}' as a literal row field — ` +
          `that silent behaviour is the #972 defect (it froze subscription history, ` +
          `webhook failure counters and document versions). Rewrite the caller using a ` +
          `supported operator, or read-modify-write explicitly.`
        );
      }
    }

    // Bare fields and $set are both plain merges. $set wins over a bare key of
    // the same name, matching Mongo (where mixing them is actually an error;
    // being permissive here keeps existing callers working).
    const next = { ...base, ...bare, ...(operators.$set || {}) };

    for (const [field, value] of Object.entries(operators.$inc || {})) {
      const raw = next[field];
      const current = raw === undefined || raw === null ? 0 : Number(raw);
      if (!Number.isFinite(current)) {
        throw new Error(
          `[ZeroDB #972] $inc on '${field}' of table '${tableName}': the field holds ` +
          `${JSON.stringify(raw)}, which is not numeric. Refusing rather than writing NaN.`
        );
      }
      const delta = Number(value);
      if (!Number.isFinite(delta)) {
        throw new Error(
          `[ZeroDB #972] $inc on '${field}' of table '${tableName}': the delta ` +
          `${JSON.stringify(value)} is not numeric.`
        );
      }
      // Numeric, not string-concatenated: row_data is JSON text and several
      // writers store numbers as strings, so '3' + 1 must be 4, not '31'.
      next[field] = current + delta;
    }

    for (const [field, value] of Object.entries(operators.$push || {})) {
      const arr = this._asArrayForOperator(next[field], field, '$push', tableName);
      // $each pushes several values; a bare value pushes one, even if it is
      // itself an array (Mongo semantics).
      const additions = value && typeof value === 'object' && Array.isArray(value.$each)
        ? value.$each
        : [value];
      next[field] = [...arr, ...additions];
    }

    for (const [field, value] of Object.entries(operators.$addToSet || {})) {
      const arr = this._asArrayForOperator(next[field], field, '$addToSet', tableName);
      const additions = value && typeof value === 'object' && Array.isArray(value.$each)
        ? value.$each
        : [value];
      const out = [...arr];
      for (const candidate of additions) {
        // Deep equality by serialisation: the values here are JSON row data by
        // construction, and reference equality would re-add an equal object
        // every time (the uniqueUrlsClicked case).
        const exists = out.some((existing) => this._sameJsonValue(existing, candidate));
        if (!exists) out.push(candidate);
      }
      next[field] = out;
    }

    for (const [field, value] of Object.entries(operators.$pull || {})) {
      const existing = next[field];
      // A $pull against a field that does not exist is a no-op, not an error:
      // removing from nothing has already achieved its intent.
      if (existing === undefined || existing === null) continue;
      const arr = this._asArrayForOperator(existing, field, '$pull', tableName);
      next[field] = arr.filter((item) => !this._sameJsonValue(item, value));
    }

    return next;
  }

  /**
   * Issue #972: coerce a field to an array for an array operator, or refuse.
   *
   * A missing field becomes `[]` — pushing to an absent array is the ordinary
   * first-write case and must work. A field that EXISTS and is not an array is
   * a caller bug: silently discarding the value or clobbering the scalar with
   * an array would both be worse than failing.
   */
  _asArrayForOperator(value, field, operator, tableName) {
    if (value === undefined || value === null) return [];
    if (Array.isArray(value)) return value;
    throw new Error(
      `[ZeroDB #972] ${operator} on '${field}' of table '${tableName}': the field holds ` +
      `${JSON.stringify(value)}, which is not an array. Refusing rather than overwriting it.`
    );
  }

  /** Issue #972: deep value equality for JSON row data. */
  _sameJsonValue(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
      return false;
    }
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch (_) {
      return false;
    }
  }

  /**
   * Issue #979: does this row exactly satisfy every post-filterable key of the
   * filter?
   *
   * THE DEFECT THIS EXISTS FOR
   *
   * ZeroDB compares JSON (row_data) fields by SUBSTRING, not by equality. So
   * `{ companyId: 'ainative-studio' }` matches `'ainative-studio-team'` as
   * well, and `{ shareClassId: 'SC-1' }` matches `'SC-10'` and `'SC-100'`.
   * That is a cross-tenant disclosure on the first shape and a wrong-record
   * read/update/delete on the second.
   *
   * WHY IT IS EXTRACTED RATHER THAN WRITTEN A THIRD TIME
   *
   * updateRows and deleteRows each already carried their own copy of this
   * predicate. Two more copies had since been written by hand at call sites
   * that rediscovered the bug independently — reportAggregationService (#916)
   * and tenderOfferController — and one of those copies reintroduced #970's
   * null-passthrough defect (`!row.companyId || row.companyId === companyId`
   * admits a row to ANY caller when the row's own companyId is falsy). Four
   * copies, one already wrong, is the #1007/#1008 drift shape. One predicate.
   *
   * SEMANTICS, AND WHY EACH SKIP IS DELIBERATE
   *
   * - `null`/`undefined` filter value: skipped. The filter did not constrain
   *   this field. Note that for a DELETE this skip is only safe because
   *   deleteRows separately refuses a filter with no non-null constraint at
   *   all (#818, which deleted an entire ShareClass table).
   * - object filter value: skipped. `{ $gte: ... }` cannot be decided by
   *   string equality, and rejecting such rows would make every range query
   *   return nothing.
   * - comparison is `String(a) === String(b)` on both sides, because row_data
   *   is JSON text and a numeric 7 may arrive as '7'.
   * - the field is looked up in `row_data` first and then at the top level,
   *   because `row_id` is a real ZeroDB column rather than a row_data key.
   * - a field ABSENT from the row fails the check (String(undefined) never
   *   equals a real value). That is intentional and matches what the write
   *   paths have always done: the filter asked for a field this row does not
   *   carry, so the remote matched it for some other reason.
   * - a DOTTED filter key is resolved as a PATH into row_data (#1260). See
   *   below: without this, every dotted-key filter fails for every row, and
   *   because #979 extended this predicate to the READ path, that would turn a
   *   previously-remote-only uncertainty into a guaranteed empty result on
   *   reads as well as writes.
   *
   * @param {Object} row - a raw ZeroDB row ({ row_id, row_data }) or flat object
   * @param {Object} filter - the filter as sent
   * @returns {boolean}
   */
  _rowMatchesFilterExactly(row, filter) {
    if (!filter || typeof filter !== 'object') return true;
    const data = (row && row.row_data) || row || {};
    return Object.entries(filter).every(([key, val]) => {
      if (val === null || val === undefined) return true;
      if (val && typeof val === 'object') return true; // skip $operators
      // Issue #1260: resolved as a path, so a DOTTED key reaches the nested
      // value. A flat `data[key]` made `data['metadata.companyId']` undefined
      // on every real row, so every dotted-key filter matched nothing.
      const fromData = resolveFilterPath(data, key);
      const rowVal = fromData !== undefined ? fromData : resolveFilterPath(row, key);
      // Issue #2127: routed through the shared `filterValuesEqual` rather than
      // keeping a second inline `String(a) === String(b)`. Identical behaviour —
      // this was already the tolerant side — but the local matcher now calls
      // the same function, so the two cannot drift on type coercion the way
      // they just did.
      return filterValuesEqual(rowVal, val);
    });
  }

  /**
   * Issue #1823: verify the RANGE operators that `_rowMatchesFilterExactly`
   * deliberately skips. Used only on the DELETE path.
   *
   * WHY THIS IS A SEPARATE PREDICATE RATHER THAN A CHANGE TO THAT ONE
   *
   * `_rowMatchesFilterExactly` skipping object-valued filters is correct for a
   * read: a range bound cannot be decided by string equality, and rejecting
   * those rows would make every range read return nothing. It is reused by the
   * read path, so changing it would narrow reads — the #1007 availability
   * regression, and reads have no destructive failure mode to protect against.
   *
   * Deletes do. With that skip, a remote that ignored or mis-parsed `$lt` made
   * `deleteRows` delete every row it had fetched while reporting success —
   * #818's "filter degrades to match everything" on a delete, in the one branch
   * #818's fix never reached.
   *
   * SEMANTICS, AND WHY EACH IS DELIBERATE
   *
   * - only `$gt`/`$gte`/`$lt`/`$lte` are judged. `$in`, `$ne` and `$regex` are
   *   left alone: narrowing a delete on an operator this method does not fully
   *   model would DELETE FEWER rows than asked, which is safe, but asserting on
   *   them without implementing them properly is how a half-modelled predicate
   *   starts refusing legitimate deletes.
   * - a field ABSENT from the row fails every bound. "No timestamp" is not "the
   *   oldest" — the same call #1676 part (4) made for the sort comparator, and
   *   here it is the difference between skipping an undated row and deleting
   *   it.
   * - an incomparable pair fails. `compareRange` fails closed by construction;
   *   this keeps that property at the call site rather than relying on it.
   * - the dotted-path and row_data-then-wrapper resolution mirrors
   *   `_rowMatchesFilterExactly` exactly (#1260), because two predicates
   *   applied to the same filter must agree about where a key lives. #1260 had
   *   to fix that resolution in two matchers that had drifted apart; this one
   *   starts aligned.
   *
   * @param {Object} row - a raw ZeroDB row ({ row_id, row_data }) or flat object
   * @param {Object} filter - the filter as sent
   * @returns {boolean} whether every range bound in the filter is satisfied
   */
  _rowMatchesRangeFilters(row, filter) {
    if (!filter || typeof filter !== 'object') return true;
    const data = (row && row.row_data) || row || {};
    const RANGE_OPS = ['$gt', '$gte', '$lt', '$lte'];

    return Object.entries(filter).every(([key, val]) => {
      if (!val || typeof val !== 'object' || Array.isArray(val)) return true;
      const ops = RANGE_OPS.filter((op) => op in val);
      if (ops.length === 0) return true;

      const fromData = resolveFilterPath(data, key);
      const rowVal = fromData !== undefined ? fromData : resolveFilterPath(row, key);
      // An absent field satisfies no bound — see the note above on why this is
      // the safe direction for a delete.
      if (rowVal === undefined || rowVal === null) return false;

      return ops.every((op) => compareRange(op, rowVal, val[op]));
    });
  }

  /**
   * Issue #979: how many rows to ask the remote for, given how many the caller
   * wants.
   *
   * THE HAZARD THIS AVOIDS — the reason a naive post-filter is NOT safe
   *
   * The remote truncates to `limit` BEFORE we can post-filter, so filtering a
   * truncated page can turn a wrong-record bug into a not-found bug:
   * `databaseAdapter.findOne` passes `limit: 1`, the remote returns the single
   * substring match `SC-10`, the post-filter correctly drops it, and the
   * genuine `SC-1` — never fetched — is never seen. The lookup goes from
   * returning the wrong row to returning nothing, for every caller. Failing
   * closed is not automatically safe; that assumption is exactly what broke
   * SPV lifecycle transitions in #1007.
   *
   * So when there is a post-filterable constraint, over-fetch: a multiplier
   * for the general case plus a floor that covers the small-limit case where
   * the multiplier alone would not help (1 * 4 is still a tiny window, and
   * findOne's limit:1 is the single most common read in the codebase).
   *
   * An empty or wholly non-post-filterable filter (a deliberate platform-wide
   * `{}` listing, or one made only of `$operator`s) gets NO widening: nothing
   * will be dropped, so a larger page would be pure waste.
   *
   * The widening is invisible to callers — _applyReadExactMatch truncates back
   * to the requested limit after filtering.
   *
   * @param {Object} filter
   * @param {number} requestedLimit
   * @returns {number} the limit to put on the wire
   */
  _readOverFetchLimit(filter, requestedLimit) {
    if (!this._filterHasExactMatchableKey(filter)) return requestedLimit;
    const widened = Math.max(requestedLimit * READ_OVER_FETCH_FACTOR, READ_OVER_FETCH_FLOOR);
    return Math.min(widened, READ_OVER_FETCH_CEILING);
  }

  /**
   * Issue #979: is there at least one filter key the post-filter can actually
   * decide? If not, the post-filter is a no-op and neither it nor the
   * over-fetch should be applied.
   */
  _filterHasExactMatchableKey(filter) {
    if (!filter || typeof filter !== 'object') return false;
    return Object.values(filter).some(
      (val) => val !== null && val !== undefined && !(val && typeof val === 'object')
    );
  }

  /**
   * Issue #979: drop the substring matches the remote added, then hand back a
   * result the caller cannot tell apart from the one it used to get (minus the
   * rows it should never have had).
   *
   * THREE SHAPE CONTRACTS THIS MUST NOT BREAK, each of which has its own
   * already-shipped bug behind it:
   *
   * 1. The wrapper. ~158 call sites consume this return value, and they are
   *    split between `result.data` and treating the result AS the array
   *    (`queryResult.data || queryResult`). So the wrapper has to come back in
   *    the same shape it arrived in — a bare array stays bare, `{ data, ... }`
   *    keeps its other keys.
   *
   * 2. `total`. Where present it has to be recomputed, not passed through. A
   *    total that still counts another tenant's rows is how #875's pagination
   *    reported another tenant's figures. (No current caller reads it — I
   *    grepped — but leaving an inflated count behind for the next one to
   *    trust is how that bug happens again.)
   *
   * 3. The #1082 `queryFailed` marker. It is non-enumerable, so rebuilding the
   *    wrapper silently DROPS it, which would reintroduce the exact
   *    silent-zero defect #1082 fixed: a swallowed transport failure becoming
   *    indistinguishable from an empty table, on the question a migration
   *    decision rests on. Re-marked explicitly below.
   *
   * @param {*} payload - the remote's response body
   * @param {Object} filter - the filter as sent
   * @param {number} requestedLimit - the caller's limit, to truncate back to
   * @param {string} tableName
   * @returns {*} the same shape, exact-matched
   */
  _applyReadExactMatch(payload, filter, requestedLimit, tableName) {
    if (!this._filterHasExactMatchableKey(filter)) return payload;

    const wasBareArray = Array.isArray(payload);
    const rows = wasBareArray ? payload : (payload && payload.data);
    if (!Array.isArray(rows)) return payload;  // unrecognised shape: leave alone

    const kept = rows.filter((row) => this._rowMatchesFilterExactly(row, filter));
    if (kept.length !== rows.length) {
      console.warn(
        `[ZeroDB #979] queryTable post-filter on '${tableName}': ${rows.length} -> ` +
        `${kept.length} rows. The remote substring-matched rows this filter did ` +
        `not ask for; they have been dropped.`
      );
    }

    // Truncate back to what the caller asked for, undoing the over-fetch.
    const page = kept.length > requestedLimit ? kept.slice(0, requestedLimit) : kept;

    if (wasBareArray) {
      // Preserve a #1082 marker that rode on the array itself.
      return payload.queryFailed
        ? markQueryFailed(page, payload.error || TABLE_NOT_FOUND, payload.tableName || tableName)
        : page;
    }

    const out = { ...payload, data: page };
    if (Object.prototype.hasOwnProperty.call(payload, 'total')) out.total = kept.length;
    // The marker is non-enumerable, so the object spread above did NOT carry
    // it. Re-attach it the same way, on the new wrapper. (queryTable's own 404
    // branch returns before reaching here, so this covers a marked payload
    // arriving from anywhere else — notably _findInZeroDB, which reads
    // `result?.queryFailed` off exactly this wrapper.)
    if (payload.queryFailed) {
      for (const [key, value] of [
        ['queryFailed', true],
        ['error', payload.error || TABLE_NOT_FOUND],
        ['tableName', payload.tableName || tableName],
      ]) {
        Object.defineProperty(out, key, {
          value, enumerable: false, writable: true, configurable: true,
        });
      }
    }
    return out;
  }

  /**
   * Normalize filter values for ZeroDB JSON comparisons
   * Converts boolean values to strings since ZeroDB stores JSON as text
   * @param {Object} filter - Filter object
   * @returns {Object} Normalized filter
   */
  /**
   * Issue #1033: a read filter that was MEANT to constrain but lost its
   * constraint matches every row of every tenant.
   *
   * THE MECHANISM
   *
   *   JSON.stringify({ companyId: undefined })  ===  '{}'
   *
   * So a caller that builds `{ companyId }` from a value that turns out to be
   * undefined sends an EMPTY filter. There is no error, no warning, and the
   * response is a valid-looking list of every tenant's rows. That is how
   * #1028's getEngagementReport leaked platform-wide with no greppable
   * signature — unlike the `if (companyId) query.companyId = ...` family,
   * there is no conditional for a reviewer to notice.
   *
   * WHY THIS BELONGS HERE
   *
   * The WRITE paths already do exactly this check. updateRows and deleteRows
   * both refuse a filter whose every value is null/undefined, with an explicit
   * "would match every row" message. So the defence is already agreed in this
   * codebase; it was simply never extended to reads, where the consequence is
   * disclosure rather than destruction.
   *
   * THE DISTINCTION THAT MATTERS
   *
   * A deliberately-empty `{}` filter is legitimate — platform-wide admin
   * listings pass one. So emptiness alone is not the signal. The signal is a
   * filter that had keys on the way IN and has none on the way OUT: the caller
   * intended to constrain and the constraint evaporated.
   *
   * WHY REPORT-ONLY, NOT THROWING
   *
   * Deliberately measure-first (#970's lesson, and #1082's). Throwing here
   * would fail closed on every such call, and "it fails closed so it must be
   * safe" is precisely how #1007 broke SPV lifecycle transitions and
   * taxDocumentController's same-company access. Until the real rate is known,
   * a loud log that names the table and keys is more useful than an outage:
   * it converts a silent leak into a visible one without taking a new risk.
   *
   * Escalating this to a throw is tracked on #1033 and should happen only
   * after the logged rate has been observed in a real environment.
   *
   * @param {string} tableName
   * @param {Object} inputFilter - what the caller passed
   * @param {Object} normalizedFilter - what survived normalisation
   * @param {string} method - calling method, for the log line
   */
  _reportVanishedFilter(tableName, inputFilter, normalizedFilter, method) {
    if (!inputFilter || typeof inputFilter !== 'object') return;

    const inputKeys = Object.keys(inputFilter);
    if (inputKeys.length === 0) return;  // deliberately unfiltered: legitimate

    // The constraint does NOT evaporate at normalisation — Object.keys still
    // reports a key whose value is undefined, and the normalizer preserves it.
    // It evaporates at JSON SERIALISATION, which is what actually reaches
    // ZeroDB:
    //
    //   Object.keys({ companyId: undefined })      -> ['companyId']   (present)
    //   JSON.stringify({ companyId: undefined })   -> '{}'            (gone)
    //
    // So the check has to be made against the serialised form. Checking
    // normalizedFilter's keys instead would never fire — I verified that
    // empirically rather than reasoning about it, having first got it wrong.
    const wireFilter = JSON.parse(JSON.stringify(normalizedFilter ?? {}));
    const wireKeys = Object.keys(wireFilter);
    if (wireKeys.length > 0) return;  // still constrained on the wire

    // Every key the caller supplied vanished before transmission. The query
    // that follows matches every row in the table, across every tenant.
    const lost = inputKeys.filter((k) => inputFilter[k] === undefined);
    console.error(
      `[ZeroDB #1033] ${method} on '${tableName}': filter had keys [${inputKeys.join(', ')}] ` +
      `but NONE survived JSON serialisation — this query matches EVERY ROW of EVERY TENANT. ` +
      `Keys whose value was undefined: [${lost.join(', ') || 'none'}]. ` +
      `The caller almost certainly intended to constrain this read.`
    );
  }

  /**
   * Issue #2127: the boolean/number asymmetry here is DELIBERATE, and this
   * comment records the measurement so the next reader does not re-derive it.
   *
   * #2127 asked whether a NUMBER going onto the wire as a JSON number — while
   * the stored `row_data` value is TEXT (#1220) — makes
   * `getVersionByNumber` 404 for every existing version. It filed itself as a
   * known unknown because the answer looked like it depended on ZeroDB's
   * remote text-comparison semantics.
   *
   * It does not. The answer is in this repo: the remote matches JSON string
   * fields by SUBSTRING, which is why #979 added the read post-filter
   * `_rowMatchesFilterExactly` in the first place. The remote's own matching
   * therefore only ever BROADENS the candidate set, and the post-filter that
   * narrows it compares `String(a) === String(b)` — measured, a numeric filter
   * against a string-stored value matches. So a numeric filter cannot cause a
   * false 404 on this path.
   *
   * Numbers are consequently NOT stringified here. Doing so would change what
   * every remote query sends, on the strength of a guess about semantics #2127
   * explicitly could not determine — and the boolean branch below is itself
   * only justified by a claim this measurement cannot confirm. Changing a live
   * wire format needs a credentialed measurement, not a symmetry argument.
   *
   * What #2127 DID turn up is a real divergence on the LOCAL engine, where
   * `_localMatchesFilter` compared strictly and so disagreed with the remote
   * post-filter about the same row. Fixed there, via the shared
   * `filterValuesEqual`. `tests/security/localEngineNumericFilterCoercion.test.js`
   * pins both halves, including this asymmetry.
   */
  _normalizeFilterForZeroDB(filter) {
    if (!filter || typeof filter !== 'object') return filter;

    const normalized = {};
    for (const [key, value] of Object.entries(filter)) {
      if (typeof value === 'boolean') {
        // Convert boolean to string for JSON text comparison
        normalized[key] = value.toString();
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Recursively normalize nested objects (e.g., $in, $gt operators)
        normalized[key] = this._normalizeFilterForZeroDB(value);
      } else {
        normalized[key] = value;
      }
    }
    return normalized;
  }

  /**
   * Update rows in a table
   * @param {string} tableName - Name of the table
   * @param {Object} options - Update options
   * @param {Object} options.filter - Filter conditions
   * @param {Object} options.update - Update operations
   * @returns {Object} Update result
   */
  async updateRows(tableName, options) {
    // Catch the wrong call shape early with a message that names the fix.
    // Several callers passed the filter directly as the second argument
    // (updateRows(table, { id })), leaving options.filter undefined — which then
    // surfaced as the generic no-constraint refusal below and was repeatedly
    // misdiagnosed as an id-field problem (#829, #835, #844).
    if (options && typeof options === 'object' && !('filter' in options)) {
        throw new Error(
            `updateRows: options has no 'filter' key — did you mean ` +
            `updateRows('${tableName}', { filter: {...} })?`
        );
    }
    if (this.useLocalFallback) {
      return this._localUpdate(tableName, options);
    }
    try {
      const { filter, update } = options;

      // Refuse an unconstrained update outright — same reasoning as
      // deleteRows below: a filter whose every value is null/undefined
      // would otherwise fall through to the post-filter's "skip this field"
      // logic and match (and overwrite) every row in the table (issue #818).
      const hasAnyConstraint = filter && typeof filter === 'object' &&
        Object.values(filter).some(v => v !== null && v !== undefined);
      if (!hasAnyConstraint) {
        throw new Error(
          `updateRows refused: filter for table '${tableName}' has no non-null/undefined constraints — would match every row`
        );
      }

      // Fast path: if filtering by row_id directly, fetch that row and update
      // it. row_id is a top-level ZeroDB column, not inside row_data, so
      // queryTable can't match on it — without this, an update targeting a
      // row_id found nothing and silently reported 0 modified (#829).
      // Mirrors the equivalent fast path in deleteRows below.
      //
      // Issue #1623: taken whenever row_id is PRESENT, not only when it is the
      // filter's single key. The old `Object.keys(filter).length === 1` trigger
      // made the fast path depend on the filter's ARITY, so a caller adding a
      // redundant-but-sensible second constraint fell off it and into
      // queryTable — which POSTs the filter, row_id included, as a row_data
      // query ZeroDB cannot satisfy. Zero rows, zero PUTs, and a success-shaped
      // return.
      //
      // #1055 did exactly that to PUT /email-templates/:id: it added
      // `companyId` to an already-correct row_id filter as belt-and-braces
      // tenancy, and silently took the whole write offline while the handler
      // went on answering 200. #1643 fixed that handler by removing the second
      // key, and named THIS change as the follow-up it was deliberately
      // leaving — because removing today's extra key fixes today's bug and
      // leaves the trap armed for the next caller who adds a defensible
      // constraint.
      //
      // The remaining terms are not discarded — they are VERIFIED against the
      // fetched row. So the second constraint still constrains: a row_id
      // belonging to another tenant does not get written. That is strictly
      // stronger than the old behaviour, which only held the line because the
      // whole write was a no-op.
      if (filter && filter.row_id) {
        return await this._updateRowByIdWithFilter(filter, update, tableName);
      }

      // First, find matching rows to get their row_ids
      const queryResult = await this.queryTable(tableName, { filter });

      // Issue #1326: refuse to report a FAILED query as a successful no-op.
      //
      // This is the worst instance of the dropped-marker family, and it sits
      // two methods below #1082's own fix in this same file. `queryTable`
      // RESOLVES with a marked empty array for a missing table rather than
      // throwing, and the `rows.filter(...)` below returns a NEW array that
      // does not carry the marker — so a 404 reached
      // `if (rows.length === 0) return { modified_count: 0, matched_count: 0 };`
      // and the caller got a 200 reporting that nothing matched. A missing
      // table is a configuration or migration fault; swallowing it as "matched
      // nothing" is how #1020's table split stayed invisible.
      //
      // Checked BEFORE the unwrap, because the unwrap is where the marker dies.
      if (queryDidFail(queryResult)) {
        throw new Error(
          `[ZeroDB #1326] updateRows refused: the query for table '${tableName}' ` +
          `FAILED (${queryResult.error || TABLE_NOT_FOUND}) rather than matching no rows. ` +
          `Reporting this as a no-op write would hide a missing table. Verify the ` +
          `table name — see #1023 for the model-to-table drift and #1020 for what ` +
          `an orphaned table costs.`
        );
      }

      let rows = queryResult.data || queryResult || [];

      // ZeroDB does substring matching on JSON fields. ALWAYS post-filter
      // for exact match to prevent updating unrelated rows.
      //
      // Issue #979: queryTable above now post-filters too, so for a plain
      // scalar filter this pass is redundant (the predicate is idempotent).
      // It is KEPT deliberately rather than deleted: this is the method that
      // destroys data, and its correctness should not become contingent on a
      // read-path helper staying in place.
      //
      // #979 added here: "Both now call the same predicate, so they cannot
      // drift apart the way the four hand-written copies did." Issue #1846
      // falsified that, so it is corrected rather than left standing. Calling
      // the same predicate is not the same as being EQUALLY GUARDED: #1833
      // added a second predicate to `deleteRows` only, and this path kept
      // calling one of the two. Sharing a helper prevents the copies drifting;
      // it does not prevent the CALL SITES drifting, which is what happened.
      // The symmetry test named below is what actually holds that line.
      if (filter && typeof filter === 'object') {
        const beforeCount = rows.length;
        rows = rows.filter(row => this._rowMatchesFilterExactly(row, filter));
        // Issue #1846: and then verify the range operators, exactly as
        // `deleteRows` does.
        //
        // #1823/#1833 taught `deleteRows` to do this and did not teach it here,
        // so that fix left one of the two sibling write paths holed — while the
        // comment directly above still claimed "both now call the same
        // predicate, so they cannot drift apart the way the four hand-written
        // copies did." They had drifted apart, in the direction of `deleteRows`
        // being the safer one.
        //
        // Measured, with the fixed sibling as the control, against a remote
        // that ignores the operator and returns every row:
        //
        //   updateRows -> modified_count 2, wrote ['r-old','r-new']   <- r-new
        //                                                 is INSIDE the window
        //   deleteRows -> deleted_count 1, deleted ['r-old']          <- right
        //
        // LATENT rather than live: no caller currently passes a range filter to
        // an update (checked, and probed behaviourally as well, since a filter
        // held in a variable is invisible to a literal grep — the blind spot
        // #1676 recorded for itself). But this is the branch
        // `databaseAdapter.findByIdAndUpdate` lands on rather than the row_id
        // fast path — see the #1591 note below — so it is the high-traffic one,
        // and an "archive instead of delete" retention change would create the
        // first real caller.
        //
        // tests/security/writePathRangeFilterSymmetry.test.js asserts the two
        // paths reach an IDENTICAL row set from a shared case table, so a
        // future one-sided fix fails regardless of which side is neglected.
        // That symmetry assertion is the actual fix here; this line is just the
        // part that makes it pass.
        rows = rows.filter(row => this._rowMatchesRangeFilters(row, filter));
        if (rows.length !== beforeCount) {
          console.warn(`[ZeroDB] updateRows post-filter: ${beforeCount} -> ${rows.length} rows for table ${tableName}`);
        }
      }

      if (rows.length === 0) {
        return { modified_count: 0, matched_count: 0 };
      }

      // Issue #1591: a RELATIVE update on this path was unguarded, and this is
      // the path almost all real traffic takes.
      //
      // #1573's fix guarded the row_id fast path above. But
      // databaseAdapter.findByIdAndUpdate tries `{ _id: id }` FIRST
      // (databaseAdapter.js:380-383), which is not a single-key row_id filter,
      // so it lands HERE instead — exactly as the #972 comment below already
      // warned about the dropped-operator bug. The window here is WIDER than
      // the fast path's: `row.row_data` is the snapshot from the queryTable
      // above, so read-to-write spans the whole query plus every preceding
      // row's PUT.
      //
      // Measured which shapes actually occur before choosing. All nine live
      // `$inc` sites target a SINGLE logical record — by `_id`
      // (integrationMarketplaceService, triggerEngineService,
      // messageTriggerController, documentTemplateService) or by a unique
      // business key — and zerodbSyncService's is on a Mongoose model that
      // never reaches this path at all. There is no bulk "increment across many
      // rows" caller, and such an operation is nearly always a modelling error.
      //
      // So: one row goes through the guarded single-row helper, and more than
      // one is REFUSED rather than silently applied unguarded.
      //
      // Deliberately NOT per-row retry. That turns one query into N+1 reads on
      // hot paths (emailTrackingService.openCount fires per email open), and it
      // has no honest answer for partial application — rows 1..k succeeding and
      // k+1 failing leaves modified_count either lying or meaningless, which is
      // #1550's failure mode. Refusing is cheap, truthful, and reversible if a
      // legitimate bulk caller ever appears.
      const relativeOps = RELATIVE_UPDATE_OPERATORS.filter(
        (op) => update && typeof update === 'object'
          && Object.prototype.hasOwnProperty.call(update, op)
      );

      if (relativeOps.length > 0) {
        if (rows.length > 1) {
          const error = new Error(
            `[ZeroDB #1591] Refusing a multi-row relative update (${relativeOps.join(', ')}) `
            + `on '${tableName}': the filter matched ${rows.length} rows. A relative update is `
            + 'applied by read-modify-write, so fanning it across rows cannot be made atomic '
            + 'or reported honestly on partial failure. Target a single row (by row_id or a '
            + 'unique id), or read the rows and write absolute values per row.'
          );
          error.code = 'MULTIROW_RELATIVE_UPDATE';
          error.table = tableName;
          error.matchedCount = rows.length;
          throw error;
        }

        const only = rows[0];
        if (only && only.row_id) {
          // Reuse #1573's verify-and-retry guard rather than keeping a second
          // copy of the logic — #979's four hand-written exact-match
          // predicates, one of which had drifted into reintroducing #970, are
          // the argument against duplication here.
          return await this._readModifyWriteRow(only.row_id, update, tableName);
        }
      }

      // Update each matching row by row_id.
      //
      // Reached for $set and bare-field updates only, which are legitimately
      // multi-row and whose last-writer-wins semantics are DEFINED rather than
      // accidental. Refusing those would be an outage — the opposite mistake.
      let modifiedCount = 0;
      for (const row of rows) {
        const rowId = row.row_id;
        if (rowId) {
          // Issue #972: the SECOND copy of the broken `update.$set || update`
          // unwrap lived here. This is the more commonly taken path, since
          // databaseAdapter resolves business ids into non-row_id filters — so
          // fixing only the fast path above would have left most of the nine
          // affected call sites still silently no-op'ing.
          const newRowData = this._applyUpdateToRowData(row.row_data, update, tableName);

          await this._withRetry(() => this.client.put(
            `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows/${rowId}`,
            { row_data: newRowData }
          ));
          modifiedCount++;
        }
      }

      return { modified_count: modifiedCount, matched_count: rows.length };
    } catch (error) {
      console.error('Error updating rows:', error.message);
      throw error;
    }
  }

  /**
   * Delete rows from a table
   * @param {string} tableName - Name of the table
   * @param {Object} options - Delete options
   * @param {Object} options.filter - Filter conditions
   * @returns {Object} Delete result
   */
  async deleteRows(tableName, options) {
    // Catch the wrong call shape early with a message that names the fix.
    // Several callers passed the filter directly as the second argument
    // (deleteRows(table, { id })), leaving options.filter undefined — which then
    // surfaced as the generic no-constraint refusal below and was repeatedly
    // misdiagnosed as an id-field problem (#829, #835, #844).
    if (options && typeof options === 'object' && !('filter' in options)) {
        throw new Error(
            `deleteRows: options has no 'filter' key — did you mean ` +
            `deleteRows('${tableName}', { filter: {...} })?`
        );
    }
    if (this.useLocalFallback) {
      return this._localDelete(tableName, options);
    }
    try {
      const { filter } = options;

      // Refuse an unconstrained delete outright. A filter whose every value
      // is null/undefined (e.g. { _id: undefined } from a caller that failed
      // to resolve a real id) would otherwise fall through to the post-filter
      // below, which treats a null/undefined value as "skip this field" —
      // with nothing left to constrain the match, every row in the table
      // would pass and get deleted. This exact bug deleted every row of a
      // ShareClass table in production (issue #818). Fail loudly instead.
      const hasAnyConstraint = filter && typeof filter === 'object' &&
        Object.values(filter).some(v => v !== null && v !== undefined);
      if (!hasAnyConstraint) {
        throw new Error(
          `deleteRows refused: filter for table '${tableName}' has no non-null/undefined constraints — would match every row`
        );
      }

      // Fast path: if filtering by row_id directly, skip query and delete immediately
      // row_id is a top-level ZeroDB column, not inside row_data, so queryTable won't find it
      //
      // Issue #1623: taken whenever row_id is PRESENT, for the same reason as
      // updateRows above — the old arity gate silently disabled the whole
      // operation for any caller that added a second constraint. Here the
      // stakes are higher than a lost edit: a tenancy-hardened delete that
      // quietly deletes nothing and returns `{ deleted_count: 0 }` reads as
      // "already gone" and leaves the row in place.
      //
      // Additional terms are VERIFIED against the fetched row before deleting,
      // so `{ row_id, companyId }` genuinely refuses another tenant's row
      // instead of merely failing to find it.
      if (filter && filter.row_id) {
        return await this._deleteRowByIdWithFilter(filter, tableName);
      }

      // First, find matching rows to get their row_ids
      const queryResult = await this.queryTable(tableName, { filter });

      // Issue #1326: refuse to report a FAILED query as a successful no-op.
      //
      // This is the worst instance of the dropped-marker family, and it sits
      // two methods below #1082's own fix in this same file. `queryTable`
      // RESOLVES with a marked empty array for a missing table rather than
      // throwing, and the `rows.filter(...)` below returns a NEW array that
      // does not carry the marker — so a 404 reached
      // `if (rows.length === 0) return { deleted_count: 0 };`
      // and the caller got a 200 reporting that nothing matched. A missing
      // table is a configuration or migration fault; swallowing it as "matched
      // nothing" is how #1020's table split stayed invisible.
      //
      // Checked BEFORE the unwrap, because the unwrap is where the marker dies.
      if (queryDidFail(queryResult)) {
        throw new Error(
          `[ZeroDB #1326] deleteRows refused: the query for table '${tableName}' ` +
          `FAILED (${queryResult.error || TABLE_NOT_FOUND}) rather than matching no rows. ` +
          `Reporting this as a no-op write would hide a missing table. Verify the ` +
          `table name — see #1023 for the model-to-table drift and #1020 for what ` +
          `an orphaned table costs.`
        );
      }

      let rows = queryResult.data || queryResult || [];

      // ALWAYS post-filter for exact match to prevent deleting unrelated rows
      // ZeroDB does substring matching on JSON fields, so we must verify exact equality
      //
      // Issue #979: kept even though queryTable now applies the same predicate
      // — see the matching note in updateRows. A method that deletes rows
      // should carry its own guard, not inherit one.
      if (filter && typeof filter === 'object') {
        const beforeCount = rows.length;
        rows = rows.filter(row => this._rowMatchesFilterExactly(row, filter));
        // Issue #1823: and then VERIFY the range operators that
        // `_rowMatchesFilterExactly` deliberately skips.
        //
        // That predicate returns `true` for any object-valued filter
        // (:1253-1255), for a stated and correct reason: `{ $gte: ... }` cannot
        // be decided by string equality, and rejecting such rows would make
        // every range READ return nothing. Sound for a read.
        //
        // For a DELETE it means this guard — whose own comment above says
        // "ALWAYS post-filter for exact match to prevent deleting unrelated
        // rows" — did not cover range filters AT ALL. The safety of every
        // range-filtered delete rested entirely on the remote honouring the
        // operator, and if the operator were ignored or mis-parsed, this method
        // deleted EVERY row it fetched and reported `{ deleted_count: N }` as
        // success. That is #818's exact failure mode (a filter degrading to
        // "match everything" on a delete) in the one branch #818's fix does not
        // reach — and `emailTrackingService.cleanupOldRecords` is a real caller
        // of precisely this shape.
        //
        // Measured: with a remote that ignores `$lt`, a 90-day retention sweep
        // deleted the row INSIDE the window as well as the old one.
        //
        // Reads stay permissive; only deletes are verified. Narrowing reads to
        // protect deletes would be the #1007 availability regression, and the
        // read path has no destructive failure mode to protect against.
        rows = rows.filter(row => this._rowMatchesRangeFilters(row, filter));
        if (rows.length !== beforeCount) {
          console.warn(`[ZeroDB] deleteRows post-filter: ${beforeCount} -> ${rows.length} rows for table ${tableName}`);
        }
      }

      if (rows.length === 0) {
        return { deleted_count: 0 };
      }

      // Delete each matching row by row_id
      let deletedCount = 0;
      for (const row of rows) {
        const rowId = row.row_id;
        if (rowId) {
          await this.client.delete(
            `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows/${rowId}`
          );
          deletedCount++;
        }
      }

      return { deleted_count: deletedCount };
    } catch (error) {
      console.error('Error deleting rows:', error.message);
      throw error;
    }
  }

  /**
   * Count rows in a table
   * @param {string} tableName - Name of the table
   * @param {Object} filter - Filter conditions
   * @returns {number} Count of matching rows
   */
  async countRows(tableName, filter = {}) {
    if (this.useLocalFallback) {
      const results = this._localQuery(tableName, { filter });
      const data = results.data || results || [];
      return data.length;
    }
    try {
      // Issue #2149: the filter is normalised exactly as queryTable normalises
      // it, so a count and the listing it paginates (paymentService, rlhf
      // feedback) apply the same predicate. Before this, countRows sent the
      // raw filter — a boolean constraint went out as a JSON boolean here and
      // as the string 'true' from queryTable.
      const normalizedFilter = this._normalizeFilterForZeroDB(filter);

      // Issue #1033: same evaporation check as the other read paths, against
      // what will actually be serialised — a wrong count is how #875's
      // pagination silently reported another tenant's totals.
      this._reportVanishedFilter(tableName, filter, normalizedFilter, 'countRows');

      // Issue #2149: use Cloud's dedicated count endpoint.
      //
      // This POSTed to `/query` and returned `response.data.count`. Cloud's
      // `/query` answers MongoQueryResponse — `{ total, skip, limit, has_more,
      // filter_summary, execution_time_ms, data }` — with no `count`, so every
      // remote count was `undefined`. `DocumentFolder.hasChildren` /
      // `hasDocuments` compare `count > 0`, so a NON-empty folder validated as
      // empty and could be deleted; payment pagination got `NaN` pages.
      //
      // `POST /tables/{t}/count` takes the same MongoQueryRequest body and
      // answers CountRowsFilteredResponse `{ count, table, filter_summary }`,
      // where `count` is a required integer — a real count of every match,
      // not a page of rows.
      const response = await this.client.post(
        `/api/v1/projects/${this.projectId}/database/tables/${tableName}/count`,
        { filter: normalizedFilter }
      );
      const count = response?.data?.count;
      // Fail loudly. Returning a non-number is what made this bug silent: every
      // caller does arithmetic or a `> 0` comparison on it, and `undefined`
      // flows through both without an error.
      if (typeof count !== 'number' || !Number.isFinite(count)) {
        throw new Error(
          `[ZeroDB #2149] countRows on '${tableName}': the count response carried no ` +
          `numeric 'count' (got ${JSON.stringify(response?.data)?.slice(0, 200)}). ` +
          'Refusing to return a non-number count.'
        );
      }
      return count;
    } catch (error) {
      console.error('Error counting rows:', error.message);
      throw error;
    }
  }
  
  /**
   * Upsert a vector embedding
   * @param {Array} vectorEmbedding - Vector embedding array
   * @param {string} namespace - Vector namespace
   * @param {Object} metadata - Vector metadata
   * @param {string} document - Associated document text
   * @param {string} source - Vector source
   * @returns {Object} Vector details
   */
  async upsertVector(vectorEmbedding, namespace = 'default', metadata = {}, document = '', source = '') {
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/vectors/upsert`, {
        vector_embedding: vectorEmbedding,
        namespace,
        vector_metadata: metadata,
        document,
        source
      });
      return response.data;
    } catch (error) {
      console.error('Error upserting vector:', error.message);
      throw error;
    }
  }
  
  /**
   * Search vectors by similarity
   * @param {Array} queryVector - Query vector for similarity search
   * @param {number} limit - Maximum number of results
   * @param {string} namespace - Search namespace
   * @returns {Object} Search results
   */
  async searchVectors(queryVector, limit = 10, namespace = 'default') {
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/vectors/search`, {
        query_vector: queryVector,
        limit,
        namespace
      });
      return response.data;
    } catch (error) {
      console.error('Error searching vectors:', error.message);
      throw error;
    }
  }
  
  /**
   * List vectors
   * @param {string} namespace - Filter by namespace
   * @param {number} skip - Number of records to skip
   * @param {number} limit - Maximum records to return
   * @returns {Array} List of vectors
   */
  async listVectors(namespace = 'default', skip = 0, limit = 100) {
    try {
      const response = await this.client.get(`/api/v1/projects/${this.projectId}/database/vectors`, {
        params: { namespace, skip, limit }
      });
      return response.data;
    } catch (error) {
      console.error('Error listing vectors:', error.message);
      throw error;
    }
  }
  
  /**
   * Store memory record
   * @param {string} agentId - Agent identifier
   * @param {string} sessionId - Session identifier
   * @param {string} role - Role (user/assistant/system)
   * @param {string} content - Memory content
   * @param {Object} metadata - Memory metadata
   * @returns {Object} Memory record
   */
  async storeMemory(agentId, sessionId, role, content, metadata = {}) {
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/memory`, {
        agent_id: agentId,
        session_id: sessionId,
        role,
        content,
        memory_metadata: metadata
      });
      return response.data;
    } catch (error) {
      console.error('Error storing memory:', error.message);
      throw error;
    }
  }
  
  /**
   * List memory records
   * @param {string} agentId - Filter by agent
   * @param {string} sessionId - Filter by session
   * @param {string} role - Filter by role
   * @param {number} skip - Number of records to skip
   * @param {number} limit - Maximum records to return
   * @returns {Array} List of memory records
   */
  async listMemory(agentId, sessionId, role, skip = 0, limit = 100) {
    try {
      const params = { skip, limit };
      if (agentId) params.agent_id = agentId;
      if (sessionId) params.session_id = sessionId;
      if (role) params.role = role;
      
      const response = await this.client.get(`/api/v1/projects/${this.projectId}/database/memory`, {
        params
      });
      return response.data;
    } catch (error) {
      console.error('Error listing memory:', error.message);
      throw error;
    }
  }
  
  /**
   * Publish event
   * @param {string} topic - Event topic
   * @param {Object} eventPayload - Event data
   * @returns {Object} Published event
   */
  async publishEvent(topic, eventPayload) {
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/events`, {
        topic,
        event_payload: eventPayload
      });
      return response.data;
    } catch (error) {
      console.error('Error publishing event:', error.message);
      throw error;
    }
  }
  
  /**
   * List events
   * @param {string} topic - Filter by topic
   * @param {number} skip - Number of records to skip
   * @param {number} limit - Maximum records to return
   * @returns {Array} List of events
   */
  async listEvents(topic, skip = 0, limit = 100) {
    try {
      const params = { skip, limit };
      if (topic) params.topic = topic;
      
      const response = await this.client.get(`/api/v1/projects/${this.projectId}/database/events`, {
        params
      });
      return response.data;
    } catch (error) {
      console.error('Error listing events:', error.message);
      throw error;
    }
  }
  
  /**
   * Upload file metadata
   * @param {string} fileKey - File storage key
   * @param {string} fileName - Original filename
   * @param {string} contentType - MIME type
   * @param {number} sizeBytes - File size
   * @param {Object} metadata - File metadata
   * @returns {Object} File record
   */
  async uploadFileMetadata(fileKey, fileName, contentType, sizeBytes, metadata = {}) {
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/files`, {
        file_key: fileKey,
        file_name: fileName,
        content_type: contentType,
        size_bytes: sizeBytes,
        file_metadata: metadata
      });
      return response.data;
    } catch (error) {
      console.error('Error uploading file metadata:', error.message);
      throw error;
    }
  }
  
  /**
   * List files
   * @param {number} skip - Number of records to skip
   * @param {number} limit - Maximum records to return
   * @returns {Array} List of files
   */
  async listFiles(skip = 0, limit = 100) {
    try {
      const response = await this.client.get(`/api/v1/projects/${this.projectId}/database/files`, {
        params: { skip, limit }
      });
      return response.data;
    } catch (error) {
      console.error('Error listing files:', error.message);
      throw error;
    }
  }
  
  /**
   * Log RLHF dataset
   * @param {string} inputPrompt - Input prompt
   * @param {string} modelOutput - Model output
   * @param {string} sessionId - Session identifier
   * @param {number} rewardScore - Reward score
   * @param {string} notes - Feedback notes
   * @returns {Object} RLHF dataset record
   */
  async logRLHF(inputPrompt, modelOutput, sessionId, rewardScore, notes = '') {
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/rlhf/log`, {
        input_prompt: inputPrompt,
        model_output: modelOutput,
        session_id: sessionId,
        reward_score: rewardScore,
        notes
      });
      return response.data;
    } catch (error) {
      console.error('Error logging RLHF:', error.message);
      throw error;
    }
  }

  /**
   * Store agent log
   * @param {string} agentId - Agent identifier
   * @param {string} sessionId - Session identifier
   * @param {string} logLevel - Log level
   * @param {string} logMessage - Log message
   * @param {Object} rawPayload - Additional log data
   * @returns {Object} Agent log record
   */
  async storeAgentLog(agentId, sessionId, logLevel, logMessage, rawPayload = {}) {
    try {
      const response = await this.client.post(`/api/v1/projects/${this.projectId}/database/agent/log`, {
        agent_id: agentId,
        session_id: sessionId,
        log_level: logLevel,
        log_message: logMessage,
        raw_payload: rawPayload
      });
      return response.data;
    } catch (error) {
      console.error('Error storing agent log:', error.message);
      throw error;
    }
  }

  /**
   * List agent logs
   * @param {string} agentId - Filter by agent
   * @param {string} sessionId - Filter by session
   * @param {string} logLevel - Filter by log level
   * @param {number} skip - Number of records to skip
   * @param {number} limit - Maximum records to return
   * @returns {Array} List of agent logs
   */
  async listAgentLogs(agentId, sessionId, logLevel, skip = 0, limit = 100) {
    try {
      const params = { skip, limit };
      if (agentId) params.agent_id = agentId;
      if (sessionId) params.session_id = sessionId;
      if (logLevel) params.log_level = logLevel;

      const response = await this.client.get(`/api/v1/projects/${this.projectId}/database/agent/logs`, {
        params
      });
      return response.data;
    } catch (error) {
      console.error('Error listing agent logs:', error.message);
      throw error;
    }
  }

  /**
   * Insert row(s) into a table
   * @param {string} tableName - Name of the table
   * @param {Object|Array} rowData - Row data (single object or array of objects)
   * @returns {Object} Insert result with created row IDs
   */
  async insertRow(tableName, rowData) {
    if (this.useLocalFallback) {
      const rows = Array.isArray(rowData) ? rowData : [rowData];
      return this.insertRows(tableName, rows);
    }
    try {
      // If array, insert each row individually
      if (Array.isArray(rowData)) {
        const results = [];
        for (const row of rowData) {
          const response = await this.client.post(
            `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows`,
            { row_data: row }
          );
          results.push(response.data);
        }
        return { data: results };
      }

      // Single row insert
      const response = await this._withRetry(() => this.client.post(
        `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows`,
        { row_data: rowData }
      ));
      return { data: [response.data] };
    } catch (error) {
      console.error('Error inserting row:', error.message);
      throw error;
    }
  }

  /**
   * Query rows from a table
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter (MongoDB-style query object)
   * @param {Object} options - Query options (skip, limit, sort)
   * @returns {Array} Query results
   */
  async queryRows(tableName, query = {}, options = {}) {
    // Issue #1602: queryRows was the ONLY read method on this service with no
    // `useLocalFallback` branch. queryTable, countRows and listTables all have
    // one, so with the fallback engaged — which is what an expired credential
    // leaves behind (#1409) — a caller using queryRows got a raw 401 where the
    // identical call through queryTable would have been served locally.
    //
    // Found while diagnosing tests/security/zerodb-security.test.js, whose
    // round-trip cases insert via insertRow and read back via queryRows: the
    // write was served locally and the read went to the network, so the two
    // halves disagreed about which store they were even using.
    //
    // Routed through the same `_localQuery` path and the same #1409 marker as
    // queryTable, so an empty local read reports LOCAL_FALLBACK rather than
    // passing as a real empty table.
    if (this.useLocalFallback) {
      const local = this._localQuery(tableName, { ...options, filter: query });
      const rows = Array.isArray(local) ? local : (local?.data || []);
      if (rows.length === 0) {
        return markQueryFailedPreservingShape(local, LOCAL_FALLBACK, tableName);
      }
      return local;
    }
    try {
      const params = { ...options };
      if (Object.keys(query).length > 0) {
        // Issue #1033: this is the clearest instance of the evaporation.
        // Object.keys({ companyId: undefined }) has length 1, so the branch is
        // taken — and then JSON.stringify produces '{}', sending an
        // unconstrained filter. The guard sits inside the branch precisely
        // because the length check already passed.
        this._reportVanishedFilter(tableName, query, query, 'queryRows');
        params.filter = JSON.stringify(query);
      }
      const response = await this.client.get(
        `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows`,
        { params }
      );
      return response.data;
    } catch (error) {
      console.error('Error querying rows:', error.message);
      throw error;
    }
  }

  /**
   * Update rows in a table (alternate signature)
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter to match rows
   * @param {Object} update - Update operations (MongoDB-style update object)
   * @returns {Object} Update result with count of modified rows
   */
  async updateRowsByQuery(tableName, query, update) {
    // Delegate to the main updateRows method
    return this.updateRows(tableName, { filter: query, update });
  }

  /**
   * Delete rows from a table (alternate signature)
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter to match rows
   * @returns {Object} Delete result with count of deleted rows
   */
  async deleteRowsByQuery(tableName, query) {
    // Delegate to the main deleteRows method
    return this.deleteRows(tableName, { filter: query });
  }

  /**
   * Delete a specific row by its row_id directly
   * @param {string} tableName - Name of the table
   * @param {string} rowId - The row_id to delete
   * @returns {Object} Delete result
   */
  async deleteRowById(tableName, rowId) {
    if (this.useLocalFallback) {
      const table = this._localStore[tableName] || [];
      const idx = table.findIndex(r => r.row_id === rowId);
      if (idx === -1) return { deleted_count: 0 };
      table.splice(idx, 1);
      return { deleted_count: 1 };
    }
    try {
      await this.client.delete(
        `/api/v1/projects/${this.projectId}/database/tables/${tableName}/rows/${rowId}`
      );
      return { deleted_count: 1 };
    } catch (error) {
      if (error.response?.status === 404) {
        return { deleted_count: 0 };
      }
      console.error('Error deleting row by ID:', error.message);
      throw error;
    }
  }

  // =========================================================================
  // In-memory fallback implementations (used when remote ZeroDB is unreachable)
  // =========================================================================

  /**
   * @param {Object} item - a row's `row_data`, or the whole `{ row_id, row_data }`
   *   wrapper. Both are accepted; see the `row_id` note below.
   * @param {Object} filter
   * @returns {boolean}
   */
  _localMatchesFilter(item, filter) {
    if (!filter || Object.keys(filter).length === 0) return true;

    // Issue #1624: a filter on `row_id` matched NOTHING here, silently.
    //
    // The local store's shape is `{ row_id, row_data }` (:295), so `row_id`
    // lives on the WRAPPER and is not a `row_data` key. All three callers
    // (_localQuery, _localUpdate, _localDelete) pass `entry.row_data`, so the
    // matcher never saw `row_id`, every comparison read `undefined`, and the
    // filter matched zero rows — while updateRows/deleteRows returned a
    // success-shaped `{ modified_count: 0 }` / `{ deleted_count: 0 }`.
    //
    // `_id` was never broken, by an accident of insertion: :522 copies it INTO
    // row_data (`{ ...row, _id: row._id || rowId }`). `row_id` gets no such
    // copy. So this is specifically a WRAPPER-KEY problem, not "ids do not work
    // in the local engine".
    //
    // Why it matters even though the fallback never runs in production
    // (initialize() gates it on NODE_ENV !== 'production', :382-384):
    // `{ filter: { row_id } }` is the canonical single-row write that #835,
    // #829 and #1603 all deliberately converted to. On this engine those fixed
    // handlers were no-ops REPORTING SUCCESS, so a test could neither prove the
    // write happened nor catch a regression that stopped it happening. That is
    // the false-confidence class _localUpdate's own #972 comment argues
    // against, and #1355 documents.
    //
    // The fix already existed twelve lines from the bug: the REMOTE post-filter
    // `_rowMatchesFilterExactly` (:1047-1048) resolves each key against
    // row_data and FALLS BACK to the wrapper. Mirrored here so the two matchers
    // agree — #1260 corrected dotted-path resolution in both and revisited this
    // split in neither, which is how one ended up handling it and the other not.
    //
    // The fallback is deliberately "row_data first, wrapper second", never
    // "ignore a key absent from row_data": treating a missing key as a match
    // would turn a silent no-op into a silent MASS update or delete, which is
    // strictly worse than the bug being fixed. Both directions are asserted in
    // tests/security/localEngineRowIdFilter.test.js.
    const wrapper = item;
    const data = (item && item.row_data) || item || {};

    return Object.entries(filter).every(([key, value]) => {
      // Issue #1260: resolved as a path so a DOTTED key ('metadata.companyId')
      // reaches the nested value. `item[key]` was undefined for every real row,
      // which made dotted equality match nothing and dotted $ne match EVERY
      // tenant — the local-fallback engine serves every dev and test run.
      const fromData = resolveFilterPath(data, key);
      const actual = fromData !== undefined
        ? fromData
        : resolveFilterPath(wrapper, key);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Issue #2127: `$in` and `$ne` compare through the SAME coercion as the
        // equality branch below, because `Array.prototype.includes` and `!==`
        // are both strict and `row_data` holds a declared numeric as TEXT
        // (#1220).
        //
        // `$ne` is the one that matters most, and it is not merely a fidelity
        // bug: with a strict `!==`, `{ v: { $ne: 3 } }` returned TRUE for the
        // row whose `v` is `'3'`, so the row the caller asked to EXCLUDE was
        // included. Measured against `_localUpdate` over a two-row store before
        // the fix: `modified_count: 2`, both rows touched. That is #818's
        // "the filter degrades to match everything" shape on a WRITE path —
        // the same failure #1823 added `verifyRangeOperators` to prevent for
        // the range operators, in the branch that fix did not reach.
        if (value.$in) return value.$in.some((v) => filterValuesEqual(actual, v));
        if (value.$ne) return !filterValuesEqual(actual, value.$ne);
        // Issue #1823: routed through `compareRange`, which normalises a
        // string/Date operand pair before comparing. A bare `<` coerces a Date
        // to epoch ms and an ISO string to NaN, and every NaN comparison is
        // false in BOTH directions — so an adapter-created row (whose
        // `createdAt` is an ISO string since #1676) was unmatchable against the
        // `Date` bound every call site passes.
        //
        // `'$gt' in value` rather than `value.$gt`: the truthiness test failed
        // for a bound of 0 (a legitimate numeric or epoch bound) and fell
        // through to the equality branch below, silently turning a range query
        // into `actual === { $gt: 0 }` — never true. Same latent shape as the
        // operator-drop families this file already documents.
        if ('$gt' in value) return compareRange('$gt', actual, value.$gt);
        if ('$gte' in value) return compareRange('$gte', actual, value.$gte);
        if ('$lt' in value) return compareRange('$lt', actual, value.$lt);
        if ('$lte' in value) return compareRange('$lte', actual, value.$lte);
        if (value.$regex) return new RegExp(value.$regex, value.$options || '').test(actual);
      }
      // Issue #2127: the same comparison the REMOTE post-filter has always
      // used. A bare `actual === value` made the two matchers disagree about
      // the same row and the same filter — a numeric filter (which callers
      // deliberately send, e.g. documentVersionController's `parseInt`) missed
      // a stored `'3'`, so a read returned nothing and an update or delete was
      // a silent no-op REPORTING SUCCESS. See `filterValuesEqual`.
      //
      // Booleans are affected here too, despite `_normalizeFilterForZeroDB`
      // stringifying them: `queryTable`'s local branch returns before the
      // normaliser ever runs, so this matcher sees the raw `true` against a
      // stored `'true'` — the very value the normaliser puts on the wire.
      return filterValuesEqual(actual, value);
    });
  }

  _localQuery(tableName, options = {}) {
    const { filter = {}, skip = 0, limit = 100, sort = {} } = options;
    const table = this._localStore[tableName] || [];

    let results = table.filter(entry =>
      // Issue #1624: the WHOLE wrapper, not entry.row_data — the matcher
      // resolves row_data first and falls back to the wrapper, which is what
      // lets a `row_id` filter match. Passing row_data alone hid row_id.
      this._localMatchesFilter(entry, filter)
    );

    // Sort
    const sortKeys = Object.entries(sort);
    if (sortKeys.length > 0) {
      // Issue #1676: a TOTAL comparator.
      //
      // This read `if (av < bv) … if (av > bv) …` and otherwise returned 0. For
      // an `undefined` key BOTH comparisons are false, so a row missing the
      // sort key compared "equal" to every other row — which is not a valid
      // comparator contract. On a mixed table (some rows model-created with a
      // `createdAt`, some adapter-created without, before #1676's seeding) the
      // resulting order depended on input order and could differ between
      // identical queries, so paginating over it could show a row on two pages
      // or on neither. That presents as a flaky frontend rather than as a bug
      // here.
      //
      // Missing keys sort LAST in both directions. Last rather than by `dir` is
      // deliberate: "no timestamp" is not "the oldest", and a `-1` sort meaning
      // "newest first" should not surface undated rows at the top of the page.
      // Issue #2109: compare two numeric-looking operands NUMERICALLY.
      //
      // Every field here lives in `row_data`, and ZeroDB returns declared
      // numeric columns as STRINGS (#1220, measured live) — the base model
      // enforces neither declared types nor `required` (#1189). So a bare `<`
      // compared '11' against '9' character-by-character and ranked a genuine
      // v11 BELOW a genuine v9. Measured over 11 document versions, a
      // descending sort gave 9,8,7,6,5,4,3,2,11,10,1 — which made
      // `archiveOldVersions` archive the two NEWEST versions of a legal
      // document while retaining four older ones.
      //
      // BOTH operands must be numeric-looking, not either. A mixed column
      // ('10' alongside 'draft') must keep its existing string order:
      // coercing one side would make the comparison depend on which half of
      // the pair happened to be a number, which is not a valid comparator and
      // would reorder genuine strings elsewhere in the application. This one
      // comparator serves every sorted read, so widening it beyond
      // number-vs-number would be a far larger regression than the bug.
      //
      // Deliberately NOT parsing dates here. ISO-8601 strings already sort
      // correctly as text, and a non-ISO date is a different defect with a
      // different fix — #2075 ordered those in-process by a parsed timestamp
      // rather than teaching this comparator about date formats, and that
      // separation is worth keeping.
      //
      // `Number.isFinite(Number(v))` and not `parseFloat`: parseFloat('1e5abc')
      // is 100000, so it would silently accept a corrupted value as a confident
      // number. Empty string is excluded explicitly — Number('') is 0, finite,
      // so '' would otherwise sort as a numeric zero against real numbers
      // instead of as the string it is.
      const numericLike = (v) =>
        (typeof v === 'number' || (typeof v === 'string' && v.trim() !== ''))
        && Number.isFinite(Number(v));

      results.sort((a, b) => {
        for (const [key, dir] of sortKeys) {
          const av = a.row_data[key], bv = b.row_data[key];
          const aMissing = av === undefined || av === null;
          const bMissing = bv === undefined || bv === null;
          if (aMissing && bMissing) continue;
          if (aMissing) return 1;
          if (bMissing) return -1;

          // Issue #2109: numeric comparison when, and only when, both sides are
          // numbers. Falls through to the original string comparison otherwise.
          if (numericLike(av) && numericLike(bv)) {
            const an = Number(av), bn = Number(bv);
            if (an < bn) return dir === -1 ? 1 : -1;
            if (an > bn) return dir === -1 ? -1 : 1;
            continue;
          }

          if (av < bv) return dir === -1 ? 1 : -1;
          if (av > bv) return dir === -1 ? -1 : 1;
        }
        return 0;
      });
    }

    const total = results.length;
    if (limit > 0) {
      results = results.slice(skip, skip + limit);
    } else {
      results = [];
    }
    return { data: results, total };
  }

  _localUpdate(tableName, options) {
    const { filter, update } = options;
    const table = this._localStore[tableName] || [];
    let modifiedCount = 0;

    // Issue #972: the THIRD copy of the broken `update.$set || update` unwrap
    // lived here. Keeping it broken while fixing the remote paths would be
    // worse than leaving both broken: the local store backs dev mode and a
    // large part of the test suite, so tests would pass on semantics
    // production does not have — the same class of false confidence #1355
    // documents for the global ZeroDB mock.
    // Issue #1624: the whole wrapper, so a `row_id` filter is visible. See
    // _localMatchesFilter.
    const matched = table.filter((entry) => this._localMatchesFilter(entry, filter));

    // Compute every new row BEFORE mutating any, so an unsupported operator
    // throws with the store untouched rather than half-applied across rows.
    const computed = matched.map((entry) => ({
      entry,
      next: this._applyUpdateToRowData(entry.row_data, update, tableName),
    }));

    for (const { entry, next } of computed) {
      // Replace the contents in place: callers hold references to row_data,
      // and $pull/$push produce new arrays that must land on the same object.
      for (const key of Object.keys(entry.row_data)) {
        if (!Object.prototype.hasOwnProperty.call(next, key)) delete entry.row_data[key];
      }
      Object.assign(entry.row_data, next);
      modifiedCount++;
    }
    return { modified_count: modifiedCount, matched_count: modifiedCount };
  }

  _localDelete(tableName, options) {
    const { filter } = options;
    if (!this._localStore[tableName]) return { deleted_count: 0 };
    const before = this._localStore[tableName].length;
    this._localStore[tableName] = this._localStore[tableName].filter(
      // Issue #1624: the whole wrapper, so a `row_id` filter is visible.
      entry => !this._localMatchesFilter(entry, filter)
    );
    return { deleted_count: before - this._localStore[tableName].length };
  }
}

// Export singleton instance
const instance = new ZeroDBService();

// Issue #1082: the marker helpers belong to the module, not to an instance,
// but callers only ever see the singleton — so attach them here rather than
// changing the export shape (which the ~150 `require('./zerodbService')` call
// sites would all have to be checked against).
instance.markQueryFailed = markQueryFailed;
// Issue #1326: the shared unwrap, so the ~15 hand-rolled copies of the
// unwrap-and-map idiom can be replaced by one implementation that propagates
// #1082's marker instead of silently discarding it.
instance.unwrapRows = unwrapRows;
instance.queryDidFail = queryDidFail;
instance.TABLE_NOT_FOUND = TABLE_NOT_FOUND;
// Issue #1409: exported so a count/audit harness can distinguish "the table is
// empty" from "I was reading an in-memory fallback because the credential
// failed" without hardcoding the string.
instance.LOCAL_FALLBACK = LOCAL_FALLBACK;
instance.normalizeBaseURL = normalizeBaseURL;
// Issue #1260: exported so any future caller resolves a dotted filter key the
// same single way, rather than re-deriving a flat lookup that silently matches
// nothing. #979's four hand-written copies of the exact-match predicate — one
// of which had already drifted into reintroducing #970 — are the argument.
instance.resolveFilterPath = resolveFilterPath;
// Issue #953: exported so the "no such row" vs "the request failed" decision
// has exactly one definition that a test can pin, rather than a fourth
// hand-written 404 matcher. Two earlier copies of that matcher were
// case-sensitive against ZeroDB's capitalised body and therefore never fired.
instance.isRowNotFound = isRowNotFound;
// Issue #1602: expose the CLASS, not just the singleton.
//
// tests/security/zerodb-security.test.js needs a second, differently-
// credentialed client to assert that an invalid token is refused, and reached
// for it as
//
//     new (require('./zerodbService').constructor)()
//
// which works only while the export is a real instance. Under
// tests/setup.js's repo-wide mock the export is a plain object literal, so
// `.constructor` is `Object` and `new Object()` yields something carrying none
// of the service's methods — producing
// `TypeError: invalidService.listTables is not a function`, which reads as a
// missing implementation rather than a test-construction problem.
//
// Naming the class makes the intent explicit and survives whatever the module
// export is replaced with, so a caller asking for the class by name gets the
// class rather than whatever `.constructor` happens to resolve to.
instance.ZeroDBService = ZeroDBService;

module.exports = instance;