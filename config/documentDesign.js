/**
 * Document Design System
 *
 * The shared visual language for every PDF the platform generates
 * (agreements, elections, certificates). Ported from the published
 * "OpenCap Document System" spec.
 *
 * Design intent (issue #2297):
 *   A company document is not a dashboard. It carries NO brand color of its
 *   own — the palette is warm paper and near-black ink, with the colors below
 *   used as RULES and hairlines, never as fills. The company's uploaded logo
 *   (wired in issue #2298) supplies the only color; this module reserves the
 *   logo slot and renders a graceful fallback until a logo is present.
 *
 * Typography:
 *   - Source Serif 4 ...... legal body prose          (SIL OFL)
 *   - Archivo ............. labels / metadata / headings, uppercase + tracked (SIL OFL)
 *   - JetBrains Mono ...... doc IDs / figures / tabular numbers (SIL OFL)
 *
 * The three families ship as static per-weight .ttf instances in
 * `assets/fonts/` (see assets/fonts/README.md). Fonts are embedded via
 * `registerFonts(doc)` below; an unresolved path throws at generate-time, so
 * `FONT_FILES` is validated against disk on first registration.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Palette (NEUTRAL — company documents carry no brand color of their own)
//
// These are used as ink, rules and hairlines — never as background fills.
// No gradients. Values are taken verbatim from the design-system tokens.
// ---------------------------------------------------------------------------

const PALETTE = Object.freeze({
  paper: '#FEFDFB', // warm off-white page ground (rarely painted; PDF paper is white)
  ink: '#17160F', // near-black body/heading text
  muted: '#5C5850', // secondary text, key labels
  faint: '#8E887E', // footer / de-emphasised metadata
  rule: '#D3CDC2', // hairline rules (table rows, footer divider)
  ruleStrong: '#17160F', // strong rules (letterhead divider, signature lines) = ink
  accent: '#17160F', // "accent" is near-black ink for neutral company docs
  accentSoft: '#ECE8E1', // faint warm tint for subtle zone separation
  seal: '#4A453D', // certificate seal outline (a muted brown-grey, drawn as a ring)
});

// ---------------------------------------------------------------------------
// Font registration
//
// PDFKit font aliases consumed throughout the generators. Each maps to a
// static .ttf instance so weights render predictably (a single variable font
// would only ever render its default instance in PDFKit).
// ---------------------------------------------------------------------------

const FONTS_DIR = path.join(__dirname, '..', 'assets', 'fonts');

// alias -> filename in assets/fonts/
const FONT_FILES = Object.freeze({
  // Source Serif 4 — legal body
  SerifRegular: 'SourceSerif4-Regular.ttf',
  SerifSemiBold: 'SourceSerif4-SemiBold.ttf',
  SerifBold: 'SourceSerif4-Bold.ttf',
  SerifItalic: 'SourceSerif4-Italic.ttf',
  // Archivo — labels / metadata / headings
  LabelMedium: 'Archivo-Medium.ttf',
  LabelSemiBold: 'Archivo-SemiBold.ttf',
  LabelBold: 'Archivo-Bold.ttf',
  LabelExtraBold: 'Archivo-ExtraBold.ttf',
  // JetBrains Mono — doc IDs / tabular figures
  MonoRegular: 'JetBrainsMono-Regular.ttf',
  MonoBold: 'JetBrainsMono-Bold.ttf',
});

// Semantic font aliases the generators reference (decoupled from weight names).
const FONT = Object.freeze({
  body: 'SerifRegular', // running legal prose
  bodyBold: 'SerifBold',
  bodySemi: 'SerifSemiBold',
  bodyItalic: 'SerifItalic',
  label: 'LabelMedium', // Archivo labels/metadata
  labelBold: 'LabelBold',
  labelStrong: 'LabelExtraBold',
  labelSemi: 'LabelSemiBold',
  mono: 'MonoRegular', // doc IDs / figures
  monoBold: 'MonoBold',
});

/**
 * Resolve the absolute path to a bundled font file, verifying it exists.
 * A bad path must fail loudly here (at registration) rather than silently
 * producing a broken PDF at render time.
 *
 * @param {string} filename
 * @returns {string} absolute path
 * @throws {Error} if the file is missing
 */
function fontPath(filename) {
  const p = path.join(FONTS_DIR, filename);
  if (!fs.existsSync(p)) {
    throw new Error(
      `[documentDesign] bundled font not found: ${p} — ` +
        'the assets/fonts/ directory must ship with the deploy (it is not gitignored). ' +
        'See assets/fonts/README.md.'
    );
  }
  return p;
}

/**
 * Register every bundled design-system font on a PDFKit document under its
 * alias. Call once per document, before any .font() call.
 *
 * @param {import('pdfkit')} doc
 * @returns {import('pdfkit')} the same doc (for chaining)
 */
function registerFonts(doc) {
  for (const [alias, filename] of Object.entries(FONT_FILES)) {
    doc.registerFont(alias, fontPath(filename));
  }
  return doc;
}

// ---------------------------------------------------------------------------
// Typography scale (points — PDF native unit)
//
// Derived from the specimen sizes in the spec, translated from screen px to
// print pt (roughly px * 0.85, then rounded to tasteful print sizes).
// `tracking` values are letter-spacing in points, applied via
// `characterSpacing` on Archivo labels.
// ---------------------------------------------------------------------------

const TYPE = Object.freeze({
  // Letterhead
  companyName: { size: 14, lineGap: 0 }, // Archivo ExtraBold-ish, legal entity name
  letterheadMeta: { size: 9, tracking: 0.3 }, // Archivo, state / provenance line
  logoFallbackMark: { size: 11, tracking: 1.2 }, // monogram in the no-logo slot

  // Title block
  categoryLabel: { size: 9.5, tracking: 2.0 }, // Archivo Bold, uppercase category
  documentTitle: { size: 21, lineGap: 1 }, // Source Serif, the title
  documentSubtitle: { size: 10.5, tracking: 0.2 }, // Archivo, sub / parties

  // Key-terms table
  termKey: { size: 9.5, tracking: 0.4 }, // Archivo uppercase label
  termValue: { size: 11.5 }, // Archivo semibold value (tabular)

  // Numbered clauses / statements
  clauseHeading: { size: 10.5, tracking: 0.5 }, // Archivo Bold uppercase
  clauseNumber: { size: 10.5 }, // mono clause number
  body: { size: 11, lineGap: 3.5 }, // Source Serif legal prose
  bodySmall: { size: 9.5, lineGap: 2.5 }, // legends / fine print

  // Signature block
  sigRole: { size: 9.5, tracking: 0.5 }, // Archivo uppercase (COMPANY / PURCHASER)
  sigName: { size: 10.5 }, // Archivo name on the line
  sigMeta: { size: 9 }, // Archivo meta (title / date)

  // Footer
  footer: { size: 8, tracking: 0.3 }, // Archivo faint
  footerId: { size: 8 }, // mono doc id

  // Certificate-specific
  certCompany: { size: 20, tracking: -0.2 }, // Archivo ExtraBold
  certType: { size: 19 }, // Source Serif
  certStatement: { size: 12, lineGap: 5 }, // Source Serif body
  certShares: { size: 15, tracking: 0.6 }, // emphasised share count
  certSealText: { size: 6.5, tracking: 1.0 }, // text inside the seal ring
});

// ---------------------------------------------------------------------------
// Page geometry
// ---------------------------------------------------------------------------

const MARGINS = Object.freeze({
  // Portrait legal documents (RSPA, 83b)
  portrait: { top: 64, bottom: 64, left: 68, right: 68 },
  // Landscape certificate — generous frame padding
  certificate: { top: 48, bottom: 48, left: 56, right: 56 },
});

// Stroke widths (points) for the rules the palette is used as.
const RULE = Object.freeze({
  hairline: 0.75, // table rows, footer divider
  strong: 1.5, // letterhead divider, signature lines
  frame: 2, // certificate frame
});

module.exports = {
  PALETTE,
  FONT,
  FONT_FILES,
  FONTS_DIR,
  TYPE,
  MARGINS,
  RULE,
  fontPath,
  registerFonts,
};
