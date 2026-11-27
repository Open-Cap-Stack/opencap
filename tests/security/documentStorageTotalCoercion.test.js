'use strict';

/**
 * Issue #2122 — document analytics concatenated byte sizes instead of summing
 * them, so `total_storage_gb` was a digit stream rather than a total.
 *
 * `controllers/documentController.js:995`:
 *
 *     const totalStorageBytes = docs.reduce((sum, d) => sum + (d.size || 0), 0);
 *     const totalStorageGB = (totalStorageBytes / (1024 * 1024 * 1024)).toFixed(1);
 *
 * `models/Document.js:42` declares `size: { type: 'number', required: true,
 * min: 0 }`, but the ZeroDB base model enforces neither declared types nor
 * `required` (#1189) and real rows return numerics as STRINGS (#1220). The
 * accumulator starts as a numeric `0`, so the first iteration is
 * `0 + "524288"` -> `"0524288"` and every subsequent `+` concatenates.
 *
 * `|| 0` does not help: it guards ABSENCE, not type. A `0` mixed into a
 * concatenating chain just injects a literal "0" digit.
 *
 * MEASURED — three 512 KB documents:
 *
 *     totalStorageBytes = "0524288524288524288"
 *     total_storage_gb  = 488281738.3 GB
 *     correct           = 1572864 bytes = 0.0015 GB
 *     overstated by     = 3.33e+11x
 *
 * So a company with three half-megabyte files was told it was using 488 million
 * terabytes. Beyond being visibly absurd, it silently inverts any storage-quota
 * or billing decision built on the figure.
 *
 * Live at GET /api/v1/documents/analytics -> `getGeneralAnalytics`
 * (routes/v1/documentRoutes.js:82), roles super_admin/admin/founder/manager/
 * service_provider. NOT the per-document `/:id/analytics` handler at :114,
 * which is a different function and carries no storage total — worth naming,
 * because the two are adjacent and similarly named.
 *
 * THE HAZARD WAS ALREADY KNOWN IN THIS DIRECTORY. `controllers/
 * exportController.js:14-17` carries an explicit comment naming it —
 * "ZeroDB returns them as STRINGS (#1784/#1220), so `sum +
 * row.totalGrantedShares` would CONCATENATE rather than add" — and routes every
 * numeric read through `numericField`. `documentController.js` did not import
 * the helper at all.
 */

const zerodbService = require('../../services/zerodbService');
const vectorService = require('../../services/vectorService');
const websocketService = require('../../services/websocketService');

jest.mock('../../services/zerodbService');
jest.mock('../../services/vectorService');
jest.mock('../../services/websocketService');

const documentController = require('../../controllers/documentController');

const GB = 1024 * 1024 * 1024;

describe('#2122 document storage total is summed, not concatenated', () => {
  let res;
  let payload;

  /** Rows as ZeroDB hands them back: `size` is a STRING. */
  const rows = (sizes) => ({
    data: sizes.map((size, i) => ({
      row_id: `row_${i}`,
      row_data: {
        documentId: `doc_${i}`,
        companyId: 'company-456',
        status: 'active',
        category: 'Legal',
        ...(size === undefined ? {} : { size })
      }
    }))
  });

  const req = () => ({
    body: {},
    params: { id: 'company-456' },
    query: {},
    user: { userId: 'user-123', companyId: 'company-456', role: 'admin' }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    payload = undefined;
    const json = jest.fn((body) => { payload = body; });
    res = { status: jest.fn().mockReturnValue({ json }), json };
    websocketService.broadcastDocumentEvent = jest.fn();
    vectorService.getDocumentAnalytics = jest.fn().mockResolvedValue({});
  });

  it('sums three 512 KB string sizes to 1.5 MB, not 4.9e+8 GB', async () => {
    zerodbService.queryTable = jest.fn().mockResolvedValue(rows(['524288', '524288', '524288']));

    await documentController.getGeneralAnalytics(req(), res);

    expect(payload).toBeDefined();
    expect(payload.total_documents).toBe(3);
    // 3 * 524288 = 1572864 bytes, asserted on the EXACT field rather than by
    // multiplying the rounded GB value back up.
    expect(payload.total_storage_bytes).toBe(1572864);
    // The pre-fix value was 488281738.3 — assert the magnitude is sane, so a
    // future regression that is merely wrong rather than absurd is still caught
    // by the exact assertion above.
    expect(payload.total_storage_gb).toBeLessThan(1);
  });

  it('is a number, never a concatenated string', async () => {
    zerodbService.queryTable = jest.fn().mockResolvedValue(rows(['1048576', '2097152']));

    await documentController.getGeneralAnalytics(req(), res);

    expect(typeof payload.total_storage_gb).toBe('number');
    expect(typeof payload.total_storage_bytes).toBe('number');
    expect(Number.isFinite(payload.total_storage_gb)).toBe(true);
    // 1048576 + 2097152 = 3145728. A concatenated value would be the string
    // '010485762097152' — which is why the type assertion above matters too.
    expect(payload.total_storage_bytes).toBe(3145728);
  });

  it('treats a document with no recorded size as contributing nothing', async () => {
    // `0` is the right answer for an absent size rather than a fallback
    // standing in for a missing one — a document with no recorded size adds
    // nothing to a storage total. So this is NOT the #1973 trap.
    zerodbService.queryTable = jest.fn().mockResolvedValue(rows(['1048576', undefined, '2097152']));

    await documentController.getGeneralAnalytics(req(), res);

    expect(payload.total_documents).toBe(3);
    expect(payload.total_storage_bytes).toBe(3145728);
  });

  it('ignores a non-numeric size rather than poisoning the sum with NaN', async () => {
    // #1189: nothing upstream enforces the declared type, so a corrupted value
    // can reach the column. `numericField` collapses it to the fallback; a bare
    // `Number()` would make the whole total NaN, and `parseFloat` would accept
    // '12abc' as 12.
    zerodbService.queryTable = jest.fn().mockResolvedValue(rows(['1048576', 'not-a-size', '1048576']));

    await documentController.getGeneralAnalytics(req(), res);

    expect(Number.isFinite(payload.total_storage_bytes)).toBe(true);
    expect(payload.total_storage_bytes).toBe(2097152);
  });

  it('rejects a size with trailing garbage rather than half-reading it', async () => {
    // The distinction between `numericField` and `parseFloat`, and the gap
    // mutation testing found: 'not-a-size' is NaN under BOTH, so it cannot tell
    // them apart. These values can:
    //
    //   '12 KB'       numericField -> 0        parseFloat -> 12
    //   '1048576abc'  numericField -> 0        parseFloat -> 1048576
    //   '1e5xyz'      numericField -> 0        parseFloat -> 100000
    //
    // `parseFloat` silently reads the numeric prefix, so a human-entered
    // '12 KB' would contribute 12 BYTES to a byte total — a confident wrong
    // number rather than a discarded one. #1189 means nothing upstream rejects
    // such a value, and a storage figure is exactly where a quietly-truncated
    // operand does damage.
    zerodbService.queryTable = jest.fn().mockResolvedValue(
      rows(['1048576', '12 KB', '1048576abc', '1e5xyz'])
    );

    await documentController.getGeneralAnalytics(req(), res);

    // Only the one genuinely numeric value counts.
    expect(payload.total_storage_bytes).toBe(1048576);
  });

  it('handles numeric sizes identically to string ones', async () => {
    // The fix must be a no-op for an already-numeric row, which is what every
    // pre-existing fixture in this area uses — and the reason the defect was
    // invisible to them.
    zerodbService.queryTable = jest.fn().mockResolvedValue(rows([524288, 524288, 524288]));

    await documentController.getGeneralAnalytics(req(), res);

    expect(payload.total_storage_bytes).toBe(1572864);
  });

  it('reports 0 storage for no documents', async () => {
    zerodbService.queryTable = jest.fn().mockResolvedValue({ data: [] });

    await documentController.getGeneralAnalytics(req(), res);

    expect(payload.total_documents).toBe(0);
    expect(payload.total_storage_gb).toBe(0);
    expect(payload.total_storage_bytes).toBe(0);
  });

  it('sums a realistic multi-gigabyte library correctly', async () => {
    // Where the concatenation is most dangerous: large real values, because the
    // result still looks like a plausible storage figure rather than nonsense.
    zerodbService.queryTable = jest.fn().mockResolvedValue(
      rows([String(2 * GB), String(3 * GB), String(1.5 * GB)])
    );

    await documentController.getGeneralAnalytics(req(), res);

    expect(payload.total_storage_gb).toBeCloseTo(6.5, 2);
    expect(payload.total_storage_bytes).toBe(6.5 * GB);
  });

  it('keeps a small real total legible instead of rounding it to 0.0', async () => {
    // `.toFixed(1)` meant any figure under ~50 MB rendered as 0.0. Once the sum
    // is correct that becomes the visible problem: 0.0015 GB displayed as 0.0
    // is indistinguishable from "no documents", which is the same
    // confident-absence shape this repo keeps fixing elsewhere.
    zerodbService.queryTable = jest.fn().mockResolvedValue(rows(['524288', '524288', '524288']));

    await documentController.getGeneralAnalytics(req(), res);

    // 1572864 bytes is 0.00146 GB. Under `.toFixed(1)` that is "0.0" — which
    // parseFloat turns into exactly 0, indistinguishable from an empty library.
    // Asserting > 0 alone is NOT enough: it passed before this fix too, because
    // the concatenated value was enormous. The assertion that bites is that the
    // CORRECT small value survives rounding.
    expect(payload.total_storage_gb).toBeGreaterThan(0);
    expect(payload.total_storage_gb).toBeCloseTo(0.0015, 4);
    // The exact figure is what survives: GB at any fixed precision is lossy
    // here (0.00146484375 -> 0.0015), which is why bytes is reported too.
    expect(payload.total_storage_bytes).toBe(1572864);
    // And the empty case must still report a true zero, so "small" and "none"
    // stay distinguishable in both directions.
    zerodbService.queryTable = jest.fn().mockResolvedValue({ data: [] });
    await documentController.getGeneralAnalytics(req(), res);
    expect(payload.total_storage_gb).toBe(0);
    expect(payload.total_storage_bytes).toBe(0);
  });
});
