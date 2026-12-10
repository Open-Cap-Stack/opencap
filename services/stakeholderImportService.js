'use strict';

/**
 * Stakeholder Import Service (Issue #2254)
 *
 * Bulk import of stakeholders/employees from CSV / XLSX / a JSON array of rows.
 * Built for an enterprise onboarding case (Gcore, ~350 employees with options)
 * where the only alternative was creating hundreds of stakeholders one POST at a
 * time.
 *
 * ARCHITECTURE — the controller stays thin and ALL logic lives here:
 *
 *   - parseBuffer()  : bytes (CSV or XLSX) -> array of plain row objects.
 *   - parseRows()    : normalize + validate a set of rows into {valid, errors}.
 *   - importRows()   : persist the valid rows, idempotent by email within one
 *                      company, returning { created, updated, skipped, errors }.
 *
 * HARD CONTRACTS this service enforces (do not relax without re-reading #2254):
 *
 *   1. COMPANY SCOPE IS AN ARGUMENT, NEVER A ROW FIELD. The controller resolves
 *      the companyId from the auth context (resolveTargetCompanyId) and passes
 *      it in. Any `companyId` / tenancy alias carried in an imported row is
 *      stripped before the write — the #1145 pattern — so a crafted CSV cannot
 *      smuggle a row into another tenant.
 *
 *   2. IDEMPOTENT BY EMAIL. Re-importing the same file must not create
 *      duplicates. An existing stakeholder with the same (lowercased) email in
 *      the same company is UPDATED via the model's findOneAndUpdate, which does
 *      a GET -> merge -> PUT of the full row (ZeroDB row PUT replaces row_data;
 *      a partial PUT would wipe the untouched fields — see models/base
 *      ZeroDBModel.updateOne and the #2221 data-loss incident). We never issue a
 *      raw partial row_data PUT.
 *
 *   3. NO PARTIAL-DUPLICATE POLLUTION. Validation runs over the WHOLE set first;
 *      a row that fails validation is reported ({row, field, message}) and never
 *      written. Valid rows are still imported — a mixed file imports its good
 *      rows and reports its bad ones, which is what a 350-row onboarding needs.
 */

const { isValidEmailFormat } = require('../utils/emailFormat');

// The canonical import columns, in template order. firstName/lastName are
// mapped to the model's single `name` field; the model has no first/last split.
const TEMPLATE_HEADERS = [
  'firstName',
  'lastName',
  'email',
  'role',
  'type',
  'vestingPeriod',
  'cliffPeriod',
];

// Roles accepted on import. Mirrors models/Stakeholder STAKEHOLDER_ROLES so a
// row that would be refused by the model is refused here with a clear per-row
// message instead of surfacing as a 500 from the write.
const STAKEHOLDER_ROLES = [
  'stakeholder', 'founder', 'co_founder', 'employee', 'advisor', 'consultant',
  'investor', 'board_member', 'service_provider', 'engineer', 'manager',
  'venture_capitalist',
];

// Stakeholder classification. 'Individual'/'Institution' are what the UI sends;
// the lowercase security-instrument values are kept for backward compatibility
// (see models/Stakeholder STAKEHOLDER_TYPES). `type` is OPTIONAL on import.
const STAKEHOLDER_TYPES = [
  'Individual', 'Institution', 'common', 'preferred', 'option', 'warrant',
  'convertible', 'rsu', 'phantom',
];

// Hard cap so a pathological upload cannot be used to exhaust memory / the event
// loop. 350 is the real target; 10k leaves generous headroom without being
// unbounded.
const MAX_IMPORT_ROWS = 10000;

// Issue #2257: how many row writes may be in flight at once. The #2254 importer
// wrote rows strictly one-at-a-time — each row is a ZeroDB network round-trip,
// so a 350-row file ran for minutes (linear in row count) and tripped the proxy
// timeout, leaving a partial, non-transactional import. Writing a bounded number
// of rows in parallel cuts wall-clock by ~this factor (350 rows at ~2 trips/row
// drops from hundreds of serial trips to tens of batches), which brings a
// 350–500 row import comfortably inside the request budget.
//
// The ceiling is deliberately modest: high enough to erase the linear blow-up,
// low enough not to open hundreds of simultaneous sockets to ZeroDB (which would
// just move the failure) or starve other requests sharing the process.
const DEFAULT_IMPORT_CONCURRENCY = 10;
const MAX_IMPORT_CONCURRENCY = 20;

// Tenancy field spellings stripped from every imported row before it is written
// (#1145 / companyScope COMPANY_ID_ALIASES). Kept local so this service does not
// depend on importing the middleware for a pure-data operation, and so the list
// is visible at the point of the strip.
const TENANCY_ALIASES = [
  'companyId', 'company_id', 'ownerCompany', 'ownerCompanyId',
  'ParentCompanyID', 'parentCompanyId',
];

/**
 * Normalize a role string the same way the stakeholder controller does:
 * lowercase, and collapse spaces/hyphens to underscores ('Board Member' ->
 * 'board_member', 'co-founder' -> 'co_founder').
 */
function normalizeRole(value) {
  if (typeof value !== 'string') return value;
  return value.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/**
 * Trim a cell to a string, treating null/undefined as empty. exceljs yields
 * numbers/dates for some cells; everything is coerced to a trimmed string so the
 * validators below have a single type to reason about.
 */
function cell(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/**
 * Parse an uploaded buffer into an array of row objects keyed by column header.
 * Supports CSV and XLSX; the format is chosen from the mimetype first, then the
 * filename extension.
 *
 * @param {Buffer} buffer
 * @param {Object} [opts]
 * @param {string} [opts.mimetype]
 * @param {string} [opts.filename]
 * @returns {Promise<Array<Object>>}
 */
async function parseBuffer(buffer, { mimetype = '', filename = '' } = {}) {
  if (!buffer || !buffer.length) {
    throw new Error('Empty file: nothing to import');
  }

  const ext = (filename.split('.').pop() || '').toLowerCase();
  const isXlsx =
    mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mimetype === 'application/vnd.ms-excel' ||
    ext === 'xlsx' ||
    ext === 'xls';

  if (isXlsx) {
    return parseXlsxBuffer(buffer);
  }
  // Default to CSV for text/csv, application/octet-stream, or unknown.
  return parseCsvBuffer(buffer);
}

/**
 * CSV -> array of row objects. First non-empty row is the header. Column names
 * are matched case-insensitively against the template headers so a file whose
 * header is 'Email' or 'First Name' still maps correctly.
 */
function parseCsvBuffer(buffer) {
  const { parse } = require('csv-parse/sync');
  let records;
  try {
    records = parse(buffer, {
      columns: false,
      skip_empty_lines: true,
      relax_quotes: true,
      trim: true,
      bom: true,
    });
  } catch (err) {
    throw new Error(`Could not parse CSV: ${err.message}`);
  }
  if (!records.length) return [];
  const header = records[0].map((h) => canonicalHeader(h));
  return records.slice(1).map((cols) => rowFromColumns(header, cols));
}

/**
 * XLSX -> array of row objects. Reads the first worksheet; first row is the
 * header. Uses exceljs, already a project dependency.
 */
async function parseXlsxBuffer(buffer) {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch (err) {
    throw new Error(`Could not parse XLSX: ${err.message}`);
  }
  const worksheet = workbook.worksheets[0];
  if (!worksheet) return [];

  const rows = [];
  let header = null;
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    // row.values is 1-indexed in exceljs; drop the leading hole.
    const values = row.values.slice(1).map((v) => cell(v));
    if (!header) {
      header = values.map((h) => canonicalHeader(h));
      return;
    }
    // Skip a fully blank row.
    if (values.every((v) => v === '')) return;
    rows.push(rowFromColumns(header, values));
  });
  return rows;
}

/**
 * Map a raw header string to its canonical template key. Accepts common
 * spellings ('First Name' -> 'firstName', 'e-mail' -> 'email') so a hand-edited
 * file still imports. Unknown headers are kept verbatim (and ignored at
 * normalization time).
 */
function canonicalHeader(raw) {
  const key = cell(raw).toLowerCase().replace(/[\s_-]+/g, '');
  const map = {
    firstname: 'firstName',
    first: 'firstName',
    lastname: 'lastName',
    last: 'lastName',
    email: 'email',
    emailaddress: 'email',
    role: 'role',
    type: 'type',
    stakeholdertype: 'type',
    vestingperiod: 'vestingPeriod',
    vesting: 'vestingPeriod',
    cliffperiod: 'cliffPeriod',
    cliff: 'cliffPeriod',
    name: 'name',
    fullname: 'name',
    title: 'title',
    department: 'department',
  };
  return map[key] || raw;
}

function rowFromColumns(header, cols) {
  const obj = {};
  header.forEach((key, i) => {
    obj[key] = cell(cols[i]);
  });
  return obj;
}

/**
 * Normalize + validate one raw row into a persistable stakeholder payload.
 *
 * @param {Object} raw - a row object (from parseBuffer or a JSON array element)
 * @returns {{ data: Object|null, errors: Array<{field,message}> }}
 */
function normalizeRow(raw) {
  const errors = [];
  const row = raw && typeof raw === 'object' ? raw : {};

  // Name: prefer explicit `name`, else firstName + lastName.
  let name = cell(row.name);
  if (!name) {
    name = [cell(row.firstName), cell(row.lastName)].filter(Boolean).join(' ').trim();
  }
  if (!name) {
    errors.push({ field: 'name', message: 'Name is required (name, or firstName/lastName)' });
  }

  const email = cell(row.email).toLowerCase();
  if (!email) {
    errors.push({ field: 'email', message: 'Email is required' });
  } else if (!isValidEmailFormat(email)) {
    errors.push({ field: 'email', message: 'Invalid email format' });
  }

  const role = normalizeRole(cell(row.role)) || 'employee';
  if (!STAKEHOLDER_ROLES.includes(role)) {
    errors.push({
      field: 'role',
      message: `Invalid role "${cell(row.role)}". Must be one of: ${STAKEHOLDER_ROLES.join(', ')}`,
    });
  }

  const type = cell(row.type);
  if (type && !STAKEHOLDER_TYPES.includes(type)) {
    errors.push({
      field: 'type',
      message: `Invalid type "${type}". Must be one of: ${STAKEHOLDER_TYPES.join(', ')}`,
    });
  }

  if (errors.length) {
    return { data: null, errors };
  }

  // Build the payload. vestingPeriod/cliffPeriod are stored verbatim (the base
  // model has no declared schema for them) — they are consumed by the optional
  // phase-2 equity-grants import, not by the stakeholder row itself.
  const data = {
    name,
    email,
    role,
  };
  if (type) data.type = type;
  if (cell(row.vestingPeriod)) data.vestingPeriod = cell(row.vestingPeriod);
  if (cell(row.cliffPeriod)) data.cliffPeriod = cell(row.cliffPeriod);
  if (cell(row.title)) data.title = cell(row.title);
  if (cell(row.department)) data.department = cell(row.department);

  // #1145: never let a row carry its own tenancy. Stripped, not trusted.
  for (const alias of TENANCY_ALIASES) delete data[alias];

  return { data, errors: [] };
}

/**
 * Validate a whole set of rows. Returns the normalized valid rows (with their
 * original 1-based row number for reporting) and a flat error list.
 *
 * Row numbers are 1-based and refer to DATA rows (header excluded) so they line
 * up with what a user sees after the header line in their file.
 *
 * @param {Array<Object>} rows
 * @returns {{ valid: Array<{rowNumber, data}>, errors: Array<{row, field, message}>, total: number }}
 */
function parseRows(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('Rows must be an array');
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new Error(`Too many rows: ${rows.length} exceeds the limit of ${MAX_IMPORT_ROWS}`);
  }

  const valid = [];
  const errors = [];
  rows.forEach((raw, i) => {
    const rowNumber = i + 1;
    const { data, errors: rowErrors } = normalizeRow(raw);
    if (rowErrors.length) {
      rowErrors.forEach((e) => errors.push({ row: rowNumber, field: e.field, message: e.message }));
      return;
    }
    valid.push({ rowNumber, data });
  });

  return { valid, errors, total: rows.length };
}

/**
 * Clamp a requested concurrency into [1, MAX_IMPORT_CONCURRENCY], defaulting when
 * it is not a usable positive number. A caller can tune it down, but never above
 * the ceiling (which protects ZeroDB / the process) and never to 0 (which would
 * stall the import).
 */
function resolveConcurrency(requested) {
  const n = Number(requested);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_IMPORT_CONCURRENCY;
  return Math.min(Math.floor(n), MAX_IMPORT_CONCURRENCY);
}

/**
 * Run `worker(item)` over `items` with at most `limit` promises in flight at
 * once, in item order of dispatch. A fixed pool of `limit` runners each pulls
 * the next index until the list is drained. No external dependency — a p-limit /
 * p-map would do this, but neither is a project dependency and the loop is tiny.
 *
 * Each worker is expected to NEVER reject (the per-row task below captures its
 * own errors into the shared result), so one bad row cannot sink the pool.
 */
async function runBounded(items, limit, worker) {
  let next = 0;
  const runners = new Array(Math.min(limit, items.length || 1)).fill(null).map(async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      // eslint-disable-next-line no-await-in-loop -- intentional: this is ONE of
      // `limit` runners, so up to `limit` rows are in flight across the pool.
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

/**
 * Persist a set of ALREADY-VALIDATED rows for one company. Idempotent by email.
 *
 * Issue #2257: writes run with BOUNDED CONCURRENCY (up to `concurrency` rows in
 * flight at once) instead of strictly serially, so a 350–500 row file completes
 * well inside the HTTP request budget. The per-row semantics are unchanged from
 * #2254 — company scope from the argument only, idempotent by email, GET→merge→
 * PUT on update-existing, onCreated audit hook, per-row error capture.
 *
 * @param {Object} params
 * @param {Array<{rowNumber, data}>} params.valid - from parseRows().valid
 * @param {string} params.companyId - resolved server-side; NEVER from a row
 * @param {Object} params.model - the Stakeholder model (injectable for tests)
 * @param {Function} [params.onCreated] - async (stakeholder, row) called after
 *   each create, for the controller to write an audit-log activity
 * @param {Function} [params.onProgress] - (processed) called after each row is
 *   resolved (created, updated, skipped, or errored) with the running count of
 *   rows finished so far. The async job (#2263) uses this to report progress
 *   while the import runs in the background; it is best-effort — a throw from it
 *   is swallowed and never fails a row or the import.
 * @param {number} [params.concurrency] - max rows written in parallel; clamped
 *   to [1, MAX_IMPORT_CONCURRENCY], defaulting to DEFAULT_IMPORT_CONCURRENCY
 * @returns {Promise<{ created, updated, skipped, errors, createdIds }>}
 */
async function importRows({ valid, companyId, model, onCreated, onProgress, concurrency } = {}) {
  if (!companyId) {
    throw new Error('companyId is required and must be resolved from the auth context');
  }
  if (!model || typeof model.create !== 'function') {
    throw new Error('A Stakeholder model with create/find is required');
  }

  const result = { created: 0, updated: 0, skipped: 0, errors: [], createdIds: [] };
  const rows = Array.isArray(valid) ? valid : [];

  // Running count of rows finished (created, updated, skipped, or errored). Every
  // valid row ticks this exactly once, so a reader (the async job) sees processed
  // climb to toWrite.length + in-file-dup skips === valid rows. Best-effort: a
  // throw from onProgress must never fail a row, so it is swallowed.
  let processed = 0;
  const tick = () => {
    processed += 1;
    if (typeof onProgress === 'function') {
      try {
        onProgress(processed);
      } catch (_progressErr) {
        // swallow: progress reporting is bookkeeping, not part of the write
      }
    }
  };

  // PASS 1 — SYNCHRONOUS in-file de-dupe. A file that lists the same email twice
  // must create ONE stakeholder, not two. This MUST happen before any async work
  // so that two rows with the same email can never both win a create under
  // concurrency (which they would if the dedup check lived inside the async
  // task). Later duplicates are recorded as skipped here; only the survivors go
  // on to the bounded write pool below. Dispatch order is preserved.
  const seenEmails = new Set();
  const toWrite = [];
  for (const entry of rows) {
    const email = entry.data.email;
    if (seenEmails.has(email)) {
      result.skipped += 1;
      result.errors.push({
        row: entry.rowNumber,
        field: 'email',
        message: `Duplicate email "${email}" within this file — skipped`,
      });
      tick();
      continue;
    }
    seenEmails.add(email);
    toWrite.push(entry);
  }

  // PASS 2 — write the survivors with bounded concurrency. Each task owns its own
  // try/catch so a single failed row is reported ({row, field, message}) and the
  // rest of the pool keeps going; the worker never rejects.
  const limit = resolveConcurrency(concurrency);
  await runBounded(toWrite, limit, async ({ rowNumber, data }) => {
    try {
      // Idempotency by email WITHIN the company. Query is company-scoped so a
      // same-email stakeholder in another tenant is never matched or touched.
      const existing = await model.findOne({ companyId, email: data.email });

      if (existing) {
        // Update-existing: findOneAndUpdate does a GET -> merge -> PUT of the
        // FULL row (ZeroDB PUT replaces row_data). companyId is NOT in `data`
        // (stripped by normalizeRow), so the existing row's tenancy is
        // preserved and cannot be reassigned by an imported row.
        const key = existing.row_id
          ? { row_id: existing.row_id }
          : existing.stakeholderId
            ? { stakeholderId: existing.stakeholderId }
            : { _id: existing._id };
        await model.findOneAndUpdate(key, { $set: data }, { new: true });
        result.updated += 1;
        return;
      }

      // Create-new. companyId is applied here, from the trusted argument only.
      const created = await model.create({ ...data, companyId });
      result.created += 1;
      const createdId = created?.stakeholderId || created?.row_id || created?._id;
      if (createdId) result.createdIds.push(createdId);
      if (typeof onCreated === 'function') {
        // Audit logging is secondary bookkeeping — a failure here must not fail
        // the import of a row that was actually written.
        try {
          await onCreated(created, data);
        } catch (_logErr) {
          // swallow: the stakeholder is created; the activity record is best-effort
        }
      }
    } catch (err) {
      result.errors.push({
        row: rowNumber,
        field: null,
        message: err && err.message ? err.message : 'Failed to import row',
      });
    } finally {
      // Tick AFTER the row is fully resolved (created, updated, or errored) so a
      // progress reader never sees a row counted before its write settled.
      tick();
    }
  });

  // Concurrent completion order is nondeterministic; sort so the error report is
  // stable and reads in file order (matches what the controller returns).
  result.errors.sort((a, b) => (a.row || 0) - (b.row || 0));

  return result;
}

/**
 * Build the import template as a CSV string with the canonical headers plus one
 * example row, so a user can download it, fill it in, and have it round-trip
 * back through parseBuffer/parseRows.
 */
function buildTemplateCsv() {
  const example = [
    'Jane', 'Doe', 'jane.doe@example.com', 'employee', 'Individual', '48', '12',
  ];
  return `${TEMPLATE_HEADERS.join(',')}\n${example.join(',')}\n`;
}

/**
 * Build the import template as an XLSX buffer (exceljs). Same headers + example
 * row as the CSV template.
 */
async function buildTemplateXlsx() {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Stakeholders');
  sheet.addRow(TEMPLATE_HEADERS);
  sheet.addRow(['Jane', 'Doe', 'jane.doe@example.com', 'employee', 'Individual', '48', '12']);
  return workbook.xlsx.writeBuffer();
}

module.exports = {
  TEMPLATE_HEADERS,
  STAKEHOLDER_ROLES,
  STAKEHOLDER_TYPES,
  MAX_IMPORT_ROWS,
  DEFAULT_IMPORT_CONCURRENCY,
  MAX_IMPORT_CONCURRENCY,
  parseBuffer,
  parseRows,
  normalizeRow,
  importRows,
  buildTemplateCsv,
  buildTemplateXlsx,
};
