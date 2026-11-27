/**
 * 409A Valuation PDF Generation Service
 *
 * Generates a professionally formatted PDF report from an AI-completed
 * 409A valuation using pdfkit.
 */

const PDFDocument = require('pdfkit');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Valuation409A = require('../models/Valuation409A');

// ─── Colours & Fonts ──────────────────────────────────────────────────────────
const BLUE   = '#1e40af';
const DARK   = '#111827';
const GRAY   = '#6b7280';
const LIGHT  = '#f3f4f6';
const GREEN  = '#065f46';
const WHITE  = '#ffffff';

function px(n) { return n; } // pass-through — pdfkit uses points natively

// ─── Helpers ──────────────────────────────────────────────────────────────────
function addPageHeader(doc, title) {
  doc.rect(0, 0, doc.page.width, 42).fill(BLUE);
  doc.fillColor(WHITE).fontSize(10).font('Helvetica-Bold')
     .text('OpenCap Stack · 409A Valuation Report', 40, 14);
  doc.fillColor(WHITE).fontSize(9).font('Helvetica')
     .text(title, doc.page.width - 220, 16, { width: 180, align: 'right' });
  doc.fillColor(DARK);
  doc.y = 60;
}

function addSectionHeader(doc, text) {
  doc.moveDown(0.8);
  doc.rect(40, doc.y, doc.page.width - 80, 22).fill(LIGHT);
  doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(11)
     .text(text, 48, doc.y + 5);
  doc.fillColor(DARK).font('Helvetica').fontSize(10);
  doc.moveDown(0.6);
}

function addBodyText(doc, text) {
  if (!text) return;
  doc.font('Helvetica').fontSize(10).fillColor(DARK)
     .text(String(text), 40, doc.y, { width: doc.page.width - 80, align: 'justify' });
  doc.moveDown(0.5);
}

function addKVRow(doc, label, value) {
  const y = doc.y;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(GRAY).text(label + ':', 40, y, { width: 160 });
  doc.font('Helvetica').fontSize(10).fillColor(DARK).text(String(value ?? '—'), 205, y, { width: doc.page.width - 245 });
  doc.moveDown(0.35);
}

function addTable(doc, headers, rows) {
  const colWidth = Math.floor((doc.page.width - 80) / headers.length);
  const startY = doc.y;

  // Header row
  doc.rect(40, startY, doc.page.width - 80, 20).fill(BLUE);
  headers.forEach((h, i) => {
    doc.fillColor(WHITE).font('Helvetica-Bold').fontSize(9)
       .text(h, 44 + i * colWidth, startY + 5, { width: colWidth - 8 });
  });
  doc.y = startY + 22;

  // Data rows
  rows.forEach((row, ri) => {
    const rowY = doc.y;
    if (ri % 2 === 0) doc.rect(40, rowY, doc.page.width - 80, 18).fill('#f9fafb');
    row.forEach((cell, ci) => {
      doc.fillColor(DARK).font('Helvetica').fontSize(9)
         .text(String(cell ?? '—'), 44 + ci * colWidth, rowY + 4, { width: colWidth - 8 });
    });
    doc.y = rowY + 20;
  });
  doc.moveDown(0.5);
}

function fmt$(n) { return n != null ? `$${Number(n).toLocaleString()}` : '—'; }
function fmtPct(n) { return n != null ? `${Number(n).toFixed(1)}%` : '—'; }

/**
 * Render a rate that is ALREADY in percent units.
 *
 * Every rate this report prints — DLOM, WACC, volatility, risk-free rate,
 * PWERM probabilities, growth rates — was previously rendered as
 * `fmtPct(x * 100)`, which is correct only for a FRACTION. These fields are
 * percent, so a 25% DLOM printed as "2500.0%" in a signed, auditor-facing
 * 409A.
 *
 * WHY PERCENT, and why this is not a judgement call. Two DLOM stores exist in
 * this repo with opposite units, and conflating them is how the bug survived:
 *
 *   - `models/ValuationAssumptions.js:84` declares `dlom` with `max: 1`, and
 *     `models/RiskFactors.js:91` uses 0.30/0.45 — FRACTIONS. This service
 *     never reads either (no require, no reference).
 *   - `Valuation409A.aiDCFResult` / `aiOPMResult` — what this service DOES
 *     read — are persisted verbatim from the LLM at
 *     `valuation409AAgentService.js:462-463`, with no unit normalisation on
 *     any hop, from prompts that ask for percent:
 *       :221 "WACC/Discount Rate: ... 25-40%"
 *       :224 "Apply DLOM ...: 20-35% as appropriate"
 *       :269 "volatility 60-80% ... risk-free rate 4.5%", "IPO (20% prob)"
 *       :271 "Apply DLOM of 20-30% as appropriate."
 *
 * Corroborated by this file having already contradicted itself: the Financial
 * Snapshot rows print `fin.revenueGrowthRate` and `fin.grossMargin` through
 * bare `fmtPct` with no rescale, and those are the same percent-scale
 * `financialInputs` the prompts interpolate as `${...}%`.
 *
 * Named separately from `fmtPct` rather than fixed in place: `fmtPct` is the
 * generic formatter, and the unit assumption is the thing that was wrong here,
 * so it belongs in the name. ZeroDB hands numerics back as strings, hence the
 * explicit finite check rather than relying on `toFixed` to produce "NaN%".
 *
 * @param {number|string|null|undefined} n - a rate in PERCENT (25 means 25%)
 * @returns {string} e.g. "25.0%", or "—" when absent or unparseable
 */
function fmtRatePct(n) {
  if (n == null) return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return `${v.toFixed(1)}%`;
}

/**
 * Issue #1518: render a liquidation preference as the MULTIPLE it is.
 *
 * The cap-table row previously passed this field through fmt$, so a standard
 * 1x preference printed as "$1" under a column headed "Liq. Preference" — in a
 * document that goes to an auditor.
 *
 * The field is a multiple, not a dollar amount. models/ShareClass.js:271 is
 * the authoritative computation and only type-checks one way:
 *     preferenceAmount = pricePerShare * liquidationPreference * totalShares
 * Multiplying by invested capital means the value is a multiplier.
 * Corroborated by `default: 1` in FundraisingModel, by
 * PreferredTerms.liquidationPreferenceMultiple, and by the OCF export naming
 * it `liquidation_preference_multiple`.
 *
 * 0 is rendered as "0x", NOT as an em dash: zero is how common stock appears
 * in this column and must stay distinguishable from "not recorded". An absent
 * value gets the dash, and an unparseable one does too rather than printing
 * "NaNx", which is worse than an honest blank in an auditor-facing table.
 *
 * Accepts strings, because every numeric field read back from this platform's
 * share_classes table arrives as one (live rows carry issuedShares: "500000").
 *
 * Trailing zeros are dropped so 1 renders "1x" rather than "1.0x", while 1.5
 * keeps its precision — fractional preferences are real terms and truncating
 * them would misstate a deal.
 */
function fmtMultiple(n) {
  if (n === null || n === undefined || n === '') return '—';
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return `${v}x`;
}
function fmtDate(d) { return d ? new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : '—'; }

/**
 * Issue #1930 item 5: the "Participating" column was `sc.participationRights || '—'`,
 * inlined in the row map. `ShareClass` declares no `participationRights`, and
 * nothing in the repo writes it in any spelling — so every share class of every
 * company rendered an em dash, in a document an accountant attests to.
 *
 * It survived review because `scripts/generate-sample-409a.js:144-145`
 * hand-builds its share-class array with a literal
 * `participationRights: 'Non-participating'`. The SAMPLE PDF populated the
 * column correctly while every real PDF did not — the same fixture-shaped
 * blind spot as #1922's suite, #1904's, and #1920's.
 *
 * WHY THIS IS A PROJECTION AND NOT AN INVENTED VALUE. The name was real once:
 * `scripts/createZeroDBTables.js:201` declares a physical
 * `participationRights TEXT default 'non-participating'` with the enum
 * `participating | non-participating | capped`. The live model declares exactly
 * the two fields that enum is a projection of — `participatingPreferred`
 * (boolean, :44) and `participationCap` (number, :45) — both of which ARE read
 * by real consumers (waterfallAnalysisController.js:230-231,
 * ocfExportService.js:155, WaterfallAllocation). So the three historic states
 * map onto declared fields without guessing. That distinguishes this from
 * #1875, where the honest answer was that the value had no counterpart and
 * must not be derived in the presentation layer.
 *
 * Extracted and exported rather than inlined for the same reason `fmtMultiple`
 * was by #1518: inline in the row map it is unreachable from a test, which is
 * part of why an em dash on every row went unnoticed for the life of the
 * feature.
 *
 * The cap is kept, not dropped: a 2x-capped participating class and an uncapped
 * one pay out very differently in an exit, and the historic enum distinguished
 * them. A string cap is coerced because ZeroDB returns numerics as strings for
 * real rows (#1220); a non-finite one is ignored rather than printed, so a bad
 * value degrades to "Participating" instead of "Participating (NaNx cap)".
 *
 * An em dash is still returned when the row genuinely carries neither field —
 * the one honest unknown, as distinct from the old behaviour where every row
 * was that case.
 */
function formatParticipation(sc) {
  if (!sc || typeof sc !== 'object') return '—';

  // A row written against the historic physical column already holds the
  // rendered string. Prefer it rather than re-deriving over a value someone
  // explicitly stored.
  if (sc.participationRights !== undefined && sc.participationRights !== null
      && sc.participationRights !== '') {
    return String(sc.participationRights);
  }

  const declared = sc.participatingPreferred;
  if (declared === undefined || declared === null || declared === '') return '—';

  // ZeroDB hands booleans back as strings too, so 'false' must not read as
  // truthy — which bare `if (declared)` would.
  const participating = declared === true || declared === 'true' || declared === 1
    || declared === '1';
  if (!participating) return 'Non-participating';

  const cap = Number(sc.participationCap);
  if (Number.isFinite(cap) && cap > 0) return `Participating (${cap}x cap)`;
  return 'Participating';
}

// ─── Cover Letter Page ────────────────────────────────────────────────────────
function addCoverLetterPage(doc, { company, effDate, fmv, sig }) {
  doc.addPage({ margin: 0 });
  addPageHeader(doc, 'Cover Letter');

  const letterDate = fmtDate(new Date());
  const reviewer = sig ? sig.signerEmail : 'Pending Accountant Review';

  doc.y = 70;
  doc.font('Helvetica').fontSize(10).fillColor(DARK).text(letterDate, 40, doc.y);
  doc.moveDown(1);
  doc.font('Helvetica-Bold').fontSize(10).text('Board of Directors', 40, doc.y);
  doc.font('Helvetica').fontSize(10).text(company, 40, doc.y + 14);
  doc.y += 28;
  doc.moveDown(1);

  doc.font('Helvetica-Bold').fontSize(10)
     .text(`Re: IRC Section 409A Valuation of Common Stock — ${company} — Effective ${effDate}`, 40, doc.y, { width: doc.page.width - 80 });
  doc.moveDown(1);

  doc.font('Helvetica').fontSize(10).fillColor(DARK)
     .text(`Dear Members of the Board,`, 40, doc.y);
  doc.moveDown(0.8);

  doc.text(
    `We have prepared this report at the request of ${company} management to provide an independent opinion of the fair market value (FMV) of the common stock of ${company} (the "Company") as of ${effDate} for purposes of compliance with Section 409A of the Internal Revenue Code and Treasury Regulation §1.409A-1(b)(5).`,
    40, doc.y, { width: doc.page.width - 80, align: 'justify' }
  );
  doc.moveDown(0.8);

  // Bold FMV inline
  doc.text('Based on our analysis, it is our opinion that the FMV of a single share of the Company\'s common stock as of ', 40, doc.y, { continued: true, width: doc.page.width - 80 });
  doc.text(`${effDate} is `, { continued: true });
  doc.font('Helvetica-Bold').text(`$${Number(fmv).toFixed(4)}`, { continued: true });
  doc.font('Helvetica').text('.');
  doc.moveDown(0.8);

  doc.text(
    'This report contains our analysis supporting this conclusion, including an assessment of the Company\'s business, financial condition, and prospects, as well as an evaluation using the Hybrid Discounted Cash Flow, Option Pricing Model, and Market Comparable methodologies.',
    40, doc.y, { width: doc.page.width - 80, align: 'justify' }
  );
  doc.moveDown(0.8);

  doc.text(
    'This report is intended solely for use by the Board of Directors in connection with the grant of stock options and other equity awards under IRC Section 409A. It should not be used for any other purpose.',
    40, doc.y, { width: doc.page.width - 80, align: 'justify' }
  );
  doc.moveDown(1.5);

  doc.text('Respectfully submitted,', 40, doc.y);
  doc.moveDown(0.4);
  doc.font('Helvetica-Bold').text('OpenCap Stack AI Valuation Platform', 40, doc.y);
  doc.moveDown(0.3);
  doc.font('Helvetica').fillColor(GRAY).text(reviewer, 40, doc.y);
  doc.fillColor(DARK);
}

// ─── Limiting Conditions Page ─────────────────────────────────────────────────
function addLimitingConditionsPage(doc, { company, effDate }) {
  doc.addPage({ margin: 0 });
  addPageHeader(doc, 'Limiting Conditions & Assumptions');
  addSectionHeader(doc, 'Statement of Limiting Conditions and Assumptions');

  const conditions = [
    ['Independence', `OpenCap Stack and its affiliated accountants have no present or contemplated future interest in ${company} and have no personal interest or bias with respect to the parties involved.`],
    ['Information Reliance', `This valuation is based upon information provided by the management of ${company} and from sources believed to be reliable. We have not independently audited or verified such information.`],
    ['Prospective Financial Information', 'Forward-looking statements and projections involve inherent uncertainty. Actual results may differ materially from those projected. We make no representation or warranty as to the achievability of any projections.'],
    ['No Legal or Investment Advice', 'This report does not constitute legal, tax, accounting, or investment advice and should not be relied upon as such. Users should consult appropriate professional advisors.'],
    ['Subsequent Events', `We have no obligation to update this report for events or circumstances occurring after the effective date of ${effDate}.`],
    ['IRC Section 409A Purpose Only', 'This valuation was prepared solely for purposes of compliance with IRC Section 409A and Treasury Regulation §1.409A-1(b)(5). It is not suitable for use in financial reporting (ASC 718), mergers and acquisitions, financing transactions, or any other purpose without our prior written consent.'],
    ['Confidentiality', `This report is confidential and is intended solely for the Board of Directors of ${company} and its legal counsel in connection with equity compensation planning. Unauthorized distribution is prohibited.`],
  ];

  conditions.forEach(([title, text]) => {
    doc.moveDown(0.3);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(DARK).text(title, 40, doc.y);
    doc.moveDown(0.1);
    doc.font('Helvetica').fontSize(9).fillColor(GRAY)
       .text(text, 40, doc.y, { width: doc.page.width - 80 });
    doc.moveDown(0.2);
  });
  doc.fillColor(DARK);
}

// ─── Appraiser Qualifications Page ───────────────────────────────────────────
function addAppraiserQualificationsPage(doc, { sig }) {
  doc.addPage({ margin: 0 });
  addPageHeader(doc, 'Appraiser Qualifications');
  addSectionHeader(doc, 'Appraiser Qualifications & Independence');

  doc.font('Helvetica-BoldOblique').fontSize(10).fillColor(BLUE)
     .text('This valuation was prepared in accordance with the requirements of Treasury Regulation §1.409A-1(b)(5)(iv) by a qualified independent appraiser with significant knowledge, experience, education, and training in performing similar valuations.', 40, doc.y, { width: doc.page.width - 80 });
  doc.fillColor(DARK);
  doc.moveDown(1);

  addSectionHeader(doc, 'OpenCap Stack AI Valuation Engine');
  addKVRow(doc, 'Methodology', 'Hybrid DCF / OPM / PWERM / Market Comparables — consistent with AICPA Accounting and Valuation Guide for equity-based compensation');
  addKVRow(doc, 'Compliance', 'Treasury Regulation §1.409A-1(b)(5) and IRS Notice 2005-1');
  addKVRow(doc, 'Independence', 'OpenCap Stack has no equity interest in the company and receives a fixed engagement fee unrelated to the valuation conclusion');
  addKVRow(doc, 'Data Sources', 'Public market comparables databases, SEC filings, industry research, and company-provided financial information');

  doc.moveDown(0.8);
  addSectionHeader(doc, 'Reviewing Accountant');

  if (sig) {
    addKVRow(doc, 'Reviewer', sig.signerEmail);
    addKVRow(doc, 'Date of Review', fmtDate(sig.signedAt));
    addKVRow(doc, 'Signature ID', sig.signatureId);
    addKVRow(doc, 'Credentials', 'CPA');
    addKVRow(doc, 'Independence', 'Reviewer has no financial interest in the company beyond the engagement fee');
  } else {
    doc.font('Helvetica-BoldOblique').fontSize(10).fillColor(GRAY)
       .text('Pending accountant review and attestation.', 40, doc.y);
    doc.fillColor(DARK);
  }
}

// ─── Main Generator ───────────────────────────────────────────────────────────
async function generatePDF(valuationId, capTableData = {}) {
  // Fetch valuation
  let val = await Valuation409A.findOne({ valuationId });
  if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
  if (!val) throw new Error(`Valuation ${valuationId} not found`);

  if (!val.aiReport) throw new Error('AI report not yet generated for this valuation');

  const report   = val.aiReport;
  const biz      = val.businessContext || {};
  const fin      = val.financialInputs || {};
  const comps    = val.aiSelectedComparables || [];
  const recon    = val.aiReconciliation || {};
  const sig      = val.accountantSignatureRecord || null;
  const fmv      = Number(val.fairMarketValue || 0);
  const company  = val.companyId || 'Company';
  const effDate  = fmtDate(val.effectiveDate || val.createdAt);
  const reportId = val.valuationId || valuationId;

  // Write to temp file
  const tmpPath = path.join(os.tmpdir(), `409a-${reportId}-${Date.now()}.pdf`);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 0, size: 'LETTER', bufferPages: true });
    const stream = fs.createWriteStream(tmpPath);
    doc.pipe(stream);

    // ── COVER PAGE ────────────────────────────────────────────────────────────
    // Use AI-generated cover image if available, otherwise solid blue background
    const coverImgB64 = report.coverImageBuffer;
    if (coverImgB64) {
      try {
        const imgBuf = Buffer.from(coverImgB64, 'base64');
        doc.image(imgBuf, 0, 0, { width: doc.page.width, height: doc.page.height });
        // Dark overlay for readability
        doc.rect(0, 0, doc.page.width, doc.page.height).fillOpacity(0.55).fill('#0f172a');
        doc.fillOpacity(1);
      } catch (_) {
        doc.rect(0, 0, doc.page.width, doc.page.height).fill(BLUE);
      }
    } else {
      doc.rect(0, 0, doc.page.width, doc.page.height).fill(BLUE);
    }
    doc.fillColor(WHITE).font('Helvetica-Bold').fontSize(28)
       .text('409A VALUATION REPORT', 60, 140, { width: doc.page.width - 120, align: 'center' });
    doc.moveDown(0.5);
    doc.fillColor('#bfdbfe').font('Helvetica').fontSize(14)
       .text('Fair Market Value Analysis · IRC Section 409A', { align: 'center' });
    doc.moveDown(2);
    doc.fillColor(WHITE).font('Helvetica-Bold').fontSize(18).text(company, { align: 'center' });
    doc.moveDown(0.3);
    doc.fillColor('#e0f2fe').font('Helvetica').fontSize(12).text(`Effective Date: ${effDate}`, { align: 'center' });
    doc.moveDown(3);

    // FMV box
    const boxX = (doc.page.width - 260) / 2;
    doc.rect(boxX, doc.y, 260, 80).fillAndStroke('#1d4ed8', '#93c5fd');
    doc.fillColor(WHITE).font('Helvetica').fontSize(11).text('Fair Market Value Per Common Share', boxX, doc.y + 12, { width: 260, align: 'center' });
    doc.fillColor(WHITE).font('Helvetica-Bold').fontSize(32).text(`$${fmv.toFixed(4)}`, boxX, doc.y + 30, { width: 260, align: 'center' });

    doc.moveDown(8);
    doc.fillColor('#bfdbfe').font('Helvetica').fontSize(9)
       .text(`Report ID: ${reportId}`, { align: 'center' });
    doc.fillColor('#bfdbfe').fontSize(9)
       .text('Prepared by OpenCap Stack · AI-Powered 409A Platform', { align: 'center' });
    if (sig) {
      doc.fillColor('#bfdbfe').fontSize(9)
         .text(`Reviewed and approved by: ${sig.signerEmail}`, { align: 'center' });
    }
    doc.fillColor(DARK); // reset

    // ── COVER LETTER ──────────────────────────────────────────────────────────
    addCoverLetterPage(doc, { company, effDate, fmv, sig });

    // ── EXECUTIVE SUMMARY ─────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, `Executive Summary`);
    addSectionHeader(doc, 'Executive Summary');
    addBodyText(doc, report.executiveSummary);

    addSectionHeader(doc, 'Valuation Summary');
    addKVRow(doc, 'Company',             company);
    addKVRow(doc, 'Industry',            biz.industry || '—');
    addKVRow(doc, 'Stage',               biz.stage?.toUpperCase() || '—');
    addKVRow(doc, 'Effective Date',      effDate);
    addKVRow(doc, 'FMV Per Share',       `$${fmv.toFixed(4)}`);
    addKVRow(doc, 'Methodology',         'Hybrid (DCF + OPM/PWERM + Market Comps)');
    if (recon.weights) {
      addKVRow(doc, 'Method Weights',
        `DCF ${(recon.weights.dcf*100).toFixed(0)}% / OPM ${(recon.weights.opm*100).toFixed(0)}% / Comps ${(recon.weights.marketComps*100).toFixed(0)}%`);
    }
    if (recon.weightedEquityValue) {
      addKVRow(doc, 'Weighted Equity Value', fmt$(recon.weightedEquityValue));
    }
    if (val.aiDCFResult?.dlom != null) {
      addKVRow(doc, 'DLOM (DCF)', fmtRatePct(val.aiDCFResult.dlom));
    }

    // ── COMPANY OVERVIEW ──────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'Company Overview');
    addSectionHeader(doc, 'Company Overview');
    if (biz.description) addBodyText(doc, biz.description);

    addSectionHeader(doc, 'Financial Snapshot');
    if (fin.revenue)              addKVRow(doc, 'Annual Revenue',           fmt$(fin.revenue));
    if (fin.revenueGrowthRate)    addKVRow(doc, 'Revenue Growth Rate',      fmtPct(fin.revenueGrowthRate));
    if (fin.grossMargin)          addKVRow(doc, 'Gross Margin',             fmtPct(fin.grossMargin));
    if (fin.ebitda)               addKVRow(doc, 'EBITDA',                   fmt$(fin.ebitda));
    if (fin.burnRate)             addKVRow(doc, 'Monthly Burn Rate',        fmt$(fin.burnRate));
    if (fin.cashOnHand)           addKVRow(doc, 'Cash on Hand',             fmt$(fin.cashOnHand));
    if (fin.totalDebt)            addKVRow(doc, 'Total Debt',               fmt$(fin.totalDebt));
    if (fin.employeeCount)        addKVRow(doc, 'Employees',                fin.employeeCount);
    if (fin.lastFundraisingAmount) addKVRow(doc, 'Last Fundraise',          fmt$(fin.lastFundraisingAmount));
    if (fin.lastFundraisingPreMoney) addKVRow(doc, 'Last Pre-Money Val.',   fmt$(fin.lastFundraisingPreMoney));

    // ── CAPITAL STRUCTURE ─────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'Capital Structure');
    addSectionHeader(doc, 'Capital Structure');

    // Issue #1026: `capTableUnavailable` distinguishes "we could not read the
    // cap table" from "this company has no share classes". They used to render
    // identically, so a reader of a signed 409A could not tell an incomplete
    // document from a correct one.
    const {
      shareClasses = [], totalGrantedOptions = 0, capTableUnavailable = false,
    } = capTableData;
    if (capTableUnavailable) {
      // Stated before any table, and stated as a RETRIEVAL failure, because
      // the risk being managed is someone relying on a 409A whose capital
      // structure is missing without realising it. A strike price rests on
      // this section.
      addBodyText(
        doc,
        'Capital structure data could not be retrieved for this valuation. This is a ' +
        'data-retrieval failure, NOT a statement that the company has no share classes ' +
        'or outstanding equity. Any figures in this section may be incomplete and must ' +
        'be confirmed against the cap table of record before being relied upon.'
      );
      if (shareClasses.length > 0) doc.moveDown(0.5);
    }
    if (shareClasses.length > 0) {
      const rows = shareClasses.map(sc => [
        sc.name || sc.className || '—',
        sc.authorizedShares != null ? Number(sc.authorizedShares).toLocaleString() : '—',
        sc.issuedShares != null ? Number(sc.issuedShares).toLocaleString() : '—',
        // Issue #1518: a multiple, not a dollar amount — see fmtMultiple.
        fmtMultiple(sc.liquidationPreference),
        // Issue #1930 item 5: was `sc.participationRights || '—'`, a field no
        // row carries — see formatParticipation.
        formatParticipation(sc)
      ]);
      if (totalGrantedOptions > 0) {
        rows.push(['Stock Options (granted)', '—', Number(totalGrantedOptions).toLocaleString(), '—', '—']);
      }
      // Fully diluted total
      const totalOutstanding = shareClasses.reduce((s, sc) => s + (Number(sc.issuedShares) || 0), 0) + totalGrantedOptions;
      rows.push(['FULLY DILUTED TOTAL', '—', Number(totalOutstanding).toLocaleString(), '—', '—']);

      addTable(doc, ['Share Class', 'Authorized', 'Outstanding', 'Liq. Preference', 'Participating'], rows);
    } else if (!capTableUnavailable) {
      // The genuine-zero case: the read succeeded and there is nothing
      // recorded. Legitimate for a newly created company, and distinct from
      // the retrieval failure handled above.
      addBodyText(doc, 'No share classes are recorded for this company as of this valuation.');
    }

    // ── METHODOLOGY ───────────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'Methodology');
    addSectionHeader(doc, 'Valuation Methodology');
    addBodyText(doc, report.methodologyDescription);

    // ── COMPARABLE COMPANIES ──────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'Comparable Company Analysis');
    addSectionHeader(doc, 'Comparable Company Analysis');
    addBodyText(doc, report.comparableAnalysis);

    if (comps.length > 0) {
      doc.moveDown(0.3);
      addTable(
        doc,
        ['Company', 'Ticker', 'Public?', 'Industry', 'Rev Mult', 'EBITDA Mult', 'Growth'],
        comps.map(c => [
          c.companyName,
          c.ticker || '—',
          c.isPublic ? 'Yes' : 'No',
          c.industry || '—',
          c.revenueMultiple != null ? `${c.revenueMultiple}x` : '—',
          c.ebitdaMultiple != null ? `${c.ebitdaMultiple}x` : '—',
          fmtRatePct(c.revenueGrowthRate)
        ])
      );

      // Selection rationale
      const withRationale = comps.filter(c => c.selectionRationale);
      if (withRationale.length > 0) {
        doc.moveDown(0.3);
        addSectionHeader(doc, 'Selection Rationale');
        withRationale.forEach(c => {
          const y = doc.y;
          doc.font('Helvetica-Bold').fontSize(9).fillColor(DARK)
             .text(`${c.companyName}: `, 40, y, { continued: true, width: doc.page.width - 80 });
          doc.font('Helvetica').fontSize(9).fillColor(GRAY)
             .text(c.selectionRationale, { width: doc.page.width - 80 });
          doc.moveDown(0.2);
        });
        doc.fillColor(DARK);
      }
    }

    // ── DCF ANALYSIS ──────────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'DCF Analysis');
    addSectionHeader(doc, 'Discounted Cash Flow (DCF) Analysis');
    addBodyText(doc, report.dcfAnalysis);

    if (recon.dcfEquityValue) {
      doc.moveDown(0.3);
      addKVRow(doc, 'DCF Equity Value', fmt$(recon.dcfEquityValue));
    }

    // DCF Projections Table from aiDCFResult
    const dcf = val.aiDCFResult;
    if (dcf && dcf.projections && dcf.projections.length > 0) {
      doc.moveDown(0.3);
      addSectionHeader(doc, 'Financial Projections');
      addTable(
        doc,
        ['Year', 'Revenue', 'EBITDA', 'Free Cash Flow', 'Growth Rate'],
        dcf.projections.map(p => [
          p.year || '—',
          fmt$(p.revenue),
          fmt$(p.ebitda),
          fmt$(p.freeCashFlow),
          fmtRatePct(p.growthRate)
        ])
      );

      doc.moveDown(0.3);
      addSectionHeader(doc, 'DCF Key Assumptions');
      if (dcf.discountRate != null) addKVRow(doc, 'Discount Rate (WACC)', fmtRatePct(dcf.discountRate));
      if (dcf.terminalValue != null) addKVRow(doc, 'Terminal Value', fmt$(dcf.terminalValue));
      if (dcf.enterpriseValue != null) addKVRow(doc, 'Enterprise Value', fmt$(dcf.enterpriseValue));
      if (dcf.dlom != null) addKVRow(doc, 'DLOM Applied', fmtRatePct(dcf.dlom));
      if (dcf.equityValue != null) addKVRow(doc, 'DCF Equity Value (post-DLOM)', fmt$(dcf.equityValue));
    }

    // ── OPM / PWERM ───────────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'OPM / PWERM Analysis');
    addSectionHeader(doc, 'Option Pricing Model / PWERM Analysis');
    addBodyText(doc, report.opmAnalysis);

    if (recon.opmEquityValue) {
      doc.moveDown(0.3);
      addKVRow(doc, 'OPM Equity Value', fmt$(recon.opmEquityValue));
    }

    const opm = val.aiOPMResult;
    if (opm) {
      doc.moveDown(0.3);

      if (opm.scenarios && opm.scenarios.length > 0) {
        // PWERM path — scenario table
        addSectionHeader(doc, 'PWERM Scenario Analysis');
        addTable(
          doc,
          ['Scenario', 'Probability', 'Exit Value', 'Common Share Value'],
          [
            ...opm.scenarios.map(s => [
              s.name || '—',
              fmtRatePct(s.probability),
              fmt$(s.exitValue),
              s.commonShareValue != null ? `$${Number(s.commonShareValue).toFixed(4)}` : '—'
            ]),
            // Weighted total row
            ['Weighted Total', '100%', fmt$(opm.weightedEquityValue), opm.fmvPerShare != null ? `$${Number(opm.fmvPerShare).toFixed(4)}` : '—']
          ]
        );
      } else {
        // OPM path — key inputs
        addSectionHeader(doc, 'OPM Key Inputs');
        if (opm.enterpriseValue != null) addKVRow(doc, 'Enterprise Value', fmt$(opm.enterpriseValue));
        if (opm.volatility != null) addKVRow(doc, 'Volatility', fmtRatePct(opm.volatility));
        if (opm.riskFreeRate != null) addKVRow(doc, 'Risk-Free Rate', fmtRatePct(opm.riskFreeRate));
        if (opm.timeToExit != null) addKVRow(doc, 'Time to Exit (years)', opm.timeToExit);
      }

      // Common outputs
      doc.moveDown(0.2);
      if (opm.dlom != null) addKVRow(doc, 'DLOM Applied', fmtRatePct(opm.dlom));
      if (opm.fmvPerShare != null) addKVRow(doc, 'FMV Per Share (pre-DLOM)', `$${Number(opm.fmvPerShare).toFixed(4)}`);
      if (opm.adjustedFmvPerShare != null) addKVRow(doc, 'FMV Per Share (post-DLOM)', `$${Number(opm.adjustedFmvPerShare).toFixed(4)}`);
    }

    // ── DLOM ANALYSIS ─────────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'DLOM Analysis');
    addSectionHeader(doc, 'Discount for Lack of Marketability (DLOM)');
    addBodyText(doc, report.dlomNarrative || 'DLOM analysis is incorporated within the DCF and OPM methodologies above. The discount reflects the illiquidity of minority interests in private company common stock.');

    doc.moveDown(0.3);
    addSectionHeader(doc, 'DLOM Summary');

    const dcfDlom = val.aiDCFResult?.dlom;
    const opmDlom = val.aiOPMResult?.dlom;

    if (dcfDlom != null) addKVRow(doc, 'DCF DLOM Applied', fmtRatePct(dcfDlom));
    if (opmDlom != null) addKVRow(doc, 'OPM DLOM Applied', fmtRatePct(opmDlom));
    if (dcfDlom != null && opmDlom != null) {
      addKVRow(doc, 'Blended DLOM (average)', fmtRatePct((Number(dcfDlom) + Number(opmDlom)) / 2));
    }
    addKVRow(doc, 'Methodology', 'Restricted Stock Studies / QMDM');
    doc.moveDown(0.3);
    addBodyText(doc, 'Common stock holders in private companies lack the ability to freely transfer shares, register for public sale, or force a liquidity event. This illiquidity discount is a required adjustment under IRC \u00a71.409A-1(b)(5) and is supported by empirical studies of restricted stock transactions.');

    // ── RISK FACTORS ──────────────────────────────────────────────────────────
    if (report.riskFactors) {
      doc.addPage({ margin: 0 });
      addPageHeader(doc, 'Risk Factors');
      addSectionHeader(doc, 'Risk Factors');
      addBodyText(doc, report.riskFactors);
    }

    // ── CONCLUSION ────────────────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'Conclusion');
    addSectionHeader(doc, 'Valuation Conclusion');
    addBodyText(doc, report.conclusionNarrative);

    // Conclusion box
    const cboxY = doc.y + 10;
    doc.rect(40, cboxY, doc.page.width - 80, 60).fillAndStroke('#eff6ff', '#bfdbfe');
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(12)
       .text(`Fair Market Value: $${fmv.toFixed(4)} per Common Share`, 50, cboxY + 12, { width: doc.page.width - 100 });
    doc.fillColor(GRAY).font('Helvetica').fontSize(9)
       .text(`Effective ${effDate} · Methodology: Hybrid DCF / OPM / Market Comps`, 50, cboxY + 32, { width: doc.page.width - 100 });

    // ── LIMITING CONDITIONS ────────────────────────────────────────────────────
    addLimitingConditionsPage(doc, { company, effDate });

    // ── APPRAISER QUALIFICATIONS ───────────────────────────────────────────────
    addAppraiserQualificationsPage(doc, { sig });

    // ── ACCOUNTANT SIGN-OFF ───────────────────────────────────────────────────
    doc.addPage({ margin: 0 });
    addPageHeader(doc, 'Accountant Attestation');
    addSectionHeader(doc, 'Accountant Review & Attestation');

    doc.moveDown(1);
    doc.font('Helvetica').fontSize(10).fillColor(DARK)
       .text('This 409A valuation report was generated using AI-powered financial analysis and reviewed by a qualified accountant. The accountant has verified that the methodology, comparable company selection, and conclusions meet professional standards required under IRC Section 409A and ASC 718.', 40, doc.y, { width: doc.page.width - 80 });

    doc.moveDown(1.5);
    if (sig) {
      const sigBoxY = doc.y;
      doc.rect(40, sigBoxY, doc.page.width - 80, 110).fillAndStroke('#f0fdf4', '#a7f3d0');
      doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(11)
         .text('✓  Approved & Digitally Attested', 55, sigBoxY + 12);
      doc.fillColor(DARK).font('Helvetica').fontSize(10)
         .text(`Reviewer: ${sig.signerEmail}`, 55, sigBoxY + 32);
      doc.text(`Date Signed: ${fmtDate(sig.signedAt)}`, 55, sigBoxY + 48);
      doc.text(`Signature ID: ${sig.signatureId}`, 55, sigBoxY + 64);
      doc.fillColor(GRAY).font('Helvetica').fontSize(8)
         .text(`"${sig.statement}"`, 55, sigBoxY + 82, { width: doc.page.width - 120, italic: true });
    } else {
      doc.fillColor(GRAY).font('Helvetica-BoldOblique').fontSize(10)
         .text('Pending accountant review and sign-off.', 40, doc.y);
    }

    // ── PAGE NUMBERS & CONFIDENTIAL FOOTER ─────────────────────────────────
    const totalPages = doc.bufferedPageRange().count;
    for (let i = 0; i < totalPages; i++) {
      doc.switchToPage(i);
      doc.fillColor(GRAY).font('Helvetica').fontSize(7)
         .text('CONFIDENTIAL \u2014 IRC Section 409A Valuation Report', 40, doc.page.height - 42, { width: doc.page.width - 80, align: 'center' });
      doc.fillColor(GRAY).font('Helvetica').fontSize(8)
         .text(`Page ${i + 1} of ${totalPages}`, 40, doc.page.height - 30, { width: doc.page.width - 80, align: 'center' });
    }

    doc.end();
    stream.on('finish', () => resolve(tmpPath));
    stream.on('error', reject);
  });
}

// fmtMultiple is exported for test: a suite that reimplements the formatter
// proves nothing about the shipped one (the #1480 mock trap).
module.exports = { generatePDF, fmtMultiple, formatParticipation, fmtRatePct };
