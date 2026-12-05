/**
 * ZeroDB Base Model
 *
 * Provides a Mongoose-like interface for ZeroDB operations.
 * This adapter allows seamless migration from Mongoose to ZeroDB.
 */

const zerodbService = require('../../services/zerodbService');
// Issue #1326: own module — zerodbService is mocked by 108 test files with
// hand-written factories, so a pure helper on it is absent in all of them.
const rowUnwrap = require('../../services/zerodbRowUnwrap');
const { v4: uuidv4 } = require('uuid');
const logger = require('../../utils/logger');

/**
 * Issue #1189: schema enforcement for ZeroDBModel.
 *
 * THE GAP
 *
 * Every model is built by `createModel(tableName, schema)`, and the constructor
 * stores `this.schema` — then nothing ever reads it. 115 models declare 595
 * `required: true` fields and 107 declare `enum` constraints, and none of that
 * metadata was ever checked. `create(data)` passed `data` straight through.
 *
 * WHY IT IS A SECURITY GAP AND NOT JUST DATA HYGIENE
 *
 * #1178: a grant created with no `employeeId`/`userId` bypasses
 * `assertUserOwnership`'s employee self-service check, because that function
 * reads an unset ownership field as "no constraint" rather than "deny". The
 * missing validation is why such a record can exist at all. #164 (SAFE), #166
 * (VestingSchedule) and #168 (MaterialEvent) each hand-fixed this for ONE model;
 * this is the shared root cause behind that family, and nothing stopped an Nth
 * recurrence in any of the other ~112 models.
 *
 * WHY ENFORCEMENT IS OPT-IN PER MODEL
 *
 * #1189 is explicit that this "should not be a flag-day change across all 118
 * models", because callers may currently rely on partial data succeeding. That
 * is not hypothetical caution — it is exactly how #1007 broke SPV lifecycle
 * transitions and taxDocumentController's same-company access: a narrowing that
 * looked obviously-correct and failed closed on legitimate traffic. "It fails
 * closed so it must be safe" is the reasoning to avoid.
 *
 * So the mechanism ships complete, and the DEFAULT is report-only: a violation
 * logs loudly, naming table and fields, and the write proceeds. A model opts
 * into rejection by declaring `enforceSchema: true` in its schema options.
 * Turning a model on is then a small, reviewable, independently-revertable
 * change with its own regression test, which is the rollout #1189 asks for.
 *
 * This mirrors the convention already established in this codebase for exactly
 * this situation: #1033's vanished-filter detector and #1082's queryFailed
 * marker are both measure-first for the same reason.
 */

/** Fields the adapter synthesises; never caller-supplied, never validated. */
/**
 * Issue #1222: bounds for the client-side fallback scan in findOne/findById.
 *
 * The fallback exists because ZeroDB cannot filter inside `row_data`, so when
 * the server-side filter returns nothing the model re-reads and matches in JS.
 * That scan was a single `find({}, { limit: 200 })`, which silently reported a
 * genuinely-present row as absent on any table past ~200 rows.
 *
 * PAGE_SIZE is the per-request page. 200 was kept rather than raised: the
 * problem was never the page size but the absence of a second page, and a
 * larger single read costs more memory on every fallback for no benefit.
 *
 * MAX_SCAN_PAGES bounds the total work so a pathological table cannot spin
 * forever — 50 pages is 10,000 rows.
 *
 * Issue #1752 corrected two claims that used to sit here.
 *
 * (1) "comfortably past every table in this deployment" was FALSE in
 * production. `stakeholders` reaches the bound, measured live: a `findOne` for
 * a self-registered investor walks all 10,000 rows, takes 20-35 seconds, and
 * always runs to the bound because that investor has no stakeholder row by
 * construction. Clients time out at ~30s, which the edge records as 499 — and
 * those 499s were misread as the "residual 500" of #1609 for hours, because no
 * 500 was ever actually emitted.
 *
 * (2) "is reported as INCONCLUSIVE rather than as a confirmed absence" was
 * aspirational. It was LOGGED as inconclusive and RETURNED as `null`, which is
 * byte-identical to a confirmed absence. The distinction reached no caller.
 *
 * It now does, opt-in via `options.throwOnInconclusiveScan` — see
 * `_scanPagesFor`. The default return is unchanged, because ~505 `findOne`
 * and ~186 `findById` call sites inherit it.
 *
 * The LATENCY in (1) is now PARTLY fixed here — see ZERODB_SCAN_CONCURRENCY
 * below and `_scanPagesFor`. The claim that used to sit here, that it "is not
 * fixable here", was wrong about the cause: the cost is round-trip COUNT paid
 * serially, not row count, and the page fetches had no dependency on each
 * other. Fetching them in a ramped concurrent window cuts a full-bound scan
 * from 50 round-trips to 6 (measured 5.6x) with identical results.
 *
 * What remains genuinely unfixable here is the underlying access pattern: a
 * `findOne` that cannot use an index still reads up to 10,000 rows to answer
 * one question, and making that O(1) needs a real index on the queried keys or
 * a different access path — a ZeroDB-side capability question (#1736).
 * Raising MAX_SCAN_PAGES is still rejected, for the reason #1222 gives — any
 * fixed cap is the same bug with a larger number — and it would make the
 * latency worse.
 */
const ZERODB_SCAN_PAGE_SIZE = 200;
const ZERODB_MAX_SCAN_PAGES = 50;

/**
 * Issue #1752 part (1): how many scan pages are fetched concurrently.
 *
 * The scan's cost is round-trip latency times the page count, paid serially —
 * NOT the row count, since the per-row work is a JS predicate on an
 * already-fetched object. 50 sequential round-trips measured 56,857 ms live on
 * `stakeholders`, which is why clients were timing out at 30s and why those
 * 499s were misread as #1609's "residual 500".
 *
 * 10 is a deliberate middle: it cuts a full-bound scan from 50 round-trips to
 * 5, while never putting more than 10 simultaneous reads on one upstream.
 * Unbounded fan-out (all 50 at once) would trade a slow request for a
 * thundering herd, and would also defeat the early exit — a 150-row table
 * would pay 49 requests that can only come back empty.
 */
const ZERODB_SCAN_CONCURRENCY = 10;

const SYNTHESISED_FIELDS = new Set(['_id', '__v', 'row_id', 'createdAt', 'updatedAt']);

/**
 * Does `value` satisfy the declared `type`?
 *
 * Deliberately permissive about numeric strings: row_data is JSON text and a
 * numeric 7 legitimately arrives as '7' through several paths (the same reason
 * zerodbService's exact-match post-filter compares with String() on both
 * sides). Rejecting those would fail real traffic for no integrity gain.
 */
function typeMatches(value, declaredType) {
    if (!declaredType) return true;
    const t = String(declaredType).toLowerCase();
    switch (t) {
        case 'string':
            return typeof value === 'string';
        case 'number':
            // '7' is acceptable; 'abc' is not.
            return typeof value === 'number'
                ? Number.isFinite(value)
                : (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)));
        case 'boolean':
            return typeof value === 'boolean' || value === 'true' || value === 'false';
        case 'array':
            return Array.isArray(value);
        case 'object':
            return value !== null && typeof value === 'object' && !Array.isArray(value);
        case 'date':
            if (value instanceof Date) return !Number.isNaN(value.getTime());
            if (typeof value === 'string' || typeof value === 'number') {
                return !Number.isNaN(new Date(value).getTime());
            }
            return false;
        default:
            // An unrecognised type declaration is not the caller's fault. Pass
            // rather than inventing a failure — a validator that rejects what
            // it does not understand is how a hardening change becomes an
            // outage.
            return true;
    }
}

/**
 * A field is "missing" if absent, null, or an empty/whitespace-only string.
 *
 * `false` and `0` are PRESENT. Treating them as missing is the classic
 * falsy-check bug, and it would reject every legitimate `required` boolean
 * (e.g. a declared-false flag) and every legitimate zero amount.
 */
function isMissing(value) {
    if (value === undefined || value === null) return true;
    if (typeof value === 'string' && value.trim() === '') return true;
    return false;
}

/**
 * Issue #1867: validate the ELEMENTS of a declared array field.
 *
 * `validateSchema` iterated `Object.entries(this.schema)` and never read an
 * array field's `items` descriptor, so every constraint declared on items was
 * parsed, stored and never evaluated. Measured: 7 dead enums across 6 models.
 *
 * TWO DISTINCT `items` SHAPES EXIST IN THIS REPO, and they mean different
 * things. Both were dead; both are handled here.
 *
 *   (a) ELEMENT form — the descriptor constrains each element directly:
 *         applicableStages: { type: 'array', items: { type: 'string', enum: [...] } }
 *       Recognised by `items` carrying `type`/`enum`/`required` itself.
 *
 *   (b) FIELD form — the descriptor maps each element's FIELDS to descriptors:
 *         documents: { type: 'array', items: { documentId: {...}, type: {... enum} } }
 *       Recognised by `items` carrying named sub-descriptors instead.
 *
 * #1867 reported (b) as the whole story and listed `RiskFactors` as an already-
 * working exemption on the grounds that `validateSchema`'s
 * `Array.isArray(value) ? value : [value]` branch covers it. It does not: that
 * branch reads `rawDef.enum`, i.e. an enum declared on the ARRAY FIELD itself
 * (`{ type: 'array', enum: [...] }`), which is a third form and genuinely does
 * work. `RiskFactors` declares `items: { enum: [...] }` and so was dead too —
 * verified by probe before and after this change.
 *
 * DISAMBIGUATION IS BY SHAPE, NOT BY A FIELD-NAME BLOCKLIST. A key whose value
 * is a descriptor object means field form; reserved descriptor keys appearing
 * at the top of `items` mean element form. Note `type` is legitimately BOTH a
 * reserved word and a real field name in this repo (`documents[].type`), which
 * is why the test is "is this key's value a descriptor?" rather than "is this
 * key called type?".
 *
 * REPORT-ONLY, LIKE ITS PARENT. No model sets `enforceSchema: true` (verified
 * repo-wide), so every violation found here is logged by
 * `_applySchemaValidation` and the write proceeds. This change makes dormant
 * constraints READABLE; it rejects nothing new on its own, which is what keeps
 * it inside #1189's deliberate opt-in rollout rather than reopening it.
 *
 * Non-array values are not reached: the caller only calls this when
 * `Array.isArray(value)`, so a type violation on the array itself is reported
 * once by the `type` rule rather than again per element.
 *
 * @param {string} field the array field's name, used to build dotted paths
 * @param {Object} itemsDef the `items` descriptor
 * @param {Array} value the array as supplied
 * @param {boolean} partial forwarded so required-ness matches the parent call
 * @returns {Array<{field: string, rule: string, message: string}>}
 */
function isDescriptor(candidate) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    // Judge by the VALUE's shape, never by key presence alone. `documents.items`
    // has a key literally called `type` whose value is a nested descriptor
    // (`{ type: 'string', enum: [...] }`), so a presence-only test reads field
    // form as element form — which silently validates nothing, because the
    // element then type-checks against an object and `typeMatches` passes any
    // unrecognised type declaration by design. That was this fix's own first
    // bug; the probe caught it still returning [].
    if (typeof candidate.type === 'string') return true;
    if (Array.isArray(candidate.enum)) return true;
    if (typeof candidate.required === 'boolean' && Object.keys(candidate).length <= 3) {
        // `{ required: true }` alone is a descriptor; a field map would not
        // carry a boolean under that key.
        return true;
    }
    return false;
}

function checkValueAgainst(pathLabel, def, value, violations) {
    if (def.type && !typeMatches(value, def.type)) {
        violations.push({
            field: pathLabel,
            rule: 'type',
            message: `'${pathLabel}' must be of type ${def.type}`,
        });
        return;
    }
    if (Array.isArray(def.enum) && def.enum.length && !def.enum.includes(value)) {
        violations.push({
            field: pathLabel,
            rule: 'enum',
            message: `'${pathLabel}' must be one of [${def.enum.join(', ')}]`
                + ` (received ${JSON.stringify(value)})`,
        });
    }
}

function validateItems(field, itemsDef, value, partial) {
    const violations = [];

    // Element form: the items descriptor constrains each element directly.
    if (isDescriptor(itemsDef)) {
        value.forEach((element, index) => {
            if (isMissing(element)) return;
            checkValueAgainst(`${field}[${index}]`, itemsDef, element, violations);
        });
        return violations;
    }

    // Field form: each key of the items descriptor describes an element field.
    const fieldDefs = Object.entries(itemsDef).filter(([, def]) => isDescriptor(def));
    if (!fieldDefs.length) return violations;

    value.forEach((element, index) => {
        // A non-object element cannot carry named fields. Report it once rather
        // than emitting a violation per declared field, which would turn one
        // malformed element into a wall of noise.
        if (element === null || typeof element !== 'object' || Array.isArray(element)) {
            violations.push({
                field: `${field}[${index}]`,
                rule: 'type',
                message: `'${field}[${index}]' must be of type object`,
            });
            return;
        }

        for (const [subField, def] of fieldDefs) {
            const pathLabel = `${field}[${index}].${subField}`;
            const supplied = Object.prototype.hasOwnProperty.call(element, subField);
            const subValue = element[subField];

            if (def.required === true) {
                const erased = supplied && isMissing(subValue);
                const absent = !supplied && isMissing(subValue);
                // `partial` concerns whether the PARENT document omits a field
                // the stored row supplies. An array element is replaced
                // wholesale on write — there is no stored element to merge with
                // — so a required field missing from an element that IS present
                // is a violation either way. This is the one place the parent's
                // partial semantics deliberately do not carry down.
                if (erased || absent) {
                    violations.push({
                        field: pathLabel,
                        rule: 'required',
                        message: `'${pathLabel}' is required`,
                    });
                    continue;
                }
            }

            if (!supplied || isMissing(subValue)) continue;
            checkValueAgainst(pathLabel, def, subValue, violations);

            // Nested arrays: an element field may itself declare `items`.
            if (def.items && typeof def.items === 'object' && Array.isArray(subValue)) {
                violations.push(...validateItems(pathLabel, def.items, subValue, partial));
            }
        }
    });

    return violations;
}

class ZeroDBModel {
    constructor(tableName, schema = {}) {
        this.tableName = tableName;
        this.schema = schema;
        this._initialized = false;
        // Issue #1675: no row-type guard by default. See setRowTypeGuard.
        this._rowTypeGuard = null;
    }

    /**
     * Issue #1675: register this model's row-type predicate, so the WRITE
     * seams refuse a row the model's own reads would refuse.
     *
     * ## The bug this closes
     *
     * The shared-physical-table series (#1398 `securities`, #1613
     * `financial_reports`, #1626 `stakeholders`, #1636 items 1-3
     * `audit_logs`/`valuations`/`companies`) added row-type predicates to each
     * model's `find`/`findOne`/`findById`. Those are READ guards only. The four
     * write seams below resolve their target row through `this.findOne` /
     * `this.find`, and `this` is the base INSTANCE — whereas a model's guarded
     * read is an own property of the plain object literal the model EXPORTS
     * (`{ ...baseModel, … }`). Two different objects, so a write never saw the
     * guard:
     *
     *     Migration.findOne.name    -> 'findOne'          (guarded, on the literal)
     *     Migration.deleteOne.name  -> 'bound deleteOne'  (bound to the instance)
     *
     * Reproduced: `Migration.deleteByName('001-initial')` issued
     * `deleteRowById('companies', <company row_id>)` — deleting a COMPANY row —
     * while `Migration.findByName('001-initial')` correctly returned null for
     * the same key. Its filter is `{ name, _type: 'migration' }` and the `_type`
     * term is inert (ZeroDB cannot filter inside `row_data`, documented at
     * `_scanPagesFor`), so a Company row carrying a colliding `name` matched.
     *
     * A NOTE ON THE MECHANISM, because the obvious reading is wrong and cost a
     * retraction while filing #1675: `createModel`'s pre-binding (below) is NOT
     * by itself the cause. `bind` fixes the receiver, but `this.findOne` is
     * still a dynamic property lookup, so patching `findOne` on the *instance*
     * IS observed here. Unbinding would therefore fix nothing. The gap is
     * specifically that each model installs its guard on the exported literal.
     *
     * ## Why OPT-IN, defaulting to current behaviour
     *
     * Deliberate, not timid. ~122 models share this class, and a write guard
     * destroys AVAILABILITY where a read guard merely hides rows: a caller
     * whose legitimate update silently stops landing is worse than the bug
     * being fixed. A model that registers nothing behaves exactly as before.
     *
     * ## Why the predicate is per-model and reuses the READ predicate
     *
     * So the two sides cannot drift apart, and because the correct predicate
     * genuinely differs per table. `Company` keys on `companyId` presence;
     * `ValuationPartner` must NOT, because it deliberately stores
     * `companyId: null` for global partners, and such a predicate would
     * silently stop every global-partner write from landing. Same family, two
     * tables, opposite answers — #1398's own warning against applying this
     * pattern blindly.
     *
     * @param {Function|null} predicate - (row) => boolean. A row the predicate
     *   rejects is treated as not found by the four write seams. Pass null to
     *   clear. A non-function is ignored, leaving the model unguarded, so a bad
     *   registration cannot itself become an availability outage.
     */
    setRowTypeGuard(predicate) {
        if (predicate === null || predicate === undefined) {
            this._rowTypeGuard = null;
            return;
        }
        if (typeof predicate !== 'function') {
            logger.warn('[ZeroDBModel] setRowTypeGuard ignored a non-function predicate', {
                table: this.tableName,
                received: typeof predicate
            });
            return;
        }
        this._rowTypeGuard = predicate;
    }

    /**
     * Issue #1675: may a write target this row?
     *
     * True when no guard is registered, which is the documented default.
     *
     * A guard that THROWS fails CLOSED — the row is treated as foreign. That
     * asymmetry is deliberate and is the opposite of the read side: refusing a
     * write that might be wrong is recoverable, performing one that is wrong is
     * not, and `deleteMany` is unbounded by construction. The throw is logged
     * rather than propagated, so a broken predicate cannot surface as a 500 on
     * an unrelated endpoint.
     *
     * @param {Object} row - a row already read back from the table
     * @returns {boolean} whether a write may target it
     */
    _rowTypeAllows(row) {
        if (!this._rowTypeGuard) return true;
        try {
            return Boolean(this._rowTypeGuard(row));
        } catch (error) {
            logger.error('[ZeroDBModel] row-type guard threw; refusing the write', {
                table: this.tableName,
                error: error.message
            });
            return false;
        }
    }

    /**
     * Ensure ZeroDB service is initialized
     */
    async _ensureInitialized() {
        if (!this._initialized) {
            const token = process.env.AINATIVE_API_TOKEN;
            if (token && !zerodbService.projectId) {
                await zerodbService.initialize(token);
            }
            this._initialized = true;
        }
    }

    /**
     * Generate a unique ID for new documents
     */
    _generateId() {
        return uuidv4();
    }

    /**
     * Issue #1189: check `data` against the declared schema.
     *
     * Pure and side-effect free, so a controller can call it to pre-validate
     * and shape its own 400 without attempting the write. Returns the list of
     * violations rather than throwing — the decision to reject belongs to
     * `_applySchemaValidation`, which knows whether this model is enforcing.
     *
     * @param {Object} data - the document as the caller supplied it
     * @param {Object} [options]
     * @param {boolean} [options.partial] - an UPDATE: a field simply absent is
     *   not a violation (the stored row supplies it), but a field explicitly
     *   set to null/'' IS, because that removes a required value. Without this
     *   distinction, validating updates at all would reject every legitimate
     *   partial update.
     * @returns {Array<{field: string, rule: string, message: string}>}
     */
    validateSchema(data, options = {}) {
        const violations = [];
        if (!this.schema || typeof this.schema !== 'object') return violations;
        if (!data || typeof data !== 'object') return violations;

        const partial = options.partial === true;

        for (const [field, rawDef] of Object.entries(this.schema)) {
            if (SYNTHESISED_FIELDS.has(field)) continue;
            // A schema entry may be a bare type (`{ name: 'string' }`) rather
            // than a descriptor object; such an entry declares no constraints.
            if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) continue;

            const supplied = Object.prototype.hasOwnProperty.call(data, field);
            const value = data[field];

            // --- required ---
            if (rawDef.required === true) {
                // On a partial update, only an EXPLICIT erasure is a violation.
                const erased = supplied && isMissing(value);
                const absent = !supplied && isMissing(value);
                if (erased || (!partial && absent)) {
                    violations.push({
                        field,
                        rule: 'required',
                        message: `'${field}' is required`,
                    });
                    continue; // no point type-checking a missing value
                }
            }

            // Nothing further to check for a value that is not present.
            if (!supplied || isMissing(value)) continue;

            // --- type ---
            if (rawDef.type && !typeMatches(value, rawDef.type)) {
                violations.push({
                    field,
                    rule: 'type',
                    message: `'${field}' must be of type ${rawDef.type}`,
                });
                continue;
            }

            // --- enum ---
            if (Array.isArray(rawDef.enum) && rawDef.enum.length) {
                const candidates = Array.isArray(value) ? value : [value];
                const bad = candidates.filter((v) => !rawDef.enum.includes(v));
                if (bad.length) {
                    violations.push({
                        field,
                        rule: 'enum',
                        message: `'${field}' must be one of [${rawDef.enum.join(', ')}]`
                            + ` (received ${JSON.stringify(bad.length === 1 ? bad[0] : bad)})`,
                    });
                }
            }

            // --- array items (issue #1867) ---
            if (rawDef.items && typeof rawDef.items === 'object' && Array.isArray(value)) {
                violations.push(...validateItems(field, rawDef.items, value, partial));
            }
        }

        return violations;
    }

    /**
     * Issue #1189: is this model opted into REJECTING violations?
     *
     * Opt-in, not opt-out, per #1189's "should not be a flag-day change across
     * all 118 models". A model declares `enforceSchema: true` alongside its
     * fields to switch from report-only to rejection.
     */
    _schemaEnforcementEnabled() {
        return this.schema && this.schema.enforceSchema === true;
    }

    /**
     * Issue #1189: run validation and either reject or report.
     *
     * Throws a 400-shaped error for an enforcing model, so controllers' existing
     * `catch` blocks surface it correctly with no per-controller change. For
     * every other model it logs loudly and returns, leaving behaviour
     * bit-for-bit as it was — which is what makes enabling a model a reviewable
     * one-line change rather than a leap.
     */
    _applySchemaValidation(data, options = {}) {
        const violations = this.validateSchema(data, options);
        if (!violations.length) return;

        const detail = violations.map((v) => v.message).join('; ');

        if (this._schemaEnforcementEnabled()) {
            const error = new Error(`Validation failed for ${this.tableName}: ${detail}`);
            error.name = 'SchemaValidationError';
            error.code = 'SCHEMA_VALIDATION_FAILED';
            error.statusCode = 400;
            error.table = this.tableName;
            error.violations = violations;
            throw error;
        }

        logger.warn(
            `[ZeroDBModel #1189] ${this.tableName}: ${violations.length} schema `
            + `violation(s) NOT enforced — ${detail}. This write proceeded. `
            + `Add 'enforceSchema: true' to this model's schema to reject instead.`
        );
    }

    /**
     * Add timestamps to document
     */
    _addTimestamps(doc, isNew = true) {
        const now = new Date().toISOString();
        if (isNew) {
            doc.createdAt = now;
        }
        doc.updatedAt = now;
        return doc;
    }

    /**
     * Create a new document
     * @param {Object} data - Document data
     * @returns {Object} Created document
     */
    async create(data) {
        await this._ensureInitialized();

        // Issue #1189: validate the CALLER's data, before _id/__v/timestamps
        // are merged in. Validating `doc` instead would be wrong in a subtle
        // way — the synthesised fields would satisfy required checks the caller
        // never actually met.
        this._applySchemaValidation(data);

        const doc = {
            _id: this._generateId(),
            __v: 0, // T0-6: Optimistic locking version field
            ...data
        };

        this._addTimestamps(doc, true);

        try {
            logger.debug(`[ZeroDBModel] Creating document in ${this.tableName}`);
            const result = await zerodbService.insertRow(this.tableName, doc);

            // ZeroDB returns { row_id, row_data: {...} }, unwrap it properly
            const insertedRow = result.data?.[0];
            if (insertedRow?.row_data) {
                return {
                    ...insertedRow.row_data,
                    // Keep our _id from row_data (not row_id) for consistency with queries
                    _id: insertedRow.row_data._id,
                    row_id: insertedRow.row_id  // Store row_id for updates/deletes
                };
            }
            // Return the doc with our _id (not row_id) for consistency
            return {
                ...doc,
                ...insertedRow,
                _id: doc._id,
                row_id: insertedRow?.row_id
            };
        } catch (error) {
            logger.error(`[ZeroDBModel] Error creating document in ${this.tableName}: ${error.message}`);
            // If table doesn't exist, try to create it and retry
            if (error.response?.status === 404 || error.response?.status === 500 || error.message?.includes('not found') || error.message?.includes('500')) {
                logger.info(`[ZeroDBModel] Table ${this.tableName} not found, attempting to create...`);
                try {
                    await zerodbService.createTable(this.tableName, { fields: {} });
                    const result = await zerodbService.insertRow(this.tableName, doc);
                    const insertedRow = result.data?.[0];
                    if (insertedRow?.row_data) {
                        return {
                            ...insertedRow.row_data,
                            _id: insertedRow.row_data._id,
                            row_id: insertedRow.row_id
                        };
                    }
                    return { ...doc, ...insertedRow, _id: doc._id, row_id: insertedRow?.row_id };
                } catch (createError) {
                    logger.error(`[ZeroDBModel] Failed to create table ${this.tableName}: ${createError.message}`);
                    throw error; // Throw original error
                }
            }
            throw error;
        }
    }

    /**
     * T0-7: Create a document with application-level uniqueness check.
     * Verifies that no existing document matches the given unique fields before inserting.
     * @param {Object} data - Document data
     * @param {Object} uniqueFields - Key-value pairs that must be unique (e.g., { stakeholderId: 'sh_123' })
     * @returns {Object} Created document
     * @throws {Error} If a document with matching unique fields already exists
     */
    async createWithUniquenessCheck(data, uniqueFields) {
        if (uniqueFields && Object.keys(uniqueFields).length > 0) {
            const existing = await this.findOne(uniqueFields);
            if (existing) {
                const fieldNames = Object.keys(uniqueFields).join(', ');
                const error = new Error(`Duplicate entry: a document with the same ${fieldNames} already exists in ${this.tableName}`);
                error.code = 'DUPLICATE_ENTRY';
                error.fields = uniqueFields;
                throw error;
            }
        }
        return this.create(data);
    }

    /**
     * Create multiple documents
     * @param {Array} dataArray - Array of document data
     * @returns {Array} Created documents
     */
    async insertMany(dataArray) {
        await this._ensureInitialized();

        // Issue #1189: a bulk insert is still a create path. Validate every row
        // BEFORE inserting any of them — a partial bulk insert that persists
        // rows 1..n-1 and then rejects row n leaves the caller with no clean
        // way to retry, and ZeroDB gives us no transaction to roll back.
        if (Array.isArray(dataArray)) {
            dataArray.forEach((data) => this._applySchemaValidation(data));
        }

        const docs = dataArray.map(data => {
            const doc = {
                _id: this._generateId(),
                ...data
            };
            return this._addTimestamps(doc, true);
        });

        const result = await zerodbService.insertRows(this.tableName, docs);
        return result.data || docs;
    }

    /**
     * Find documents matching query
     * @param {Object} query - Query filter
     * @param {Object} options - Query options (projection, sort, skip, limit)
     * @returns {Array} Matching documents
     */
    async find(query = {}, options = {}) {
        await this._ensureInitialized();

        const { projection, sort, skip = 0, limit = 100 } = options;

        const result = await zerodbService.queryTable(this.tableName, {
            filter: query,
            skip,
            limit,
            sort: sort || {},
            projection: projection || {}
        });

        // ZeroDB returns data nested in row_data - unwrap it but preserve row_id
        // Issue #1326: the shared unwrap, which carries #1082's queryFailed
        // marker across the map instead of discarding it.
        //
        // This is the base class for ~122 models — the second major
        // data-access path alongside databaseAdapter — and it dropped the
        // marker unconditionally. #1320's reasoning for propagating it inside
        // _findInZeroDB was that "almost every controller reaches ZeroDB
        // through this adapter"; this is the other half of that surface, and
        // until now the two halves disagreed about whether a missing table is
        // distinguishable from an empty one.
        //
        // The marker stays NON-enumerable, so .length, iteration, spread and
        // JSON.stringify are unchanged for every existing caller — the
        // property that made #1082 safe to ship at all.
        return rowUnwrap.unwrapRows(result, this.tableName);
    }

    /**
     * Find a single document
     * @param {Object} query - Query filter
     * @param {Object} options - Query options
     * @returns {Object|null} Found document or null
     */

    /**
     * Issue #1222: scan the table in pages until a match is found or the table
     * is exhausted — instead of looking at an arbitrary first 200 rows.
     *
     * `findOne`/`findById` fall back to a client-side scan when the
     * server-side filter returns nothing (ZeroDB cannot filter inside
     * `row_data`). That fallback was `find({}, { limit: 200 })`, so on any
     * table past ~200 rows a record that genuinely EXISTS was reported as "not
     * found" — indistinguishable from a real absence, with only a warning log
     * and no signal to the caller that the search was incomplete.
     *
     * Paginates rather than raising the cap, because any fixed cap is the same
     * bug with a larger number: it fails silently the day the table outgrows
     * it, and the failure mode is a false negative on a lookup, which upstream
     * code reads as "create a duplicate" or "404". A bound is still enforced
     * (MAX_SCAN_PAGES) so a pathological table cannot spin forever — but when
     * that bound IS hit the scan logs loudly and says so, rather than returning
     * a quiet null.
     *
     * @param {Function} predicate - returns true for the wanted row
     * @param {Object} options - passed through to find()
     * @param {string} describe - what is being looked for, for the log line
     * @returns {Object|null}
     */
    async _scanPagesFor(predicate, options = {}, describe = '') {
        const pageSize = ZERODB_SCAN_PAGE_SIZE;
        let skip = 0;

        // Issue #1752: cleared per scan. A sticky flag would report every
        // later conclusive scan as inconclusive — a guard that fires forever
        // after one bad read is as useless as one that never fires, and it
        // would be the more damaging of the two here because it fails closed
        // on healthy lookups.
        this.lastScanWasInconclusive = false;

        // Strip the caller's own limit/skip: those bound the RESULT the caller
        // wanted, not the scan needed to find it.
        const { limit: _ignoredLimit, skip: _ignoredSkip, ...rest } = options;

        /**
         * Issue #1752 part (1): fetch pages in CONCURRENT BATCHES rather than
         * one strictly-sequential round-trip at a time.
         *
         * THE COST WAS NEVER THE ROWS. The work per row is a JS predicate on
         * an already-fetched object. The cost was 50 sequential HTTP
         * round-trips — measured live, one POST /kyc/self-certify took
         * 56,857 ms and returned 201. It only returned at all because that
         * client did not time out; the original reporter's curl gave up at
         * ~30s, which the edge logged as a 499 and which was then misread as
         * #1609's "residual 500" for hours.
         *
         * The full cost is paid every time the row is ABSENT, which for a
         * self-registered investor is always — they have no stakeholder row by
         * construction, so the scan can never exit early.
         *
         * WHY THIS IS SEMANTICS-PRESERVING. Nothing in the loop body depended
         * on the previous page: the predicate is applied per row, and the
         * early exit is an optimisation rather than a correctness condition.
         * Order is preserved explicitly below — the batch is scanned in page
         * order, so the FIRST matching row is still returned even though later
         * pages may resolve sooner. A concurrent scan that returned whichever
         * page landed first would be a silent behaviour change, and is pinned
         * against by test.
         *
         * BATCHED, NOT UNBOUNDED FAN-OUT. Firing all 50 pages at once would
         * trade a slow request for 50 simultaneous requests against one
         * upstream, which is its own outage. It would also defeat the early
         * exit: a short page or a hit in page 1 should not have cost 49
         * pointless reads, and on a 150-row table it would issue 49 requests
         * that can only come back empty.
         *
         * WHAT IS DELIBERATELY NOT DONE: putting the caller's filter back on
         * the wire. The remote substring-matches JSON string fields (#979),
         * `_applyReadExactMatch` drops the extras client-side and THEN
         * truncates to the requested limit — so with skip-based pagination the
         * page boundaries stop lining up and a row can be skipped entirely.
         * That is a false negative, which is the exact bug #1222 exists to
         * prevent, reintroduced as an optimisation. `_readOverFetchLimit`
         * widens to compensate but is bounded by READ_OVER_FETCH_CEILING, so
         * it cannot be leaned on across 50 pages.
         *
         * Raising MAX_SCAN_PAGES is also still rejected, for the reason the
         * docblock above gives, and because it would make the latency worse.
         */
        let pagesFetched = 0;
        let batchPages = 1;

        while (pagesFetched < ZERODB_MAX_SCAN_PAGES) {
            /**
             * RAMPED, not a flat batch — and this detail is load-bearing.
             *
             * A flat batch of 10 makes the CHEAP cases more expensive: a row on
             * page 1, a short table, or an empty table would each cost 10
             * requests instead of 1, which is a regression against #1222's own
             * tests (they assert the exact call counts for precisely these
             * shapes) and against every healthy lookup in the codebase — the
             * overwhelmingly common case.
             *
             * So the first page is fetched alone, as before, and the batch
             * doubles only while the scan keeps going. A hit or a short page on
             * page 1 still costs ONE request; a full-bound scan costs
             * 1+2+4+8+16+19 = 6 round-trips instead of 50.
             *
             * Caught by tests/security/zeroDbModelScanCap and
             * inconclusiveScanResult going red on my first flat-batch version.
             * They were right and the fix was mine to make, not theirs.
             */
            batchPages = Math.min(
                batchPages,
                ZERODB_MAX_SCAN_PAGES - pagesFetched
            );

            // eslint-disable-next-line no-await-in-loop
            const pages = await Promise.all(
                Array.from({ length: batchPages }, (_unused, i) =>
                    this.find({}, { ...rest, limit: pageSize, skip: skip + i * pageSize })
                )
            );

            // Scanned in PAGE ORDER, so the first match is the same row the
            // sequential version returned.
            for (let i = 0; i < pages.length; i += 1) {
                const batch = pages[i];

                if (!Array.isArray(batch) || batch.length === 0) return null;

                // Issue #1701: honour the row-type guard here too.
                //
                // #1688 made the SERVER-FILTER branch of `findOne` guard-aware
                // — it widens its probe and SKIPS foreign rows rather than
                // stopping on one. This client-side fallback was left behind:
                // its predicate is built from the caller's query terms alone
                // and carries no row-type term, so on a shared physical table
                // it returned the first row matching the business key
                // regardless of which model wrote it.
                //
                // Not a contrived collision. `SAFEConversion.safeId` is
                // `required` and names the SAFE it converts, so a conversion
                // row and its SAFE ALWAYS collide on `{ safeId }` by
                // construction, and both live in the `securities` table.
                //
                // SKIP rather than stop, which is the same rule #1688
                // established for the other branch and for the same reason:
                // returning null because a foreign row sorted first would hide
                // the genuine row directly behind it — an availability
                // regression caused BY the guard, which is the one outcome
                // worse than the leak it closes.
                //
                // With no guard registered (the default for ~122 models) this
                // is exactly `batch.find(predicate)` as before.
                const hit = batch.find(
                    (row) => predicate(row) && this._rowTypeAllows(row)
                );
                if (hit) return hit;

                // A short page means the table is exhausted; stop rather than
                // issuing another request that can only come back empty.
                //
                // #1752: returning from inside the batch is what keeps this an
                // early exit. The pages already in flight alongside this one
                // are simply discarded — they cost nothing further, and the
                // NEXT batch is never issued, which is what stops a 150-row
                // table from costing 50 requests.
                if (batch.length < pageSize) return null;
            }

            skip += batchPages * pageSize;
            pagesFetched += batchPages;
            // Double the window for the next round, capped at the concurrency
            // ceiling so one lookup never puts more than that many
            // simultaneous reads on the upstream.
            batchPages = Math.min(batchPages * 2, ZERODB_SCAN_CONCURRENCY);
        }

        // The bound was reached with rows still unread. Say so: a silent null
        // here is exactly the failure #1222 reports, and a caller treating it
        // as "absent" may then create a duplicate.
        logger.error(
            `[ZeroDBModel] #1222 scan bound reached for ${this.tableName} ` +
            `after ${ZERODB_MAX_SCAN_PAGES * pageSize} rows${describe ? ` seeking ${describe}` : ''}; ` +
            'result is INCONCLUSIVE, not a confirmed absence.'
        );

        /**
         * Issue #1752: make the inconclusive outcome REACHABLE by the caller,
         * not merely logged.
         *
         * THE DEFECT. The log line above, and the MAX_SCAN_PAGES docblock,
         * both said the result "is reported as INCONCLUSIVE rather than as a
         * confirmed absence". It was not reported — it was logged, and a bare
         * `null` was returned, byte-identical to a confirmed absence. The only
         * consumer of the distinction was a human reading Railway logs, which
         * is how #1752 came to be diagnosed only after someone had log access
         * that two earlier investigators did not.
         *
         * A sentence promising a guarantee the code does not provide is the
         * #1659/#1687 shape: that contract was cited by eleven closed issues
         * before it was corrected. So this is fixed rather than reworded.
         *
         * WHY NOT CHANGE THE RETURN TYPE. There are ~505 `findOne` and ~186
         * `findById` call sites, and ~122 models inherit these methods. A
         * breaking signature change to the most-called read in the codebase,
         * to serve the handful of callers that actually need the distinction,
         * would convert a silent-wrong-answer bug into a repo-wide outage —
         * the #1007 trade in the wrong direction.
         *
         * So the default stays exactly as it was (`null`, every existing
         * caller unaffected) and the distinction is OPT-IN:
         *
         *   - `options.throwOnInconclusiveScan: true` raises an error with
         *     `code = 'SCAN_INCONCLUSIVE'`, for a caller making a SECURITY or
         *     UNIQUENESS decision, where "I could not tell" must never be
         *     silently read as "absent".
         *   - every other caller keeps the null and the ERROR log.
         *
         * `lastScanWasInconclusive` is also set so a caller that cannot use an
         * exception (a batch loop that must continue) can still check. It is
         * deliberately NOT the primary mechanism: it is per-model mutable
         * state and therefore unsafe under concurrency, which is exactly the
         * class of bug this repo has spent the night on. The flag is a
         * diagnostic; the option is the contract.
         */
        this.lastScanWasInconclusive = true;

        if (options.throwOnInconclusiveScan === true) {
            const error = new Error(
                `Scan of ${this.tableName} was inconclusive after `
                + `${ZERODB_MAX_SCAN_PAGES * pageSize} rows`
                + `${describe ? ` seeking ${describe}` : ''}; `
                + 'absence could not be confirmed.'
            );
            error.code = 'SCAN_INCONCLUSIVE';
            error.tableName = this.tableName;
            error.rowsScanned = ZERODB_MAX_SCAN_PAGES * pageSize;
            throw error;
        }

        return null;
    }

    async findOne(query = {}, options = {}) {
        await this._ensureInitialized();

        // First try server-side filter.
        //
        // Issue #1675: when a row-type guard is registered, a foreign row must
        // be SKIPPED rather than returned — and the limit cannot stay at 1, or
        // a single foreign row sorting first would hide a genuine row behind
        // it. That is not hypothetical: it is what the mixed-batch test caught
        // in this fix's own first revision, where `deleteOne` found the foreign
        // row, correctly refused to write it, and so deleted nothing at all.
        // An availability regression introduced BY the guard is the one outcome
        // worse than the bug being fixed.
        //
        // With no guard registered (the default for ~122 models) the behaviour
        // and the limit are exactly as before.
        const probeLimit = this._rowTypeGuard ? ZERODB_SCAN_PAGE_SIZE : 1;
        const results = await this.find(query, { ...options, limit: probeLimit });
        if (results && results.length > 0) {
            const match = this._rowTypeGuard
                ? results.find((row) => this._rowTypeAllows(row))
                : results[0];
            if (match) return match;
        }

        /**
         * Issue #2219: resolve-by-id fast path — skip the client-side scan
         * fallback entirely when the caller opts in.
         *
         * The scan below exists to work around ZeroDB not filtering inside
         * `row_data`. But when the queried key IS a `row_data` field whose value
         * is itself (an exact id such as `investorId`), the server-side filter
         * above already finds a PRESENT row — the remote substring-matches that
         * value and `_applyReadExactMatch` narrows it (#979). So for an
         * id-equality lookup the scan only ever runs on ABSENCE, where its sole
         * job is to CONFIRM the absence — and on a table past the 10,000-row
         * bound (#1222) it cannot, so it either returns a quiet null or (with
         * `throwOnInconclusiveScan`) raises.
         *
         * `stakeholders` is exactly such a table in production (13,278 rows),
         * and KYC self-certify resolves an investor against it. A caller that
         * only needs "is there a row for this exact id, and if so what is it"
         * does not need the scan at all: the fast path answers present rows, and
         * an unresolved result is treated as absent WITHOUT a 20-35s walk that
         * can go inconclusive. See kycVerificationService.assertInvestorInCompany.
         *
         * This is opt-in so the ~505 existing `findOne` callers that genuinely
         * depend on the scan (uniqueness pre-checks, ownership reads on small
         * tables) are completely unchanged. It is also mutually exclusive with
         * `throwOnInconclusiveScan` by construction: there is no scan to be
         * inconclusive about.
         */
        if (options.skipClientScanFallback === true) {
            return null;
        }

        // T2-1: Fallback with warning - client-side filtering for ZeroDB inconsistencies
        // Use a smaller limit to avoid loading excessive records
        if (Object.keys(query).length > 0) {
            logger.warn(`[ZeroDBModel] findOne fallback to client-side filter for ${this.tableName}, query: ${JSON.stringify(query)}`);
            // #1222: paginate instead of inspecting an arbitrary first 200 rows.
            return this._scanPagesFor(
                (item) => Object.entries(query).every(([key, value]) => item[key] === value),
                options,
                JSON.stringify(query),
            );
        }

        return null;
    }

    /**
     * Find document by ID
     * @param {string} id - Document ID
     * @param {Object} options - Query options
     * @returns {Object|null} Found document or null
     */
    async findById(id, options = {}) {
        await this._ensureInitialized();

        // First try direct filter query
        const filtered = await this.findOne({ _id: id }, options);
        if (filtered) {
            return filtered;
        }

        // Fallback: fetch and filter client-side if ZeroDB filter not working
        logger.warn(`[ZeroDBModel] findById fallback to client-side filter for ${this.tableName}, id: ${id}`);
        // #1222: paginate instead of inspecting an arbitrary first 200 rows.
        return this._scanPagesFor((item) => item._id === id, options, `_id=${id}`);
    }

    /**
     * Update a single document
     * @param {Object} query - Query filter
     * @param {Object} update - Update operations
     * @param {Object} options - Update options
     * @returns {Object} Update result
     */
    async updateOne(query, update, options = {}) {
        await this._ensureInitialized();

        // First find the document using client-side fallback if needed.
        //
        // Issue #2219: forward `skipClientScanFallback` to this resolving read.
        // A caller resolving by an exact id (e.g. `updateByInvestorId`) can opt
        // out of the 10,000-row scan: the server-side filter still finds a row
        // that exists, and when it does not, there is nothing to update anyway —
        // `updateOne` already returns a no-op on a non-match. So the scan was
        // pure cost (20-35s on `stakeholders`) with no effect on the outcome.
        const doc = await this.findOne(
            query,
            options.skipClientScanFallback === true ? { skipClientScanFallback: true } : {},
        );
        // Issue #1675: a row this model's own reads would refuse must not be
        // writable here. `this.findOne` is the BASE read, not the guarded
        // wrapper the model exports, so the check has to happen on the result.
        if (!doc || !this._rowTypeAllows(doc)) {
            return {
                acknowledged: true,
                modifiedCount: 0,
                matchedCount: 0
            };
        }

        // Handle $set operator or direct updates
        const updateData = update.$set || update;

        // Issue #1189: validate as a PARTIAL. A required field simply absent
        // from an update is fine — the stored row still supplies it. A required
        // field explicitly set to null or '' is NOT: that erases a value the
        // schema says must exist, which is the update-path half of the gap
        // #1178 exploits (an unset ownership field reads as "no constraint"
        // rather than "deny"). Validated before updatedAt/__v are merged in so
        // those never mask a caller's omission.
        this._applySchemaValidation(updateData, { partial: true });

        updateData.updatedAt = new Date().toISOString();

        // Issue #1550: a row with NO `__v` must not silently opt out of a guard
        // the caller explicitly asked for.
        //
        // THE BUG THIS FIXES. The whole block below — including the
        // `options.expectedVersion` comparison — used to sit inside
        // `doc.__v !== undefined`. `guardedMerge` passes
        // `expectedVersion: current.__v`, so on a versionless row that is
        // `undefined`, the check was skipped, the write proceeded unguarded,
        // `modifiedCount` came back 1, and guardedMerge REPORTED SUCCESS while
        // a concurrent write was lost. Measured:
        //
        //     with __v    -> 5 (both concurrent writes survive)
        //     without __v -> 4 (one write LOST, no error raised)
        //
        // That is worse than no locking: an honest race is visible in review,
        // this one reads as protected. And it was not hypothetical —
        // `ZeroDBModel.create` sets `__v: 0`, but `databaseAdapter` never does
        // (zero occurrences), and every row predating a model's locking has no
        // version either. Those are precisely the permanent-ledger tables the
        // #1261/#1263/#1264/#1289/#1304/#1361 family exists to protect.
        //
        // A missing version is now treated as version 0 WHEN the caller opted
        // into locking, so the row is backfilled and every subsequent write on
        // it is genuinely guarded. Self-healing, no migration.
        //
        // HONEST LIMIT, stated rather than papered over: the FIRST guarded
        // write on a versionless row still cannot be protected. There is no
        // prior version to compare against and ZeroDB has no compare-and-swap,
        // so two concurrent first-writes can still collide. This narrows the
        // window from permanent to once-per-row; it does not close it. A
        // backfill migration would, and is the only thing that would.
        //
        // Scoped to callers that passed `expectedVersion`. Every other path —
        // including `skipVersionCheck` — keeps its previous behaviour exactly,
        // so this cannot turn latent races elsewhere into new runtime errors.
        // Same containment principle #1264 used for its write-identity token.
        // `requireVersionGuard` is the reliable opt-in signal (#1550).
        // `expectedVersion !== undefined` alone is NOT: guardedMerge passes
        // `expectedVersion: current.__v`, which is undefined on exactly the
        // versionless rows this fix exists for — so keying off it would have
        // made this fix inert on its own target, which is the failure mode it
        // is fixing. Both are accepted so direct callers that pass only
        // expectedVersion keep working.
        const callerWantsGuard = !options.skipVersionCheck
            && (options.requireVersionGuard === true
                || options.expectedVersion !== undefined);
        const rowHasVersion = doc.__v !== undefined;
        const versionlessButGuarded = callerWantsGuard && !rowHasVersion;

        // Issue #1659: the coerced version this call READ, captured for the
        // pre-PUT re-read narrowing below. `null` when no version applies
        // (unguarded write), in which case the narrowing is skipped entirely.
        let preWriteExpectedVersion = null;

        // T0-6: Optimistic locking - check version and increment
        if (!options.skipVersionCheck && (rowHasVersion || versionlessButGuarded)) {
            // A versionless row is treated as version 0 and backfilled.
            //
            // Issue #1659: `doc.__v` was used raw, so a non-numeric version
            // corrupted or bricked the row:
            //
            //   - a STRING version CONCATENATED instead of incrementing —
            //     "3" -> "31" -> "311" -> "3111", growing without bound. The
            //     guard still functioned (strict !== on the same value), so
            //     this was silent corruption rather than a fail-open.
            //     Likewise 1.5 -> 2.5, true -> 2, [3] -> "31".
            //   - NaN or an array version PERMANENTLY BRICKED the row: NaN is
            //     never equal to itself, so the check refused the row's OWN
            //     version, guardedMerge burned all its attempts, and that row
            //     could never again be written through a guarded path.
            //
            // Coerced to a finite integer so arithmetic is arithmetic. A value
            // that cannot be coerced is treated as 0 — the same synthesised
            // baseline a versionless row gets — which REPAIRS a bricked row on
            // its next guarded write rather than leaving it unwritable. That
            // is the fail-closed direction: the write is still version-asserted
            // from there on, and an unrecoverable row is strictly worse than a
            // row whose counter restarts.
            const rawVersion = rowHasVersion ? Number(doc.__v) : 0;
            const expectedVersion = Number.isFinite(rawVersion)
                ? Math.trunc(rawVersion)
                : 0;
            updateData.__v = expectedVersion + 1;
            // Only a row that actually carries a version can be re-asserted
            // before the PUT — a versionless-but-guarded first write has no
            // prior version to compare the live row against (#1550), so the
            // narrowing does not apply to it.
            preWriteExpectedVersion = rowHasVersion ? expectedVersion : null;

            // If caller provided an expected version, verify it matches.
            //
            // On a versionless row the caller's `expectedVersion` is itself
            // `undefined` (guardedMerge read it off the row), so comparing it
            // to the synthesised 0 would raise a spurious conflict on the very
            // write that backfills the version. That first write is permitted;
            // the comparison applies from the second write onward, once the
            // row actually carries a version to disagree about.
            //
            // Issue #1659: BOTH sides are normalised the same way, and this is
            // load-bearing rather than tidiness. `guardedMerge` passes
            // `expectedVersion: current.__v` — the RAW value it read off the
            // row — so once the stored side is coerced above, comparing it to
            // an uncoerced caller value would make a string `"7"` row conflict
            // with its own version (`"7" !== 7`) on every attempt, bricking
            // exactly the rows the coercion exists to repair. Normalising one
            // side only would have turned a corruption bug into an outage.
            const callerVersionRaw = Number(options.expectedVersion);
            const callerVersion = Number.isFinite(callerVersionRaw)
                ? Math.trunc(callerVersionRaw)
                : options.expectedVersion;
            if (rowHasVersion
                && options.expectedVersion !== undefined
                && callerVersion !== expectedVersion) {
                const error = new Error('Version conflict: document was modified by another request');
                error.code = 'VERSION_CONFLICT';
                error.expectedVersion = options.expectedVersion;
                error.actualVersion = expectedVersion;
                throw error;
            }
        }

        // Track if we need post-write verification.
        //
        // Issue #1550: a guarded write on a versionless row is included, so it
        // gets #1264's write-identity token and the strict read-after-write
        // check. That token is what actually discriminates concurrent writers
        // (the version counter alone cannot — both compute the same N+1), so
        // extending it here is what makes the backfilling write detectable
        // rather than merely numbered.
        const needsVersionVerify = !options.skipVersionCheck
            && (rowHasVersion || versionlessButGuarded);
        const expectedNewVersion = needsVersionVerify ? updateData.__v : null;

        // Issue #1264: the read-after-write check below compared the stored
        // version against `expectedNewVersion`, which could not tell "my
        // increment landed" from "a concurrent writer's increment landed".
        //
        // ZeroDB has no compare-and-swap — a write is a read-then-PUT of the
        // whole row — so two callers that both read version N both compute
        // N+1, both PUT, and both then read back N+1 and conclude they won.
        // The loser's write was silently discarded while its caller was told
        // the update succeeded. That is the mechanism behind the SAFE
        // conversion lost-update race: the version counter alone is not a
        // discriminator, because the two writers' expected values are
        // identical by construction.
        //
        // A write-identity token fixes that: each write stamps a value unique
        // to THIS call, so reading the row back answers "is the stored row the
        // one I wrote?" rather than "is it at the number I predicted?". Of N
        // concurrent writers exactly one finds its own token, and the rest
        // raise VERSION_CONFLICT instead of reporting a false success.
        //
        // Only callers that opted into optimistic locking by passing
        // `expectedVersion` get the token and the stricter check. Every other
        // caller keeps the previous behaviour exactly, so this does not turn
        // latent races elsewhere in the codebase into new runtime errors — it
        // makes the guarantee real for the callers that asked for it.
        // Issue #1550: `options.expectedVersion !== undefined` is the opt-in
        // signal, and on a versionless row it is undefined even though the
        // caller DID opt in (guardedMerge read it off the row). So the
        // versionless-but-guarded case is admitted explicitly, or the write
        // that backfills the version would skip the token and the strict check
        // — leaving the first guarded write on every legacy row unverified.
        const wantsStrictCheck = needsVersionVerify
            && (options.expectedVersion !== undefined || versionlessButGuarded);
        const writeToken = wantsStrictCheck
            ? `${Date.now().toString(36)}-${uuidv4()}`
            : null;
        if (writeToken) {
            updateData.__wtok = writeToken;
        }

        // Confirm the row we read back is the one this call wrote.
        const verifyOurWriteWon = async () => {
            const verified = await this.findOne(query);
            if (!verified) {
                return;
            }
            const lost = writeToken
                ? verified.__wtok !== writeToken
                : verified.__v !== expectedNewVersion;
            if (lost) {
                const error = new Error('Version conflict: document was modified by a concurrent request');
                error.code = 'VERSION_CONFLICT';
                error.expectedVersion = expectedNewVersion;
                error.actualVersion = verified.__v;
                throw error;
            }
        };

        // Issue #1659: NARROW the lost-update window with a re-read immediately
        // before the PUT.
        //
        // THE DEFECT THIS MITIGATES, AND THE LIMIT IT DOES NOT CROSS. The
        // version assertion above runs against the row this call READ, then the
        // whole-row PUT below replaces the row unconditionally — ZeroDB has no
        // compare-and-swap, so the two are not atomic (see the guardedTransition
        // docblock, #1659/#1687, and services/zerodbService.js). A concurrent
        // writer whose complete cycle lands in the gap between our read and our
        // PUT is erased by our stale PUT, and the post-write `__wtok` check
        // cannot see it: that token detects a writer landing AFTER our PUT, not
        // one that finished BEFORE it, because the row we read back still
        // carries our own token.
        //
        // Re-reading just before the PUT closes the EARLY half of that window: a
        // writer that has ALREADY committed is now seen (its `__v` moved past
        // the version we are about to overwrite) and surfaced as a
        // VERSION_CONFLICT instead of silently clobbered. This is a NARROWING,
        // not a fix — it shrinks the window from a full round trip to the gap
        // between THIS re-read and the PUT landing, and a writer that commits
        // inside that remaining gap is still lost. Only a conditional write at
        // the transport (#1736) closes it; the contract and docblocks state
        // this plainly and must keep doing so. Scoped to guarded writes that
        // carry a prior version, so unguarded last-write-wins callers are
        // untouched.
        const assertVersionUnchangedBeforePut = async () => {
            if (preWriteExpectedVersion === null) {
                return;
            }
            const fresh = await this.findOne(query);
            if (!fresh) {
                // The row vanished between read and write: a delete raced us.
                // That is a genuine concurrent change, surfaced rather than
                // written over a resurrected row.
                const error = new Error('Version conflict: the record was removed by a concurrent request');
                error.code = 'VERSION_CONFLICT';
                error.expectedVersion = preWriteExpectedVersion;
                error.actualVersion = undefined;
                throw error;
            }
            const rawFresh = Number(fresh.__v);
            const freshVersion = Number.isFinite(rawFresh) ? Math.trunc(rawFresh) : 0;
            if (freshVersion !== preWriteExpectedVersion) {
                const error = new Error('Version conflict: document was modified by a concurrent request');
                error.code = 'VERSION_CONFLICT';
                error.expectedVersion = preWriteExpectedVersion;
                error.actualVersion = fresh.__v;
                throw error;
            }
        };

        // If we have row_id, use it for reliable update
        if (doc.row_id) {
            const newRowData = { ...doc, ...updateData };
            // Remove internal fields that shouldn't be in row_data
            delete newRowData.row_id;
            delete newRowData.id;

            // Issue #1659: re-read and re-assert the version right before the
            // PUT, narrowing the lost-update window. No-op for unguarded writes.
            await assertVersionUnchangedBeforePut();

            if (zerodbService.useLocalFallback) {
                // Update in-memory store directly by row_id
                const table = zerodbService._localStore[this.tableName] || [];
                const entry = table.find(r => r.row_id === doc.row_id);
                if (entry) {
                    entry.row_data = newRowData;
                }
            } else {
                // Every other write path in zerodbService.js wraps its axios calls
                // in _withRetry to survive transient 502/503/504s from the real
                // ZeroDB API — this row_id-based path called the raw client
                // directly and had none, so any transient upstream 503 propagated
                // straight out of this update with no retry (confirmed reproducible
                // on 409A valuation Step 2 updates, issue #808).
                await zerodbService._withRetry(() => zerodbService.client.put(
                    `/api/v1/projects/${zerodbService.projectId}/database/tables/${this.tableName}/rows/${doc.row_id}`,
                    { row_data: newRowData }
                ));
            }

            // Read-after-write verification: confirm our write won
            if (needsVersionVerify) {
                await verifyOurWriteWon();
            }

            return {
                acknowledged: true,
                modifiedCount: 1,
                matchedCount: 1
            };
        }

        // Issue #1659: same pre-PUT re-read narrowing on the filter-based path.
        // Its window is WIDER — `doc` here is the snapshot from a preceding
        // queryTable, so read-to-write spans the whole query — which makes the
        // narrowing more valuable here, not less.
        await assertVersionUnchangedBeforePut();

        // Fallback to filter-based update
        const result = await zerodbService.updateRows(this.tableName, {
            filter: query,
            update: { $set: updateData }
        });

        // Read-after-write verification for fallback path
        if (needsVersionVerify) {
            await verifyOurWriteWon();
        }

        return {
            acknowledged: true,
            modifiedCount: result.modified_count || result.modifiedCount || 1,
            matchedCount: result.matched_count || result.matchedCount || 1
        };
    }

    /**
     * Update multiple documents
     * @param {Object} query - Query filter
     * @param {Object} update - Update operations
     * @param {Object} options - Update options
     * @returns {Object} Update result
     */
    async updateMany(query, update, options = {}) {
        await this._ensureInitialized();

        // Find ALL matching documents
        // Issue #1675: filtered to rows this model actually owns. Unbounded by
        // construction, so this is the seam where a missing guard is worst.
        // Filtered per-row rather than refused wholesale: a mixed batch must
        // still write its legitimate rows, or the guard becomes an outage on
        // any table that happens to hold a foreign row.
        const docs = (await this.find(query) || []).filter((d) => this._rowTypeAllows(d));
        if (!docs || docs.length === 0) {
            return {
                acknowledged: true,
                modifiedCount: 0,
                matchedCount: 0
            };
        }

        // Issue #1659: this forces `skipVersionCheck: true` with the flag LAST,
        // so it silently overrode a caller's own `expectedVersion` /
        // `requireVersionGuard`. Proved: a deliberately stale
        // `expectedVersion: 2` on a `__v: 5` row was applied, and `__v` was not
        // even incremented.
        //
        // Per-document version assertion is genuinely meaningless here — the
        // caller passed ONE expectedVersion for a set of rows at differing
        // versions — so the right answer is to refuse the request, not to
        // honour it per row and not to discard it. Silently ignoring a guard
        // request is the #1550 shape, and is precisely how that defect stayed
        // invisible: the caller believes it is protected and nothing says
        // otherwise.
        if (options.expectedVersion !== undefined || options.requireVersionGuard === true) {
            const error = new Error(
                'updateMany cannot honour optimistic locking: one expectedVersion '
                + 'cannot apply to multiple rows at differing versions. Guard each '
                + 'row with its own updateOne, or omit the guard options to accept '
                + 'an unguarded bulk write.'
            );
            error.code = 'VERSION_GUARD_UNSUPPORTED';
            throw error;
        }

        let modifiedCount = 0;
        for (const doc of docs) {
            try {
                // Update each document individually using its _id
                await this.updateOne({ _id: doc._id }, update, { ...options, skipVersionCheck: true });
                modifiedCount++;
            } catch (error) {
                logger.error(`[ZeroDBModel] updateMany: failed to update doc ${doc._id}: ${error.message}`);
            }
        }

        return {
            acknowledged: true,
            modifiedCount,
            matchedCount: docs.length
        };
    }

    /**
     * Find and update a document
     * @param {Object} query - Query filter
     * @param {Object} update - Update operations
     * @param {Object} options - Options (new: return updated doc, upsert: create if not exists)
     * @returns {Object|null} Updated document
     */
    async findOneAndUpdate(query, update, options = {}) {
        await this._ensureInitialized();

        const { new: returnNew = false, upsert = false } = options;

        // Get existing document first
        let doc = await this.findOne(query);

        if (!doc && upsert) {
            // Create new document if upsert is true
            const newDoc = { ...query, ...(update.$set || update) };
            return this.create(newDoc);
        }

        if (!doc) {
            return null;
        }

        // Issue #1659: this called `this.updateOne(query, update)` with NO
        // options, silently dropping a caller's `expectedVersion` /
        // `requireVersionGuard` — so a caller that explicitly asked for
        // optimistic locking got an unguarded write and was told it succeeded.
        // `findByIdAndUpdate` delegates here, so it inherited the same hole.
        //
        // Forwarded rather than refused (unlike `updateMany` above): this
        // operates on exactly ONE document, so a version assertion is
        // meaningful and `updateOne` already implements it correctly. The
        // caller's intent is honourable, it was just being discarded.
        //
        // `new`/`upsert` are this method's own options and are consumed above,
        // so they are not forwarded as write options.
        const { new: _ignoredNew, upsert: _ignoredUpsert, ...writeOptions } = options;
        await this.updateOne(query, update, writeOptions);

        if (returnNew) {
            return this.findOne(query);
        }

        return doc;
    }

    /**
     * Find by ID and update
     * @param {string} id - Document ID
     * @param {Object} update - Update operations
     * @param {Object} options - Update options
     * @returns {Object|null} Updated document
     */
    async findByIdAndUpdate(id, update, options = {}) {
        return this.findOneAndUpdate({ _id: id }, update, options);
    }

    /**
     * Delete a single document
     * @param {Object} query - Query filter
     * @returns {Object} Delete result
     */
    async deleteOne(query) {
        await this._ensureInitialized();

        // First find the document to get its row_id for reliable deletion
        const doc = await this.findOne(query);
        // Issue #1675: this is the seam the reported destructive case went
        // through — `Migration.deleteByName` deleting a Company row whose
        // `name` collided. See setRowTypeGuard.
        if (!doc || !this._rowTypeAllows(doc)) {
            return {
                acknowledged: true,
                deletedCount: 0
            };
        }

        // Use the row_id for deletion if available, otherwise use filter
        if (doc.row_id) {
            await zerodbService.deleteRowById(this.tableName, doc.row_id);
            return {
                acknowledged: true,
                deletedCount: 1
            };
        }

        // Fallback to filter-based deletion
        const result = await zerodbService.deleteRows(this.tableName, { filter: query });

        return {
            acknowledged: true,
            deletedCount: result.deleted_count || result.deletedCount || 1
        };
    }

    /**
     * Delete multiple documents
     * @param {Object} query - Query filter
     * @returns {Object} Delete result
     */
    async deleteMany(query) {
        await this._ensureInitialized();

        // Find ALL matching documents
        // Issue #1675: see updateMany above — filtered per row, not refused
        // wholesale, for the same availability reason.
        const docs = (await this.find(query) || []).filter((d) => this._rowTypeAllows(d));
        if (!docs || docs.length === 0) {
            return {
                acknowledged: true,
                deletedCount: 0
            };
        }

        let deletedCount = 0;
        for (const doc of docs) {
            try {
                if (doc.row_id) {
                    await zerodbService.deleteRowById(this.tableName, doc.row_id);
                } else {
                    await zerodbService.deleteRows(this.tableName, { filter: { _id: doc._id } });
                }
                deletedCount++;
            } catch (error) {
                logger.error(`[ZeroDBModel] deleteMany: failed to delete doc ${doc._id}: ${error.message}`);
            }
        }

        return {
            acknowledged: true,
            deletedCount
        };
    }

    /**
     * Find and delete a document
     * @param {Object} query - Query filter
     * @returns {Object|null} Deleted document
     */
    async findOneAndDelete(query) {
        await this._ensureInitialized();

        const doc = await this.findOne(query);
        if (doc) {
            await this.deleteOne(query);
        }
        return doc;
    }

    /**
     * Find by ID and delete
     * @param {string} id - Document ID
     * @returns {Object|null} Deleted document
     */
    async findByIdAndDelete(id) {
        // Try row_id first (ZeroDB native), then fall back to _id field in row_data
        const byRowId = await this.findOne({ row_id: id });
        if (byRowId) {
            await zerodbService.deleteRows(this.tableName, { filter: { row_id: id } });
            return byRowId;
        }
        return this.findOneAndDelete({ _id: id });
    }

    /**
     * Count documents matching query
     * @param {Object} query - Query filter
     * @returns {number} Count of matching documents
     */
    async countDocuments(query = {}) {
        await this._ensureInitialized();

        const result = await zerodbService.queryTable(this.tableName, {
            filter: query,
            limit: 1  // ZeroDB requires limit >= 1; use total from response for actual count
        });

        return result.total || result.count || 0;
    }

    /**
     * Check if documents exist matching query
     * @param {Object} query - Query filter
     * @returns {boolean} True if documents exist
     */
    async exists(query) {
        const count = await this.countDocuments(query);
        return count > 0;
    }

    /**
     * Get distinct values for a field
     * @param {string} field - Field name
     * @param {Object} query - Query filter
     * @returns {Array} Distinct values
     */
    async distinct(field, query = {}) {
        await this._ensureInitialized();

        const results = await this.find(query, { projection: { [field]: 1 } });
        const values = results.map(doc => doc[field]).filter(v => v !== undefined);
        return [...new Set(values)];
    }

    /**
     * Aggregate pipeline (basic support)
     * @param {Array} pipeline - Aggregation pipeline
     * @returns {Array} Aggregation results
     */
    async aggregate(pipeline) {
        await this._ensureInitialized();

        // Basic aggregation support - extract $match stage for filtering
        let query = {};
        let results = [];

        for (const stage of pipeline) {
            if (stage.$match) {
                query = { ...query, ...stage.$match };
            }
        }

        results = await this.find(query);

        // Apply other stages manually if needed
        for (const stage of pipeline) {
            if (stage.$sort) {
                const sortField = Object.keys(stage.$sort)[0];
                const sortOrder = stage.$sort[sortField];
                results.sort((a, b) => {
                    if (sortOrder === 1) return a[sortField] > b[sortField] ? 1 : -1;
                    return a[sortField] < b[sortField] ? 1 : -1;
                });
            }
            if (stage.$limit) {
                results = results.slice(0, stage.$limit);
            }
            if (stage.$skip) {
                results = results.slice(stage.$skip);
            }
        }

        return results;
    }

    /**
     * Save a document (create or update)
     * @param {Object} doc - Document to save
     * @returns {Object} Saved document
     */
    async save(doc) {
        if (doc._id) {
            await this.updateOne({ _id: doc._id }, { $set: doc });
            return doc;
        }
        return this.create(doc);
    }

    /**
     * Create a new query builder to avoid shared mutable state.
     * Each call returns a fresh object that doesn't mutate the model singleton.
     * @returns {Object} Query builder with chainable methods
     */
    _createQueryBuilder(query = {}) {
        const model = this;
        const builder = {
            _query: query,
            _projection: null,
            _sort: null,
            _skip: null,
            _limit: null,
            _populate: null,

            lean() { return this; },

            select(fields) {
                this._projection = typeof fields === 'string'
                    ? fields.split(' ').reduce((acc, f) => {
                        if (f.startsWith('-')) {
                            acc[f.slice(1)] = 0;
                        } else {
                            acc[f] = 1;
                        }
                        return acc;
                    }, {})
                    : fields;
                return this;
            },

            populate(path) {
                this._populate = path;
                return this;
            },

            sort(sort) {
                this._sort = sort;
                return this;
            },

            skip(n) {
                this._skip = n;
                return this;
            },

            limit(n) {
                this._limit = n;
                return this;
            },

            async exec() {
                const options = {
                    projection: this._projection,
                    sort: this._sort,
                    skip: this._skip,
                    limit: this._limit
                };
                return model.find(this._query, options);
            },

            // Allow awaiting the builder directly
            then(resolve, reject) {
                return this.exec().then(resolve, reject);
            }
        };
        return builder;
    }

    /**
     * Lean query - returns plain objects (no-op in ZeroDB, included for compatibility)
     * Returns a query builder to avoid mutating the shared model instance.
     * @returns {Object} Query builder
     */
    lean() {
        return this._createQueryBuilder();
    }

    /**
     * Select fields (for compatibility)
     * Returns a query builder to avoid mutating the shared model instance.
     * @param {string|Object} fields - Fields to select
     * @returns {Object} Query builder
     */
    select(fields) {
        return this._createQueryBuilder().select(fields);
    }

    /**
     * Populate references (basic support - returns as-is for now)
     * Returns a query builder to avoid mutating the shared model instance.
     * @param {string|Object} path - Path to populate
     * @returns {Object} Query builder
     */
    populate(path) {
        return this._createQueryBuilder().populate(path);
    }

    /**
     * Sort results
     * Returns a query builder to avoid mutating the shared model instance.
     * @param {Object} sort - Sort specification
     * @returns {Object} Query builder
     */
    sort(sort) {
        return this._createQueryBuilder().sort(sort);
    }

    /**
     * Skip results
     * Returns a query builder to avoid mutating the shared model instance.
     * @param {number} n - Number to skip
     * @returns {Object} Query builder
     */
    skip(n) {
        return this._createQueryBuilder().skip(n);
    }

    /**
     * Limit results
     * Returns a query builder to avoid mutating the shared model instance.
     * @param {number} n - Maximum results
     * @returns {Object} Query builder
     */
    limit(n) {
        return this._createQueryBuilder().limit(n);
    }

    /**
     * Execute query with chained options
     * @returns {Array} Query results
     */
    async exec() {
        return this.find({});
    }
}

/**
 * Create a new ZeroDB Model
 * @param {string} tableName - Table name in ZeroDB
 * @param {Object} schema - Schema definition (for documentation/validation)
 * @returns {ZeroDBModel} Model instance
 */
function createModel(tableName, schema = {}) {
    const instance = new ZeroDBModel(tableName, schema);

    // Copy prototype methods to own properties so they survive object spread
    // Models use { ...baseModel, customMethods } which drops prototype methods
    const proto = Object.getPrototypeOf(instance);
    Object.getOwnPropertyNames(proto).forEach(name => {
        if (name !== 'constructor' && typeof proto[name] === 'function') {
            instance[name] = proto[name].bind(instance);
        }
    });

    return instance;
}

module.exports = { ZeroDBModel, createModel };
