/**
 * Export Controller
 *
 * Generates CSV/XLSX downloads for cap table, stakeholders, and documents.
 * Queries ZeroDB via the databaseAdapter abstraction layer.
 */

const databaseAdapter = require('../services/databaseAdapter');
const { csvCell } = require('../utils/csvSafe');
// Issue #1377: Document tenancy is written as `companyId` on some paths and
// `ownerCompany` on others, and ZeroDB cannot express OR — so scope is applied
// in JS on the alias-aware value rather than in the filter.
const { resourceCompanyId } = require('../middleware/companyScope');
// Issue #1875: share counts are declared `type: 'number'` but ZeroDB returns
// them as STRINGS (#1784/#1220), so `sum + row.totalGrantedShares` would
// CONCATENATE rather than add. Every numeric read below goes through this.
const { numericField } = require('../utils/numericField');
// Issue #1989: the `granted` share count comes from the shared helper (#1942)
// rather than a fourth private copy of the alias list. `totalShares` is aliased
// on import because this file has local `totalShares` variables of its own, and
// a shadowed import is how a shared helper silently stops being used.
const {
  sharesHeld,
  totalShares: sumSharesHeld,
} = require('../utils/stakeholderShares');
// Issue #2010: `stakeholders` is a shared table and the adapter applies no
// row-type predicate. See stakeholderRowsOnly below for why the predicate is
// exclusion-of-investors and not stakeholderId presence.
const { isInvestorRow } = require('../models/Investor');

/**
 * Issue #1875 — the field names a Stakeholder row ACTUALLY carries.
 *
 * THE BUG THIS REPLACES
 *
 * These exporters read `sharesHeld`, `currentSharesHeld`, `fullyDilutedShares`,
 * `vestedShares`, `unvestedShares` and `equityValue`. `models/Stakeholder.js`
 * declares NONE of them — its 41 declared keys carry `totalGrantedShares`,
 * `totalVestedShares`, `totalUnvestedShares` and `totalEquityValue` instead.
 *
 * The aliases are real, but only on an HTTP response: `normalizeForDisplay`
 * (controllers/stakeholderController.js:47-56) assigns
 * `sharesHeld`/`sharesOwned`/`shares`/`issuedShares` onto a `{ ...stakeholder }`
 * COPY for frontend compatibility, and that copy is never persisted —
 * `Stakeholder.create(data)` at :96 receives the request payload. It is the
 * only assignment to `sharesHeld` anywhere in controllers/, services/, models/
 * or utils/.
 *
 * These exporters query `databaseAdapter.find('Stakeholder', …)` directly and
 * never pass rows through that transform, so they never saw any of the names.
 * Measured, before this change:
 *
 *   TRUE totals (declared names): 1000000 shares
 *   exportCapTable totalShares       = 0
 *   exportCapTable fullyDilutedTotal = 0
 *   Alice: shares=0  ownership%=0.00  fd%=0.00
 *   Bob:   shares=0  ownership%=0.00  fd%=0.00
 *
 * Six of /exports/cap-table's eight columns and five of /exports/stakeholders'
 * ten were structurally zero for every row of every tenant — while `name`,
 * `email`, `role` and `status` populated correctly, which is what let a zeroed
 * cap table pass a glance. Same information-loss class as #1533.
 *
 * WHY THE LEGACY NAMES ARE STILL READ, SECOND
 *
 * Kept as a fallback rather than deleted: an importer or sync path may write a
 * row carrying the legacy spelling, and a row that really does have
 * `sharesHeld` must not start exporting 0 because this fix landed. Declared
 * name first, so the authoritative field always wins.
 */
/**
 * Issue #1989: the `granted` group is GONE from this table — it now comes from
 * `utils/stakeholderShares.sharesHeld`, the shared helper #1942 introduced
 * after finding that this file's alias knowledge existed in two other places
 * and that a third reader had invented a field name (`equityHoldings`) which no
 * schema declares and no write path sets.
 *
 * The other three groups STAY here, deliberately. They have no counterpart in
 * the shared helper and exactly one caller — this file. Promoting them would
 * mean exporting three more functions on the strength of one consumer each,
 * which is how a shared helper turns into a dumping ground; the argument for
 * sharing `granted` is that three readers already needed it, and that argument
 * does not transfer. If a second reader ever needs vested/unvested, that is
 * when it moves.
 */
const SHARE_FIELD_ALIASES = {
  vested: ['totalVestedShares', 'vestedShares', 'vested'],
  unvested: ['totalUnvestedShares', 'unvestedShares', 'unvested'],
  equityValue: ['totalEquityValue', 'equityValue'],
};

/**
 * First alias present as a finite number, else 0.
 *
 * Deliberately NOT `numericField(a) || numericField(b)`: a legitimately stored
 * 0 would then fall through to the next alias, and on a cap table "holds zero
 * shares" and "field absent" are different facts. Presence is decided before
 * coercion, and coercion uses the explicit-undefined fallback so a
 * non-numeric value is treated as absent rather than silently becoming 0.
 *
 * `utils/stakeholderShares.sharesHeld` implements this same rule for the
 * `granted` group, and its docblock credits this function's reasoning for it.
 * The two must not drift: a change to the presence-before-coercion rule here
 * needs the same change there, which is the cost of keeping three groups local
 * and is why the duplication is this narrow.
 */
function sharesFrom(row, group) {
  for (const key of SHARE_FIELD_ALIASES[group]) {
    if (row == null) break;
    const raw = row[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = numericField(raw, undefined);
    if (n !== undefined) return n;
  }
  return 0;
}

/**
 * Issue #2010 — the stakeholder rows these exporters may emit.
 *
 * `stakeholders` is a SHARED physical table. `databaseAdapter` maps BOTH
 * `'Stakeholder'` and `'Investor'` onto it (databaseAdapter.js:928/951,
 * #1626/#1302) and applies NO row-type predicate anywhere — the only two
 * `_type` mentions in that file are comment lines inside `_modelToTableName`
 * explaining the discriminator it then does not apply. Across all 65 model
 * names reached through the adapter, `stakeholders` is the ONLY aliased table
 * (#2010 enumerated this mechanically), so this is the only read shape in this
 * file that needs the predicate.
 *
 * So `find('Stakeholder', { companyId })` returned stakeholders AND investors,
 * and both exporters emitted every investor as a row carrying name, email and
 * type.
 *
 * WHY THIS IS COSMETIC AND STILL WORTH FIXING. `sharesFrom` returns 0 for an
 * investor row — `models/Investor.js` declares none of the share fields — so
 * `totalShares` and `fullyDilutedTotal` are NOT distorted and no ownership
 * percentage moves. The defect is over-listing: a 3-stakeholder company's
 * "cap table" arrives with six rows, half of them at 0 shares and 0.00%, and
 * the recipient of that file cannot tell a 0-share investor line from a real
 * stakeholder whose grant has not been recorded yet. These files get sent to
 * auditors, acquirers and diligence rooms, where "why are these people on the
 * cap table at zero" is a question that costs someone a day.
 *
 * THE PREDICATE IS EXCLUSION-OF-INVESTORS, and the obvious alternative is
 * wrong. A `stakeholderId`-PRESENCE filter is right for resolving a row to
 * read or mutate (#1626/#1658) but NOT for a census of who belongs on a cap
 * table. A row predating the discriminator carries neither key field, is a
 * real stakeholder in production, and presence-filtering silently drops it —
 * so a real holder would VANISH from the export while the denominator kept
 * their shares, quietly changing everyone else's percentages. That is a
 * numeric error introduced by the fix, strictly worse than the cosmetic
 * over-listing being fixed. (#1990 caught this with a control test rather than
 * by reasoning, at 2-instead-of-3; recorded in #2005 and again here so it is
 * not rediscovered a fourth time. A count and a lookup want different
 * predicates on a shared table.)
 *
 * `isInvestorRow` is imported rather than reimplemented — #1626 records it and
 * `isStakeholderRow` as the same idea written twice already, #1894 exported it
 * for exactly this, and #984/#1148 are the standing lesson about a rule with
 * more than one definition.
 *
 * Applied at the READ, before any denominator is computed, so a future column
 * added below cannot reintroduce investor rows into a total. A correction
 * applied after the fact is not a correction.
 */
function stakeholderRowsOnly(rows) {
  return (Array.isArray(rows) ? rows : []).filter((row) => row && !isInvestorRow(row));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Escape a value for safe inclusion in a CSV cell.
 *
 * Delegates to the shared `utils/csvSafe` helper. The local implementation
 * handled CSV *structure* (commas, quotes, newlines) but returned a value
 * beginning with `=`, `+`, `-` or `@` verbatim, so a stakeholder or document
 * named with a formula payload executed in the spreadsheet of whichever admin
 * opened the export (#1268, CWE-1236).
 */
const csvEscape = csvCell;

/**
 * Convert an array of row objects into a CSV string.
 * @param {string[]} columns - Header names (display labels).
 * @param {string[]} keys    - Property keys matching each column.
 * @param {Object[]} rows    - Data rows.
 * @returns {string} CSV content including header row.
 */
function buildCsv(columns, keys, rows) {
  const header = columns.map(csvEscape).join(',');
  const body = rows.map(row =>
    keys.map(k => csvEscape(row[k])).join(',')
  ).join('\n');
  return `${header}\n${body}`;
}

/**
 * Send a CSV (or simple CSV-as-xlsx) file response.
 */
function sendCsvResponse(res, filename, csvContent, format) {
  const ext = format === 'xlsx' ? 'xlsx' : 'csv';
  const mime = format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv';
  // For true XLSX generation a library such as exceljs would be required.
  // As specified, XLSX currently returns the same CSV payload.
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.${ext}"`);
  return res.status(200).send(csvContent);
}

/**
 * Validate the format query parameter. Returns 'csv' or 'xlsx'.
 */
function resolveFormat(query) {
  const fmt = (query.format || 'csv').toLowerCase();
  if (fmt !== 'csv' && fmt !== 'xlsx') return 'csv';
  return fmt;
}

/**
 * Guard against unscoped exports.
 *
 * Every export here filters by companyId. Building that filter as
 * `companyId ? { companyId } : {}` meant a caller with no company scope got an
 * UNCONSTRAINED query — every row of every company in the database.
 *
 * That is reachable with zero privileges: POST /api/v1/agents/self-provision is
 * a deliberately public endpoint and mints tokens with `company_id: null` by
 * design, so an anonymous caller could export every company's cap table.
 *
 * A caller with no company scope has nothing to export, so refuse rather than
 * fall back to an unfiltered read. Returns true when the request was refused.
 */
function refuseIfNoCompanyScope(req, res, what) {
  if (req.user?.companyId) return false;
  res.status(403).json({
    error: `Cannot export ${what} without a company scope`,
    details: 'This token is not associated with a company.',
  });
  return true;
}

// ---------------------------------------------------------------------------
// Controllers
// ---------------------------------------------------------------------------

/**
 * GET /api/v1/exports/cap-table?format=csv|xlsx
 *
 * Columns: Stakeholder, Email, Role, Type, Share Class, Shares Held,
 *          Ownership %, Fully Diluted %
 */
async function exportCapTable(req, res) {
  try {
    if (refuseIfNoCompanyScope(req, res, 'a cap table')) return;
    const companyId = req.user.companyId;
    const format = resolveFormat(req.query);

    // Fetch stakeholders, share classes and issuances in parallel. Every filter
    // is company-scoped — never fall back to an unfiltered query.
    //
    // Issue #1875: the issuances are the third query, and they are what makes
    // the Share Class column possible at all. A stakeholder's share class is
    // NOT a field on the stakeholder — `models/Stakeholder.js` declares neither
    // `shareClassId` nor `shareClassName`, and Stakeholder is absent from the
    // ten models that do carry a `shareClassId`. The relationship lives on
    // `models/SecurityIssuance.js:91-92`, which carries both `shareClassId` and
    // `stakeholderId`. The previous code joined on `s.shareClassId`, i.e. on
    // `undefined`, against a map keyed by ZeroDB row id — two identifier spaces
    // neither of which the other side ever held.
    // Issue #2010: `stakeholderRowsOnly` drops the investor rows the shared
    // `stakeholders` table returns through this same model name. Applied here,
    // at the read, so the denominators computed below cannot include them.
    // `ShareClass` and `SecurityIssuance` resolve to their own tables and are
    // untouched.
    const [stakeholderRows, shareClasses, issuances] = await Promise.all([
      databaseAdapter.find('Stakeholder', { companyId }),
      databaseAdapter.find('ShareClass', { companyId }),
      databaseAdapter.find('SecurityIssuance', { companyId }),
    ]);
    const stakeholders = stakeholderRowsOnly(stakeholderRows);

    // Share class id -> display name.
    //
    // Keyed on `shareClassId`, the business id (`models/ShareClass.js:17`,
    // required + unique, minted `sc_${uuid}` at :155-157) — the same identity
    // `services/ocfExportService.js:101` emits. `row_id` is kept as a second
    // key so a row whose business id is somehow absent is still resolvable;
    // `_id` is NOT consulted, because a ZeroDB row never has one (#1661).
    const scMap = {};
    (shareClasses || []).forEach(sc => {
      const name = sc.name || sc.className || null;
      if (!name) return;
      if (sc.shareClassId) scMap[sc.shareClassId] = name;
      if (sc.row_id) scMap[sc.row_id] = name;
    });

    // stakeholder id -> the share class names they actually hold, via issuances.
    // A stakeholder can hold several classes, so the names are joined rather
    // than one arbitrarily winning.
    const classesByStakeholder = new Map();
    (issuances || []).forEach(iss => {
      const holder = iss.stakeholderId;
      const name = iss.shareClassId ? scMap[iss.shareClassId] : null;
      if (!holder || !name) return;
      if (!classesByStakeholder.has(holder)) classesByStakeholder.set(holder, new Set());
      classesByStakeholder.get(holder).add(name);
    });

    const shareClassFor = (s) => {
      for (const key of [s.stakeholderId, s.row_id]) {
        if (!key) continue;
        const names = classesByStakeholder.get(key);
        if (names && names.size) return [...names].sort().join('; ');
      }
      // A row that carries the reference directly still resolves.
      return (s.shareClassId && scMap[s.shareClassId]) || s.shareClassName || '';
    };

    // Ownership denominators. `sumSharesHeld` reads the declared field name and
    // coerces per row, so this is addition rather than string concatenation —
    // and it exists precisely so a caller cannot write back the
    // `reduce((s, r) => s + r.field, 0)` this replaces, which is the #1784/#1811
    // bug whenever the field is a string (#1220: it always is, on a real row).
    const totalShares = sumSharesHeld(stakeholders || []);

    // Fully diluted. `fullyDilutedShares` is not a declared Stakeholder field
    // and has no counterpart on the row, so there is nothing to read: the
    // honest denominator is the granted total, which is what the previous
    // code's own final fallback already reduced to. Deliberately not derived
    // from option/warrant pools here — that is a real calculation
    // (`services/dilutionCalculationService.js`) and inventing a partial one
    // inside an exporter is how a plausible wrong number gets shipped.
    const fullyDilutedTotal = totalShares;

    const rows = (stakeholders || []).map(s => {
      const shares = sharesHeld(s);
      return {
        stakeholder: s.name || `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'N/A',
        email: s.email || '',
        role: s.role || '',
        type: s.type || s.stakeholderType || '',
        shareClass: shareClassFor(s),
        sharesHeld: shares,
        ownershipPct: totalShares > 0 ? ((shares / totalShares) * 100).toFixed(2) : '0.00',
        fullyDilutedPct: fullyDilutedTotal > 0 ? ((shares / fullyDilutedTotal) * 100).toFixed(2) : '0.00',
      };
    });

    const columns = ['Stakeholder', 'Email', 'Role', 'Type', 'Share Class', 'Shares Held', 'Ownership %', 'Fully Diluted %'];
    const keys = ['stakeholder', 'email', 'role', 'type', 'shareClass', 'sharesHeld', 'ownershipPct', 'fullyDilutedPct'];

    const csv = buildCsv(columns, keys, rows);
    return sendCsvResponse(res, 'cap-table', csv, format);
  } catch (error) {
    console.error('exportCapTable error:', error);
    return res.status(500).json({ error: 'Failed to export cap table', details: error.message });
  }
}

/**
 * GET /api/v1/exports/stakeholders?format=csv|xlsx
 *
 * Columns: Name, Email, Role, Type, Status, Shares Held,
 *          Ownership %, Vested, Unvested, Equity Value
 */
async function exportStakeholders(req, res) {
  try {
    if (refuseIfNoCompanyScope(req, res, 'stakeholders')) return;
    const companyId = req.user.companyId;
    const format = resolveFormat(req.query);

    // Issue #2010: investor rows live in this same physical table under the
    // same model name and must not appear as stakeholders. Filtered at the
    // read, before `totalShares` is reduced.
    const stakeholders = stakeholderRowsOnly(
      await databaseAdapter.find('Stakeholder', { companyId })
    );

    // Issue #1875: reads the declared field names (`totalGrantedShares`,
    // `totalVestedShares`, `totalUnvestedShares`, `totalEquityValue`) rather
    // than the response-only aliases, and coerces — ZeroDB returns these
    // declared-numeric fields as strings, so `sum + x` would concatenate.
    const totalShares = sumSharesHeld(stakeholders || []);

    const rows = (stakeholders || []).map(s => {
      const shares = sharesHeld(s);
      return {
        name: s.name || `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'N/A',
        email: s.email || '',
        role: s.role || '',
        type: s.type || s.stakeholderType || '',
        status: s.status || '',
        sharesHeld: shares,
        ownershipPct: totalShares > 0 ? ((shares / totalShares) * 100).toFixed(2) : '0.00',
        vested: sharesFrom(s, 'vested'),
        unvested: sharesFrom(s, 'unvested'),
        equityValue: sharesFrom(s, 'equityValue'),
      };
    });

    const columns = ['Name', 'Email', 'Role', 'Type', 'Status', 'Shares Held', 'Ownership %', 'Vested', 'Unvested', 'Equity Value'];
    const keys = ['name', 'email', 'role', 'type', 'status', 'sharesHeld', 'ownershipPct', 'vested', 'unvested', 'equityValue'];

    const csv = buildCsv(columns, keys, rows);
    return sendCsvResponse(res, 'stakeholders', csv, format);
  } catch (error) {
    console.error('exportStakeholders error:', error);
    return res.status(500).json({ error: 'Failed to export stakeholders', details: error.message });
  }
}

/**
 * GET /api/v1/exports/documents?format=csv|xlsx
 *
 * Columns: Title, Type, Category, Uploaded Date, Size, Status
 */
async function exportDocuments(req, res) {
  try {
    if (refuseIfNoCompanyScope(req, res, 'documents')) return;
    const format = resolveFormat(req.query);

    // Issue #1377: this filtered `{ companyId }`, a field models/Document.js
    // does not declare — it declares `ownerCompany` (line 47). ZeroDB matched
    // nothing, silently, so this export returned an EMPTY file for every
    // caller while the line read as correct tenancy scoping.
    //
    // The fix is not "filter on ownerCompany instead". Document tenancy is
    // written under BOTH spellings, to the same `documents` table:
    //
    //   controllers/documentController.js:211  companyId   (createDocument)
    //   controllers/clerkyIntegrationController.js:217  ownerCompany
    //
    // and ZeroDB supports only basic equality — no OR. So a filter on either
    // single field UNDERCOUNTS the caller's own documents, which is the
    // failure mode documentController.getDocumentAnalytics (~line 862) already
    // documents at length. Swapping one undeclared key for one declared key
    // would turn a visibly-empty export into a quietly-partial one: strictly
    // harder to notice, and wrong in the same direction.
    //
    // getDocumentAnalytics solves this by reading the table UNFILTERED and
    // scoping in JS. That is not done here, because issue #832 hardened this
    // controller specifically against an unfiltered read reaching ZeroDB — a
    // self-provisioned agent token with `company_id: null` once exported every
    // tenant's data through exactly that shape, confirmed live in production.
    // An empty filter would still be refused for an unscoped caller by
    // refuseIfNoCompanyScope above, but it would also drag every tenant's
    // documents across the process boundary on every scoped export, which
    // throws away #832's defence-in-depth and its regression test.
    //
    // Instead: one SCOPED query per spelling, unioned — the pattern
    // databaseAdapter._resolveById already uses for the same no-OR limitation.
    // Every query carries the caller's own companyId, nothing unfiltered is
    // ever issued, and both spellings are found.
    const companyId = req.user.companyId;
    const [byCompanyId, byOwnerCompany] = await Promise.all([
      databaseAdapter.find('Document', { companyId }),
      databaseAdapter.find('Document', { ownerCompany: companyId }),
    ]);

    // De-duplicate: a row carrying BOTH fields set to this company would
    // otherwise be exported twice.
    const seen = new Set();
    const documents = [...(byCompanyId || []), ...(byOwnerCompany || [])].filter((doc) => {
      // Re-check tenancy in JS rather than trusting the filter: ZeroDB
      // substring-matches string fields (#979), so a company whose id is a
      // prefix of another's could otherwise pull in the longer one's rows.
      if (resourceCompanyId(doc) !== companyId) return false;
      const key = doc.row_id || doc._id || doc.id || doc.documentId;
      if (key && seen.has(key)) return false;
      if (key) seen.add(key);
      return true;
    });

    const rows = (documents || []).map(d => ({
      title: d.title || d.name || '',
      type: d.type || d.documentType || '',
      category: d.category || '',
      uploadedDate: d.uploadedDate || d.createdAt || d.uploadDate || '',
      size: d.size || d.fileSize || '',
      status: d.status || '',
    }));

    const columns = ['Title', 'Type', 'Category', 'Uploaded Date', 'Size', 'Status'];
    const keys = ['title', 'type', 'category', 'uploadedDate', 'size', 'status'];

    const csv = buildCsv(columns, keys, rows);
    return sendCsvResponse(res, 'documents', csv, format);
  } catch (error) {
    console.error('exportDocuments error:', error);
    return res.status(500).json({ error: 'Failed to export documents', details: error.message });
  }
}

module.exports = {
  exportCapTable,
  exportStakeholders,
  exportDocuments,
};
