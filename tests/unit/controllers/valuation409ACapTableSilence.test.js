'use strict';

/**
 * Issue #1026 step 4 — a 409A valuation PDF is issued with no capital
 * structure, and nothing anywhere says why.
 *
 * THE SETTING (#1026's split, which this does NOT fix)
 *
 * Share classes live in two tables and the two halves of the codebase
 * disagree about which:
 *
 *   databaseAdapter('ShareClass')  -> share_classes   <- the MOUNTED write API
 *   models/ShareClass.js           -> securities      <- what downloadPDF reads
 *
 * `routes/v1/shareClassRoutes.js` mounts `shareClassController`, so share
 * classes created through the API land in `share_classes`, while
 * `downloadPDF` requires `models/ShareClass` and therefore reads `securities`.
 *
 * Converging those two is blocked on a read-only row count (see #1026 and
 * #1023): if real share classes DO live in `securities`, repointing the model
 * makes them vanish from the PDFs that currently find them. The ZeroDB token
 * available to this pass is expired, so that count is unobtained and no
 * mapping is touched here.
 *
 * WHAT THIS FIXES INSTEAD, WHICH IS CORRECT EITHER WAY
 *
 * `downloadPDF` had TWO independent layers that convert "I could not read the
 * cap table" into "this company has no capital structure":
 *
 *     shareClasses = await ShareClass.find({ companyId }) || [];   // layer 1
 *     ...
 *     } catch (capErr) {
 *       // cap table data is best-effort                            // layer 2
 *     }
 *
 * Layer 1 turns a miss into a valid-looking empty list. Layer 2 swallows a
 * thrown ZeroDB error — table missing, transport failure, auth expiry —
 * entirely, with no log line. The PDF then renders "Capital structure data
 * not available for this valuation" and is served as a successful 200.
 *
 * A 409A is a tax-compliance document relied on for option strike prices. A
 * silently incomplete one is worse than a failed download, because the failure
 * is invisible to the person acting on it. And because both layers are silent,
 * the split in #1026 produces no signal at all — which is why it accumulated.
 *
 * This is the same silent-zero family as #1082 (a swallowed 404 becoming an
 * empty result) and #1033 (an evaporated filter matching everything): every
 * member fails toward "nothing is wrong".
 *
 * DELIBERATELY NOT A HARD FAILURE
 *
 * Making downloadPDF 500 on an unreadable cap table would be the #1007 trap —
 * fail-closed is not automatically safe, and a released valuation that a
 * founder cannot download is its own incident. There is also a legitimate
 * zero: a company really can have no share classes recorded yet.
 *
 * So the fix distinguishes the three cases and makes two of them LOUD:
 *   - read succeeded, genuinely zero rows  -> unchanged, quiet
 *   - read succeeded, rows found           -> unchanged
 *   - read FAILED (threw, or came back marked by #1082) -> logged loudly, and
 *     the PDF says the data could not be retrieved rather than implying none
 *     exists
 */

const path = require('path');

jest.unmock('../../../services/databaseAdapter');
// The global tests/setup.js mocks zerodbService, and its fake has no
// markQueryFailed — so the #1082-marker case below would silently test nothing
// without this. Relative specifier, per #1355.
jest.unmock('../../../services/zerodbService');

describe('#1026 — downloadPDF must not pass off an unreadable cap table as an empty one', () => {
  let controller;
  let ShareClass;
  let EquityGrant;
  let Valuation409A;
  let generatePDF;
  let errorLogs;

  const VALUATION = {
    valuationId: 'VAL-1',
    row_id: 'rid-1',
    companyId: 'ainative-studio',
    aiReport: { summary: 'x' },
    status: 'released',
  };

  /**
   * `downloadPDF` ends with `fs.createReadStream(tmpPath).pipe(res)`, so both
   * sides have to be real: a fake path makes the ReadStream emit an unhandled
   * 'error' that crashes the worker, and a hand-rolled `res` object makes
   * pipe() throw and the handler answer 500 for a reason unrelated to this
   * fix. Both cost me a confusing failure; hence real file, real Writable.
   */
  const tmpFiles = [];
  const realPdfPath = () => {
    const fs = require('fs');
    const os = require('os');
    const p = require('path').join(os.tmpdir(), `409a-1026-${Date.now()}-${Math.random()}.pdf`);
    fs.writeFileSync(p, '%PDF-1.4 stub');
    tmpFiles.push(p);
    return p;
  };

  const res = () => {
    const { Writable } = require('stream');
    const r = new Writable({ write(_c, _e, cb) { cb(); } });
    r.statusCode = null;
    r.body = null;
    r.headers = {};
    r.status = function (c) { this.statusCode = c; return this; };
    r.json = function (b) { this.body = b; return this; };
    r.setHeader = function (k, v) { this.headers[k] = v; };
    return r;
  };

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const req = (overrides = {}) => ({
    params: { valuationId: 'VAL-1' },
    user: { role: 'admin', companyId: 'ainative-studio', userId: 'u1' },
    ...overrides,
  });

  beforeEach(() => {
    jest.resetModules();
    errorLogs = [];
    jest.spyOn(console, 'error').mockImplementation((...a) => errorLogs.push(a.join(' ')));
    jest.spyOn(console, 'warn').mockImplementation((...a) => errorLogs.push(a.join(' ')));

    Valuation409A = require('../../../models/Valuation409A');
    ShareClass = require('../../../models/ShareClass');
    EquityGrant = require('../../../models/EquityGrant');

    jest.spyOn(Valuation409A, 'findOne').mockResolvedValue({ ...VALUATION });
    jest.spyOn(EquityGrant, 'find').mockResolvedValue([]);

    const pdfService = require('../../../services/valuation409APdfService');
    generatePDF = jest.spyOn(pdfService, 'generatePDF');

    controller = require('../../../controllers/valuation409AController');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    const fs = require('fs');
    while (tmpFiles.length) {
      try { fs.unlinkSync(tmpFiles.pop()); } catch { /* streamed+unlinked */ }
    }
  });

  /** The capTableData the controller handed to the PDF generator. */
  const capTableHandedToPdf = () => generatePDF.mock.calls[0]?.[1];

  it('a THROWN cap-table read is logged, not swallowed in silence', async () => {
    // The layer-2 defect: `catch (capErr) { /* best-effort */ }` discarded the
    // error with no log line at all, so a missing table or an expired token
    // produced a cap-table-less 409A and no trace of why.
    jest.spyOn(ShareClass, 'find').mockRejectedValue(new Error('relation does not exist'));
    generatePDF.mockResolvedValue(realPdfPath());

    await controller.downloadPDF(req(), res());

    const logged = errorLogs.join('\n');
    expect(logged).toMatch(/cap table|capital structure/i);
    expect(logged).toContain('relation does not exist');
    expect(logged).toContain('ainative-studio');
  });

  it('marks the cap table UNAVAILABLE rather than empty when the read threw', async () => {
    // The distinction that matters: the PDF must not imply "this company has
    // no share classes" when the truth is "we could not find out".
    jest.spyOn(ShareClass, 'find').mockRejectedValue(new Error('boom'));
    generatePDF.mockResolvedValue(realPdfPath());

    await controller.downloadPDF(req(), res());

    const data = capTableHandedToPdf();
    expect(data).toBeDefined();
    expect(data.capTableUnavailable).toBe(true);
  });

  it('a GENUINE zero stays quiet and is NOT marked unavailable', async () => {
    // A company really can have no share classes recorded. Marking that as a
    // failure would cry wolf on every new tenant, and the #1007 lesson is that
    // over-eager failure is its own outage.
    jest.spyOn(ShareClass, 'find').mockResolvedValue([]);
    generatePDF.mockResolvedValue(realPdfPath());

    await controller.downloadPDF(req(), res());

    const data = capTableHandedToPdf();
    expect(data.shareClasses).toEqual([]);
    expect(data.capTableUnavailable).toBeFalsy();
  });

  it('a successful read with rows is unchanged', async () => {
    // The regression guard: ainative-studio's two real share classes.
    jest.spyOn(ShareClass, 'find').mockResolvedValue([
      { name: 'Class A Common', authorizedShares: 2000000, issuedShares: 500000 },
      { name: 'Class B Common (Founder Super-Voting)', authorizedShares: 8000000, issuedShares: 8000000 },
    ]);
    generatePDF.mockResolvedValue(realPdfPath());

    await controller.downloadPDF(req(), res());

    const data = capTableHandedToPdf();
    expect(data.shareClasses).toHaveLength(2);
    expect(data.capTableUnavailable).toBeFalsy();
  });

  it('a #1082-marked result is treated as a FAILED read, not an empty table', async () => {
    // The subtle one. queryTable returns a marked EMPTY ARRAY for a missing
    // table rather than throwing, so the `catch` never fires and `|| []`
    // never fires either — the array is already a (marked) array. Without an
    // explicit marker check, a missing `securities` table reads as "this
    // company has no share classes", which is precisely the #1026 split's
    // most likely production shape.
    const zerodbService = require('../../../services/zerodbService');
    const marked = zerodbService.markQueryFailed([], 'TABLE_NOT_FOUND', 'securities');
    jest.spyOn(ShareClass, 'find').mockResolvedValue(marked);
    generatePDF.mockResolvedValue(realPdfPath());

    await controller.downloadPDF(req(), res());

    const data = capTableHandedToPdf();
    expect(data.capTableUnavailable).toBe(true);
    expect(errorLogs.join('\n')).toMatch(/TABLE_NOT_FOUND|could not be read|unavailable/i);
  });

  it('still serves the PDF — an unreadable cap table is not a 500', async () => {
    // Explicitly NOT fail-closed. A released valuation a founder cannot
    // download is its own incident (#1007). The document is still served; it
    // just stops lying about why the table is missing.
    //
    // A REAL temp file is needed here: downloadPDF streams the generated path
    // with fs.createReadStream, so a fake path makes the stream error and the
    // handler answer 500 for a reason unrelated to this fix. (That cost me a
    // confusing failure — worth the four extra lines.)
    jest.spyOn(ShareClass, 'find').mockRejectedValue(new Error('boom'));
    generatePDF.mockResolvedValue(realPdfPath());
    const r = res();

    await controller.downloadPDF(req(), r);
    await settle();

    expect(r.statusCode).not.toBe(500);
    expect(generatePDF).toHaveBeenCalled();
    // and the document really was flagged, not quietly emptied
    expect(generatePDF.mock.calls[0][1].capTableUnavailable).toBe(true);
  });

  it('a failed GRANTS read is reported too, not just share classes', async () => {
    // totalGrantedOptions feeds the fully-diluted total. A zero there silently
    // understates dilution, which is the number a strike price rests on.
    jest.spyOn(ShareClass, 'find').mockResolvedValue([{ name: 'Common', issuedShares: 100 }]);
    jest.spyOn(EquityGrant, 'find').mockRejectedValue(new Error('grants exploded'));
    generatePDF.mockResolvedValue(realPdfPath());

    await controller.downloadPDF(req(), res());

    expect(capTableHandedToPdf().capTableUnavailable).toBe(true);
    expect(errorLogs.join('\n')).toContain('grants exploded');
  });
});

describe('#1026 — the PDF renders the unavailable case distinguishably', () => {
  it('says the data could not be retrieved, not that none exists', () => {
    // The two cases must not read identically to whoever receives the
    // document. "not available" is ambiguous between "none" and "unknown";
    // the failed-read case has to be unmistakable.
    const src = require('fs').readFileSync(
      path.join(__dirname, '../../../services/valuation409APdfService.js'),
      'utf8'
    );

    expect(src).toMatch(/capTableUnavailable/);
    // and the two branches must not share one message
    expect(src).toMatch(/could not be retrieved|could not be read|retrieval failed/i);
  });
});
