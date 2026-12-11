/**
 * Document Generator Service
 *
 * Generates legal document PDFs for equity transactions:
 * - Restricted Stock Purchase Agreements (RSPA)
 * - Stock Certificates
 * - Section 83(b) Elections
 *
 * Issue #666  — original PDFKit generators
 * Issue #2297 — applies the OpenCap Document System: a theme layer
 *   (`config/documentDesign.js`), bundled OFL fonts (`assets/fonts/`), and the
 *   neutral, company-brandable five-zone anatomy
 *   (letterhead → title block → key-terms table → numbered clauses →
 *    signature block → footer).
 *
 * Company documents are NEUTRAL by design: grays and near-black ink used as
 * rules, never as fills. The only color is the company logo (wired in issue
 * #2298); a logo slot with a graceful no-logo fallback is rendered here.
 */

'use strict';

const PDFDocument = require('pdfkit');
const { PALETTE, FONT, TYPE, MARGINS, RULE, registerFonts } = require('../config/documentDesign');

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

/**
 * Collect all chunks written to a PDFDocument stream into a single Buffer.
 * @param {PDFDocument} doc - a PDFKit document instance (do NOT call .end() before passing)
 * @returns {Promise<Buffer>}
 */
function pdfToBuffer(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

/**
 * Format a number with commas (e.g. 1000000 -> "1,000,000").
 */
function formatNumber(n) {
  if (n == null) return '0';
  return Number(n).toLocaleString('en-US');
}

/**
 * Format a dollar amount (e.g. 1500.5 -> "$1,500.50").
 */
function formatCurrency(n) {
  if (n == null) return '$0.00';
  return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Printable content width between the page margins. */
function contentWidth(doc) {
  return doc.page.width - doc.page.margins.left - doc.page.margins.right;
}

/** Initials for the no-logo fallback monogram (e.g. "Meridian Robotics, Inc." -> "MR"). */
function initialsOf(name) {
  if (!name) return '•';
  const words = String(name)
    .replace(/[,.]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/^(inc|llc|corp|co|ltd|lp|the|a|of)$/i.test(w));
  const letters = (words.length ? words : [String(name)]).slice(0, 2).map((w) => w[0].toUpperCase());
  return letters.join('') || '•';
}

// ---------------------------------------------------------------------------
// Document setup + stable, theme-aware doc ID
// ---------------------------------------------------------------------------

/**
 * Create a themed PDFKit document: registers the bundled fonts and seeds the
 * default fill color to the neutral ink.
 *
 * @param {Object} [opts]
 * @param {('portrait'|'certificate')} [opts.geometry='portrait']
 * @returns {PDFDocument}
 */
function createThemedDoc({ geometry = 'portrait' } = {}) {
  const isCert = geometry === 'certificate';
  const doc = new PDFDocument({
    size: 'LETTER',
    layout: isCert ? 'landscape' : 'portrait',
    margins: isCert ? MARGINS.certificate : MARGINS.portrait,
    bufferPages: true,
  });
  registerFonts(doc);
  doc.fillColor(PALETTE.ink);
  return doc;
}

/**
 * Deterministic short document identifier for the footer, derived from the
 * document kind and its key fields (no external state).
 * e.g. "RSPA · 2026-01-15 · AC-100000"
 */
function buildDocId(kind, parts) {
  return [kind, ...parts.filter(Boolean)].join(' · ');
}

// ---------------------------------------------------------------------------
// Five-zone anatomy helpers
// ---------------------------------------------------------------------------

/**
 * Zone 1 — Letterhead: company name + a logo slot (left-aligned), with the
 * legal entity name and a provenance/metadata line, closed by a strong rule.
 *
 * The logo slot renders the company's uploaded logo when present (issue
 * #2298); until then it falls back to a neutral monogram so the layout holds.
 *
 * @param {PDFDocument} doc
 * @param {Object} o
 * @param {string} o.companyName
 * @param {string} [o.metaLine]   secondary line under the company name
 * @param {Buffer|string} [o.logo] optional logo image (Buffer or path) — #2298
 */
function renderLetterhead(doc, { companyName, metaLine, logo }) {
  const left = doc.page.margins.left;
  const top = doc.page.margins.top;
  const width = contentWidth(doc);
  const slot = 40; // square logo slot

  // --- logo slot ---
  let logoRendered = false;
  if (logo) {
    try {
      doc.image(logo, left, top, { fit: [slot, slot], align: 'left', valign: 'center' });
      logoRendered = true;
    } catch (e) {
      logoRendered = false; // fall through to the monogram fallback
    }
  }
  if (!logoRendered) {
    // Neutral no-logo fallback: a hairline square carrying the monogram.
    doc
      .lineWidth(RULE.hairline)
      .strokeColor(PALETTE.rule)
      .rect(left, top, slot, slot)
      .stroke();
    doc
      .font(FONT.labelStrong)
      .fontSize(TYPE.logoFallbackMark.size)
      .fillColor(PALETTE.muted)
      .text(initialsOf(companyName), left, top + slot / 2 - TYPE.logoFallbackMark.size / 2, {
        width: slot,
        align: 'center',
        characterSpacing: TYPE.logoFallbackMark.tracking,
      });
  }

  // --- company name + meta, right of the slot ---
  const textX = left + slot + 14;
  const textW = width - slot - 14;
  doc
    .font(FONT.labelStrong)
    .fontSize(TYPE.companyName.size)
    .fillColor(PALETTE.ink)
    .text(companyName, textX, top + 2, { width: textW });
  if (metaLine) {
    doc
      .font(FONT.label)
      .fontSize(TYPE.letterheadMeta.size)
      .fillColor(PALETTE.muted)
      .text(metaLine, textX, doc.y + 1, { width: textW, characterSpacing: TYPE.letterheadMeta.tracking });
  }

  // --- strong divider closing the letterhead ---
  const ruleY = Math.max(doc.y, top + slot) + 10;
  doc
    .lineWidth(RULE.strong)
    .strokeColor(PALETTE.ruleStrong)
    .moveTo(left, ruleY)
    .lineTo(left + width, ruleY)
    .stroke();
  doc.x = left;
  doc.y = ruleY + 20;
}

/**
 * Zone 2 — Title block: a tracked uppercase category label, the document
 * title, and an optional subtitle (parties / context). Centered.
 */
function renderTitleBlock(doc, { category, title, subtitle }) {
  const left = doc.page.margins.left;
  const width = contentWidth(doc);
  doc
    .font(FONT.labelBold)
    .fontSize(TYPE.categoryLabel.size)
    .fillColor(PALETTE.accent)
    .text((category || '').toUpperCase(), left, doc.y, {
      width,
      align: 'center',
      characterSpacing: TYPE.categoryLabel.tracking,
    });
  doc
    .font(FONT.bodySemi)
    .fontSize(TYPE.documentTitle.size)
    .fillColor(PALETTE.ink)
    .text(title, left, doc.y + 4, { width, align: 'center', lineGap: TYPE.documentTitle.lineGap });
  if (subtitle) {
    doc
      .font(FONT.label)
      .fontSize(TYPE.documentSubtitle.size)
      .fillColor(PALETTE.muted)
      .text(subtitle, left, doc.y + 3, {
        width,
        align: 'center',
        characterSpacing: TYPE.documentSubtitle.tracking,
      });
  }
  doc.x = left;
  doc.moveDown(1.2);
}

/**
 * Zone 3 — Key-terms table: label/value rows separated by hairline rules.
 * Labels are tracked uppercase Archivo; values are Archivo semibold with
 * tabular numerals. This is the structured data the platform fills in.
 *
 * @param {PDFDocument} doc
 * @param {Array<[string,string]>} rows  [label, value] pairs
 */
function renderKeyTerms(doc, rows) {
  const left = doc.page.margins.left;
  const width = contentWidth(doc);
  const keyW = Math.round(width * 0.42);
  const valX = left + keyW + 12;
  const valW = width - keyW - 12;
  const padY = 6;

  rows.forEach(([label, value], i) => {
    const rowTop = doc.y;
    // measure both cells to find the row height
    doc.font(FONT.labelBold).fontSize(TYPE.termKey.size);
    const keyH = doc.heightOfString(String(label).toUpperCase(), {
      width: keyW,
      characterSpacing: TYPE.termKey.tracking,
    });
    doc.font(FONT.labelSemi).fontSize(TYPE.termValue.size);
    const valH = doc.heightOfString(String(value), { width: valW });
    const rowH = Math.max(keyH, valH) + padY * 2;

    // label cell
    doc
      .font(FONT.labelBold)
      .fontSize(TYPE.termKey.size)
      .fillColor(PALETTE.muted)
      .text(String(label).toUpperCase(), left, rowTop + padY, {
        width: keyW,
        characterSpacing: TYPE.termKey.tracking,
      });
    // value cell
    doc
      .font(FONT.labelSemi)
      .fontSize(TYPE.termValue.size)
      .fillColor(PALETTE.ink)
      .text(String(value), valX, rowTop + padY, { width: valW });

    // hairline under every row except the last
    if (i < rows.length - 1) {
      doc
        .lineWidth(RULE.hairline)
        .strokeColor(PALETTE.rule)
        .moveTo(left, rowTop + rowH)
        .lineTo(left + width, rowTop + rowH)
        .stroke();
    }
    doc.x = left;
    doc.y = rowTop + rowH;
  });
  doc.moveDown(1);
}

/**
 * Zone 4 — one numbered clause / statement: a tracked uppercase Archivo
 * heading with a mono clause number, followed by Source Serif body prose.
 *
 * @param {PDFDocument} doc
 * @param {number|string} num
 * @param {string} heading
 * @param {string} body
 * @param {Object} [opts]
 * @param {boolean} [opts.small]  render body as fine print (legends)
 */
function renderClause(doc, num, heading, body, opts = {}) {
  const left = doc.page.margins.left;
  const width = contentWidth(doc);
  doc.x = left;

  // heading line: "N.  HEADING"  (number in mono, heading in Archivo bold)
  const headingTop = doc.y;
  const numStr = `${num}.`;
  doc.font(FONT.monoBold).fontSize(TYPE.clauseNumber.size).fillColor(PALETTE.accent);
  const numW = doc.widthOfString(numStr) + 6;
  doc.text(numStr, left, headingTop, { continued: false });
  doc
    .font(FONT.labelBold)
    .fontSize(TYPE.clauseHeading.size)
    .fillColor(PALETTE.ink)
    .text(heading.toUpperCase(), left + numW, headingTop, {
      width: width - numW,
      characterSpacing: TYPE.clauseHeading.tracking,
    });

  // body prose, indented to align under the heading text
  const t = opts.small ? TYPE.bodySmall : TYPE.body;
  doc
    .font(opts.small ? FONT.body : FONT.body)
    .fontSize(t.size)
    .fillColor(opts.small ? PALETTE.muted : PALETTE.ink)
    .text(body, left + numW, doc.y + 3, { width: width - numW, lineGap: t.lineGap, align: 'left' });
  doc.x = left;
  doc.moveDown(0.9);
}

/**
 * Zone 5a — Signature block: two columns (or a single column stack), each a
 * strong signature rule with a role label above and name/meta below.
 *
 * @param {PDFDocument} doc
 * @param {Array<{role:string,name:string,meta?:string[]}>} blocks
 */
function renderSignatures(doc, blocks) {
  const left = doc.page.margins.left;
  const width = contentWidth(doc);
  const gap = 28;
  const twoUp = blocks.length === 2;
  const colW = twoUp ? (width - gap) / 2 : width;

  doc.moveDown(1.5);
  const startY = doc.y;
  let maxBottom = startY;

  blocks.forEach((b, i) => {
    const x = twoUp && i === 1 ? left + colW + gap : left;
    let y = startY;

    // role label
    doc
      .font(FONT.labelBold)
      .fontSize(TYPE.sigRole.size)
      .fillColor(PALETTE.muted)
      .text((b.role || '').toUpperCase(), x, y, { width: colW, characterSpacing: TYPE.sigRole.tracking });
    y = doc.y + 24; // space for the signature itself

    // strong signature rule
    doc
      .lineWidth(RULE.strong)
      .strokeColor(PALETTE.ruleStrong)
      .moveTo(x, y)
      .lineTo(x + colW, y)
      .stroke();
    y += 6;

    // name (Archivo) + meta lines
    doc.font(FONT.labelSemi).fontSize(TYPE.sigName.size).fillColor(PALETTE.ink).text(b.name || '', x, y, {
      width: colW,
    });
    (b.meta || []).forEach((line) => {
      doc.font(FONT.label).fontSize(TYPE.sigMeta.size).fillColor(PALETTE.muted).text(line, x, doc.y + 1, {
        width: colW,
      });
    });
    maxBottom = Math.max(maxBottom, doc.y);
  });
  doc.x = left;
  doc.y = maxBottom;
}

/**
 * Zone 5b — Footer: a hairline divider, the mono doc ID on the left and a
 * "Page N of M" on the right. Applied to every buffered page.
 *
 * @param {PDFDocument} doc
 * @param {string} docId
 */
function renderFooters(doc, docId) {
  const range = doc.bufferedPageRange(); // { start, count }
  const left = doc.page.margins.left;
  const width = contentWidth(doc);
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);

    // Writing inside/below the bottom margin makes PDFKit auto-append a page
    // (which then gets its own footer, cascading). Neutralise the bottom
    // margin for the duration of the footer write so no page is added.
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    // Rule sits a little way into the former bottom-margin band.
    const y = doc.page.height - savedBottom + 16;
    doc
      .lineWidth(RULE.hairline)
      .strokeColor(PALETTE.rule)
      .moveTo(left, y)
      .lineTo(left + width, y)
      .stroke();
    doc
      .font(FONT.mono)
      .fontSize(TYPE.footerId.size)
      .fillColor(PALETTE.faint)
      .text(docId, left, y + 6, { width: width * 0.7, align: 'left', lineBreak: false });
    doc
      .font(FONT.label)
      .fontSize(TYPE.footer.size)
      .fillColor(PALETTE.faint)
      .text(`Page ${i - range.start + 1} of ${range.count}`, left, y + 6, {
        width,
        align: 'right',
        lineBreak: false,
        characterSpacing: TYPE.footer.tracking,
      });

    doc.page.margins.bottom = savedBottom;
  }
}

// ---------------------------------------------------------------------------
// RSPA Generator
// ---------------------------------------------------------------------------

/**
 * Generate a Restricted Stock Purchase Agreement PDF.
 *
 * @param {Object} params
 * @param {string} params.companyName
 * @param {string} params.companyState
 * @param {string} params.purchaserName
 * @param {string} params.purchaserAddress
 * @param {number} params.shares
 * @param {number} params.pricePerShare
 * @param {number} params.totalPrice
 * @param {string} params.paymentForm
 * @param {string} [params.vestingSchedule]
 * @param {number} [params.vestingMonths]
 * @param {number} [params.cliffMonths]
 * @param {string} params.effectiveDate
 * @param {string} [params.accelerationProvisions]
 * @param {Buffer|string} [params.logo]  optional company logo (issue #2298)
 * @returns {Promise<Buffer>} PDF content
 */
async function generateRSPA(params) {
  const {
    companyName,
    companyState,
    purchaserName,
    purchaserAddress,
    shares,
    pricePerShare,
    totalPrice,
    paymentForm,
    vestingSchedule,
    vestingMonths,
    cliffMonths,
    effectiveDate,
    accelerationProvisions,
    logo,
  } = params;

  const doc = createThemedDoc({ geometry: 'portrait' });

  // Zone 1 — letterhead
  renderLetterhead(doc, {
    companyName,
    metaLine: `A ${companyState} corporation`,
    logo,
  });

  // Zone 2 — title block
  renderTitleBlock(doc, {
    category: 'Equity Agreement',
    title: 'Restricted Stock Purchase Agreement',
    subtitle: `${companyName} and ${purchaserName} · Effective ${effectiveDate}`,
  });

  // Recital
  doc
    .font(FONT.body)
    .fontSize(TYPE.body.size)
    .fillColor(PALETTE.ink)
    .text(
      `This Restricted Stock Purchase Agreement (this "Agreement") is made as of ${effectiveDate} ` +
        `by and between ${companyName}, a ${companyState} corporation (the "Company"), and ` +
        `${purchaserName} (the "Purchaser"), residing at ${purchaserAddress}.`,
      doc.page.margins.left,
      doc.y,
      { width: contentWidth(doc), lineGap: TYPE.body.lineGap }
    );
  doc.moveDown(1.2);

  // Zone 3 — key-terms table
  renderKeyTerms(doc, [
    ['Number of Shares', `${formatNumber(shares)} shares of Common Stock`],
    ['Price Per Share', formatCurrency(pricePerShare)],
    ['Total Purchase Price', formatCurrency(totalPrice)],
    ['Form of Payment', paymentForm || 'Cash'],
  ]);

  // Zone 4 — numbered clauses
  let n = 1;
  if (vestingSchedule || vestingMonths) {
    const parts = [];
    if (vestingSchedule) parts.push(vestingSchedule);
    if (vestingMonths) parts.push(`Total vesting period: ${vestingMonths} months.`);
    if (cliffMonths) parts.push(`Cliff period: ${cliffMonths} months.`);
    renderClause(doc, n++, 'Vesting Schedule', parts.join(' '));
  }
  if (accelerationProvisions) {
    renderClause(doc, n++, 'Acceleration Provisions', accelerationProvisions);
  }
  renderClause(
    doc,
    n++,
    'Investment Representations',
    'The Purchaser represents and warrants to the Company that: (a) the Purchaser is acquiring the ' +
      "Shares for investment for the Purchaser's own account, not as a nominee or agent, and not with a " +
      'view to, or for resale in connection with, any distribution thereof; (b) the Purchaser has had an ' +
      'opportunity to ask questions and receive answers from the Company regarding the terms and ' +
      'conditions of this investment and has received all information the Purchaser considers necessary ' +
      'or appropriate for deciding whether to purchase the Shares; and (c) the Purchaser is an accredited ' +
      'investor as defined in Rule 501 of Regulation D promulgated under the Securities Act of 1933, as amended.'
  );
  renderClause(
    doc,
    n++,
    'Restrictive Legends',
    'All certificates representing the Shares shall bear the following legend: "THE SHARES REPRESENTED BY ' +
      'THIS CERTIFICATE HAVE NOT BEEN REGISTERED UNDER THE SECURITIES ACT OF 1933, AS AMENDED, OR UNDER ANY ' +
      'STATE SECURITIES LAWS. THESE SHARES MAY NOT BE SOLD, OFFERED FOR SALE, PLEDGED, OR HYPOTHECATED IN THE ' +
      'ABSENCE OF AN EFFECTIVE REGISTRATION STATEMENT UNDER SUCH ACT AND APPLICABLE STATE SECURITIES LAWS OR AN ' +
      'OPINION OF COUNSEL SATISFACTORY TO THE COMPANY THAT SUCH REGISTRATION IS NOT REQUIRED."'
  );
  renderClause(
    doc,
    n++,
    'Section 83(b) Election',
    'The Purchaser understands that Section 83(a) of the Internal Revenue Code of 1986, as amended (the ' +
      '"Code"), taxes as ordinary income the difference between the amount paid for the Shares and the fair ' +
      'market value of the Shares as of the date any restrictions on the Shares lapse. The Purchaser ' +
      'understands that the Purchaser may elect to be taxed at the time the Shares are purchased, rather ' +
      'than when and as the restrictions on the Shares lapse, by filing an election under Section 83(b) of ' +
      'the Code with the Internal Revenue Service within thirty (30) days from the date of purchase.'
  );

  // Zone 5a — signature block
  renderSignatures(doc, [
    { role: 'Company', name: companyName, meta: ['By: Authorized Officer', `Date: ${effectiveDate}`] },
    { role: 'Purchaser', name: purchaserName, meta: [purchaserAddress, `Date: ${effectiveDate}`] },
  ]);

  // Zone 5b — footer on every page
  renderFooters(doc, buildDocId('RSPA', [effectiveDate, `${initialsOf(companyName)}-${formatNumber(shares)} sh`]));

  return pdfToBuffer(doc);
}

// ---------------------------------------------------------------------------
// Stock Certificate Generator (landscape — keeps orientation, adopts theme)
// ---------------------------------------------------------------------------

/**
 * Generate a Stock Certificate PDF.
 *
 * @param {Object} params
 * @param {string} params.companyName
 * @param {string} params.companyState
 * @param {string} params.holderName
 * @param {number} params.shares
 * @param {string|number} params.certificateNumber
 * @param {string} params.date
 * @param {string} params.officerName
 * @param {string} params.officerTitle
 * @param {Buffer|string} [params.logo]  optional company logo (issue #2298)
 * @returns {Promise<Buffer>} PDF content
 */
async function generateStockCertificate(params) {
  const {
    companyName,
    companyState,
    holderName,
    shares,
    certificateNumber,
    date,
    officerName,
    officerTitle,
    logo,
  } = params;

  const doc = createThemedDoc({ geometry: 'certificate' });

  const left = doc.page.margins.left;
  const top = doc.page.margins.top;
  const width = contentWidth(doc);
  const height = doc.page.height - doc.page.margins.top - doc.page.margins.bottom;

  // --- Engraved double frame (strong outer, hairline inner) with corner ticks ---
  doc.lineWidth(RULE.frame).strokeColor(PALETTE.accent).rect(left, top, width, height).stroke();
  const pad = 7;
  doc
    .lineWidth(RULE.hairline)
    .strokeColor(PALETTE.ruleStrong)
    .rect(left + pad, top + pad, width - pad * 2, height - pad * 2)
    .stroke();
  const in0x = left + pad;
  const in0y = top + pad;
  const inW = width - pad * 2;
  const inH = height - pad * 2;
  const c = 18;
  const corner = (cx, cy, dx, dy) => {
    doc
      .lineWidth(RULE.frame)
      .strokeColor(PALETTE.accent)
      .moveTo(cx, cy + dy * c)
      .lineTo(cx, cy)
      .lineTo(cx + dx * c, cy)
      .stroke();
  };
  const m = 10;
  corner(in0x + m, in0y + m, 1, 1);
  corner(in0x + inW - m, in0y + m, -1, 1);
  corner(in0x + m, in0y + inH - m, 1, -1);
  corner(in0x + inW - m, in0y + inH - m, -1, -1);

  // Content region inside the inner frame
  const cx = in0x + 34;
  const cw = inW - 68;
  let y = in0y + 26;

  // Logo slot (centered, above the company name) — no-logo: nothing drawn, keeps it clean
  if (logo) {
    try {
      doc.image(logo, cx + cw / 2 - 20, y, { fit: [40, 40] });
      y += 46;
    } catch (e) {
      /* fall through, no logo */
    }
  }

  // Letterhead equivalent: provenance + certificate number
  doc
    .font(FONT.label)
    .fontSize(TYPE.letterheadMeta.size)
    .fillColor(PALETTE.muted)
    .text(`Incorporated Under the Laws of the State of ${companyState}`, cx, y, {
      width: cw,
      align: 'center',
      characterSpacing: TYPE.letterheadMeta.tracking,
    });
  doc
    .font(FONT.mono)
    .fontSize(TYPE.footerId.size)
    .fillColor(PALETTE.faint)
    .text(`CERTIFICATE NO. C-${certificateNumber}`, cx, doc.y + 2, { width: cw, align: 'center' });

  // Company name + class
  doc
    .font(FONT.labelStrong)
    .fontSize(TYPE.certCompany.size)
    .fillColor(PALETTE.ink)
    .text(companyName, cx, doc.y + 10, { width: cw, align: 'center', characterSpacing: TYPE.certCompany.tracking });
  doc
    .font(FONT.label)
    .fontSize(TYPE.certStatement.size)
    .fillColor(PALETTE.muted)
    .text('COMMON STOCK', cx, doc.y + 2, { width: cw, align: 'center', characterSpacing: 2 });

  // Share count (emphasised small-caps style via Archivo semibold + tracking)
  doc
    .font(FONT.labelSemi)
    .fontSize(TYPE.certShares.size)
    .fillColor(PALETTE.ink)
    .text(`${formatNumber(shares)} SHARES`, cx, doc.y + 10, {
      width: cw,
      align: 'center',
      characterSpacing: TYPE.certShares.tracking,
    });

  // Body statement (Source Serif)
  doc
    .font(FONT.body)
    .fontSize(TYPE.certStatement.size)
    .fillColor(PALETTE.ink)
    .text(
      `This certifies that ${holderName} is the record holder of ${formatNumber(shares)} shares of the ` +
        `Common Stock of ${companyName}, transferable only on the books of the Corporation by the holder ` +
        `hereof in person or by duly authorized attorney upon surrender of this Certificate properly endorsed.`,
      cx + cw * 0.08,
      doc.y + 10,
      { width: cw * 0.84, align: 'center', lineGap: TYPE.certStatement.lineGap }
    );

  // Transfer / restriction fine print
  doc
    .font(FONT.body)
    .fontSize(TYPE.bodySmall.size)
    .fillColor(PALETTE.muted)
    .text(
      'This Certificate is not valid unless countersigned and registered by the Transfer Agent and ' +
        "Registrar. The shares represented by this Certificate are subject to the restrictions on transfer " +
        "set forth in the Company's Bylaws and any applicable stockholders' agreement, and have not been " +
        'registered under the Securities Act of 1933, as amended.',
      cx + cw * 0.08,
      doc.y + 8,
      { width: cw * 0.84, align: 'center', lineGap: TYPE.bodySmall.lineGap }
    );

  // Signature row + seal, pinned near the bottom of the inner frame
  const rowY = in0y + inH - 92;
  const sigW = cw * 0.32;
  // left signature (Secretary)
  doc.lineWidth(RULE.strong).strokeColor(PALETTE.ruleStrong).moveTo(cx, rowY).lineTo(cx + sigW, rowY).stroke();
  doc
    .font(FONT.label)
    .fontSize(TYPE.sigMeta.size)
    .fillColor(PALETTE.muted)
    .text('Secretary', cx, rowY + 5, { width: sigW, align: 'center' });
  // right signature (officer)
  const rSigX = cx + cw - sigW;
  doc.lineWidth(RULE.strong).strokeColor(PALETTE.ruleStrong).moveTo(rSigX, rowY).lineTo(rSigX + sigW, rowY).stroke();
  doc
    .font(FONT.label)
    .fontSize(TYPE.sigMeta.size)
    .fillColor(PALETTE.muted)
    .text(`${officerName}, ${officerTitle}`, rSigX, rowY + 5, { width: sigW, align: 'center' });

  // Seal ring (drawn, muted — not a fill), centered above the signature line.
  const sealR = 30;
  const sealCX = cx + cw / 2;
  const sealCY = rowY - 6;
  doc.lineWidth(RULE.strong).strokeColor(PALETTE.seal).circle(sealCX, sealCY, sealR).stroke();
  doc.lineWidth(RULE.hairline).strokeColor(PALETTE.seal).circle(sealCX, sealCY, sealR - 4).stroke();
  doc
    .font(FONT.labelBold)
    .fontSize(TYPE.certSealText.size)
    .fillColor(PALETTE.seal)
    .text('CORPORATE\nSEAL', sealCX - sealR, sealCY - 7, {
      width: sealR * 2,
      align: 'center',
      characterSpacing: TYPE.certSealText.tracking,
      lineGap: 1,
    });

  // Date — below the signature line, centered, clear of the seal.
  doc
    .font(FONT.mono)
    .fontSize(TYPE.sigMeta.size)
    .fillColor(PALETTE.muted)
    .text(`DATED ${date}`, cx, rowY + 22, { width: cw, align: 'center' });

  return pdfToBuffer(doc);
}

// ---------------------------------------------------------------------------
// Section 83(b) Election Generator
// ---------------------------------------------------------------------------

/**
 * Generate a Section 83(b) Election PDF.
 *
 * @param {Object} params
 * @param {string} params.taxpayerName
 * @param {string} params.companyName
 * @param {number} params.shares
 * @param {string} params.transferDate
 * @param {string|number} params.taxYear
 * @param {number} params.fairMarketValue
 * @param {number} params.amountPaid
 * @param {string} params.restrictions
 * @param {Buffer|string} [params.logo]  optional company logo (issue #2298)
 * @returns {Promise<Buffer>} PDF content
 */
async function generate83bElection(params) {
  const {
    taxpayerName,
    companyName,
    shares,
    transferDate,
    taxYear,
    fairMarketValue,
    amountPaid,
    restrictions,
    logo,
  } = params;

  const doc = createThemedDoc({ geometry: 'portrait' });

  // Zone 1 — letterhead
  renderLetterhead(doc, {
    companyName,
    metaLine: 'Filed with the U.S. Internal Revenue Service',
    logo,
  });

  // Zone 2 — title block
  renderTitleBlock(doc, {
    category: 'Tax Election',
    title: 'Election Under Section 83(b)',
    subtitle: `Internal Revenue Code of 1986 · Taxpayer: ${taxpayerName}`,
  });

  // Addressee + recital
  doc.font(FONT.label).fontSize(TYPE.letterheadMeta.size).fillColor(PALETTE.muted).text(
    'DEPARTMENT OF THE TREASURY · INTERNAL REVENUE SERVICE CENTER',
    doc.page.margins.left,
    doc.y,
    { width: contentWidth(doc), characterSpacing: TYPE.letterheadMeta.tracking }
  );
  doc
    .font(FONT.body)
    .fontSize(TYPE.body.size)
    .fillColor(PALETTE.ink)
    .text(
      'The undersigned taxpayer hereby elects, pursuant to Section 83(b) of the Internal Revenue Code of ' +
        '1986, as amended, to include in gross income as compensation for services the excess (if any) of ' +
        'the fair market value of the property described below over the amount paid for such property.',
      doc.page.margins.left,
      doc.y + 6,
      { width: contentWidth(doc), lineGap: TYPE.body.lineGap }
    );
  doc.moveDown(1);

  // Zone 3 — key-terms table (the structured election data)
  renderKeyTerms(doc, [
    ['Taxpayer', taxpayerName],
    ['Taxpayer SSN', '___-__-____'],
    ['Tax Year', String(taxYear)],
    ['Property', `${formatNumber(shares)} shares of Common Stock of ${companyName}`],
    ['Date of Transfer', transferDate],
    ['Fair Market Value at Transfer', formatCurrency(fairMarketValue)],
    ['Amount Paid for Property', formatCurrency(amountPaid)],
  ]);

  // Zone 4 — numbered statements
  renderClause(
    doc,
    1,
    'Taxable Year',
    `This election is made for the taxable year ending December 31, ${taxYear}.`
  );
  renderClause(
    doc,
    2,
    'Nature of Restrictions',
    restrictions ||
      'The property is subject to a vesting schedule. Unvested shares are subject to repurchase by the ' +
        'Company at the original purchase price upon termination of service.'
  );
  renderClause(
    doc,
    3,
    'Filing Instructions',
    'This election must be filed with the IRS within thirty (30) days after the date of transfer. Send the ' +
      'original to the IRS Service Center where the taxpayer files their return, attach a copy to the ' +
      'federal income tax return for the year of transfer, provide a copy to the Company (transferor of the ' +
      'property), and keep a copy for the taxpayer’s records.',
    { small: true }
  );

  // Zone 5a — signature block (single column for an election)
  renderSignatures(doc, [{ role: 'Taxpayer', name: taxpayerName, meta: ['Dated: ___________________'] }]);

  // Zone 5b — footer
  renderFooters(doc, buildDocId('83(b) ELECTION', [transferDate, `TY${taxYear}`, `${initialsOf(companyName)}`]));

  return pdfToBuffer(doc);
}

// ---------------------------------------------------------------------------
// Validation Helpers
// ---------------------------------------------------------------------------

const REQUIRED_RSPA_FIELDS = [
  'companyName', 'companyState', 'purchaserName', 'purchaserAddress',
  'shares', 'pricePerShare', 'totalPrice', 'effectiveDate',
];

const REQUIRED_CERT_FIELDS = [
  'companyName', 'companyState', 'holderName', 'shares',
  'certificateNumber', 'date', 'officerName', 'officerTitle',
];

const REQUIRED_83B_FIELDS = [
  'taxpayerName', 'companyName', 'shares', 'transferDate',
  'taxYear', 'fairMarketValue', 'amountPaid',
];

/**
 * Validate that all required fields are present in params.
 * @param {string[]} requiredFields
 * @param {Object} params
 * @returns {string[]} list of missing field names (empty if valid)
 */
function validateRequired(requiredFields, params) {
  return requiredFields.filter((f) => params[f] == null || params[f] === '');
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  generateRSPA,
  generateStockCertificate,
  generate83bElection,
  validateRequired,
  REQUIRED_RSPA_FIELDS,
  REQUIRED_CERT_FIELDS,
  REQUIRED_83B_FIELDS,
  // exported for appearance tests
  formatNumber,
  formatCurrency,
};
