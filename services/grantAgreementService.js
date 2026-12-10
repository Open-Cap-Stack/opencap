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

const PDFDocument = require('pdfkit');
const databaseAdapter = require('./databaseAdapter');
const documentTemplateService = require('./documentTemplateService');
const fileStorageService = require('./fileStorageService');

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

/**
 * Issue #2261: a filesystem-safe fragment for the stored artifact's filename.
 * Collapses anything outside [A-Za-z0-9._-] to a single dash so a grantee name
 * like "O'Brien, Jr." cannot smuggle a path separator or a quote into the
 * file_name the storage layer and the Content-Disposition header both echo.
 * @param {string} value
 * @returns {string}
 */
function slugifyForFilename(value) {
  const base = String(value ?? '').trim();
  if (!base) return '';
  return base
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

/**
 * Issue #2261: render the agreement to a real PDF document (Buffer).
 *
 * The 409A report path (services/valuation409APdfService.js) already proves
 * pdfkit is the repo's PDF engine; this reuses it but builds an in-memory
 * Buffer via the data/end events rather than writing a temp file, so the bytes
 * can be handed straight to the storage layer with no disk round-trip.
 *
 * The agreement already carries a plain-text `content` (the built-in renderer
 * and the DB-template renderer both populate it). We lay that out verbatim so
 * the PDF reads exactly as the stored inline text — there is one source of
 * truth for the agreement body, not a second hand-maintained copy.
 *
 * @param {{ content: string, htmlContent: string }} agreement
 * @param {Object} [meta]
 * @param {string} [meta.title] - document title drawn at the top of page 1
 * @returns {Promise<Buffer>} the rendered PDF bytes
 */
function renderAgreementPdf(agreement, meta = {}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'LETTER', margin: 54 });
      const chunks = [];
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const title = meta.title || 'Grant Agreement';
      doc.fontSize(16).font('Helvetica-Bold').text(title, { align: 'left' });
      doc.moveDown(0.5);

      const body = hasText(agreement && agreement.content)
        ? agreement.content
        : 'This agreement was generated automatically and is pending signature.';

      doc.fontSize(11).font('Helvetica');
      // Preserve the blank-line paragraph breaks the text body uses.
      for (const paragraph of String(body).split('\n')) {
        if (paragraph.trim().length === 0) {
          doc.moveDown(0.5);
        } else {
          doc.text(paragraph, { align: 'left' });
        }
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Issue #2261: render the built agreement to a PDF artifact and persist it to
 * ZeroDB file storage, scoped to the grant's company.
 *
 * Reuses fileStorageService.uploadFile — the repo's one file-bytes path, which
 * posts the content to the configured project's /database/files endpoint and
 * stamps file_metadata.companyId. That companyId stamp is what makes the
 * artifact company-scoped: fileStorageService.listFiles refuses to return a
 * file whose metadata.companyId does not match the caller's, so the agreement
 * cannot be enumerated cross-tenant. The ZeroDB client, project id and token
 * all come from that shared service — no second client, no inline token.
 *
 * Failure is non-fatal and surfaced as a null return: a storage outage must not
 * block grant creation or the inline-text document that already carries the
 * agreement body. The caller keeps the inline content regardless.
 *
 * @param {{ content: string, htmlContent: string }} agreement
 * @param {Object} grant - the saved EquityGrant row
 * @param {Object} [options]
 * @param {string} [options.granteeName] - resolved grantee name for the filename
 * @param {string} [options.uploadedBy] - acting user id, for file metadata
 * @returns {Promise<null|{ fileId: string, artifactId: string, fileKey: string, size: number, mimeType: string, fileName: string, fileContentBase64: string }>}
 */
async function storeGrantAgreementArtifact(agreement, grant, options = {}) {
  if (!agreement || !grant || !grant.companyId) return null;

  const granteeSlug = slugifyForFilename(options.granteeName) || 'grantee';
  const grantSlug = slugifyForFilename(grant.grantId) || 'grant';
  const fileName = `stock-option-agreement-${granteeSlug}-${grantSlug}.pdf`;

  let pdfBuffer;
  try {
    // Called via module.exports so the renderer is a seam the suite can
    // override to exercise the render-failure path without driving pdfkit to
    // throw mid-stream.
    pdfBuffer = await module.exports.renderAgreementPdf(agreement, {
      title: `Stock Option Agreement — ${options.granteeName || 'Grantee'}`
    });
  } catch (err) {
    // Rendering failed — leave the grant with inline content only.
    return null;
  }

  try {
    const uploaded = await fileStorageService.uploadFile(pdfBuffer, fileName, {
      companyId: grant.companyId,
      uploadedBy: options.uploadedBy,
      category: 'legal',
      metadata: {
        grantId: grant.grantId,
        documentType: 'agreement',
        generatedFrom: 'grantAgreementService'
      }
    });

    const fileId = uploaded && (uploaded.id || uploaded.fileId || uploaded.fileKey);
    if (!fileId) return null;

    return {
      fileId,
      // `artifactId` is the issue's vocabulary; the storage layer returns a
      // single id, so both names resolve to it rather than inventing a second.
      artifactId: fileId,
      fileKey: uploaded.fileKey || null,
      size: uploaded.size || pdfBuffer.length,
      mimeType: uploaded.contentType || 'application/pdf',
      fileName: uploaded.fileName || fileName,
      // Kept alongside the storage reference so the download endpoint's
      // base64 path (its preferred, Railway-safe branch) can serve the exact
      // bytes without a storage round-trip; `fileId` still points at the
      // persisted artifact for the remote-fetch branch and the preview size.
      fileContentBase64: pdfBuffer.toString('base64')
    };
  } catch (err) {
    // Upload failed — non-fatal; inline content remains on the document.
    return null;
  }
}

module.exports = {
  resolveGranteeName,
  resolveCompanyName,
  stakeholderDisplayName,
  describeVesting,
  formatPrice,
  grantTypeLabel,
  renderBuiltInAgreement,
  buildGrantAgreement,
  slugifyForFilename,
  renderAgreementPdf,
  storeGrantAgreementArtifact
};
