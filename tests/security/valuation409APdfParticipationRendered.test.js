'use strict';

/**
 * Issue #1930 item 5, THE CALL SITE — and this file exists because of a
 * mutation result, not a hunch.
 *
 * `tests/security/valuation409APdfParticipation.test.js` covers the
 * `formatParticipation` helper thoroughly, and the create path that feeds it.
 * All 28 of those assertions passed against a mutant that reverted the PDF's
 * own row map back to the old
 *
 *     sc.participationRights || '—'
 *
 * 28 of 28 green with the bug fully restored. A correct helper that nothing
 * calls is exactly the #1867 shape — a fix that silently does nothing — and it
 * was caught only by mutating the CALL SITE separately from the helper, never
 * by a clean run.
 *
 * So this renders a real PDF through `generatePDF` and reads the text back.
 * That is the only assertion that can tell "the helper is right" from "the
 * helper is right AND the document actually uses it", which is the claim the
 * issue is about: every real 409A PDF rendered an em dash in the Participating
 * column, while `scripts/generate-sample-409a.js` rendered it correctly from a
 * hand-built fixture.
 *
 * Deliberately a rendered-output test rather than a source-text one. #1518's
 * suite for the adjacent column in this same table had to inspect
 * comment-stripped source, and that approach cannot distinguish a call from a
 * mention — this file's whole purpose.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Valuation409A');

const fs = require('fs');
const PDFDocument = require('pdfkit');
const Valuation409A = require('../../models/Valuation409A');
const { generatePDF } = require('../../services/valuation409APdfService');

const VALUATION_ID = 'VAL-PDF-1930';

/**
 * Minimal but real valuation shape. `generatePDF` throws without an `aiReport`,
 * and the cap-table section is driven entirely by the `capTableData` argument,
 * so the share classes under test are passed in rather than stubbed through a
 * model read.
 */
const stubValuation = () => {
  Valuation409A.findOne = jest.fn().mockResolvedValue({
    valuationId: VALUATION_ID,
    companyId: 'COMP-1930D',
    status: 'approved',
    fairMarketValue: 2.5,
    effectiveDate: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    aiReport: {
      executiveSummary: 'Participation column coverage for issue #1930.',
      methodology: 'Income approach.',
      conclusion: 'FMV of $2.50 per share.'
    },
    businessContext: {},
    financialInputs: {},
    aiSelectedComparables: [],
    aiReconciliation: {}
  });
};

/**
 * Captures every string the real generator asks PDFKit to draw.
 *
 * Reading the finished PDF back would be the purest form of this test, and was
 * the first approach tried. It does not work in this harness: PDFKit encodes
 * text as TJ arrays over a subset font, so raw content-stream extraction yields
 * nothing, and `pdf-parse` v2 pulls in `pdfjs-dist` as ESM, which fails under
 * Jest's VM with "A dynamic import callback was invoked without
 * --experimental-vm-modules".
 *
 * Spying on `PDFDocument.prototype.text` is the next best thing and is
 * sufficient for the claim at issue. Every cell in the cap-table goes through
 * it (`addTable` at valuation409APdfService.js:76 draws each cell as
 * `doc.text(String(cell ?? '—'), ...)`), so what this records IS what the
 * document shows — and crucially it is driven by the real row map, so a call
 * site that still reads the undeclared field is visible here.
 *
 * The PDF is still generated for real; nothing about the pipeline is stubbed
 * except the valuation lookup.
 */
const renderText = async (shareClasses) => {
  stubValuation();

  const drawn = [];
  // Wrap, not replace: the real implementation still runs, so layout advances
  // and the output is a genuine PDF rather than an empty shell.
  const realText = PDFDocument.prototype.text;
  PDFDocument.prototype.text = function patchedText(str, ...rest) {
    drawn.push(String(str));
    return realText.call(this, str, ...rest);
  };

  let outPath;
  try {
    outPath = await generatePDF(VALUATION_ID, {
      shareClasses,
      totalGrantedOptions: 0,
      capTableUnavailable: false
    });
  } finally {
    PDFDocument.prototype.text = realText;
    if (outPath) {
      // The file must exist and be a real PDF, otherwise the assertions below
      // would be describing a render that never happened.
      const head = fs.readFileSync(outPath).subarray(0, 5).toString('latin1');
      expect(head).toBe('%PDF-');
      try { fs.unlinkSync(outPath); } catch (_) { /* best effort cleanup */ }
    }
  }

  // Returned as the list of individual strings drawn, not one joined blob.
  // That distinction is load-bearing: 'Participating' is also the COLUMN
  // HEADER, so a substring search over joined text is satisfied by the header
  // alone and cannot tell a rendered cell from a rendered heading. One of
  // these tests passed against the reverted call site for exactly that reason
  // before this changed.
  return drawn;
};

/**
 * Cells drawn for the cap table's DATA rows, with its header row removed.
 *
 * Removes exactly the five header strings at the position they are drawn,
 * rather than filtering the value out everywhere. Filtering by value would
 * delete a legitimate data cell whose text happens to equal a header — and
 * 'Participating' as a bare cell value is precisely such a cell, which is the
 * case these tests exist to assert.
 */
const CAP_TABLE_HEADERS = [
  'Share Class', 'Authorized', 'Outstanding', 'Liq. Preference', 'Participating'
];

const cellsExcludingHeaders = (drawn) => {
  const start = drawn.findIndex(
    (s, i) => CAP_TABLE_HEADERS.every((h, j) => drawn[i + j] === h)
  );
  if (start === -1) return [...drawn];
  return [...drawn.slice(0, start), ...drawn.slice(start + CAP_TABLE_HEADERS.length)];
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#1930 item 5: the rendered 409A PDF shows real participation terms', () => {
  it('prints each class term instead of an em dash', async () => {
    const drawn = await renderText([
      {
        name: 'Common Stock',
        authorizedShares: 10000000,
        issuedShares: 6500000,
        participatingPreferred: false
      },
      {
        name: 'Series A Preferred',
        authorizedShares: 3500000,
        issuedShares: 2850000,
        liquidationPreference: 1,
        participatingPreferred: true,
        participationCap: 2
      }
    ]);

    // The column header, so a failure below means the VALUE is missing rather
    // than the whole cap-table section having gone away.
    expect(drawn).toContain('Participating');
    // Both class names, so the rows themselves definitely rendered.
    expect(drawn).toContain('Common Stock');
    expect(drawn).toContain('Series A Preferred');

    // Pre-fix BOTH cells were '—'. Exact cell matches, so the column header
    // cannot stand in for a value.
    const cells = cellsExcludingHeaders(drawn);
    expect(cells).toContain('Non-participating');
    expect(cells).toContain('Participating (2x cap)');
  }, 30000);

  it('prints an uncapped participating class without inventing a cap', async () => {
    const drawn = await renderText([
      {
        name: 'Series B Preferred',
        authorizedShares: 2000000,
        issuedShares: 1500000,
        liquidationPreference: 1,
        participatingPreferred: true
      }
    ]);

    expect(drawn).toContain('Series B Preferred');

    // An exact cell match, deliberately. An earlier version of this assertion
    // was `expect(joined).toContain('Participating')`, and it PASSED against
    // the reverted call site — because 'Participating' is the column header,
    // which renders either way. This is the narrower claim: a DATA cell whose
    // exact value is the bare term.
    const cells = cellsExcludingHeaders(drawn);
    expect(cells).toContain('Participating');
    // No cap stored, so none asserted — a fabricated cap in an attested
    // compliance document would overstate what the preferred holders are owed.
    expect(cells.some((c) => c.includes('cap)'))).toBe(false);
  }, 30000);

  it('still renders an em dash for a row that records no participation at all', async () => {
    // The honest unknown, which must remain reachable: this is what the old
    // code produced for EVERY row, and what it should now produce for only
    // this one.
    const drawn = await renderText([
      { name: 'Legacy Class', authorizedShares: 1000000, issuedShares: 900000 }
    ]);

    expect(drawn).toContain('Legacy Class');
    const cells = cellsExcludingHeaders(drawn);
    expect(cells).not.toContain('Non-participating');
    expect(cells).not.toContain('Participating');
    // The cell is drawn, and it is the em dash.
    expect(cells).toContain('—');
  }, 30000);
});
