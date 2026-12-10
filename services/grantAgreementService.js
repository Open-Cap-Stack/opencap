/**
 * Grant Agreement Service
 * Issue #2256: auto-generated grant agreement has empty content + "Unknown" grantee name.
 *
 * When an equity grant is created, equityGrantController auto-generates an
 * "agreement" Document. Two bugs made that document a useless shell:
 *
 *   1. The grantee name was resolved with a single-id-shape stakeholder lookup
 *      (`s.stakeholderId === grant.employeeId`), so when a grant's `employeeId`
 *      holds the stakeholder's `_id` or ZeroDB `row_id` instead of its
 *      `stakeholderId` — the recurring row_id-vs-_id family (#1064/#1784) — the
 *      name resolved to nothing and the document name fell back to "Unknown"
 *      even though the stakeholder plainly exists.
 *
 *   2. The template referenced by `generatedFrom` (TMPL-MPZ0NKFV-41ABB149) has
 *      no seed anywhere in the codebase, so in production
 *      `documentTemplateService.generateDocument` throws "Template not found".
 *      The controller swallowed that in a bare `catch(_)` and persisted
 *      content:""/htmlContent:"" — a stored legal document, queued for
 *      signature, with no body. The UI then shows "Failed to load document
 *      preview" and Size "–".
 *
 * This service centralises grantee-name resolution (reusing the exact
 * multi-id-shape index equityGrantController.withEmployeeNames already uses for
 * the cap-table list) and agreement rendering. Rendering prefers the DB
 * template when it exists and renders a non-empty body; otherwise it falls back
 * to a built-in agreement so a grant never produces a silently-empty document.
 */

const databaseAdapter = require('./databaseAdapter');
const documentTemplateService = require('./documentTemplateService');

/**
 * Resolve a stakeholder's display name from a row, tolerating the several
 * name shapes different import paths write.
 * @param {Object} stakeholder
 * @returns {string} resolved name, or '' when none is present
 */
function stakeholderDisplayName(stakeholder) {
  if (!stakeholder || typeof stakeholder !== 'object') return '';
  if (typeof stakeholder.name === 'string' && stakeholder.name.trim()) {
    return stakeholder.name.trim();
  }
  if (typeof stakeholder.legalName === 'string' && stakeholder.legalName.trim()) {
    return stakeholder.legalName.trim();
  }
  const first = typeof stakeholder.firstName === 'string' ? stakeholder.firstName.trim() : '';
  const last = typeof stakeholder.lastName === 'string' ? stakeholder.lastName.trim() : '';
  const composed = `${first} ${last}`.trim();
  return composed;
}

/**
 * Resolve the grantee's real name for a grant.
 *
 * Mirrors equityGrantController.withEmployeeNames (#903/#1064): a grant's
 * `employeeId` is NOT guaranteed to equal the stakeholder's `stakeholderId` —
 * it may hold the stakeholder's `_id` or ZeroDB `row_id`. So we index every
 * stakeholder in the company under all three id shapes and match against the
 * grant's `employeeId`. The exact-company guard runs before any key is indexed,
 * so ZeroDB's substring matching on reads (#979) cannot leak another company's
 * names.
 *
 * @param {string} companyId
 * @param {string} employeeId
 * @returns {Promise<string>} the grantee name, or '' when unresolved
 */
async function resolveGranteeName(companyId, employeeId) {
  if (!companyId || employeeId === undefined || employeeId === null || employeeId === '') {
    return '';
  }

  let stakeholders = [];
  try {
    stakeholders = await databaseAdapter.find('Stakeholder', { companyId });
  } catch (_) {
    return '';
  }

  const nameById = new Map();
  for (const s of (Array.isArray(stakeholders) ? stakeholders : [])) {
    if (!s || typeof s !== 'object') continue;
    if (String(s.companyId ?? '') !== String(companyId)) continue;
    const name = stakeholderDisplayName(s);
    if (!name) continue;
    for (const idShape of [s.stakeholderId, s._id, s.row_id]) {
      if (idShape === undefined || idShape === null || idShape === '') continue;
      if (!nameById.has(String(idShape))) nameById.set(String(idShape), name);
    }
  }

  return nameById.get(String(employeeId)) || '';
}

/**
 * Resolve the company's display name. The grant stores a `companyId`, not a
 * name, so putting `companyId` into the agreement body (as the old code did)
 * printed an opaque id where "ACME, Inc." belongs.
 * @param {string} companyId
 * @returns {Promise<string>} the CompanyName, or '' when unresolved
 */
async function resolveCompanyName(companyId) {
  if (!companyId) return '';
  try {
    const companies = await databaseAdapter.find('Company', { companyId });
    const exact = (Array.isArray(companies) ? companies : []).find(
      c => String(c.companyId ?? '') === String(companyId)
    );
    if (exact) {
      return (exact.CompanyName || exact.companyName || exact.name || '').toString().trim();
    }
  } catch (_) {
    // fall through
  }
  return '';
}

/**
 * Human-readable one-line summary of a vesting schedule.
 * @param {Object} vestingSchedule
 * @returns {string}
 */
function describeVesting(vestingSchedule) {
  if (!vestingSchedule || typeof vestingSchedule !== 'object') {
    return 'Not specified';
  }
  const months = vestingSchedule.vestingPeriodMonths ?? vestingSchedule.durationMonths;
  const cliff = vestingSchedule.cliffMonths;
  const frequency = vestingSchedule.vestingFrequency;
  const parts = [];
  if (months !== undefined && months !== null && months !== '') {
    parts.push(`${months} months`);
  }
  if (cliff !== undefined && cliff !== null && cliff !== '') {
    parts.push(`${cliff}-month cliff`);
  }
  if (frequency) {
    parts.push(`vesting ${frequency}`);
  }
  return parts.length ? parts.join(', ') : 'Not specified';
}

/**
 * Format a price for the agreement body. Returns '' when there is no price,
 * so RSU grants (which carry no strike price) do not print "$undefined".
 * @param {number|string} price
 * @returns {string}
 */
function formatPrice(price) {
  if (price === undefined || price === null || price === '') return '';
  const num = Number(price);
  if (!Number.isFinite(num)) return String(price);
  return `$${num.toFixed(2)}`;
}

/**
 * Human-friendly label for a grant type.
 * @param {string} grantType
 * @returns {string}
 */
function grantTypeLabel(grantType) {
  const labels = {
    ISO: 'Incentive Stock Option (ISO)',
    NSO: 'Non-Qualified Stock Option (NSO)',
    RSU: 'Restricted Stock Unit (RSU)'
  };
  return labels[grantType] || grantType || 'Equity';
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render a built-in agreement when no usable DB template exists. This is the
 * graceful fallback the acceptance criteria require: a grant must never produce
 * a silently-empty document, so a missing template yields a real, substituted
 * body rather than "".
 *
 * @param {Object} fields - the substituted grant values
 * @returns {{ content: string, htmlContent: string }}
 */
function renderBuiltInAgreement(fields) {
  const {
    granteeName,
    companyName,
    grantTypeText,
    numberOfShares,
    priceText,
    grantDate,
    vestingText
  } = fields;

  const priceLine = priceText
    ? `Exercise / Strike Price: ${priceText} per share`
    : 'Exercise / Strike Price: Not applicable';

  const lines = [
    `${companyName || 'The Company'}`,
    `${grantTypeText} Grant Agreement`,
    '',
    `This Agreement confirms the grant of equity described below to ${granteeName || 'the Grantee'}.`,
    '',
    `Grantee: ${granteeName || 'N/A'}`,
    `Company: ${companyName || 'N/A'}`,
    `Grant Type: ${grantTypeText}`,
    `Number of Shares: ${numberOfShares ?? 'N/A'}`,
    priceLine,
    `Grant Date: ${grantDate || 'N/A'}`,
    `Vesting: ${vestingText}`,
    '',
    'This document was generated automatically and is pending signature.'
  ];
  const content = lines.join('\n');

  const htmlContent = [
    `<div class="grant-agreement">`,
    `<h1>${escapeHtml(companyName || 'The Company')}</h1>`,
    `<h2>${escapeHtml(grantTypeText)} Grant Agreement</h2>`,
    `<p>This Agreement confirms the grant of equity described below to `,
    `<strong>${escapeHtml(granteeName || 'the Grantee')}</strong>.</p>`,
    `<table>`,
    `<tr><th>Grantee</th><td>${escapeHtml(granteeName || 'N/A')}</td></tr>`,
    `<tr><th>Company</th><td>${escapeHtml(companyName || 'N/A')}</td></tr>`,
    `<tr><th>Grant Type</th><td>${escapeHtml(grantTypeText)}</td></tr>`,
    `<tr><th>Number of Shares</th><td>${escapeHtml(numberOfShares ?? 'N/A')}</td></tr>`,
    `<tr><th>Exercise / Strike Price</th><td>${escapeHtml(priceText || 'Not applicable')}</td></tr>`,
    `<tr><th>Grant Date</th><td>${escapeHtml(grantDate || 'N/A')}</td></tr>`,
    `<tr><th>Vesting</th><td>${escapeHtml(vestingText)}</td></tr>`,
    `</table>`,
    `<p>This document was generated automatically and is pending signature.</p>`,
    `</div>`
  ].join('');

  return { content, htmlContent };
}

/**
 * Build the fully-rendered agreement for a grant: resolves the grantee and
 * company names, assembles the substitution variables, and renders either the
 * referenced DB template or the built-in fallback.
 *
 * @param {Object} grant - the saved EquityGrant row
 * @param {Object} [options]
 * @param {string} [options.templateId] - the template referenced by generatedFrom
 * @returns {Promise<{ granteeName: string, companyName: string, content: string, htmlContent: string, usedFallback: boolean }>}
 */
async function buildGrantAgreement(grant, options = {}) {
  const { templateId } = options;
  const companyId = grant.companyId;
  const employeeId = grant.employeeId;

  const granteeName = await resolveGranteeName(companyId, employeeId);
  const companyName = await resolveCompanyName(companyId);

  const grantTypeText = grantTypeLabel(grant.grantType);
  const priceText = formatPrice(grant.strikePrice);
  const vestingText = describeVesting(grant.vestingSchedule);

  // Variables offered to a DB template. Both the {{snakeless}} names the
  // existing template API expects and the human fields the built-in fallback
  // uses are supplied so either renderer has what it needs.
  const variables = {
    granteeName: granteeName || 'N/A',
    optioneeName: granteeName || 'N/A',
    companyName: companyName || grant.companyId || 'N/A',
    grantType: grantTypeText,
    numberOfShares: grant.numberOfShares,
    strikePrice: priceText || 'N/A',
    exercisePrice: priceText || 'N/A',
    grantDate: grant.grantDate || 'N/A',
    vestingSchedule: vestingText
  };

  let rendered = null;
  if (templateId) {
    try {
      const result = await documentTemplateService.generateDocument(templateId, variables);
      // Only accept a template result that actually produced a body. An empty
      // content (missing/blank template) must fall through to the built-in
      // agreement rather than persist "" — that is the whole bug.
      if (result && (hasText(result.content) || hasText(result.htmlContent))) {
        rendered = {
          content: result.content || '',
          htmlContent: result.htmlContent || '',
          usedFallback: false
        };
      }
    } catch (_) {
      // Template not found / render failed — fall back below.
    }
  }

  if (!rendered) {
    const builtIn = renderBuiltInAgreement({
      granteeName,
      companyName,
      grantTypeText,
      numberOfShares: grant.numberOfShares,
      priceText,
      grantDate: grant.grantDate,
      vestingText
    });
    rendered = { ...builtIn, usedFallback: true };
  }

  return {
    granteeName,
    companyName,
    content: rendered.content,
    htmlContent: rendered.htmlContent,
    usedFallback: rendered.usedFallback
  };
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

module.exports = {
  resolveGranteeName,
  resolveCompanyName,
  stakeholderDisplayName,
  describeVesting,
  formatPrice,
  grantTypeLabel,
  renderBuiltInAgreement,
  buildGrantAgreement
};
