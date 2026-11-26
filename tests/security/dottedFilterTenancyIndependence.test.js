/**
 * Issue #1260 — the four company-scoped audit read sites must not DEPEND on a
 * dotted ZeroDB filter key being honoured.
 *
 * The companion file (dottedFilterKeyResolution.test.js) fixes the comparison
 * engine so a dotted key resolves locally. That is necessary but not
 * sufficient: whether REMOTE ZeroDB resolves `metadata.companyId` into the
 * stored JSON blob is undocumented, and the only credential available to this
 * session is an `employee`-role key that cannot reach the admin/founder/manager
 * routes needed to probe it. So the remote half stays unverified.
 *
 * A tenant boundary must not rest on an unverified server-side behaviour whose
 * failure modes are BOTH silent and point in opposite directions:
 *
 *   - key does not resolve  -> `[]` for every caller: a total outage of the
 *     compliance trail that reads as "correctly scoped, no entries".
 *   - key partially resolves -> #979's substring matching folds in a tenant
 *     whose id is a PREFIX of another's. 'ainative-studio' and
 *     'ainative-studio-team' are both real companies on this platform, so this
 *     is not hypothetical.
 *
 * These tests therefore assert the property that makes the remote question
 * moot: with `databaseAdapter.find` mocked to IGNORE the filter entirely —
 * exactly what a non-resolving dotted key looks like from the service's side —
 * each handler still returns only the caller's own rows. The mock returning
 * foreign rows is the whole point; a test that mocked a correctly-filtered
 * result would pass against the unfixed code and prove nothing.
 */

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRows: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn()
}));

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  count: jest.fn(),
  update: jest.fn(),
  delete: jest.fn()
}));

const databaseAdapter = require('../../services/databaseAdapter');
const DocumentAuditService = require('../../services/documentAuditService');

const OWN = 'ainative-studio';
// A real sibling tenant whose id has OWN as a strict prefix — the shape #979's
// substring matching would wrongly fold in.
const PREFIX_SIBLING = 'ainative-studio-team';
const FOREIGN = 'spacetime-industries';

let counter = 0;
function row(companyId, overrides = {}) {
  counter += 1;
  return {
    _id: `AUDIT-${counter}`,
    row_id: `AUDIT-${counter}`,
    documentId: `DOC-${counter}`,
    actionType: 'viewed',
    timestamp: new Date('2026-11-01T00:00:00.000Z'),
    actor: { userId: `u${counter}`, email: `u${counter}@x.com`, name: `u${counter}` },
    metadata: companyId === null ? {} : { companyId },
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  counter = 0;
});

describe('#1260: getAuditByDateRange does not rely on the dotted filter key', () => {
  it('drops foreign and prefix-sibling rows the store returned anyway', async () => {
    const mine = row(OWN);
    databaseAdapter.find.mockResolvedValue([
      row(FOREIGN),
      mine,
      row(PREFIX_SIBLING),
      row(FOREIGN)
    ]);

    const result = await DocumentAuditService.getAuditByDateRange(
      '2026-10-01',
      '2026-12-01',
      { companyId: OWN }
    );

    expect(result).toEqual([mine]);
  });

  it('drops a row whose tenancy cannot be determined (#970: undeterminable denies)', async () => {
    databaseAdapter.find.mockResolvedValue([row(null), row(undefined)]);

    const result = await DocumentAuditService.getAuditByDateRange(
      '2026-10-01',
      '2026-12-01',
      { companyId: OWN }
    );

    expect(result).toEqual([]);
  });

  it('still returns everything for a platform caller who passes no companyId', async () => {
    // Not a leak: the controller is responsible for only omitting companyId for
    // a platform role. Widening HERE would be the #1007 mistake in reverse.
    const rows = [row(FOREIGN), row(OWN)];
    databaseAdapter.find.mockResolvedValue(rows);

    const result = await DocumentAuditService.getAuditByDateRange(
      '2026-10-01',
      '2026-12-01',
      {}
    );

    expect(result).toEqual(rows);
  });
});

describe('#1260: generateAuditReport does not rely on the dotted filter key', () => {
  it('counts only the caller company, never a foreign or prefix-sibling tenant', async () => {
    databaseAdapter.find.mockResolvedValue([
      row(OWN),
      row(FOREIGN),
      row(PREFIX_SIBLING),
      row(OWN),
      row(FOREIGN)
    ]);

    const report = await DocumentAuditService.generateAuditReport({
      companyId: OWN,
      startDate: '2026-10-01',
      endDate: '2026-12-01'
    });

    // 2 of the 5 rows are OWN. An unfixed build reports 5 — a compliance
    // report attesting to another tenant's activity under this company's name.
    expect(report.summary.totalActions).toBe(2);
    expect(report.companyId).toBe(OWN);
    expect(report.summary.uniqueUsers).toBe(2);
  });

  it('produces an empty report rather than a foreign-tenant one when nothing is ours', async () => {
    databaseAdapter.find.mockResolvedValue([row(FOREIGN), row(PREFIX_SIBLING)]);

    const report = await DocumentAuditService.generateAuditReport({
      companyId: OWN,
      startDate: '2026-10-01',
      endDate: '2026-12-01'
    });

    expect(report.summary.totalActions).toBe(0);
    expect(report.userActivity).toEqual([]);
  });

  it('counts high-risk actions only within the caller company', async () => {
    databaseAdapter.find.mockResolvedValue([
      row(FOREIGN, { actionType: 'deleted' }),
      row(OWN, { actionType: 'deleted' }),
      row(PREFIX_SIBLING, { actionType: 'access_revoked' })
    ]);

    const report = await DocumentAuditService.generateAuditReport({
      companyId: OWN,
      startDate: '2026-10-01',
      endDate: '2026-12-01'
    });

    expect(report.summary.highRiskActionsCount).toBe(1);
  });
});

describe('#1260: searchAuditTrail does not rely on the dotted filter key', () => {
  it('returns only the caller company rows', async () => {
    const mine = row(OWN);
    databaseAdapter.find.mockResolvedValue([row(FOREIGN), mine, row(PREFIX_SIBLING)]);
    databaseAdapter.count.mockResolvedValue(3);

    const result = await DocumentAuditService.searchAuditTrail({ companyId: OWN });

    expect(result.results).toEqual([mine]);
  });

  it('reduces the reported total so it does not disclose a foreign row count', async () => {
    databaseAdapter.find.mockResolvedValue([row(FOREIGN), row(OWN), row(FOREIGN)]);
    databaseAdapter.count.mockResolvedValue(3);

    const result = await DocumentAuditService.searchAuditTrail({ companyId: OWN });

    // 2 of 3 rows were dropped, so total must come down with them. Reporting 3
    // would tell the caller how many entries other tenants have for this
    // search, and would make hasMore promise a page that cannot exist.
    expect(result.pagination.total).toBe(1);
    expect(result.pagination.hasMore).toBe(false);
  });

  it('never reports a negative total even if count and find disagree', async () => {
    databaseAdapter.find.mockResolvedValue([row(FOREIGN), row(FOREIGN)]);
    databaseAdapter.count.mockResolvedValue(0);

    const result = await DocumentAuditService.searchAuditTrail({ companyId: OWN });

    expect(result.pagination.total).toBe(0);
    expect(result.results).toEqual([]);
  });
});
