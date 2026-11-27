'use strict';

/**
 * Issue #1892 — behaviour of the read-modify-write counter sweep.
 *
 * The companion ratchet (`tests/security/counterReadModifyWriteLedger.test.js`)
 * proves the SHAPE is gone repo-wide. It cannot prove the DECISIONS are now
 * right, and a shape-only guard would happily pass a "fix" that coerced to the
 * wrong value. So these cases drive the real model methods with the
 * stored-as-string rows ZeroDB actually returns (#1220) and assert both the
 * stored value and, where there is one, the threshold decision.
 *
 * Every expectation below is the NUMERIC TRUTH, written as a number, so a
 * regression that reintroduces concatenation fails on the value rather than on
 * a type check a string could satisfy.
 *
 * WHY THESE MOCK AT `zerodbService` AND NOT AT THE MODEL'S OWN METHODS
 *
 * This is the part worth reading before copying the file. An earlier draft
 * spied on `Model.findOne` / `Model.updateOne`, and all twenty-one such cases
 * passed VACUOUSLY: these models are built by spreading `...baseModel`, and
 * their methods call `baseModel.updateOne.call(baseModel, …)` against the
 * closure variable — so a spy on the exported object is never reached, and
 * `update.mock.calls` was empty. The assertions were running against a mock
 * nobody had called. They only revealed themselves because the mock was empty
 * and threw; had I asserted with `expect(...).toBeDefined()` they would have
 * been green and worthless.
 *
 * Mocking the ONE real I/O boundary instead means the entire model code path —
 * including the coercion under test — actually executes, and the assertion
 * reads the payload that would really have been persisted.
 *
 * THE TRAP THESE TESTS ALSO EXIST TO CATCH, which is not the original bug.
 *
 * `numericField(null, 3)` returns **0**, not 3 — `Number(null)` is 0 and
 * finite, so the fallback never fires (`''` and `[]` likewise). That is
 * documented in `utils/numericField`'s own header, it cost #1779 a $0 MFN cap,
 * and it cost #1892's FIRST attempt a ScheduledTrigger that disabled on its
 * first failure instead of its third — a worse bug than the one being fixed,
 * introduced by the fix. Every limit read in this sweep is therefore floored on
 * a non-positive value rather than relying on a fallback, and each floor is
 * tested against `null`, `''`, `0`, `-1`, `'nonsense'` and `undefined`.
 */

jest.mock('../../../services/zerodbService', () => ({
  insertRow: jest.fn().mockResolvedValue({ row_id: 'r1' }),
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  queryRows: jest.fn().mockResolvedValue({ data: [] }),
  updateRows: jest.fn().mockResolvedValue({ modified_count: 1 }),
  deleteRows: jest.fn().mockResolvedValue({ deleted_count: 1 }),
  initialize: jest.fn(),
  projectId: 'mock-project-id',
  _withRetry: jest.fn((fn) => fn()),
  client: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    put: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn().mockResolvedValue({ data: {} }),
  },
}));

process.env.SKIP_DB_SETUP = 'true';

const zerodbService = require('../../../services/zerodbService');

const Rule701Disclosure = require('../../../models/Rule701Disclosure');
const IntegrationMarketplaceItem = require('../../../models/IntegrationMarketplaceItem');
const DocumentFolder = require('../../../models/DocumentFolder');
const MessageTrigger = require('../../../models/MessageTrigger');
const SignatureRequest = require('../../../models/SignatureRequest');
const ValuationDocument = require('../../../models/ValuationDocument');
const Document = require('../../../models/Document');
const BulkMessage = require('../../../models/BulkMessage');

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** Serve every read as this one stored row, in ZeroDB's wrapper shape. */
function serveRow(row) {
  zerodbService.queryTable.mockResolvedValue({
    data: [{ row_id: row.row_id || 'row-1', row_data: row }],
  });
}

/** Serve every read as these stored rows. */
function serveRows(rows) {
  zerodbService.queryTable.mockResolvedValue({
    data: rows.map((r, i) => ({ row_id: `row-${i}`, row_data: r })),
  });
}

/**
 * The `row_data` of the most recent write. The base model writes an update as
 * `client.put(path, { row_data })` and a create via `insertRow`, so both are
 * checked — a test that looked only at one would silently assert nothing on a
 * method that used the other.
 */
function lastWrittenRow() {
  const puts = zerodbService.client.put.mock.calls;
  if (puts.length) return puts[puts.length - 1][1].row_data;
  const posts = zerodbService.client.post.mock.calls;
  if (posts.length) {
    const body = posts[posts.length - 1][1];
    if (body && body.row_data) return body.row_data;
  }
  const ins = zerodbService.insertRow.mock.calls;
  if (ins.length) {
    const args = ins[ins.length - 1];
    for (const a of args.slice(1)) {
      if (a && typeof a === 'object') return a.row_data || a;
    }
  }
  return undefined;
}

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable.mockResolvedValue({ data: [] });
  zerodbService.queryRows.mockResolvedValue({ data: [] });
  zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
  zerodbService.insertRow.mockResolvedValue({ row_id: 'r1' });
  zerodbService._withRetry.mockImplementation((fn) => fn());
  zerodbService.client.put.mockResolvedValue({ data: {} });
  zerodbService.client.post.mockResolvedValue({ data: {} });
  zerodbService.client.get.mockResolvedValue({ data: {} });
});

/**
 * Guard against the vacuity described in the header: if the harness ever stops
 * reaching a write, these tests must fail rather than assert on `undefined`.
 */
function expectWrote() {
  const row = lastWrittenRow();
  expect(row).toBeDefined();
  return row;
}

// ---------------------------------------------------------------------------
// Rule 701 — the highest-severity site in the sweep: a REGULATORY decision.
// ---------------------------------------------------------------------------

describe('#1892 Rule701Disclosure — SEC Rule 701 threshold decision', () => {
  /**
   * `calculateCompliance` and `determineDisclosureRequirements` are
   * module-private, so these drive them through `addGrant` — the real public
   * path, and the one that actually reads the corrupted stored row.
   *
   * The reproduced defect, measured before the fix. `totalSales` comes off the
   * stored row as the string "500000"; a new $200k grant made it
   * "500000200000" instead of 700000, and all four derived values were wrong:
   *
   *   isCompliant           false              truth: true
   *   thresholdUtilization  50,000,020 %       truth: 70 %
   *   remainingCapacity     -499,999,200,000   truth: 300,000
   *   disclosureLevel       'enhanced'         truth: 'none'
   *
   * A company $700k into its $1M allowance was reported as already in
   * violation and owing enhanced disclosure it does not owe.
   */

  /** A stored row whose money totals are strings, as ZeroDB returns them. */
  const storedRow = (totalSales, extra = {}) => ({
    disclosureId: 'r701_x',
    companyId: 'COMP-TEST',
    grantsInPeriod: [],
    aggregateSales: { totalSales },
    grantsSummary: {},
    companyFinancials: { totalAssets: '1000000' },
    ...extra,
  });

  const addGrant = async (row, grantData) => {
    serveRow(row);
    await Rule701Disclosure.addGrant('r701_x', grantData);
    return expectWrote();
  };

  it('treats a stored string totalSales as a number, not a concatenation', async () => {
    // $500k stored + a $200k grant = $700k, against the $1M basic threshold.
    const w = await addGrant(storedRow('500000'), {
      grantType: 'iso', aggregateValue: 200000,
    });
    expect(w.aggregateSales.totalSales).toBe(700000);
    expect(w.compliance.isCompliant).toBe(true);
    expect(w.compliance.thresholdUtilization).toBeCloseTo(70, 6);
    expect(w.compliance.remainingCapacity).toBe(300000);
    expect(w.compliance.disclosureRequired).toBe(false);
    expect(w.compliance.disclosureLevel).toBe('none');
  });

  it('computes the same answer whether the stored total is a string or a number', async () => {
    const asString = await addGrant(storedRow('500000'), {
      grantType: 'iso', aggregateValue: 200000,
    });
    const asNumber = await addGrant(storedRow(500000), {
      grantType: 'iso', aggregateValue: 200000,
    });
    expect(asString.aggregateSales.totalSales).toBe(asNumber.aggregateSales.totalSales);
    expect(asString.compliance.isCompliant).toBe(asNumber.compliance.isCompliant);
    expect(asString.compliance.remainingCapacity)
      .toBe(asNumber.compliance.remainingCapacity);
    expect(asString.compliance.disclosureLevel).toBe(asNumber.compliance.disclosureLevel);
  });

  it('still reports a genuine violation as a violation', async () => {
    // The fix must not make everything compliant. $1.4M against $1M is over.
    const w = await addGrant(storedRow('1200000'), {
      grantType: 'iso', aggregateValue: 200000,
    });
    expect(w.aggregateSales.totalSales).toBe(1400000);
    expect(w.compliance.isCompliant).toBe(false);
    expect(w.compliance.remainingCapacity).toBe(-400000);
    expect(w.compliance.thresholdUtilization).toBeCloseTo(140, 6);
  });

  it('bands disclosure level numerically across both documented boundaries', async () => {
    const none = await addGrant(storedRow('3000000'), {
      grantType: 'iso', aggregateValue: 1000000,
    });
    expect(none.aggregateSales.totalSales).toBe(4000000);
    expect(none.compliance.disclosureLevel).toBe('none');

    const basic = await addGrant(storedRow('5000000'), {
      grantType: 'iso', aggregateValue: 1000000,
    });
    expect(basic.aggregateSales.totalSales).toBe(6000000);
    expect(basic.compliance.disclosureLevel).toBe('basic');

    const enhanced = await addGrant(storedRow('10000000'), {
      grantType: 'iso', aggregateValue: 1000000,
    });
    expect(enhanced.aggregateSales.totalSales).toBe(11000000);
    expect(enhanced.compliance.disclosureLevel).toBe('enhanced');
  });

  it('reports a finite utilization rather than Infinity or NaN', async () => {
    // The divide is guarded separately from the comparison. Without that
    // guard a zero threshold yields Infinity, which bands as 'exceeded' in
    // getUtilizationStatus — a maxed-out allowance for a company that has no
    // threshold recorded at all.
    for (const badAssets of [null, '', 'nonsense', undefined]) {
      const w = await addGrant(
        storedRow('500000', { companyFinancials: { totalAssets: badAssets } }),
        { grantType: 'iso', aggregateValue: 0 }
      );
      expect(Number.isFinite(w.compliance.thresholdUtilization)).toBe(true);
      expect(Number.isNaN(w.compliance.thresholdUtilization)).toBe(false);
    }
  });

  it('coerces a non-numeric stored total to 0 rather than NaN-ing the decision', async () => {
    for (const bad of [null, '', undefined, 'nonsense']) {
      const w = await addGrant(storedRow(bad), { grantType: 'iso', aggregateValue: 0 });
      expect(w.aggregateSales.totalSales).toBe(0);
      expect(w.compliance.isCompliant).toBe(true);
      expect(w.compliance.remainingCapacity).toBe(1000000);
      expect(w.compliance.disclosureLevel).toBe('none');
    }
  });

  it('accumulates every per-category and per-recipient counter numerically', async () => {
    // A stored row whose running totals are ALL strings must produce numeric
    // totals in every bucket, not just the headline one.
    const w = await addGrant({
      disclosureId: 'r701_x',
      companyId: 'COMP-TEST',
      grantsInPeriod: [],
      aggregateSales: { totalSales: '500000', stockOptions: '500000' },
      grantsSummary: { totalGrants: '2', byRecipientType: { employees: '2' } },
      companyFinancials: { totalAssets: '1000000' },
    }, { grantType: 'iso', aggregateValue: 200000, recipientType: 'employee' });

    expect(w.aggregateSales.totalSales).toBe(700000);
    expect(w.aggregateSales.stockOptions).toBe(700000);
    expect(w.grantsSummary.totalGrants).toBe(3);
    expect(w.grantsSummary.byRecipientType.employees).toBe(3);
  });

  it('coerces a non-numeric grant value rather than NaN-ing the running total', async () => {
    // NaN here would poison the stored total permanently and make every
    // subsequent comparison false in BOTH directions.
    const w = await addGrant(storedRow('500000'), {
      grantType: 'iso', aggregateValue: undefined,
    });
    expect(w.aggregateSales.totalSales).toBe(500000);
    expect(Number.isNaN(w.aggregateSales.totalSales)).toBe(false);
  });

  it('isOverThreshold compares numerically when BOTH operands are stored strings', () => {
    // The lexicographic bias is systematic, not random: the longer digit
    // string wins regardless of magnitude. Both of these were wrong before.
    expect(Rule701Disclosure.isOverThreshold({
      aggregateSales: { totalSales: '900000' },
      thresholds: { applicable: '1000000' },
    })).toBe(false);
    expect(Rule701Disclosure.isOverThreshold({
      aggregateSales: { totalSales: '1500000' },
      thresholds: { applicable: '900000' },
    })).toBe(true);
  });

  it('getUtilizationStatus bands a stored string utilization numerically', () => {
    const band = (u) => Rule701Disclosure.getUtilizationStatus({
      compliance: { thresholdUtilization: u },
    });
    expect(band('100')).toBe('exceeded');
    expect(band('95')).toBe('critical');
    expect(band('80')).toBe('warning');
    expect(band('10')).toBe('normal');
    // `''` must band as normal, not fall through every branch via NaN.
    expect(band('')).toBe('normal');
    expect(band(null)).toBe('normal');
  });
});

// ---------------------------------------------------------------------------
// SignatureRequest — a threshold gate that failed INVERTED.
// ---------------------------------------------------------------------------

describe('#1892 SignatureRequest.sendReminder — inverted reminder gate', () => {
  const makeRequest = (remindersSent, maxReminders) => ({
    requestId: 'SR-1',
    status: 'sent',
    signers: [{ email: 's@example.com', status: 'pending', remindersSent }],
    settings: maxReminders === undefined ? {} : { maxReminders },
    auditTrail: [],
  });

  it('refuses a reminder once the stored count has reached a stored limit', async () => {
    // `"11" >= "3"` is FALSE — `'1' < '3'` decides it at the first character —
    // so before the fix the guard never tripped and the counterparty was
    // emailed forever. BOTH operands stored as strings, the real case.
    serveRow(makeRequest('3', '3'));
    await expect(SignatureRequest.sendReminder('SR-1', 's@example.com', 'u1'))
      .rejects.toThrow('Maximum reminders already sent');
  });

  it('refuses when the stored count already exceeds the limit', async () => {
    serveRow(makeRequest('11', '3'));
    await expect(SignatureRequest.sendReminder('SR-1', 's@example.com', 'u1'))
      .rejects.toThrow('Maximum reminders already sent');
  });

  it('still ALLOWS a reminder below the limit, and stores a number', async () => {
    serveRow(makeRequest('1', '3'));
    await SignatureRequest.sendReminder('SR-1', 's@example.com', 'u1');
    const w = expectWrote();
    expect(w.signers[0].remindersSent).toBe(2);
  });

  it('ALLOWS the first reminder when the limit is absent or unusable', async () => {
    // The numericField trap. `numericField(null, 3)` is 0, and a limit of 0
    // makes `remindersSent >= 0` true immediately, blocking the FIRST
    // reminder — worse than the bug being fixed. The floor prevents that, and
    // every one of these inputs must fall back to the documented default of 3.
    for (const badLimit of [null, '', 0, -1, 'nonsense', undefined]) {
      jest.clearAllMocks();
      zerodbService._withRetry.mockImplementation((fn) => fn());
      zerodbService.client.put.mockResolvedValue({ data: {} });
      serveRow(makeRequest(0, badLimit));
      await SignatureRequest.sendReminder('SR-1', 's@example.com', 'u1');
      expect(expectWrote().signers[0].remindersSent).toBe(1);
    }
  });

  it('applies the default limit of 3 when the limit is unusable, rather than no limit', async () => {
    // The floor must not become "unlimited" either.
    serveRow(makeRequest('3', null));
    await expect(SignatureRequest.sendReminder('SR-1', 's@example.com', 'u1'))
      .rejects.toThrow('Maximum reminders already sent');
  });

  it('honours a configured limit higher than the default', async () => {
    serveRow(makeRequest('4', '10'));
    await SignatureRequest.sendReminder('SR-1', 's@example.com', 'u1');
    expect(expectWrote().signers[0].remindersSent).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// IntegrationMarketplaceItem — a counter whose string broke a DIVISION.
// ---------------------------------------------------------------------------

describe('#1892 IntegrationMarketplaceItem — install count and rating average', () => {
  it('stores installCount as a number, not a concatenation', async () => {
    serveRow({ integrationId: 'i1', installCount: '2' });
    await IntegrationMarketplaceItem.incrementInstallCount('i1');
    expect(expectWrote().installCount).toBe(3);
  });

  it('computes the rating average numerically when count and average are stored strings', async () => {
    // The nastiest non-threshold site in the sweep: `*` coerces so the
    // numerator was fine, but `count + 1` CONCATENATED and the result is the
    // DIVISOR. A 4-star integration over 3 ratings receiving a new 5 was
    // published as 0.548 stars — divided by "31" instead of 4.
    serveRow({ integrationId: 'i1', rating: { average: '4', count: '3' } });
    await IntegrationMarketplaceItem.updateRating('i1', 5);
    const w = expectWrote();
    expect(w.rating.count).toBe(4);
    expect(w.rating.average).toBeCloseTo(4.25, 6);
  });

  it('rates a first-ever rating as that rating, with no divide-by-zero', async () => {
    serveRow({ integrationId: 'i1' });
    await IntegrationMarketplaceItem.updateRating('i1', 5);
    const w = expectWrote();
    expect(w.rating.count).toBe(1);
    expect(w.rating.average).toBe(5);
    expect(Number.isFinite(w.rating.average)).toBe(true);
  });

  it('does not produce NaN from an unusable stored rating', async () => {
    serveRow({ integrationId: 'i1', rating: { average: 'nonsense', count: null } });
    await IntegrationMarketplaceItem.updateRating('i1', 4);
    const w = expectWrote();
    expect(Number.isFinite(w.rating.average)).toBe(true);
    expect(w.rating.count).toBe(1);
    expect(w.rating.average).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// The remaining stored-value sites.
// ---------------------------------------------------------------------------
describe('#1892 MessageTrigger.recordFired — fire count', () => {
  it('stores fireCount as a number', async () => {
    serveRow({ triggerId: 't1', fireCount: '7' });
    await MessageTrigger.recordFired('t1');
    expect(expectWrote().fireCount).toBe(8);
  });

  it('starts an absent fireCount at 1', async () => {
    serveRow({ triggerId: 't1' });
    await MessageTrigger.recordFired('t1');
    expect(expectWrote().fireCount).toBe(1);
  });
});

describe('#1892 ValuationDocument.createVersion — 409A document version', () => {
  it('increments a stored string version numerically', async () => {
    // `createVersion` copies documentType from the existing row and then runs
    // the model's own create-time validation over the merged data, so the
    // fixture has to satisfy it — `title` comes from the new version's data.
    serveRow({
      documentId: 'vd1',
      version: '3',
      companyId: 'COMP-T',
      valuationId: 'v1',
      documentType: 'final_report',
    });
    await ValuationDocument.createVersion('vd1', {
      title: 'FY26 409A report, v4',
      fileName: '409a-fy26-v4.pdf',
      uploadedBy: 'u1',
    });

    // `createVersion` writes TWICE: a PUT marking the old row
    // `isLatestVersion: false`, then the create of the new row. Read the
    // CREATE specifically — `lastWrittenRow()` returns the PUT here, and an
    // earlier draft of this case asserted on it and saw the old row's
    // version `"3"`. The `isLatestVersion` assertion below is what caught
    // that, and is kept so the case cannot silently start reading the wrong
    // write again.
    const inserts = zerodbService.insertRow.mock.calls;
    expect(inserts.length).toBeGreaterThan(0);
    const payload = inserts[inserts.length - 1]
      .slice(1)
      .find((a) => a && typeof a === 'object');
    const row = payload.row_data || payload;

    expect(row.version).toBe(4);
    expect(row.isLatestVersion).toBe(true);
    expect(row.previousVersionId).toBe('vd1');
  });
});

describe('#1892 Document.addVersionHistory — latent, fixed anyway', () => {
  // A pure helper with no production caller today, so these need no harness.
  it('increments a stored string version numerically', () => {
    const r = Document.addVersionHistory({ version: '3', versionHistory: [] }, 'u1', 'Edit');
    expect(r.version).toBe(4);
  });

  it('still increments a real number', () => {
    expect(Document.addVersionHistory({ version: 3, versionHistory: [] }, 'u1').version)
      .toBe(4);
  });

  it('records the PREVIOUS version in the history entry, unchanged', () => {
    // The history entry keeps `document.version` verbatim; only the new
    // version is computed. Pinned so a coercion added in the wrong place does
    // not quietly rewrite history entries too.
    const r = Document.addVersionHistory({ version: '3', versionHistory: [] }, 'u1');
    expect(r.versionHistory).toHaveLength(1);
    expect(r.versionHistory[0].version).toBe('3');
  });
});

describe('#1892 BulkMessage.getStatsByCompany — the `+=` accumulator variant', () => {
  it('sums stored string delivery stats numerically across rows', async () => {
    // The accumulator starts as the numeric 0 and then concatenated every row
    // it visited: 0 += "5", "3" gave the string "053" where the truth is 8.
    serveRows([
      { status: 'sent', deliveryStats: { totalRecipients: '10', sent: '5', delivered: '4', failed: '1' } },
      { status: 'sent', deliveryStats: { totalRecipients: '20', sent: '3', delivered: '3', failed: '0' } },
    ]);

    const [row] = await BulkMessage.getStatsByCompany('COMP-TEST');

    expect(row.count).toBe(2);
    expect(row.totalRecipients).toBe(30);
    expect(row.totalSent).toBe(8);
    expect(row.totalDelivered).toBe(7);
    expect(row.totalFailed).toBe(1);
  });

  it('does not NaN on a row with unusable stats', async () => {
    serveRows([
      { status: 'sent', deliveryStats: { sent: '5' } },
      { status: 'sent', deliveryStats: { sent: 'nonsense' } },
      { status: 'sent' },
    ]);

    const [row] = await BulkMessage.getStatsByCompany('COMP-TEST');
    expect(row.totalSent).toBe(5);
    expect(Number.isNaN(row.totalSent)).toBe(false);
  });
});
